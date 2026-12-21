import { nanoid } from "nanoid";
import {
  desktopTextMode,
  serializeControl,
  type ControlMessage,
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
  type DesktopCapture,
  type RemoteDesktopAdapter,
} from "./adapter.js";
import { DesktopMedia, type DesktopChannelHandler } from "./desktop-media.js";

type Command = ControlMessage<"remote_desktop_command">;
type Identity = { scope: PreviewScope; clientId: string };
type Viewer = Identity & {
  leaseId: string;
  quality: RemoteDesktopQuality;
  media: DesktopMedia;
  routes: AbortController;
  epoch: number;
  holdUntil?: number;
  expiry?: NodeJS.Timeout;
  expiresAt: number;
};
type Counter = { attempts: number; next: number };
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
  send(e: RemoteDesktopDirectInput): Promise<RemoteDesktopResult> {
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
        if (this.generation !== generation) return fail("forbidden");
        return (await this.capture.input(e.input)) ? { kind: "ok" } : fail("input_failed");
      })
      .catch(() => fail("input_failed"))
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
  private hd?: boolean;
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
      if (this.expired(v)) {
        this.remove(v, "expired");
        return;
      }
      return v;
    }
  }
  private expired(v: Viewer) {
    return Date.now() >= (v.holdUntil ?? v.expiresAt);
  }
  private arm(v: Viewer) {
    clearTimeout(v.expiry);
    v.expiresAt = Date.now() + ACTIVE_TTL;
    v.expiry = setTimeout(
      () => {
        if (this.viewers.get(v.leaseId) === v) this.remove(v, "expired");
      },
      Math.max(0, (v.holdUntil ?? v.expiresAt) - Date.now()),
    ).unref();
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
  private authorized(v: Viewer): RemoteDesktopResult {
    return {
      kind: "authorized",
      leaseId: v.leaseId,
      grantEpoch: v.epoch,
      controller: this.controller === v,
      utf8: this.utf8,
      resumable: this.adapter.resumable,
    };
  }
  private add(identity: Identity, quality: RemoteDesktopQuality) {
    const leaseId = nanoid(32);
    const v: Viewer = {
      clientId: identity.clientId,
      scope: identity.scope,
      leaseId,
      routes: new AbortController(),
      epoch: ++this.epoch,
      quality,
      expiresAt: 0,
      media: new DesktopMedia({
        changed: () => {
          if (!v.media.active && this.controller === v) this.releaseInputs(v);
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
              if (event.kind === "clipboard") this.utf8 = event.utf8;
              for (const v of this.viewers.values()) this.emit(v, event);
            },
          },
          signal,
        );
        if (signal.aborted || this.attempt !== attempt.abort) {
          capture.close();
          return fail("expired");
        }
        this.capture = capture;
        this.gate = new InputGate(capture, () => {
          if (this.capture === capture) this.closeAll("input_failed");
        });
        this.user = this.adapter.verifyViewer ? account : undefined;
      }
      this.failures.delete(clientId);
      this.global = { attempts: 0, next: 0 };
      return this.add(attempt, action.quality);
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
    if (
      this.viewer(v, v.leaseId) !== v ||
      v.holdUntil ||
      this.controller !== v ||
      e.grantEpoch !== v.epoch ||
      !this.gate ||
      (!v.media.active && e.input.kind !== "release")
    )
      return fail("forbidden");
    if (e.input.kind === "text") {
      const { clipboard, text } = e.input;
      const mode = desktopTextMode(text, this.utf8);
      if (mode === "unsupported" || (!clipboard && mode !== "keys"))
        return fail("text_unsupported");
    }
    return this.gate.send(e);
  }
  private releaseInputs(v: Viewer) {
    const gate = this.gate;
    if (this.controller === v)
      void gate?.release(false).catch(() => {
        if (gate === this.gate) this.closeAll("input_failed");
      });
  }
  private release(v: Viewer) {
    if (this.controller !== v) return Promise.resolve();
    this.controller = undefined;
    v.epoch = ++this.epoch;
    this.emit(v, { kind: "control", controller: false, grantEpoch: v.epoch });
    const gate = this.gate;
    return (
      gate?.release(true).catch(() => {
        if (this.gate === gate) this.closeAll("input_failed");
      }) ?? Promise.resolve()
    );
  }
  private claim(v: Viewer) {
    const task = this.grantTail.then(async () => {
      if (this.viewer(v, v.leaseId) !== v || v.holdUntil) return fail("expired");
      if (this.controller === v) return this.authorized(v);
      if (this.controller) await this.release(this.controller);
      else if (this.gate?.barrier) await this.gate.barrier;
      if (this.viewer(v, v.leaseId) !== v || v.holdUntil) return fail("expired");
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
    switch (action.kind) {
      case "disconnect":
        this.remove(v);
        return { kind: "ok" };
      case "pause": {
        if (!this.adapter.resumable) {
          this.remove(v, "expired");
          return fail("expired");
        }
        if (!v.holdUntil) {
          v.holdUntil = Date.now() + HOLD_MS;
          this.arm(v);
          const released = this.release(v);
          v.routes.abort();
          v.media.detach();
          this.configure();
          await released;
        }
        return { kind: "ok" };
      }
      case "resume": {
        if (!this.adapter.resumable) return fail("expired");
        if (v.holdUntil) v.routes = new AbortController();
        v.holdUntil = undefined;
        this.arm(v);
        return this.controller ? this.authorized(v) : this.claim(v);
      }
    }
    if (v.holdUntil) return fail("expired");
    switch (action.kind) {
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
      if (v && !v.holdUntil && generation === msg.connectionId) v.media.openRelay(this.url, msg);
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
    const v = this.viewer(peer, leaseId);
    if (!v || v.holdUntil || !peer.valid()) {
      channel.close();
      done();
      return;
    }
    const boundPeer = {
      ...peer,
      valid: () =>
        peer.valid() && this.viewers.get(leaseId) === v && !this.expired(v) && !v.holdUntil,
    };
    const bound = AbortSignal.any([v.routes.signal, signal]);
    if (input) v.media.openInput(boundPeer, channel, bound, done);
    else v.media.openDirect(boundPeer, channel, bound, done);
  };

  private configure() {
    if (!this.capture) return;
    const live = [...this.viewers.values()].filter((v) => !v.holdUntil && v.media.active);
    if (!live.length) {
      if (this.hd !== undefined) this.capture.pause();
      this.hd = undefined;
      return;
    }
    const quality = this.controller?.quality ?? live[0]!.quality;
    const hd = quality === "hd" || (quality === "auto" && !live.some((v) => v.media.relaying));
    if (hd === this.hd) return;
    this.hd = hd;
    this.config = undefined;
    this.lastKeyRequest = performance.now();
    this.capture.capture(hd);
  }
  private resync() {
    if (!this.capture || this.resyncTimer) return;
    const wait = Math.max(0, this.lastKeyRequest + 450 - performance.now());
    this.resyncTimer = setTimeout(() => {
      this.resyncTimer = undefined;
      if (this.hd !== undefined) {
        this.lastKeyRequest = performance.now();
        this.capture?.resync();
      }
    }, wait).unref();
  }
  private packet(packet: DesktopPacket) {
    if (this.hd === undefined) return;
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
    for (const v of this.viewers.values()) if (!v.holdUntil) v.media.push(config, frame);
  }
  private remove(v: Viewer, reason?: RemoteDesktopErrorCode) {
    if (!this.viewers.delete(v.leaseId)) return;
    clearTimeout(v.expiry);
    void this.release(v);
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
    this.hd = undefined;
    this.config = undefined;
    this.utf8 = false;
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
