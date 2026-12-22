import { nanoid } from "nanoid";
import {
  desktopTextMode,
  desktopChannelId,
  supportsDesktopInput,
  validDesktopText,
  validDesktopTyping,
  needsUnicodeInput,
  serializeControl,
  type ControlMessage,
  type DesktopVersion,
  type DevicePreviewH264Packet,
  type RemoteDesktopResult,
  type RemoteDesktopEvent,
  type RemoteDesktopInputAck,
  type RemoteDesktopDirectInput,
  type RemoteDesktopErrorCode,
  type RemoteDesktopQuality,
  type PreviewScope,
} from "@dev-anywhere/shared";
import type { RelayConnection } from "../relay-connection.js";
import {
  DesktopError,
  type DesktopPacket,
  type DesktopHeight,
  type DesktopLayout,
  type DesktopRate,
  type DesktopCapture,
  type RemoteDesktopAdapter,
} from "./adapter.js";
import { DesktopMedia, type DesktopChannelHandler } from "./desktop-media.js";

import { DesktopRateControl, outputSize } from "./desktop-rate.js";

type Command = ControlMessage<"remote_desktop_command">;
type Identity = { scope: PreviewScope; clientId: string };
type Viewer = Identity & {
  leaseId: string;
  displayGeneration?: number;
  sync?: { id: number; nativeId: number; confirmed: boolean };
  lastSyncId: number;
  quality: RemoteDesktopQuality;
  media: DesktopMedia;
  routes: AbortController;
  epoch: number;
  version: DesktopVersion;
  revision: number;
  warmUntil?: number;
  holdUntil?: number;
  expiry?: NodeJS.Timeout;
  expiresAt: number;
};
type Counter = { attempts: number; next: number };
const WARM_MS = 120_000;
const HOLD_MS = 15 * 60_000;
const ACTIVE_TTL = 45_000;
const fail = (code: RemoteDesktopErrorCode) => ({ kind: "error", code }) as const;

function same(a: Identity, b: Identity) {
  return (
    a.scope.bindingId === b.scope.bindingId &&
    a.scope.proxyId === b.scope.proxyId &&
    a.clientId === b.clientId
  );
}

// One serialization barrier for both transports. A queued action must still
// own its grant at execution time, including after an intervening release.
class InputGate {
  private tail = Promise.resolve();
  private generation = 0;
  private high = 0;
  private readonly replies = new Map<number, Promise<RemoteDesktopResult>>();
  private releasing?: Promise<void>;
  private count = 0;
  private window = 0;
  private pending = 0;
  constructor(
    private readonly capture: DesktopCapture,
    private readonly failed: () => void,
  ) {}
  get barrier() {
    return this.releasing;
  }
  release(reset: boolean) {
    ++this.generation;
    if (reset) {
      this.high = 0;
      this.replies.clear();
    }
    if (!this.releasing) {
      const release = this.tail.then(async () => {
        if (!(await this.capture.input({ kind: "release" })))
          throw new DesktopError("input_failed");
      });
      this.releasing = release.finally(() => {
        this.releasing = undefined;
      });
      this.tail = this.releasing.catch(() => {});
    }
    return this.releasing;
  }
  send(e: RemoteDesktopDirectInput, valid: () => boolean): Promise<RemoteDesktopResult> {
    const previous = this.replies.get(e.inputSeq);
    if (previous) return previous;
    if (e.inputSeq <= this.high) return Promise.resolve(fail("forbidden"));
    if (Date.now() - this.window >= 1000) {
      this.window = Date.now();
      this.count = 0;
    }
    this.high = e.inputSeq;
    if (this.pending >= 32 || ++this.count > 120) {
      if (!this.releasing) void this.release(false).catch(() => this.failed());
      return Promise.resolve(fail("rate_limited"));
    }
    const generation = this.generation;
    this.pending++;
    const result = this.tail
      .then(async (): Promise<RemoteDesktopResult> => {
        const current = () => this.generation === generation && valid();
        if (!current()) return fail("forbidden");
        const input = e.input;
        if (
          e.displayGeneration &&
          input.kind === "text" &&
          !input.clipboard &&
          needsUnicodeInput(input.text)
        ) {
          if (this.capture.unicodeInput === "permission_required")
            return fail("permission_required");
          if (this.capture.unicodeInput !== "ready" || !this.capture.typeUnicode)
            return fail("text_unsupported");
          return (await this.capture.typeUnicode(input.text, current))
            ? { kind: "ok" }
            : fail("input_failed");
        }
        return (await this.capture.input(input)) ? { kind: "ok" } : fail("input_failed");
      })
      .catch((error) => fail(error instanceof DesktopError ? error.code : "input_failed"))
      .finally(() => this.pending--);
    this.tail = result.then(() => {});
    this.replies.set(e.inputSeq, result);
    if (this.replies.size > 64) this.replies.delete(this.replies.keys().next().value!);
    return result;
  }
}

