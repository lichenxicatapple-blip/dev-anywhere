import {
  desktopTextMode,
  needsUnicodeInput,
  validDesktopTyping,
  validDesktopText,
  RemoteDesktopInputAckSchema,
  type RemoteDesktopAction,
  type RemoteDesktopQuality,
  type RemoteDesktopDirectInput,
  type RemoteDesktopInput,
  type RemoteDesktopInputAck,
  type RemoteDesktopEvent,
  type RemoteDesktopErrorCode,
  type RemoteDesktopResult,
} from "@dev-anywhere/shared";
import {
  useRemoteDesktopStore,
  type DesktopSetupReason,
  type RemoteDesktopSession,
} from "@/stores/remote-desktop-store";
import { OrderedInputRoute } from "./device-preview-input-route";
import { readStorageValue, writeStorageValue, STORAGE_KEYS } from "@/lib/storage-keys";
import { DesktopClipboard } from "./remote-desktop-clipboard";
import { RemoteDesktopStream } from "./remote-desktop-stream";
import { samePreviewScope, type PreviewScope } from "./preview-scope";
import type { RelayClient } from "./relay-client";

type Grant = Extract<RemoteDesktopResult, { kind: "authorized" }>;
type Lease = Grant & {
  inputs: OrderedInputRoute<RemoteDesktopDirectInput, RemoteDesktopInputAck>;
  seq: number;
  signal: AbortController;
  heldDisplay?: number;
  holdUntil?: number;
  pausing?: Promise<RemoteDesktopResult>;
};
type Connection = Pick<RelayClient, "requestDesktop" | "fileDirect" | "onMessage">;
const store = useRemoteDesktopStore.getState;
const errors: Partial<Record<RemoteDesktopErrorCode, string>> = {
  auth_failed: "用户名或密码不正确，请确认该账户已开启屏幕共享权限",
  busy: "这台开发机已有远程桌面连接，请先断开原连接",
  rate_limited: "操作过于频繁，请稍后再试",
  locked: "开发机已锁屏或切换用户，请重新登录",
  forbidden: "桌面控制权已变更",
  expired: "登录已过期，请重新验证",
  encoder_unavailable: "无法启动 H.264 编解码器",
  frame_too_large: "桌面画面过大，请尝试流畅画质",
  text_unsupported: "开发机不支持发送这段文本",
  transport: "远程桌面通道不可用，请检查 Relay 部署和网络",
  timeout: "等待开发机响应超时",
  protocol: "请求格式或内容不受支持",
  disconnected: "屏幕共享连接已中断，请重新验证",
  input_failed: "远程输入未成功",
};
const errorText = (code: RemoteDesktopErrorCode) => errors[code] ?? "远程桌面连接已断开";
const setupReason = (code: RemoteDesktopErrorCode): DesktopSetupReason | null => {
  switch (code) {
    case "unsupported":
    case "insecure":
    case "platform_unsupported":
    case "missing_tools":
    case "setup_required":
    case "unsupported_server":
    case "compile_failed":
      return code;
    default:
      return null;
  }
};

