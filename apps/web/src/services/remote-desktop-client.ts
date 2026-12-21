import {
  desktopTextMode,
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
import { RemoteDesktopStream } from "./remote-desktop-stream";
import { samePreviewScope, type PreviewScope } from "./preview-scope";
import type { RelayClient } from "./relay-client";

type Grant = Extract<RemoteDesktopResult, { kind: "authorized" }>;
type Lease = Grant & {
  inputs: OrderedInputRoute<RemoteDesktopDirectInput, RemoteDesktopInputAck>;
  seq: number;
  signal: AbortController;
  clipboardConsented: boolean;
};
export type DesktopClipboardPrompt = { answer: (allowed: boolean) => void };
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
  private showPrompt?: (prompt: DesktopClipboardPrompt | null) => void;
  private pendingPrompt?: DesktopClipboardPrompt;
  private lastInputError = -Infinity;
  private qualityRequest = 0;
  constructor(
    readonly scope: PreviewScope,
    private readonly relay: Connection,
    private readonly warn: (message: string) => void,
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
    if (e.kind === "control") this.grant(v, e);
    if (e.kind === "clipboard") v.utf8 = e.utf8;
    // Only actual decoder output may change the canvas geometry.
  }
  private grant(v: Lease, e: Pick<Grant, "controller" | "grantEpoch">) {
    if (e.grantEpoch < v.grantEpoch) return;
    if (!e.controller || e.grantEpoch !== v.grantEpoch) this.pendingPrompt?.answer(false);
    if (!e.controller) v.inputs.revoke(v.grantEpoch);
    else v.inputs.authorize(e.grantEpoch);
    v.controller = e.controller;
    v.grantEpoch = e.grantEpoch;
    this.update({ controlMode: v.controller ? "controlling" : "view_only" });
  }
  private reset(code?: RemoteDesktopErrorCode, disconnect = false, keepLogin = false) {
    ++this.generation;
    clearInterval(this.heartbeat);
    clearTimeout(this.expiry);
    const v = this.lease;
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
        controlMode: "view_only",
        errorMessage: null,
        fps: 0,
        bitrateKbps: 0,
        rttMs: 0,
      });
    else store().disconnect(this.scope.proxyId);
  }
  disconnect() {
    this.visible = false;
    this.reset(undefined, true);
    this.showPrompt = undefined;
  }
  enter(showPrompt: (prompt: DesktopClipboardPrompt | null) => void) {
    if (this.visible) return;
    this.visible = true;
    this.showPrompt = showPrompt;
    store().open(this.scope.proxyId);
    this.listen();
    const v = this.lease;
    if (v) {
      clearTimeout(this.expiry);
      const generation = ++this.generation;
      this.update({ status: "connecting" });
      void this.request({ kind: "resume", leaseId: v.leaseId }).then((response) => {
        if (generation !== this.generation || this.lease !== v) return;
        if (response.kind !== "authorized" || response.leaseId !== v.leaseId)
          return this.reset("expired", true);
        v.utf8 = response.utf8;
        this.grant(v, response);
        this.live(v);
      });
    } else {
      this.update({ status: "connecting" });
      void this.probe();
    }
  }
  suspend() {
    // Switching to a password manager must not unmount an unsubmitted form.
    if (this.lease || this.authenticating) this.leave();
  }
  leave() {
    if (!this.visible) return;
    this.visible = false;
    this.pendingPrompt?.answer(false);
    this.showPrompt = undefined;
    const v = this.lease;
    // An unverified lock-state implementation may retain the sidebar shortcut,
    // never the authenticated helper, input grant or last displayed frame.
    if (!v?.resumable) return this.reset(undefined, true, !!v);
    ++this.generation;
    clearInterval(this.heartbeat);
    this.grant(v, { controller: false, grantEpoch: v.grantEpoch });
    this.stopStream();
    this.update({ status: "paused", fps: 0, bitrateKbps: 0 });
    const generation = this.generation;
    this.expiry = setTimeout(() => {
      if (this.lease === v) this.reset("expired", true);
    }, 15 * 60_000);
    void this.request({ kind: "pause", leaseId: v.leaseId }).then((result) => {
      if (generation === this.generation && result.kind !== "ok") this.reset("expired", true);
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
        clipboardConsented: false,
        signal: new AbortController(),
        inputs: new OrderedInputRoute(this.scope, result.leaseId, RemoteDesktopInputAckSchema),
      };
      this.lease = v;
      this.grant(v, result);
      this.live(v);
    });
  }
  private live(v: Lease) {
    this.update({ status: "reconnecting", reconnectAttempt: 0, errorMessage: null });
    const generation = this.generation;
    const ping = () => {
      const start = performance.now();
      void this.request({ kind: "ping", leaseId: v.leaseId }, v.signal.signal).then((result) => {
        if (this.lease !== v || generation !== this.generation) return;
        if (result.kind !== "ok")
          return this.reset(result.kind === "error" ? result.code : "disconnected", true);
        if (this.session?.transport !== "p2p" || !this.session.rttMs)
          this.update({ rttMs: Math.round(performance.now() - start) });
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
      this.release();
      this.stopStream();
      this.canvas = undefined;
    };
  }
  private stopStream() {
    this.pendingPrompt?.answer(false);
    this.stream?.close();
    this.stream = undefined;
  }
  private startStream() {
    const v = this.lease,
      canvas = this.canvas;
    if (!this.visible || !v || !canvas || this.stream || this.session?.status === "error") return;
    const stream: RemoteDesktopStream = new RemoteDesktopStream({
      route: this.relay.fileDirect,
      leaseId: v.leaseId,
      canvas,
      request: (action, signal) => this.request(action, signal),
      input: (channel) => v.inputs.attach(channel),
      rtt: (ms) => this.update({ rttMs: Math.round(ms) }),
      paint: (transport, width, height) => {
        const session = this.session;
        if (
          session &&
          this.stream === stream &&
          (session.status !== "streaming" ||
            session.transport !== transport ||
            session.resolution.width !== width ||
            session.resolution.height !== height)
        )
          this.update({
            status: "streaming",
            transport,
            resolution: { width, height },
            reconnectAttempt: 0,
          });
      },
      telemetry: (fps, bitrateKbps) => this.update({ fps, bitrateKbps }),
      reconnecting: () => {
        this.pendingPrompt?.answer(false);
        this.release();
        this.update({
          status: "reconnecting",
          reconnectAttempt: (this.session?.reconnectAttempt ?? 0) + 1,
        });
      },
      failed: (code) => {
        if (this.stream !== stream) return;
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
    this.release();
    this.stopStream();
    this.update({ status: "reconnecting", reconnectAttempt: 1 });
    this.startStream();
  }
  async claim() {
    const v = this.lease;
    if (!this.visible || !v) return false;
    const result = await this.request({ kind: "claim", leaseId: v.leaseId });
    if (this.lease !== v || !this.visible) return false;
    if (result.kind !== "authorized" || result.leaseId !== v.leaseId) {
      this.warn(errorText(result.kind === "error" ? result.code : "forbidden"));
      return false;
    }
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
    // A modifier or drag may have started just before the consent dialog.
    const releases =
      input.kind === "release" ||
      (input.kind === "key" && !input.down) ||
      (input.kind === "pointer" && !input.buttons && !input.wheel);
    if (this.pendingPrompt && !releases) return false;
    if (input.kind === "text" && input.clipboard && !v.clipboardConsented) return false;
    const { grantEpoch, leaseId } = v;
    const event = { grantEpoch, inputSeq: ++v.seq, input };
    const signal = v.signal.signal;
    const start = performance.now();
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
    if (this.lease !== v || !v.controller || v.grantEpoch !== grantEpoch || !this.visible)
      return false;
    if (ack?.success) {
      if (
        this.session?.transport === "p2p" &&
        input.kind !== "text" &&
        performance.now() - this.lastRtt > 1000
      ) {
        this.lastRtt = performance.now();
        this.update({ rttMs: Math.round(this.lastRtt - start) });
      }
      return true;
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
  private lastRtt = -Infinity;
  private releasing = false;
  private emergencyRelease(v: Lease) {
    if (this.releasing) return;
    this.releasing = true;
    void this.request({
      kind: "input",
      leaseId: v.leaseId,
      inputSeq: ++v.seq,
      grantEpoch: v.grantEpoch,
      input: { kind: "release" },
    }).finally(() => {
      this.releasing = false;
    });
  }
  async text(text: string, forceClipboard = false) {
    const v = this.lease;
    if (!text || !this.visible || !v?.controller || this.session?.status !== "streaming")
      return false;
    const mode = desktopTextMode(text, v.utf8);
    if (mode === "unsupported") {
      this.warn("开发机未协商 UTF-8 剪贴板，无法发送非 Latin-1 文本");
      return false;
    }
    if (text.length > 16384 || text.includes("\0")) {
      this.warn("文本过长或含无效字符");
      return false;
    }
    const clipboard = forceClipboard || mode === "clipboard";
    if (clipboard && !v.clipboardConsented) {
      const show = this.showPrompt;
      if (!show || this.pendingPrompt) return false;
      const epoch = v.grantEpoch;
      // Only the decision leaves the client. The text is never part of dialog state.
      const allowed = await new Promise<boolean>((resolve) => {
        const prompt: DesktopClipboardPrompt = {
          answer: (ok) => {
            if (this.pendingPrompt !== prompt) return;
            this.pendingPrompt = undefined;
            show(null);
            resolve(ok);
          },
        };
        this.pendingPrompt = prompt;
        show(prompt);
      });
      if (!allowed || this.lease !== v || !v.controller || v.grantEpoch !== epoch || !this.visible)
        return false;
      v.clipboardConsented = true;
    }
    return this.send({ kind: "text", text, clipboard });
  }
}