export class RemoteDesktopManager {
  private readonly viewers = new Map<string, Viewer>();
  private capture?: DesktopCapture;
  private gate?: InputGate;
  private controller?: Viewer;
  private user?: string;
  private epoch = 0;
  private connectionId?: string;
  private auth?: Identity & { abort: AbortController };
  private attempt?: AbortController;
  private lastProbe?: Promise<RemoteDesktopResult>;
  private disposed = false;
  private readonly failures = new Map<string, Counter>();
  private global: Counter = { attempts: 0, next: 0 };
  private grantTail = Promise.resolve();
  private config?: DevicePreviewH264Packet;
  private sequence = 0;
  private utf8 = false;
  private locked = false;
  private syncSerial = 0;
  private lastUnicodeRequest = -Infinity;
  private rate?: DesktopRateControl;
  private applied?: DesktopRate;
  private maxHeight?: DesktopHeight;
  private source?: { sourceWidth: number; sourceHeight: number };
  private layout?: DesktopLayout;
  private selecting?: DesktopCapture;
  private resyncTimer?: NodeJS.Timeout;
  private lastKeyRequest = -Infinity;
  constructor(
    private readonly relay: Pick<RelayConnection, "sendRawNow" | "getProxyId">,
    private readonly url: string,
    private readonly adapter: RemoteDesktopAdapter,
  ) {}
  register(connectionId: string) {
    if (this.disposed) return;
    if (this.connectionId !== connectionId) this.disconnect();
    this.connectionId = connectionId;
  }
  private viewer(identity: Identity, leaseId: string) {
    const v = this.viewers.get(leaseId);
    if (v && same(v, identity)) {
      this.checkWarm(v);
      if (this.expired(v)) {
        this.remove(v, "expired");
        return;
      }
      return v;
    }
  }
  private expired(v: Viewer) {
    return Date.now() >= (v.holdUntil ?? (v.warmUntil ? v.warmUntil + HOLD_MS : v.expiresAt));
  }
  private checkWarm(v: Viewer) {
    if (v.warmUntil && Date.now() >= v.warmUntil) {
      this.hold(v, v.warmUntil + HOLD_MS);
      this.emit(v, { kind: "held", revision: v.revision });
    }
  }
  private arm(v: Viewer, renew = true) {
    clearTimeout(v.expiry);
    if (renew && !v.warmUntil && !v.holdUntil) v.expiresAt = Date.now() + ACTIVE_TTL;
    v.expiry = setTimeout(
      () => {
        if (this.viewers.get(v.leaseId) !== v) return;
        if (this.expired(v)) this.remove(v, "expired");
        else if (v.warmUntil && Date.now() >= v.warmUntil) this.checkWarm(v);
        else this.arm(v, false);
      },
      Math.max(0, (v.warmUntil ?? v.holdUntil ?? v.expiresAt) - Date.now()),
    ).unref();
  }
  private detach(v: Viewer) {
    v.routes.abort();
    v.media.detach();
    this.configure();
  }
  private hold(v: Viewer, deadline: number) {
    v.warmUntil = undefined;
    v.holdUntil = deadline;
    this.arm(v);
    this.detach(v);
  }
  private async visibility(
    v: Viewer,
    action: Extract<Command["action"], { kind: "background" | "foreground" }>,
  ): Promise<RemoteDesktopResult> {
    if (!this.canResume(v) || action.revision <= v.revision) return fail("expired");
    v.revision = action.revision;
    // Seal the grant synchronously. A newer revision can supersede an
    // in-flight foreground while its all-up barrier is still draining.
    if (action.kind === "background") {
      const released = this.release(v);
      if (!v.holdUntil) {
        if (action.immediate) this.hold(v, Date.now() + HOLD_MS);
        else {
          v.warmUntil ??= Date.now() + WARM_MS;
          this.arm(v);
        }
      }
      await released;
      return { kind: "ok" };
    }
    if (!v.warmUntil && !v.holdUntil) return fail("expired");
    const proof = action.continuity;
    const hot =
      v.warmUntil &&
      proof &&
      proof.displayGeneration === v.displayGeneration &&
      proof.locked === this.locked &&
      v.media.continuous(proof);
    if (!hot) {
      this.detach(v);
      v.routes = new AbortController();
      v.displayGeneration = (v.displayGeneration ?? 0) + 1;
    }
    v.warmUntil = v.holdUntil = undefined;
    this.arm(v);
    return this.claim(v, false);
  }
  private emit(v: Viewer, event: RemoteDesktopEvent) {
    if (this.connectionId)
      this.relay.sendRawNow(
        serializeControl({
          type: "remote_desktop_event",
          scope: v.scope,
          leaseId: v.leaseId,
          event,
        }),
      );
  }
  private canResume(v: Viewer) {
    return v.displayGeneration !== undefined
      ? this.adapter.resumable
      : (this.adapter.legacyResumable ?? this.adapter.resumable);
  }
  private get unicodeInput() {
    return this.locked ? ("unavailable" as const) : (this.capture?.unicodeInput ?? "unavailable");
  }
  private authorized(v: Viewer): RemoteDesktopResult {
    return {
      kind: "authorized",
      leaseId: v.leaseId,
      grantEpoch: v.epoch,
      controller: this.controller === v,
      utf8: this.utf8,
      resumable: this.canResume(v),
      ...(v.version === 1 || v.version === 2 ? {} : { desktopVersion: v.version }),
      ...(v.version >= 5 && this.capture?.preciseScroll ? { preciseScroll: true } : {}),
      ...(v.displayGeneration
        ? {
            display: {
              displayGeneration: v.displayGeneration,
              locked: this.locked,
              unicodeInput: this.unicodeInput,
              ...(v.version >= 3 && this.layout
                ? {
                    displays: this.layout.displays,
                    activeDisplayId: this.layout.activeDisplayId,
                  }
                : {}),
            },
          }
        : {}),
    };
  }
  private add(identity: Identity, quality: RemoteDesktopQuality, version: DesktopVersion) {
    const leaseId = nanoid(32);
    const v: Viewer = {
      clientId: identity.clientId,
      scope: identity.scope,
      leaseId,
      routes: new AbortController(),
      version,
      revision: 0,
      displayGeneration: version >= 2 ? 1 : undefined,
      lastSyncId: 0,
      epoch: ++this.epoch,
      quality,
      expiresAt: 0,
      media: new DesktopMedia({
        changed: () => {
          if (
            (!v.media.active || (v.displayGeneration && !v.media.painted)) &&
            this.controller === v
          ) {
            this.stopSync(v);
            if (!v.media.active) this.releaseInputs(v);
          }
          this.configure();
        },
        resync: () => this.resync(),
        input: (event) => this.inputAck(v, event),
        release: () => this.releaseInputs(v),
      }),
    };
    if (!this.viewers.size) this.controller = v;
    this.viewers.set(leaseId, v);
    this.arm(v);
    return this.authorized(v);
  }
  private async authorize(
    request: Command,
    action: Extract<Command["action"], { kind: "auth" }>,
  ): Promise<RemoteDesktopResult> {
    const { scope, clientId } = request;
    if (
      this.auth ||
      this.viewers.size >= 4 ||
      [...this.viewers.values()].some((v) => same(v, request))
    )
      return fail("busy");
    if (this.capture && (!this.adapter.verifyViewer || this.user !== action.username))
      return fail("busy");
    const version = request.desktopVersion ?? 1;
    if ([...this.viewers.values()].some((v) => !!v.displayGeneration !== version >= 2))
      return fail("busy");
    const origin = this.failures.get(clientId);
    if (Date.now() < Math.max(this.global.next, origin?.next ?? 0)) return fail("rate_limited");
    const attempt = { scope, clientId, abort: new AbortController() };
    this.auth = attempt;
    const { signal } = attempt.abort;
    const credentials = { username: action.username, password: action.password };
    action.password = "";
    const account = action.username;
    try {
      if (this.capture) {
        const current = this.capture;
        if (!(await this.adapter.verifyViewer!(credentials, signal)))
          throw new DesktopError("auth_failed");
        if (signal.aborted || this.capture !== current) return fail("expired");
      } else {
        this.attempt = attempt.abort;
        const capture = await this.adapter.open(
          credentials,
          {
            packet: (packet) => {
              if (!signal.aborted && this.attempt === attempt.abort) this.packet(packet);
            },
            event: (event) => {
              if (signal.aborted || this.attempt !== attempt.abort) return;
              if (event.kind === "closed") {
                this.closeAll(event.code);
                return;
              }
              if (event.kind === "lock") {
                if (this.locked !== event.locked) this.displayChanged(event.locked);
                return;
              }
              if (event.kind === "displays") {
                this.setLayout(event.layout);
                this.displayChanged(this.locked, event.layout);
                return;
              }
              if (event.kind === "unicode_input") {
                for (const v of this.viewers.values()) {
                  if (v.displayGeneration && !this.locked && !v.holdUntil && !this.expired(v))
                    this.emit(v, { ...event, displayGeneration: v.displayGeneration });
                }
                return;
              }
              if (event.kind === "clipboard_text") {
                const v = this.controller;
                if (
                  v?.sync?.confirmed &&
                  v.sync.nativeId === event.syncId &&
                  v.displayGeneration &&
                  !this.locked &&
                  !this.expired(v) &&
                  !v.holdUntil &&
                  v.media.painted &&
                  validDesktopText(event.text)
                ) {
                  this.emit(v, {
                    kind: "clipboard_text",
                    text: event.text,
                    syncId: v.sync.id,
                    grantEpoch: v.epoch,
                    displayGeneration: v.displayGeneration,
                  });
                }
                return;
              }
              if (
                event.kind === "size" &&
                (this.source?.sourceWidth !== event.sourceWidth ||
                  this.source.sourceHeight !== event.sourceHeight)
              ) {
                this.source = { sourceWidth: event.sourceWidth, sourceHeight: event.sourceHeight };
                this.rate?.setSource(this.source);
                this.configure();
              }
              if (event.kind === "clipboard") this.utf8 = event.utf8;
              for (const v of this.viewers.values()) {
                if (event.kind === "size" && v.version >= 3 && this.layout) {
                  this.emit(v, {
                    ...event,
                    displayGeneration: v.displayGeneration,
                    activeDisplayId: this.layout.activeDisplayId,
                  });
                } else this.emit(v, event);
              }
            },
          },
          signal,
          version,
        );
        if (signal.aborted || this.attempt !== attempt.abort) {
          capture.close();
          return fail("expired");
        }
        this.capture = capture;
        if (version >= 3 && capture.layout) this.setLayout(capture.layout);
        this.locked = capture.locked ?? false;
        this.utf8 = capture.utf8 ?? this.utf8;
        this.gate = new InputGate(capture, () => {
          if (this.capture === capture) this.closeAll("input_failed");
        });
        this.user = this.adapter.verifyViewer ? account : undefined;
      }
      this.failures.delete(clientId);
      this.global = { attempts: 0, next: 0 };
      return this.add(attempt, action.quality, version);
    } catch (error) {
      const code = error instanceof DesktopError ? error.code : "disconnected";
      if (code === "auth_failed") {
        const backoff = (old: Counter | undefined, step: number) => {
          const attempts = Math.min(9, (old?.attempts ?? 0) + 1);
          return { attempts, next: Date.now() + Math.min(60_000, step * 2 ** (attempts - 1)) };
        };
        this.global = backoff(this.global, 500);
        this.failures.set(clientId, backoff(origin, 1500));
        if (this.failures.size > 256) this.failures.delete(this.failures.keys().next().value!);
      }
      return fail(code);
    } finally {
      credentials.password = "";
      credentials.username = "";
      action.username = "";
      if (this.auth === attempt) this.auth = undefined;
      if (!this.capture && this.attempt === attempt.abort) this.attempt = undefined;
    }
  }