// Owned by the current Relay binding. Route visibility owns the display and
// input channels, while only a resumable, unexpired lease may outlive the page.
export class RemoteDesktopClient {
  private generation = 0;
  private visible = false;
  private authenticating = false;
  private subscribed?: () => void;
  private lease?: Lease;
  private heartbeat?: ReturnType<typeof setInterval>;
  private expiry?: ReturnType<typeof setTimeout>;
  private canvas?: HTMLCanvasElement;
  private stream?: RemoteDesktopStream;
  private lastAccessRequest = -Infinity;
  private startingSync?: number;
  private preferenceWriteFailed = false;
  private lastInputError = -Infinity;
  private qualityRequest = 0;
  private clipboard?: DesktopClipboard;
  private syncId = 0;
  private ime = "";
  private commitTimer?: ReturnType<typeof setTimeout>;
  private rttMs = 0;
  constructor(
    readonly scope: PreviewScope,
    private readonly relay: Connection,
    private readonly warn: (message: string) => void,
    private readonly info: (message: string) => void,
  ) {}
  private get session() {
    return store().byProxyId[this.scope.proxyId];
  }
  private update(patch: Partial<RemoteDesktopSession>) {
    store().update(this.scope.proxyId, patch);
  }
  private request(action: RemoteDesktopAction, signal?: AbortSignal) {
    return this.relay.requestDesktop(this.scope, action, signal);
  }
  private listen() {
    this.subscribed ??= this.relay.onMessage((msg) => {
      if (
        msg.type !== "remote_desktop_event" ||
        !this.lease ||
        this.lease.leaseId !== msg.leaseId ||
        !samePreviewScope(this.scope, msg.scope)
      )
        return;
      this.event(this.lease, msg.event);
    });
  }
  private event(v: Lease, e: RemoteDesktopEvent) {
    if (e.kind === "closed") {
      this.reset(e.code);
      return;
    }
    if (e.kind === "size") {
      // Source pixels define the 1:1 viewport. Only paint updates the decoded dimensions.
      this.update({ sourceResolution: { width: e.sourceWidth, height: e.sourceHeight } });
      return;
    }
    if (e.kind === "unicode_input") {
      if (
        v.display?.displayGeneration === e.displayGeneration &&
        !v.display.locked &&
        !v.holdUntil
      ) {
        v.display.unicodeInput = e.unicodeInput;
        if (e.unicodeInput !== "ready") this.cancelCommit();
        if (e.unicodeInput !== "permission_required") this.dismissUnicodeNotice();
      }
      return;
    }
    if (e.kind === "clipboard_text") {
      if (
        this.visible &&
        v.controller &&
        this.session?.status === "streaming" &&
        e.grantEpoch === v.grantEpoch &&
        v.display?.displayGeneration === e.displayGeneration &&
        !v.display.locked &&
        this.clipboard?.id === e.syncId
      )
        this.clipboard.receive(e.text);
      return;
    }
    if (e.kind === "display") {
      if (!v.display || e.displayGeneration <= v.display.displayGeneration) return;
      this.clearPrivateInput();
      v.inputs.cancel();
      v.display = {
        displayGeneration: e.displayGeneration,
        locked: e.locked,
        unicodeInput: e.unicodeInput,
      };
      this.stopStream();
      this.update({ locked: e.locked });
      if (this.visible && !v.holdUntil) {
        this.update({ status: "reconnecting", reconnectAttempt: 0 });
        this.startStream();
      }
      return;
    }
    if (e.kind === "control" && (!e.controller || (this.visible && !v.holdUntil))) this.grant(v, e);
    if (e.kind === "clipboard") v.utf8 = e.utf8;
  }
  private grant(v: Lease, e: Pick<Grant, "controller" | "grantEpoch">) {
    if (e.grantEpoch < v.grantEpoch) return;
    const gained = e.controller && (!v.controller || e.grantEpoch !== v.grantEpoch);
    if (!e.controller || e.grantEpoch !== v.grantEpoch) this.clearPrivateInput();
    if (!e.controller) v.inputs.revoke(v.grantEpoch);
    else v.inputs.authorize(e.grantEpoch);
    v.controller = e.controller;
    v.grantEpoch = e.grantEpoch;
    this.update({ controlMode: v.controller ? "controlling" : "view_only" });
    if (gained) this.restoreSync();
  }
  private reset(code?: RemoteDesktopErrorCode, disconnect = false, keepLogin = false) {
    ++this.generation;
    clearInterval(this.heartbeat);
    clearTimeout(this.expiry);
    const v = this.lease;
    this.clearPrivateInput();
    this.lease = undefined;
    if (this.authenticating) {
      this.authenticating = false;
      void this.request({ kind: "cancel_auth" });
    }
    // Cancel input before closing its RTC channel. A channel close alone is
    // recoverable and may otherwise replay an outstanding pointer over WS.
    v?.inputs.close();
    v?.signal.abort();
    this.stopStream();
    if (disconnect && v) void this.request({ kind: "disconnect", leaseId: v.leaseId });
    this.subscribed?.();
    this.subscribed = undefined;
    if (this.visible || keepLogin)
      this.update({
        status: "auth",
        authError: code ? errorText(code) : null,
        sourceResolution: null,
        controlMode: "view_only",
        locked: false,
        supportsClipboardSync: false,
        errorMessage: null,
      });
    else store().disconnect(this.scope.proxyId);
  }
  disconnect() {
    this.visible = false;
    this.reset(undefined, true);
  }
  enter() {
    if (this.visible) return;
    this.visible = true;
    store().open(this.scope.proxyId);
    this.listen();
    const v = this.lease;
    if (v) {
      const generation = ++this.generation;
      this.update({ status: "connecting" });
      void this.resume(v, generation);
    } else {
      this.update({ status: "connecting" });
      void this.probe();
    }
  }
  private async resume(v: Lease, generation: number) {
    const result = await v.pausing;
    if (generation !== this.generation || this.lease !== v) return;
    if ((result && result.kind !== "ok") || Date.now() >= (v.holdUntil ?? 0))
      return this.reset("expired", true);
    clearTimeout(this.expiry);
    v.pausing = undefined;
    const response = await this.request({ kind: "resume", leaseId: v.leaseId });
    if (generation !== this.generation || this.lease !== v) return;
    if (
      response.kind !== "authorized" ||
      response.leaseId !== v.leaseId ||
      !!v.display !== !!response.display ||
      (response.display && response.display.displayGeneration <= (v.heldDisplay ?? 0)) ||
      Date.now() >= (v.holdUntil ?? 0)
    )
      return this.reset("expired", true);
    if (
      response.display &&
      (!v.display || response.display.displayGeneration >= v.display.displayGeneration)
    )
      v.display = response.display;
    v.utf8 = response.utf8;
    v.holdUntil = undefined;
    v.heldDisplay = undefined;
    this.grant(v, response);
    this.live(v);
  }
  suspend() {
    // Switching to a password manager must not unmount an unsubmitted form.
    if (this.lease || this.authenticating) this.leave();
  }
  leave() {
    if (!this.visible) return;
    this.visible = false;
    this.clearPrivateInput();
    const v = this.lease;
    // An unverified lock-state implementation may retain the sidebar shortcut,
    // never the authenticated helper, input grant or last displayed frame.
    if (!v?.resumable) return this.reset(undefined, true, !!v);
    ++this.generation;
    clearInterval(this.heartbeat);
    this.grant(v, { controller: false, grantEpoch: v.grantEpoch });
    this.stopStream();
    this.update({ status: "paused" });
    if (v.pausing) return;
    v.heldDisplay = v.display?.displayGeneration;
    v.holdUntil = Date.now() + 15 * 60_000;
    this.expiry = setTimeout(() => {
      if (this.lease === v) this.reset("expired", true);
    }, 15 * 60_000);
    v.pausing = this.request({ kind: "pause", leaseId: v.leaseId });
    void v.pausing.then((result) => {
      if (this.lease === v && result.kind !== "ok") this.reset("expired", true);
    });
  }
  async probe() {
    if (!this.visible || this.lease) return false;
    const generation = ++this.generation;
    const response = await this.request({ kind: "probe" });
    if (this.generation !== generation) return false;
    const reason =
      response.kind === "probe"
        ? response.state === "ready"
          ? null
          : response.state
        : response.kind === "error"
          ? (setupReason(response.code) ?? "transport")
          : "transport";
    this.update({
      status: reason ? "setup_required" : "auth",
      setupReason: reason,
      username: response.kind === "probe" ? response.username : (this.session?.username ?? ""),
      authError: null,
      errorMessage: null,
    });
    return !reason;
  }
  login(username: string, password: string) {
    if (!this.visible || this.lease || this.session?.status !== "auth") return;
    // A manual return from the guide cannot bypass a failed capability probe.
    if (this.session.setupReason) {
      void this.probe();
      return;
    }
    const generation = ++this.generation;
    this.listen();
    const action = { kind: "auth" as const, username, password, quality: this.session.quality };
    this.update({ status: "connecting", username, authError: null });
    this.authenticating = true;
    const pending = this.request(action);
    action.password = "";
    void pending.then((result) => {
      if (generation !== this.generation) {
        if (result.kind === "authorized")
          void this.request({ kind: "disconnect", leaseId: result.leaseId });
        return;
      }
      this.authenticating = false;
      if (result.kind !== "authorized") {
        const code = result.kind === "error" ? result.code : "protocol";
        const reason = setupReason(code);
        this.update({
          status: reason ? "setup_required" : "auth",
          setupReason: reason,
          authError: errorText(code),
        });
        return;
      }
      const v: Lease = {
        ...result,
        seq: 0,
        signal: new AbortController(),
        inputs: new OrderedInputRoute(this.scope, result.leaseId, RemoteDesktopInputAckSchema),
      };
      this.lease = v;
      this.grant(v, result);
      this.live(v);
    });
  }
  private live(v: Lease) {
    this.update({
      status: "reconnecting",
      reconnectAttempt: 0,
      errorMessage: null,
      supportsClipboardSync: !!v.display,
      locked: v.display?.locked ?? false,
    });
    const generation = this.generation;
    const ping = () => {
      const start = performance.now();
      void this.request({ kind: "ping", leaseId: v.leaseId }, v.signal.signal).then((result) => {
        if (this.lease !== v || generation !== this.generation) return;
        this.rttMs = Math.min(10000, Math.ceil(performance.now() - start));
        if (result.kind !== "ok")
          return this.reset(result.kind === "error" ? result.code : "disconnected", true);
      });
    };
    this.heartbeat = setInterval(ping, 12_000);
    ping();
    this.startStream();
  }
  attach(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    this.startStream();
    return () => {
      if (this.canvas !== canvas) return;
      if (this.lease?.display && this.stream && this.session?.status === "streaming") {
        this.disableSync();
        this.clearPrivateInput();
        this.release();
        this.update({ status: "reconnecting", reconnectAttempt: 0 });
      } else this.release();
      this.stopStream();
      this.canvas = undefined;
    };
  }
  private stopStream() {
    this.stream?.close();
    this.stream = undefined;
  }
  private startStream() {
    const v = this.lease,
      canvas = this.canvas;
    if (
      !this.visible ||
      !v ||
      v.holdUntil ||
      !canvas ||
      this.stream ||
      this.session?.status === "error"
    )
      return;
    const stream: RemoteDesktopStream = new RemoteDesktopStream({
      route: this.relay.fileDirect,
      displayGeneration: v.display?.displayGeneration,
      rtt: () => this.rttMs,
      leaseId: v.leaseId,
      canvas,
      request: (action, signal) => this.request(action, signal),
      input: (channel) => v.inputs.attach(channel),
      paint: (transport, width, height) => {
        const session = this.session;
        if (
          session &&
          this.stream === stream &&
          (session.status !== "streaming" ||
            session.transport !== transport ||
            session.resolution.width !== width ||
            session.resolution.height !== height)
        ) {
          this.update({
            status: "streaming",
            transport,
            resolution: { width, height },
            reconnectAttempt: 0,
          });
          // paint() follows the display ACK. A same-display transport upgrade
          // must not issue another opt-in or reset the clipboard baseline.
          if (session.status !== "streaming") this.restoreSync();
        }
      },
      reconnecting: () => {
        if (this.stream !== stream) return;
        this.disableSync();
        this.clearPrivateInput();
        this.release();
        this.update({
          status: "reconnecting",
          reconnectAttempt: (this.session?.reconnectAttempt ?? 0) + 1,
        });
      },
      failed: (code) => {
        if (this.stream !== stream) return;
        this.disableSync();
        this.clearPrivateInput();
        this.release();
        this.stopStream();
        this.update({ status: "error", errorMessage: errorText(code) });
      },
    });
    this.stream = stream;
    stream.start();
  }
  retry() {
    if (!this.visible || !this.lease) return;
    this.disableSync();
    this.clearPrivateInput();
    this.release();
    this.stopStream();
    this.update({ status: "reconnecting", reconnectAttempt: 1 });
    this.startStream();
  }
  async claim() {
    const v = this.lease;
    if (!this.visible || !v) return false;
    const generation = this.generation,
      display = v.display;
    const result = await this.request({ kind: "claim", leaseId: v.leaseId });
    if (
      this.lease !== v ||
      !this.visible ||
      this.generation !== generation ||
      v.display !== display
    )
      return false;
    if (result.kind !== "authorized" || result.leaseId !== v.leaseId) {
      this.warn(errorText(result.kind === "error" ? result.code : "forbidden"));
      return false;
    }
    if (v.display && result.display?.displayGeneration === v.display.displayGeneration)
      v.display.unicodeInput = result.display.unicodeInput;
    this.grant(v, result);
    return v.controller;
  }
  async quality(quality: RemoteDesktopQuality) {
    const v = this.lease;
    if (!this.visible || !v) return;
    const revision = ++this.qualityRequest;
    const result = await this.request({ kind: "quality", leaseId: v.leaseId, quality });
    if (this.lease !== v || revision !== this.qualityRequest) return;
    if (result.kind === "ok") this.update({ quality });
    else if (result.kind === "error") this.warn(errorText(result.code));
  }
  release() {
    if (this.lease?.controller && this.visible) void this.send({ kind: "release" });
  }
  async send(input: RemoteDesktopInput): Promise<boolean> {
    const v = this.lease;
    if (!this.visible || !v?.controller || this.session?.status !== "streaming") return false;
    const releases =
      input.kind === "release" ||
      (input.kind === "key" && !input.down) ||
      (input.kind === "pointer" && !input.buttons && !input.wheel);
    if (
      input.kind === "text" &&
      input.clipboard &&
      (!this.acceptsLocalPaste || this.clipboard?.id !== input.syncId)
    )
      return false;
    if (input.kind !== "text" && this.ime) {
      if (input.kind === "release") this.cancelCommit();
      else this.flushCommit();
    }
    const { grantEpoch, leaseId } = v;
    const event = {
      grantEpoch,
      inputSeq: ++v.seq,
      input,
      ...(v.display ? { displayGeneration: v.display.displayGeneration } : {}),
    };
    const signal = v.signal.signal;
    const ack = await v.inputs
      .send(event, signal, async () => {
        const result = await this.request({ kind: "input", leaseId, ...event }, signal);
        return {
          scope: this.scope,
          leaseId,
          inputSeq: event.inputSeq,
          grantEpoch,
          success: result.kind === "ok",
          code: result.kind === "error" ? result.code : undefined,
        };
      })
      .catch(() => null);
    if (
      this.lease !== v ||
      !v.controller ||
      v.grantEpoch !== grantEpoch ||
      !this.visible ||
      v.display?.displayGeneration !== event.displayGeneration
    )
      return false;
    if (ack?.success) return true;
    if (ack?.code === "permission_required" && v.display && !v.display.locked) {
      v.display.unicodeInput = "permission_required";
      this.showUnicodeNotice();
      return false;
    }
    // A dropped button-up must never strand a held key. Release has no text
    // and always uses a newer sequence, so a delayed press cannot undo it.
    if (releases) this.emergencyRelease(v);
    if (performance.now() - this.lastInputError > 3000) {
      this.lastInputError = performance.now();
      this.warn(errorText(ack?.code ?? "input_failed"));
    }
    return false;
  }
  private releasing = false;
  private emergencyRelease(v: Lease) {
    if (this.releasing) return;
    this.releasing = true;
    void this.request({
      kind: "input",
      leaseId: v.leaseId,
      inputSeq: ++v.seq,
      displayGeneration: v.display?.displayGeneration,
      grantEpoch: v.grantEpoch,
      input: { kind: "release" },
    }).finally(() => {
      this.releasing = false;
    });
  }
  private get controllable() {
    const v = this.lease;
    return (
      this.visible &&
      !!v?.controller &&
      !!v.display &&
      !v.holdUntil &&
      !v.display.locked &&
      this.session?.status === "streaming" &&
      this.session.controlMode === "controlling"
    );
  }
  get acceptsLocalPaste() {
    return this.controllable && !!this.clipboard;
  }
  private clearClipboard() {
    this.startingSync = undefined;
    this.clipboard?.dispose();
    this.clipboard = undefined;
    this.update({ clipboardSync: false, clipboardPending: false, clipboardStarting: false });
  }
  private clearPrivateInput() {
    this.dismissUnicodeNotice();
    this.cancelCommit();
    this.clearClipboard();
  }
  private disableSync() {
    if (this.clipboard || this.startingSync) void this.changeSync(false);
  }
  private restoreSync() {
    if (
      !this.controllable ||
      !this.session?.supportsClipboardSync ||
      this.clipboard ||
      this.startingSync
    )
      return;
    // The user may have turned sync off in another tab while this one was
    // paused. A failed local write must not re-enable an old opt-in either.
    if (
      !this.preferenceWriteFailed &&
      readStorageValue("local", STORAGE_KEYS.desktopClipboardSync(this.scope.proxyId)) === "1"
    )
      void this.changeSync(true, true);
  }
  // Only an explicit switch may change this browser's preference. A live
  // permission is always scoped to the acknowledged grant and display.
  setClipboardSync(enabled: boolean) {
    if (!this.controllable || this.startingSync || enabled === !!this.clipboard) return;
    const key = STORAGE_KEYS.desktopClipboardSync(this.scope.proxyId);
    const value = enabled ? "1" : "0";
    writeStorageValue("local", key, value);
    this.preferenceWriteFailed = readStorageValue("local", key) !== value;
    return this.changeSync(enabled);
  }
  private async changeSync(enabled: boolean, restoring = false) {
    const v = this.lease;
    if (!v?.display || !this.controllable) return;
    this.clearClipboard();
    const syncId = ++this.syncId;
    const grantEpoch = v.grantEpoch;
    const displayGeneration = v.display.displayGeneration;
    if (enabled) {
      this.startingSync = syncId;
      this.update({ clipboardStarting: true });
    }
    const command = {
      kind: "clipboard_sync" as const,
      leaseId: v.leaseId,
      displayGeneration,
      grantEpoch,
      syncId,
      enabled,
    };
    const result = await this.request(command, v.signal.signal);
    if (
      !this.visible ||
      v.holdUntil ||
      this.syncId !== syncId ||
      this.lease !== v ||
      v.grantEpoch !== grantEpoch ||
      displayGeneration !== v.display.displayGeneration ||
      (enabled && this.startingSync !== syncId)
    )
      return;
    if (result.kind === "ok") {
      if (enabled && this.controllable) {
        this.startingSync = undefined;
        this.clipboard = new DesktopClipboard(syncId, (pending) =>
          this.update({ clipboardPending: pending }),
        );
        this.update({ clipboardSync: true, clipboardStarting: false });
      }
      return;
    }
    this.clearClipboard();
    if (restoring) {
      // On a lost enable response, seal the uncertain opt-in without
      // interrupting video. Never accept data until a fresh grant succeeds.
      if (result.kind === "error" && ["timeout", "transport", "disconnected"].includes(result.code))
        void this.request({ ...command, enabled: false, syncId: ++this.syncId }, v.signal.signal);
      this.info("剪贴板同步未恢复");
      return;
    }
    if (
      !enabled &&
      result.kind === "error" &&
      ["forbidden", "expired", "locked"].includes(result.code)
    )
      return;
    if (
      !enabled ||
      (result.kind === "error" && ["timeout", "transport", "disconnected"].includes(result.code))
    )
      this.reset("transport", true);
    else this.warn("剪贴板同步未开启");
  }
  copyPendingClipboard() {
    return this.clipboard?.copy();
  }
  dismissClipboard() {
    this.clipboard?.dismiss();
  }
  paste(text: string) {
    const sync = this.clipboard;
    if (!sync || !this.acceptsLocalPaste || !text) return;
    this.flushCommit();
    if (!validDesktopText(text)) {
      this.warn("文本过长或含无效字符");
      return;
    }
    if (sync.pasteRemote(text)) {
      void this.send({ kind: "shortcut", keys: [0xffe7, 118] });
    } else void this.send({ kind: "text", text, clipboard: true, syncId: sync.id });
  }
  private showUnicodeNotice() {
    if (this.controllable && !this.session?.unicodeNotice) this.update({ unicodeNotice: true });
  }
  dismissUnicodeNotice() {
    if (this.session?.unicodeNotice) this.update({ unicodeNotice: false });
  }
  async requestUnicodeAccess() {
    const v = this.lease;
    if (
      !this.controllable ||
      !v?.display ||
      v.display.unicodeInput !== "permission_required" ||
      !this.session?.unicodeNotice ||
      performance.now() - this.lastAccessRequest < 3000
    )
      return;
    this.lastAccessRequest = performance.now();
    const display = v.display,
      grantEpoch = v.grantEpoch;
    const result = await this.request(
      {
        kind: "request_unicode_access",
        leaseId: v.leaseId,
        displayGeneration: display.displayGeneration,
        grantEpoch,
      },
      v.signal.signal,
    );
    if (
      this.lease === v &&
      v.display === display &&
      v.grantEpoch === grantEpoch &&
      this.controllable &&
      result.kind === "error" &&
      result.code !== "rate_limited"
    )
      this.warn("请在 Mac 的系统设置中开启辅助功能");
  }
  // Coalesce adjacent Unicode edits only. A paste or following key flushes
  // them in sequence. An untrusted, locked or revoked display retains no text.
  commitText(text: string) {
    const v = this.lease;
    if (!text || !this.visible || !v?.controller || this.session?.status !== "streaming") return;
    if (!validDesktopTyping(text)) {
      this.warn("输入过长或含无效字符");
      return;
    }
    if (!v.display || !needsUnicodeInput(text)) {
      this.flushCommit();
      if (!v.display && desktopTextMode(text, false) !== "keys") {
        this.warn("请升级开发机以支持直接输入中文");
        return;
      }
      void this.send({ kind: "text", text, clipboard: false });
      return;
    }
    if (!this.controllable) return;
    if (v.display.unicodeInput === "permission_required") return this.showUnicodeNotice();
    if (v.display.unicodeInput !== "ready") {
      this.warn("开发机暂不支持直接输入中文");
      return;
    }
    if (this.ime.length + text.length > 512) this.flushCommit();
    this.ime += text;
    this.commitTimer ??= setTimeout(() => this.flushCommit(), 24);
  }
  private cancelCommit() {
    clearTimeout(this.commitTimer);
    this.commitTimer = undefined;
    this.ime = "";
  }
  private flushCommit() {
    const text = this.ime;
    this.cancelCommit();
    if (text && this.controllable && this.lease?.display?.unicodeInput === "ready")
      void this.send({ kind: "text", text, clipboard: false });
  }
}
