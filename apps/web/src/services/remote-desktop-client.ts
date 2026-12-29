import {
  needsUnicodeInput,
  validDesktopTyping,
  validDesktopText,
  RemoteDesktopInputAckSchema,
  type RemoteDesktopAction,
  type DesktopCipher,
  type RemoteDesktopAuthMethod,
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
import {
  DesktopInputQueue,
  desktopModifiers,
  type DesktopInputIntent,
} from "./remote-desktop-input";
import { DesktopClipboard } from "./remote-desktop-clipboard";
import { RemoteDesktopStream } from "./remote-desktop-stream";
import { samePreviewScope, type PreviewScope } from "./preview-scope";
import type { RelayClient } from "./relay-client";

type Grant = Extract<RemoteDesktopResult, { kind: "authorized" }>;
type Lease = Grant & {
  cipher: DesktopCipher;
  inputs: OrderedInputRoute<RemoteDesktopDirectInput, RemoteDesktopInputAck>;
  queue?: DesktopInputQueue;
  seq: number;
  signal: AbortController;
  revision: number;
  warmUntil?: number;
  heldDisplay?: number;
  requestedDisplay?: { id: string; from: number };
  holdUntil?: number;
  pausing?: Promise<RemoteDesktopResult>;
};
type Connection = Pick<
  RelayClient,
  "requestDesktop" | "fileDirect" | "onMessage" | "desktopCipher"
>;
const store = useRemoteDesktopStore.getState;
const errors: Partial<Record<RemoteDesktopErrorCode, string>> = {
  desktop_login_required: "开发机尚未登录桌面，请先在 Mac 上登录账户",
  auth_failed: "用户名或密码不正确，请确认该账户已开启屏幕共享权限",
  busy: "这台开发机已有远程桌面连接，请先断开原连接",
  rate_limited: "操作过于频繁，请稍后再试",
  locked: "开发机已锁屏或切换用户，请重新登录",
  forbidden: "当前无法执行此操作",
  expired: "登录已过期，请重新验证",
  encoder_unavailable: "无法启动 H.264 编解码器",
  frame_too_large: "桌面画面过大，请尝试流畅画质",
  text_unsupported: "开发机不支持发送这段文本",
  transport: "远程桌面通道不可用，请检查 Relay 部署和网络",
  timeout: "等待开发机响应超时",
  protocol: "请求格式或内容不受支持",
  disconnected: "屏幕共享连接已中断，请重新验证",
  input_failed: "未能确认输入，请检查远程画面",
};
const errorText = (code: RemoteDesktopErrorCode) => errors[code] ?? "远程桌面连接已断开";
const setupReason = (code: RemoteDesktopErrorCode): DesktopSetupReason | null => {
  switch (code) {
    case "unsupported":
    case "insecure":
    case "desktop_login_required":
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

// Owned by the current Relay binding. Routes borrow the surface, never
// its decoding pipeline or a grant left behind by a previous foreground.
export class RemoteDesktopClient {
  private generation = 0;
  private visible = false;
  private authenticating = false;
  private subscribed?: () => void;
  private lease?: Lease;
  private heartbeat?: ReturnType<typeof setInterval>;
  private expiry?: ReturnType<typeof setTimeout>;
  private canvas?: HTMLCanvasElement;
  private mediaHost?: HTMLElement;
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
  get entered() {
    return this.visible;
  }
  get windows() {
    return (this.lease?.platform ?? this.session?.platform) === "win32";
  }
  private loginError(code: RemoteDesktopErrorCode, method?: RemoteDesktopAuthMethod) {
    if (this.windows) {
      if (code === "auth_failed")
        return method === "access_password"
          ? "访问口令不正确"
          : "无法验证 Windows 账户，请检查用户名和密码";
      if (code === "desktop_login_required" || code === "locked")
        return "开发机当前已锁屏；运行 dev-anywhere windows-desktop enable 启用系统服务后即可远程控制锁屏与 UAC";
    }
    return errorText(code);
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
    if (e.kind === "held") {
      if (v.revision === e.revision && v.holdUntil) {
        v.warmUntil = undefined;
        this.stopStream();
      }
      return;
    }
    if (e.kind === "displays") {
      if (v.display.displayGeneration !== e.displayGeneration) return;
      v.display.displays = e.displays;
      v.display.activeDisplayId = e.activeDisplayId;
      const selected = v.requestedDisplay;
      const switchingDisplay =
        selected?.id === e.activeDisplayId &&
        selected.from < e.displayGeneration &&
        this.session?.status === "reconnecting" &&
        !v.display.locked;
      const panel = e.displays.find((d) => d.id === e.activeDisplayId);
      this.update({
        switchingDisplay,
        displays: e.displays,
        activeDisplayId: e.activeDisplayId,
        sourceResolution: panel ? { width: panel.width, height: panel.height } : null,
      });
      return;
    }
    if (e.kind === "size") {
      if (
        v.display.displayGeneration !== e.displayGeneration ||
        v.display.activeDisplayId !== e.activeDisplayId
      )
        return;
      // Source pixels define the 1:1 viewport. Only paint updates the decoded dimensions.
      this.update({ sourceResolution: { width: e.sourceWidth, height: e.sourceHeight } });
      return;
    }
    if (e.kind === "unicode_input") {
      if (
        v.display.displayGeneration === e.displayGeneration &&
        !v.display.locked &&
        !v.holdUntil
      ) {
        v.display.unicodeInput = e.unicodeInput;
        if (e.unicodeInput !== "ready") this.cancelCommit();
        if (e.unicodeInput === "ready" && this.session?.unicodeRequested && this.controllable)
          this.info("已开启中文输入权限");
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
        v.display.displayGeneration === e.displayGeneration &&
        !v.display.locked &&
        this.clipboard?.id === e.syncId
      )
        this.clipboard.receive(e.text);
      return;
    }
    if (e.kind === "display") {
      if (e.displayGeneration <= v.display.displayGeneration) return;
      if (e.locked || (v.requestedDisplay && e.displayGeneration > v.requestedDisplay.from + 1))
        v.requestedDisplay = undefined;
      this.clearPrivateInput();
      v.inputs.cancel();
      v.display = {
        ...v.display,
        displayGeneration: e.displayGeneration,
        locked: e.locked,
        unicodeInput: e.unicodeInput,
      };
      this.stopStream();
      this.update({ locked: e.locked, transport: null });
      if (this.visible && !v.holdUntil) {
        this.update({ status: "reconnecting", switchingDisplay: false });
        this.startStream();
      }
      return;
    }
    if (e.kind === "control" && (!e.controller || (this.visible && !v.holdUntil))) {
      const lost = v.controller && !e.controller && e.grantEpoch >= v.grantEpoch;
      this.grant(v, e);
      if (lost && this.visible && !v.holdUntil) this.info("桌面控制权已变更");
    }
    if (e.kind === "clipboard") v.utf8 = e.utf8;
  }
  private grant(v: Lease, e: Pick<Grant, "controller" | "grantEpoch">) {
    if (e.grantEpoch < v.grantEpoch) return;
    const gained = e.controller && (!v.controller || e.grantEpoch !== v.grantEpoch);
    if (!e.controller || e.grantEpoch !== v.grantEpoch) this.clearPrivateInput();
    if (!e.controller) v.requestedDisplay = undefined;
    if (!e.controller) v.inputs.revoke(v.grantEpoch);
    else v.inputs.authorize(e.grantEpoch);
    v.controller = e.controller;
    v.grantEpoch = e.grantEpoch;
    this.update({ controlMode: v.controller ? "controlling" : "view_only" });
    if (gained) this.restoreSync();
  }
  private reset(code?: RemoteDesktopErrorCode, disconnect = false) {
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
    if (this.canvas) {
      this.canvas.width = this.canvas.height = 1;
      this.canvas.remove();
      this.canvas = undefined;
    }
    store().returnToAuth(this.scope.proxyId, code ? this.loginError(code) : undefined);
  }
  dispose() {
    this.visible = false;
    this.reset(undefined, true);
  }
  disconnect() {
    this.dispose();
    store().disconnect(this.scope.proxyId);
  }
  enter() {
    if (this.visible) return;
    this.visible = true;
    store().open(this.scope.proxyId);
    this.listen();
    const v = this.lease;
    if (v) {
      const generation = ++this.generation;
      this.update({ status: "reconnecting", switchingDisplay: false });
      void this.resume(v, generation);
    } else {
      this.update({ status: "probing", platform: null, authMethods: [], setupReason: null });
      void this.probe(true);
    }
  }
  private async resume(v: Lease, generation: number) {
    const result = await v.pausing;
    if (generation !== this.generation || this.lease !== v) return;
    if ((result && result.kind !== "ok") || Date.now() >= (v.holdUntil ?? 0))
      return this.reset("expired", true);
    clearTimeout(this.expiry);
    v.pausing = undefined;
    const parked = this.stream;
    const proof = v.warmUntil && Date.now() < v.warmUntil ? parked?.continuity() : undefined;
    const continuity = proof && {
      ...proof,
      displayGeneration: v.display.displayGeneration,
      locked: v.display.locked,
    };
    const response = await this.request({
      kind: "foreground",
      leaseId: v.leaseId,
      revision: ++v.revision,
      continuity,
    });
    if (generation !== this.generation || this.lease !== v) return;
    const hot =
      !!continuity &&
      response.kind === "authorized" &&
      response.display.displayGeneration === continuity.displayGeneration &&
      response.display.locked === continuity.locked &&
      v.display.displayGeneration === continuity.displayGeneration;
    if (
      response.kind !== "authorized" ||
      response.platform !== v.platform ||
      response.preciseScroll !== v.preciseScroll ||
      response.leaseId !== v.leaseId ||
      (!hot && response.display.displayGeneration <= (v.heldDisplay ?? 0)) ||
      Date.now() >= (v.holdUntil ?? 0)
    )
      return this.reset("expired", true);
    if (response.display.displayGeneration >= v.display.displayGeneration)
      v.display = response.display;
    v.utf8 = response.utf8;
    v.holdUntil = undefined;
    v.warmUntil = v.heldDisplay = undefined;
    const current = parked?.continuity();
    const retained =
      hot &&
      parked === this.stream &&
      !!current &&
      current.first === continuity.first &&
      current.source === continuity.source &&
      current.sequence >= continuity.sequence;
    if (!retained) this.stopStream();
    this.grant(v, response);
    this.live(v, retained);
  }
  suspend() {
    // Switching to a password manager must not unmount an unsubmitted form.
    if (this.lease || this.authenticating) this.leave();
  }
  pageHide() {
    this.leave(true);
  }
  freeze() {
    this.suspend();
    this.stopStream();
  }
  leave(immediate = false) {
    const v = this.lease;
    if (!this.visible && !(immediate && v?.warmUntil)) return;
    this.visible = false;
    if (this.canvas) this.canvas.style.visibility = "hidden";
    this.clearPrivateInput();
    if (!v?.resumable) return this.reset(undefined, true);
    ++this.generation;
    clearInterval(this.heartbeat);
    this.grant(v, { controller: false, grantEpoch: v.grantEpoch });
    const warm = !immediate;
    if (!warm) this.stopStream();
    this.update({ status: "paused", switchingDisplay: false });
    if (v.pausing && !immediate) return;
    v.requestedDisplay = undefined;
    v.heldDisplay = v.display.displayGeneration;
    const now = Date.now();
    v.warmUntil = warm ? (v.warmUntil ?? now + 120_000) : undefined;
    v.holdUntil = (v.warmUntil ?? now) + 15 * 60_000;
    clearTimeout(this.expiry);
    this.expiry = setTimeout(() => {
      if (this.lease === v) this.reset("expired", true);
    }, v.holdUntil - now);
    const pending = (v.pausing = this.request({
      kind: "background",
      leaseId: v.leaseId,
      revision: ++v.revision,
      ...(immediate ? { immediate: true as const } : {}),
    }));
    void pending.then((result) => {
      if (this.lease === v && v.pausing === pending && result.kind !== "ok")
        this.reset("expired", true);
    });
  }
  async probe(returning = false) {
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
      ...(response.kind === "probe"
        ? { platform: response.platform, authMethods: response.authMethods }
        : {}),
      username: response.kind === "probe" ? response.username : (this.session?.username ?? ""),
      // A successful capability check doesn't resolve an expired login.
      authError: returning && !reason ? (this.session?.authError ?? null) : null,
      errorMessage: null,
    });
    return !reason;
  }
  login(username: string, password: string, method: RemoteDesktopAuthMethod = "system_password") {
    if (!this.visible || this.lease || this.session?.status !== "auth") return;
    // A manual return from the guide cannot bypass a failed capability probe.
    if (this.session.setupReason || !this.session.authMethods.includes(method)) {
      void this.probe();
      return;
    }
    const generation = ++this.generation;
    this.listen();
    const action = {
      kind: "auth" as const,
      method,
      ...(method === "system_password" ? { username } : {}),
      password,
      quality: this.session?.quality ?? "auto",
    };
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
          authError: this.loginError(code, method),
        });
        return;
      }
      if (result.platform !== this.session?.platform) {
        void this.request({ kind: "disconnect", leaseId: result.leaseId });
        return this.reset("protocol");
      }
      let cipher;
      try {
        cipher = this.relay.desktopCipher(this.scope, result.leaseId);
      } catch {
        void this.request({ kind: "disconnect", leaseId: result.leaseId });
        return this.reset("protocol");
      }
      const v: Lease = {
        ...result,
        cipher,
        seq: 0,
        revision: 0,
        signal: new AbortController(),
        inputs: new OrderedInputRoute(
          this.scope,
          result.leaseId,
          RemoteDesktopInputAckSchema,
          cipher,
        ),
      };
      this.lease = v;
      this.update({ switchingDisplay: false, hasRenderedFrame: false });
      this.grant(v, result);
      this.live(v);
    });
  }
  private live(v: Lease, retained = false) {
    const canvas = this.canvas;
    if (retained && canvas) canvas.style.visibility = "";
    this.update({
      ...(retained && canvas
        ? {
            resolution: { width: canvas.width, height: canvas.height },
            switchingDisplay: false,
            hasRenderedFrame: true,
          }
        : {}),
      status: retained ? "streaming" : "reconnecting",
      errorMessage: null,
      displays: v.display.displays,
      activeDisplayId: v.display.activeDisplayId,
      locked: v.display.locked,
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
    if (retained) this.restoreSync();
    else this.startStream();
  }
  setMediaHost(node: HTMLDivElement | null) {
    this.mediaHost = node ?? undefined;
  }
  attach(frame: HTMLDivElement) {
    const canvas = (this.canvas ??= document.createElement("canvas"));
    canvas.className = "block h-full w-full select-none outline-none";
    canvas.dataset.slot = "remote-desktop-canvas";
    canvas.style.visibility = this.session?.status === "streaming" ? "" : "hidden";
    frame.prepend(canvas);
    this.startStream();
    return canvas;
  }
  detach(frame: HTMLDivElement) {
    const canvas = this.canvas;
    if (!canvas || canvas.parentNode !== frame) return;
    canvas.style.visibility = "hidden";
    delete canvas.dataset.slot;
    this.mediaHost?.appendChild(canvas);
    // A desktop/mobile layout change can unmount the only keyboard without
    // leaving the route. Release pressed keys but retain the decoder.
    this.release();
  }
  private stopStream() {
    const stream = this.stream;
    this.stream = undefined;
    if (this.canvas) this.canvas.style.visibility = "hidden";
    stream?.close();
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
      cipher: v.cipher,
      route: this.relay.fileDirect,
      displayGeneration: v.display.displayGeneration,
      rtt: () => this.rttMs,
      leaseId: v.leaseId,
      canvas,
      mediaHost: this.mediaHost,
      background: () => !this.visible || !!v.holdUntil,
      request: (action, signal) => this.request(action, signal),
      input: (channel) => v.inputs.attach(channel),
      paint: (transport, width, height) => {
        if (!this.visible || v.holdUntil || this.stream !== stream) return;
        // A final paint on the old display can race a select_display request.
        if (v.requestedDisplay && v.display.displayGeneration > v.requestedDisplay.from)
          v.requestedDisplay = undefined;
        canvas.style.visibility = "";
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
            switchingDisplay: false,
            transport,
            resolution: { width, height },
            hasRenderedFrame: true,
          });
          // paint() follows the display ACK. A same-display transport upgrade
          // must not issue another opt-in or reset the clipboard baseline.
          if (session.status !== "streaming") this.restoreSync();
        }
      },
      reconnecting: () => {
        if (this.stream !== stream) return;
        if (!this.visible || v.holdUntil) return this.stopStream();
        this.disableSync();
        this.clearPrivateInput();
        this.release();
        this.update({
          status: "reconnecting",
        });
      },
      failed: (code) => {
        if (this.stream !== stream) return;
        if (!this.visible || v.holdUntil) return this.stopStream();
        this.disableSync();
        this.clearPrivateInput();
        this.release();
        this.stopStream();
        v.requestedDisplay = undefined;
        if (code === "expired" || code === "disconnected") return this.reset(code, true);
        this.update({ status: "error", switchingDisplay: false, errorMessage: errorText(code) });
      },
    });
    this.stream = stream;
    stream.start();
  }
  retry() {
    if (!this.visible || !this.lease || this.lease.holdUntil || this.session?.status !== "error")
      return;
    this.update({ status: "reconnecting", errorMessage: null });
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
    if (result.kind !== "authorized") {
      this.warn(errorText(result.kind === "error" ? result.code : "forbidden"));
      return false;
    }
    // These capabilities are part of the authenticated lease and hidden from Relay.
    if (
      result.platform !== v.platform ||
      result.leaseId !== v.leaseId ||
      result.preciseScroll !== v.preciseScroll
    ) {
      this.reset("protocol", true);
      return false;
    }
    if (result.display.displayGeneration === v.display.displayGeneration)
      v.display.unicodeInput = result.display.unicodeInput;
    this.grant(v, result);
    return v.controller;
  }
  async selectDisplay(displayId: string) {
    const v = this.lease;
    if (
      !this.controllable ||
      !v ||
      v.display.displays.length < 2 ||
      v.display.activeDisplayId === displayId ||
      (displayId !== "all" && !v.display.displays.some((d) => d.id === displayId))
    )
      return;
    const { displayGeneration } = v.display;
    const { grantEpoch } = v;
    const requested = { id: displayId, from: displayGeneration };
    v.requestedDisplay = requested;
    const result = await this.request({
      kind: "select_display",
      leaseId: v.leaseId,
      displayId,
      displayGeneration,
      grantEpoch,
    });
    if (result.kind === "error" && v.requestedDisplay === requested) v.requestedDisplay = undefined;
    // Only the authoritative display edge can change the current viewport.
    if (
      this.lease === v &&
      this.controllable &&
      displayGeneration === v.display.displayGeneration &&
      grantEpoch === v.grantEpoch &&
      result.kind === "error"
    )
      this.warn("未能切换显示器，请重试");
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
  get preciseScroll() {
    return this.lease?.preciseScroll === true;
  }
  async send(input: DesktopInputIntent): Promise<boolean> {
    const v = this.lease;
    if (!this.visible || !v?.controller || this.session?.status !== "streaming") return false;
    if (
      input.kind === "text" &&
      input.clipboard &&
      (!this.acceptsLocalPaste || this.clipboard?.id !== input.syncId)
    )
      return false;
    v.queue ??= new DesktopInputQueue(
      (intent, reliable, canRelay) => this.dispatch(v, intent, reliable, canRelay),
      (code) => this.inputFailure(v, code),
      this.preciseScroll ? "pixel" : "batch",
    );
    if (input.kind !== "text" && this.ime && !v.queue.isMove(input)) {
      if (input.kind === "release") this.cancelCommit();
      else this.flushCommit();
    }
    return v.queue.send(input);
  }
  private async dispatch(
    v: Lease,
    input: RemoteDesktopInput,
    reliable: boolean,
    canRelay?: () => boolean,
  ) {
    const { grantEpoch, leaseId } = v;
    const event = {
      grantEpoch,
      inputSeq: ++v.seq,
      input,
      displayGeneration: v.display.displayGeneration,
    };
    const signal = v.signal.signal;
    const ack = await v.inputs.send(
      event,
      signal,
      async () => {
        const result = await this.request({ kind: "input", leaseId, ...event }, signal);
        return {
          scope: this.scope,
          leaseId,
          inputSeq: event.inputSeq,
          grantEpoch,
          success: result.kind === "ok",
          code: result.kind === "error" ? result.code : undefined,
        };
      },
      reliable,
      canRelay,
    );
    return ack.success ? undefined : (ack.code ?? "input_failed");
  }
  private inputFailure(v: Lease, code: RemoteDesktopErrorCode) {
    if (this.lease !== v || !v.controller || !this.visible || this.session?.status !== "streaming")
      return;
    if (code === "permission_required" && !v.display.locked) {
      v.display.unicodeInput = "permission_required";
      this.showUnicodeNotice();
      return;
    }
    if (code === "busy" || code === "expired" || code === "forbidden") return;
    if (performance.now() - this.lastInputError > 3000) {
      this.lastInputError = performance.now();
      this.warn(
        errorText(
          code === "timeout" || code === "transport" || code === "disconnected"
            ? "input_failed"
            : code,
        ),
      );
    }
  }
  private get controllable() {
    const v = this.lease;
    return (
      this.visible &&
      !!v?.controller &&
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
    if (this.lease?.queue) {
      this.lease.queue.close();
      this.lease.queue = undefined;
    }
    this.dismissUnicodeNotice();
    this.cancelCommit();
    this.clearClipboard();
  }
  private disableSync() {
    if (this.clipboard || this.startingSync) void this.changeSync(false);
  }
  private restoreSync() {
    if (!this.controllable || this.clipboard || this.startingSync) return;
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
    if (!v || !this.controllable) return;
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
      void this.send({
        kind: "shortcut",
        keys: [this.windows ? desktopModifiers.Control : desktopModifiers.Meta, 118],
      });
    } else void this.send({ kind: "text", text, clipboard: true, syncId: sync.id });
  }
  private showUnicodeNotice() {
    if (this.controllable && !this.session?.unicodeNotice) this.update({ unicodeNotice: true });
  }
  dismissUnicodeNotice() {
    if (this.session?.unicodeNotice) this.update({ unicodeNotice: false, unicodeRequested: false });
  }
  async requestUnicodeAccess() {
    const v = this.lease;
    if (
      !this.controllable ||
      !v ||
      v.display.unicodeInput !== "permission_required" ||
      !this.session?.unicodeNotice ||
      performance.now() - this.lastAccessRequest < 3000
    )
      return;
    this.lastAccessRequest = performance.now();
    this.update({ unicodeRequested: true });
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
    if (!needsUnicodeInput(text)) {
      this.flushCommit();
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
    if (text && this.controllable && this.lease?.display.unicodeInput === "ready")
      void this.send({ kind: "text", text, clipboard: false });
  }
}