  private stopSync(v: Viewer) {
    if (!v.sync) return;
    v.sync = undefined;
    const capture = this.capture;
    void capture?.clipboardSync?.(null).then((ok) => {
      if (!ok && this.capture === capture) this.closeAll("input_failed");
    });
  }
  private async sync(
    v: Viewer,
    action: Extract<Command["action"], { kind: "clipboard_sync" }>,
  ): Promise<RemoteDesktopResult> {
    const capture = this.capture;
    if (
      !v.displayGeneration ||
      this.controller !== v ||
      this.locked ||
      action.grantEpoch !== v.epoch ||
      action.syncId <= v.lastSyncId ||
      !capture?.clipboardSync ||
      (action.enabled && !v.media.painted)
    )
      return fail("forbidden");
    v.lastSyncId = action.syncId;
    const sync = action.enabled
      ? { id: action.syncId, nativeId: ++this.syncSerial, confirmed: false }
      : undefined;
    v.sync = sync;
    const ok = await capture.clipboardSync(sync?.nativeId ?? null);
    if (
      this.capture !== capture ||
      v.sync !== sync ||
      v.lastSyncId !== action.syncId ||
      v.displayGeneration !== action.displayGeneration ||
      this.controller !== v ||
      v.epoch !== action.grantEpoch
    )
      return fail("expired");
    if (!ok) {
      this.stopSync(v);
      if (!action.enabled) this.closeAll("input_failed");
      return fail("input_failed");
    }
    if (sync) sync.confirmed = true;
    return { kind: "ok" };
  }
  private setLayout(layout: DesktopLayout) {
    this.layout = layout;
    this.source = { sourceWidth: layout.sourceWidth, sourceHeight: layout.sourceHeight };
    this.rate?.setSource(this.source);
  }

  // A same-sized monitor can have a different origin. Invalidate both
  // media paths and the old grant's queued inputs just as on a lock edge.
  private displayChanged(locked: boolean, layout?: DesktopLayout) {
    this.locked = locked;
    this.config = undefined;
    for (const v of this.viewers.values()) {
      if (v.displayGeneration === undefined) return this.closeAll("locked");
      this.stopSync(v);
      this.releaseInputs(v);
      v.displayGeneration++;
      v.routes.abort();
      v.routes = new AbortController();
      v.media.detach();
      this.emit(v, {
        kind: "display",
        displayGeneration: v.displayGeneration,
        locked,
        unicodeInput: this.unicodeInput,
      });
      if (layout && v.version >= 3)
        this.emit(v, {
          kind: "displays",
          displayGeneration: v.displayGeneration,
          displays: layout.displays,
          activeDisplayId: layout.activeDisplayId,
        });
    }
    this.configure();
  }
  private async inputAck(
    v: Viewer,
    event: RemoteDesktopDirectInput,
  ): Promise<RemoteDesktopInputAck> {
    const result = await this.input(v, event);
    return {
      scope: v.scope,
      leaseId: v.leaseId,
      inputSeq: event.inputSeq,
      grantEpoch: event.grantEpoch,
      success: result.kind === "ok",
      code: result.kind === "error" ? result.code : undefined,
    };
  }
  private async input(v: Viewer, e: RemoteDesktopDirectInput): Promise<RemoteDesktopResult> {
    // Re-check immediately before leaving the serial input queue. The 45s
    // wall-clock lease can expire while a preceding paste awaits the helper.
    const valid = () =>
      !this.expired(v) &&
      !v.holdUntil &&
      !v.warmUntil &&
      this.controller === v &&
      e.grantEpoch === v.epoch &&
      e.displayGeneration === v.displayGeneration &&
      (e.input.kind === "release" ||
        (!this.selecting && v.media.active && (!v.displayGeneration || v.media.painted)));
    if (this.viewer(v, v.leaseId) !== v || !this.gate) return fail("forbidden");
    if (!supportsDesktopInput(e.input, v.version, this.capture?.preciseScroll))
      return fail("protocol");
    if (!valid())
      return fail(
        v.version >= 3 &&
          this.controller === v &&
          v.epoch === e.grantEpoch &&
          e.displayGeneration === v.displayGeneration
          ? "busy"
          : "forbidden",
      );
    if (e.input.kind !== "text") return this.gate.send(e, valid);
    const { clipboard, text, syncId } = e.input;
    if (!v.displayGeneration) {
      const mode = desktopTextMode(text, this.utf8);
      if (syncId !== undefined || mode === "unsupported" || (!clipboard && mode !== "keys"))
        return fail("text_unsupported");
    } else if (clipboard) {
      if (!validDesktopText(text) || this.locked) return fail("text_unsupported");
      const sync = v.sync;
      if (!sync?.confirmed || syncId !== sync.id) return fail("forbidden");
      // The wire id is local to a viewer. Only the capture's own grant id may
      // cross the native pipe, even if a different viewer reused this wire id.
      return this.gate.send(
        { ...e, input: { ...e.input, syncId: sync.nativeId } },
        () => valid() && !this.locked && v.sync === sync,
      );
    } else if (
      syncId !== undefined ||
      !validDesktopTyping(text) ||
      (this.locked && needsUnicodeInput(text))
    ) {
      return fail("text_unsupported");
    }
    return this.gate.send(e, valid);
  }
  private releaseInputs(v: Viewer) {
    const gate = this.gate;
    if (this.controller === v)
      void gate?.release(false).catch(() => {
        if (gate === this.gate) this.closeAll("input_failed");
      });
  }
  private release(v: Viewer, notify = true) {
    if (this.controller !== v) return Promise.resolve();
    this.stopSync(v);
    this.controller = undefined;
    v.epoch = ++this.epoch;
    if (notify) this.emit(v, { kind: "control", controller: false, grantEpoch: v.epoch });
    const gate = this.gate;
    return (
      gate?.release(true).catch(() => {
        if (this.gate === gate) this.closeAll("input_failed");
      }) ?? Promise.resolve()
    );
  }
  private claim(v: Viewer, takeOver = true) {
    const revision = v.revision;
    const routes = v.routes;
    const task = this.grantTail.then(async () => {
      if (
        routes !== v.routes ||
        revision !== v.revision ||
        this.viewer(v, v.leaseId) !== v ||
        v.holdUntil ||
        v.warmUntil
      )
        return fail("expired");
      if (this.controller === v || (!takeOver && this.controller)) return this.authorized(v);
      if (this.controller) await this.release(this.controller);
      else if (this.gate?.barrier) await this.gate.barrier;
      if (
        routes !== v.routes ||
        revision !== v.revision ||
        this.viewer(v, v.leaseId) !== v ||
        v.holdUntil ||
        v.warmUntil
      )
        return fail("expired");
      this.controller = v;
      v.epoch = ++this.epoch;
      this.emit(v, { kind: "control", controller: true, grantEpoch: v.epoch });
      this.configure();
      return this.authorized(v);
    });
    this.grantTail = task.then(
      () => {},
      () => {},
    );
    return task;
  }
  private async run(request: Command): Promise<RemoteDesktopResult> {
    const action = request.action;
    const version = request.desktopVersion ?? 1;
    if (
      (version < 3 &&
        (action.kind === "select_display" ||
          action.kind === "background" ||
          action.kind === "foreground" ||
          ("quality" in action && action.quality === "balanced"))) ||
      (version >= 3 && (action.kind === "pause" || action.kind === "resume")) ||
      (action.kind === "input" &&
        !supportsDesktopInput(action.input, version, this.capture?.preciseScroll))
    )
      return fail("protocol");
    if (action.kind === "probe") {
      this.lastProbe ??= this.adapter.probe().finally(() => {
        this.lastProbe = undefined;
      });
      return this.lastProbe;
    }
    if (action.kind === "auth") return this.authorize(request, action);
    if (action.kind === "cancel_auth") return fail("protocol"); // Consumed at Relay.
    const v = this.viewer(request, action.leaseId);
    if (!v) return fail("expired");
    if (
      version !== v.version ||
      ("displayGeneration" in action &&
        (!v.displayGeneration || action.displayGeneration !== v.displayGeneration))
    )
      return fail("forbidden");
    switch (action.kind) {
      case "disconnect":
        this.remove(v);
        return { kind: "ok" };
      case "background":
      case "foreground":
        return this.visibility(v, action);
      case "pause": {
        if (!this.canResume(v)) {
          this.remove(v, "expired");
          return fail("expired");
        }
        if (!v.holdUntil) {
          const released = this.release(v);
          this.hold(v, Date.now() + HOLD_MS);
          await released;
        }
        return { kind: "ok" };
      }
      case "resume": {
        if (!this.canResume(v)) return fail("expired");
        if (v.holdUntil) {
          v.routes = new AbortController();
          if (v.displayGeneration) v.displayGeneration++;
        }
        v.holdUntil = undefined;
        this.arm(v);
        return this.claim(v, false);
      }
    }
    if (v.holdUntil) return fail("expired");
    if (v.warmUntil) {
      if (action.kind === "ping" || action.kind === "feedback") return { kind: "ok" };
      if (action.kind !== "display_ack" && action.kind !== "resync") return fail("forbidden");
    }
    switch (action.kind) {
      case "display_ack":
        return v.media.confirm(action) ? { kind: "ok" } : fail("forbidden");
      case "feedback": {
        const sample = v.media.feedback(action);
        if (sample && this.rate && v === this.rateOwner()) {
          this.rate.update(sample);
          this.configure();
        }
        break;
      }
      case "select_display": {
        const capture = this.capture;
        const layout = this.layout;
        const valid = () =>
          this.capture === capture &&
          this.viewer(v, v.leaseId) === v &&
          this.controller === v &&
          !this.locked &&
          !v.holdUntil &&
          !v.warmUntil &&
          v.epoch === action.grantEpoch &&
          v.displayGeneration === action.displayGeneration &&
          v.media.active &&
          v.media.painted;
        if (
          !valid() ||
          !capture?.selectDisplay ||
          !layout ||
          layout.displays.length < 2 ||
          (action.displayId !== "all" && !layout.displays.some((d) => d.id === action.displayId))
        )
          return fail("forbidden");
        if (this.selecting) return fail("busy");
        if (layout.activeDisplayId === action.displayId) break;
        this.selecting = capture;
        try {
          // Drain an in-flight Unicode commit before changing the pointer
          // mapping. The native edge precedes its ACK on the helper pipe.
          this.releaseInputs(v);
          await this.gate?.barrier;
          if (!valid()) return fail("expired");
          if (!(await capture.selectDisplay(action.displayId))) return fail("busy");
        } finally {
          if (this.selecting === capture) this.selecting = undefined;
        }
        break;
      }
      case "request_unicode_access": {
        const capture = this.capture;
        if (
          !v.displayGeneration ||
          v.epoch !== action.grantEpoch ||
          this.controller !== v ||
          this.locked ||
          !v.media.painted ||
          !v.media.active
        )
          return fail("forbidden");
        if (!capture?.requestUnicodeAccess) return fail("text_unsupported");
        if (Date.now() - this.lastUnicodeRequest < 3000) return fail("rate_limited");
        this.lastUnicodeRequest = Date.now();
        const ok = await capture.requestUnicodeAccess();
        if (
          this.capture !== capture ||
          this.controller !== v ||
          this.locked ||
          v.holdUntil ||
          v.epoch !== action.grantEpoch ||
          v.displayGeneration !== action.displayGeneration ||
          !v.media.painted ||
          this.expired(v)
        )
          return fail("expired");
        if (!ok) return fail("text_unsupported");
        this.emit(v, {
          kind: "unicode_input",
          displayGeneration: v.displayGeneration,
          unicodeInput: this.unicodeInput,
        });
        break;
      }
      case "clipboard_sync":
        return this.sync(v, action);
      case "ping":
        // A lost media path or a stale login response must not pin an idle
        // authenticated screen forever. Re-open the leg within ACTIVE_TTL.
        if (v.media.active) this.arm(v);
        break;
      case "claim":
        return this.claim(v);
      case "quality":
        if (this.controller !== v) return fail("forbidden");
        v.quality = action.quality;
        this.configure();
        break;
      case "resync":
        this.resync();
        break;
      case "input":
        return this.input(v, action);
      default:
        return fail("protocol");
    }
    return { kind: "ok" };
  }
  handle(
    msg: ControlMessage<
      "remote_desktop_command" | "remote_desktop_revoke" | "remote_desktop_stream_start"
    >,
  ) {
    const generation = this.connectionId;
    if (!generation || this.disposed || msg.scope.proxyId !== this.relay.getProxyId()) return;
    if (msg.type === "remote_desktop_revoke") {
      if (!msg.leaseId && this.auth && same(this.auth, msg)) this.auth.abort.abort();
      for (const v of this.viewers.values())
        if (same(v, msg) && (!msg.leaseId || v.leaseId === msg.leaseId)) this.remove(v);
      return;
    }
    if (msg.type === "remote_desktop_stream_start") {
      const v = this.viewer(msg, msg.leaseId);
      if (
        v &&
        !v.holdUntil &&
        generation === msg.connectionId &&
        msg.displayGeneration === v.displayGeneration
      )
        v.media.openRelay(this.url, msg);
      return;
    }
    const { scope, clientId, requestId } = msg;
    const result = this.run(msg);
    if (msg.action.kind === "auth") {
      msg.action.password = "";
      msg.action.username = "";
    }
    void result
      .catch((e: unknown) => fail(e instanceof DesktopError ? e.code : "disconnected"))
      .then((result) => {
        if (this.connectionId === generation && !this.disposed)
          this.relay.sendRawNow(
            serializeControl({ type: "remote_desktop_result", scope, clientId, requestId, result }),
          );
      });
  }
  readonly attach: DesktopChannelHandler = (peer, leaseId, input, channel, signal, done) => {
    const target = [...this.viewers.values()].find(
      (v) => desktopChannelId(v.leaseId, v.displayGeneration) === leaseId,
    );
    const v = target && this.viewer(peer, target.leaseId);
    if (!v || v.holdUntil || !peer.valid()) {
      channel.close();
      done();
      return;
    }
    const boundPeer = {
      ...peer,
      valid: () =>
        peer.valid() &&
        this.viewers.get(v.leaseId) === v &&
        !this.expired(v) &&
        !v.holdUntil &&
        desktopChannelId(v.leaseId, v.displayGeneration) === leaseId,
    };
    const bound = AbortSignal.any([v.routes.signal, signal]);
    if (input) v.media.openInput(boundPeer, channel, bound, done);
    else v.media.openDirect(boundPeer, channel, bound, done);
  };

  private rateOwner() {
    if (this.controller && !this.controller.holdUntil && this.controller.media.active)
      return this.controller;
    const viewers = [...this.viewers.values()].filter((v) => !v.holdUntil && v.media.active);
    return viewers.find((v) => !v.warmUntil) ?? viewers[0];
  }
  private configure() {
    if (!this.capture) return;
    const owner = this.rateOwner();
    if (!owner) {
      if (this.maxHeight !== undefined) this.capture.pause();
      this.maxHeight = undefined;
      // During a direct-to-Relay handoff the old leg can close before the
      // HTTP offer arrives. Carry the chosen step, not the old path's budget.
      if (this.rate?.version !== 3 || ![...this.viewers.values()].some((v) => !v.holdUntil))
        this.rate = undefined;
      this.applied = undefined;
      this.config = undefined;
      clearTimeout(this.resyncTimer);
      this.resyncTimer = undefined;
      return;
    }
    const quality = this.controller?.quality ?? owner.quality;
    const relay = owner.media.displayedSource
      ? owner.media.displayedSource === "relay"
      : owner.media.relaying;
    if (!owner.displayGeneration) this.rate = undefined;
    else {
      const version = (this.controller ?? owner).version >= 3 ? 3 : 2;
      const sameProfile = this.rate?.quality === quality && this.rate.version === version;
      if (!sameProfile || this.rate?.relay !== relay) {
        this.rate = new DesktopRateControl(
          quality,
          relay,
          version,
          this.source,
          sameProfile ? this.rate?.maxHeight : undefined,
        );
      }
    }
    // Only legacy viewers use the original two fixed capture profiles.
    const maxHeight =
      this.rate?.maxHeight ??
      (quality === "hd" ||
      (quality === "auto" && ![...this.viewers.values()].some((v) => v.media.relaying))
        ? 1080
        : 720);
    const settings = this.rate?.settings();
    if (
      settings &&
      [...this.viewers.values()].every((v) => v.holdUntil || !v.media.active || v.media.blocked)
    ) {
      settings.blocked = true;
      settings.refineBitrate = 0;
    }
    // Remember the cap actually installed in Swift. A later display
    // resize may make today's equivalent caps distinct.
    const sameSize =
      maxHeight === this.maxHeight ||
      (this.rate?.version === 3 &&
        this.source &&
        this.maxHeight &&
        outputSize(maxHeight, this.source) === outputSize(this.maxHeight, this.source));
    if (sameSize && !!settings === !!this.applied) {
      if (
        settings &&
        (settings.bitrate !== this.applied?.bitrate ||
          settings.fps !== this.applied?.fps ||
          settings.blocked !== this.applied?.blocked ||
          settings.refineBitrate !== this.applied?.refineBitrate)
      ) {
        this.capture.tune?.(settings);
        this.applied = settings;
      }
      return;
    }
    this.applied = settings;
    this.maxHeight = maxHeight;
    this.config = undefined;
    this.lastKeyRequest = performance.now();
    if (settings) this.capture.capture(maxHeight > 720, { ...settings, maxHeight });
    else this.capture.capture(maxHeight > 720);
  }
  private resync() {
    if (!this.capture || this.resyncTimer) return;
    const wait = Math.max(0, this.lastKeyRequest + 450 - performance.now());
    this.resyncTimer = setTimeout(() => {
      this.resyncTimer = undefined;
      if (this.maxHeight !== undefined) {
        this.lastKeyRequest = performance.now();
        this.capture?.resync();
      }
    }, wait).unref();
  }
  private packet(packet: DesktopPacket) {
    if (this.maxHeight === undefined) return;
    const frame = { packetSequence: ++this.sequence, ...packet };
    if (frame.configuration) {
      this.config = frame;
      return;
    }
    const config = this.config;
    this.config = undefined;
    if (frame.keyframe !== !!config) return this.closeAll("protocol");
    if (config) {
      clearTimeout(this.resyncTimer);
      this.resyncTimer = undefined;
    }
    for (const v of this.viewers.values()) {
      this.checkWarm(v);
      if (this.expired(v)) this.remove(v, "expired");
      else if (!v.holdUntil) v.media.push(config, frame);
    }
  }
  private remove(v: Viewer, reason?: RemoteDesktopErrorCode) {
    if (!this.viewers.delete(v.leaseId)) return;
    clearTimeout(v.expiry);
    void this.release(v, false);
    if (reason) this.emit(v, { kind: "closed", code: reason });
    v.routes.abort();
    v.media.close();
    if (!this.viewers.size) this.endCapture();
    else this.configure();
  }
  private endCapture() {
    clearTimeout(this.resyncTimer);
    this.resyncTimer = undefined;
    this.capture?.close();
    this.capture = undefined;
    this.attempt?.abort();
    this.attempt = undefined;
    this.controller = undefined;
    this.gate = undefined;
    this.user = undefined;
    this.source = undefined;
    this.layout = undefined;
    this.selecting = undefined;
    this.maxHeight = undefined;
    this.config = undefined;
    this.utf8 = false;
    this.rate = undefined;
    this.applied = undefined;
    this.locked = false;
    this.sequence = 0;
  }
  private closeAll(code: RemoteDesktopErrorCode) {
    this.auth?.abort.abort();
    for (const v of this.viewers.values()) this.remove(v, code);
    this.endCapture();
  }
  disconnect() {
    this.connectionId = undefined;
    this.closeAll("disconnected");
  }
  dispose() {
    this.disposed = true;
    this.disconnect();
    this.adapter.dispose();
  }
}
