import type { Page } from "@playwright/test";
import { expect } from "@playwright/test";
import {
  applyActiveSessionLayoutChange,
  normalizeActiveSessionLayout,
  MESSAGE_ENVELOPE_VERSION,
  RELAY_CONTROL_PROTOCOL_VERSION,
} from "@dev-anywhere/shared";
import type {
  ActiveSessionLayout,
  ActiveSessionLayoutChange,
  SessionExitInfo,
  CommandEntry,
  ProviderId,
  SessionControlsState,
} from "@dev-anywhere/shared";

// 本地 Vite 默认端口 5173；CI 或外部 relay-served 部署可通过 WEB_BASE_URL 覆盖
export const BASE_URL = process.env.WEB_BASE_URL ?? "http://localhost:5173";

export async function selectAgentCli(
  page: Page,
  name: "Claude Code" | "Codex" | "Kimi Code" | "Cursor CLI",
): Promise<void> {
  const trigger = page
    .getByRole("dialog", { name: "新建会话" })
    .getByRole("combobox", { name: "Agent CLI" });
  await trigger.focus();
  await trigger.press("Enter");
  await page.getByRole("option", { name, exact: true }).click();
  await expect(trigger).toHaveText(name);
}

// 清理 DEV Anywhere 写入的 localStorage key 并刷新页面，恢复到首次访问状态.
// emu Chrome over CDP 上 evaluate 期间偶发 "Execution context was destroyed",
// 等 page idle 再 evaluate, evaluate 失败时容忍重试.
export async function resetLocalState(page: Page): Promise<void> {
  await page.waitForLoadState("domcontentloaded", { timeout: 10_000 }).catch(() => {});
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await page.evaluate(() => {
        const keys = Object.keys(localStorage).filter((k) => k.startsWith("dev_anywhere_"));
        keys.forEach((k) => localStorage.removeItem(k));
      });
      break;
    } catch (err) {
      if (attempt === 1) throw err;
      await page.waitForLoadState("domcontentloaded", { timeout: 5_000 }).catch(() => {});
    }
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await page.reload({ waitUntil: "domcontentloaded", timeout: 20_000 });
      return;
    } catch (err) {
      if (attempt === 2) throw err;
      await page.waitForLoadState("domcontentloaded", { timeout: 5_000 }).catch(() => {});
    }
  }
}

export type FakeRelayMessage = Record<string, unknown>;
export type FakeVoiceSocketPayload = string | ArrayBufferLike | Blob | ArrayBufferView;

declare global {
  interface Window {
    __applySessionLayout: (
      saved: ActiveSessionLayout | null,
      ids: string[],
      change: ActiveSessionLayoutChange,
    ) => Promise<{ layout: ActiveSessionLayout; success: boolean }>;
    __devAnywhereE2E?: {
      sent: string[];
      socket: {
        emitJson(payload: FakeRelayMessage): void;
        emitPty(sessionId: string, data: string): void;
        close(): void;
        readonly sent: string[];
      } | null;
      events: string[];
      holdConnections(): void;
      releaseConnections(): void;
      holdImagePreviews(): void;
      releaseImagePreviews(): void;
      setImagePreviewDelay(ms: number): void;
      setImagePreviewDataBase64(value: string, mimeType?: string): void;
      setProxySelectDelay(ms: number): void;
      setSessionListDelay(ms: number): void;
      setSessionHistoryDelay(ms: number): void;
      setRelayLivenessPongEnabled(enabled: boolean): void;
      setProxyOnline(online: boolean): void;
      voice: {
        sent: FakeVoiceSocketPayload[];
        path(): string | undefined;
        emit(payload: FakeRelayMessage): void;
        play(pcm: number[]): void;
      };
    };
    __devAnywhereFakeRelayInstalled?: boolean;
  }
}

type FakeSessionResources = Record<
  string,
  {
    provider: ProviderId;
    commands: CommandEntry[];
    controls?: SessionControlsState;
  }
>;

const deviceAuthStates = new WeakMap<Page, { reset(): void }>();

export async function installFakeDeviceAuth(page: Page): Promise<void> {
  const existing = deviceAuthStates.get(page);
  if (existing) {
    existing.reset();
    return;
  }
  const networkId = "fake-relay";
  const currentDeviceId = "browser-current";
  const createDevices = () => {
    const now = Date.now();
    const common = { createdAt: now, lastSeenAt: now, online: true, current: false };
    return [
      { ...common, deviceId: currentDeviceId, name: "macOS Safari", role: "client", current: true },
      { ...common, deviceId: "browser-ipad", name: "iPad Safari", role: "client" },
      { ...common, deviceId: "machine-mac", name: "Local Mac", role: "proxy", proxyId: "proxy-1" },
    ];
  };
  let devices = createDevices();
  let authenticated = true;
  deviceAuthStates.set(page, {
    reset() {
      devices = createDevices();
      authenticated = true;
    },
  });
  await page.route("**/health", (route) =>
    route.fulfill({
      json: {
        status: "ok",
        networkId,
        controlProtocolVersion: RELAY_CONTROL_PROTOCOL_VERSION,
        auth: {
          deviceAuthEnabled: true,
          deviceAuthRequired: !authenticated,
          clientTokenRequired: !authenticated,
        },
      },
    }),
  );
  await page.route("**/api/auth/client", (route) =>
    route.fulfill({
      status: authenticated ? 200 : 401,
      json: {
        authenticated,
        authMode: "device",
        deviceId: currentDeviceId,
        canApprovePairing: true,
      },
    }),
  );
  await page.route("**/api/auth/client/logout", (route) => {
    authenticated = false;
    return route.fulfill({ status: 204 });
  });
  await page.route("**/api/devices", (route) =>
    route.fulfill({
      json: { networkId, currentDeviceId, devices },
    }),
  );
  await page.route("**/api/devices/*/revoke", (route) => {
    const id = new URL(route.request().url()).pathname.split("/").at(-2);
    const index = devices.findIndex((item) => item.deviceId === id && !item.current);
    if (index === -1) return route.fulfill({ status: 403 });
    devices.splice(index, 1);
    return route.fulfill({ json: { deviceId: id, status: "revoked", revoked: true } });
  });
}

// 安装一个协议级 Fake Relay。它不是 mock 组件树，而是在浏览器 WebSocket 层模拟
// relay/proxy 的真实控制消息，让测试像用户一样点 UI，同时避免依赖本机真实 CLI。
const layoutBindings = new WeakSet<Page>();

export async function installFakeRelay(
  page: Page,
  options: {
    fileSystemRoots?: Array<{ name: string; path: string }>;
    recentExits?: SessionExitInfo[];
    resources?: FakeSessionResources;
  } = {},
): Promise<void> {
  // Playwright serializes the init script. Keep the real shared reducer on
  // its Node side instead of copying a second layout algorithm into the page.
  if (!layoutBindings.has(page)) {
    await page.exposeFunction(
      "__applySessionLayout",
      (saved: ActiveSessionLayout | null, ids: string[], change: ActiveSessionLayoutChange) => {
        const base = normalizeActiveSessionLayout(saved ?? undefined, ids);
        const updated = applyActiveSessionLayoutChange(base, change);
        return { layout: updated ?? base, success: !!updated };
      },
    );
    layoutBindings.add(page);
  }
  await installFakeDeviceAuth(page);

  const uploadOffsets = new Map<string, number>();
  await page.route("**/api/remote-uploads/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const token = url.pathname.replace(/\/finish$/u, "");
    const sessionId = url.searchParams.get("sessionId") ?? "unknown-session";
    const isClipboardImage = url.searchParams.get("kind") === "clipboard-image";
    const finishing = request.method() === "POST" && url.pathname.endsWith("/finish");
    let offset = uploadOffsets.get(token) ?? 0;
    if (request.method() === "PUT") {
      if (request.headers()["upload-offset"] !== String(offset)) {
        await route.fulfill({ status: 409 });
        return;
      }
      offset += request.postDataBuffer()?.length ?? 0;
      uploadOffsets.set(token, offset);
    } else if (request.method() === "DELETE") {
      uploadOffsets.delete(token);
    } else if (!finishing && request.method() !== "GET") {
      await route.fulfill({ status: 405 });
      return;
    }
    const path = isClipboardImage
      ? `.dev-anywhere/clipboard/${sessionId}/pasted-e2e.png`
      : `.dev-anywhere/uploads/${sessionId}/uploaded-e2e.txt`;
    await route.fulfill({
      json: { sessionId, success: true, offset, path: finishing ? path : undefined },
    });
  });

  const installFakeRelayInDocument = ({
    currentControlProtocolVersion,
    currentEnvelopeVersion,
    fileSystemRoots,
    recentExits,
    resources,
  }: {
    currentControlProtocolVersion: number;
    currentEnvelopeVersion: string;
    fileSystemRoots: Array<{ name: string; path: string }>;
    recentExits: SessionExitInfo[];
    resources: FakeSessionResources;
  }) => {
    if (window.__devAnywhereFakeRelayInstalled) return;
    Object.defineProperty(window, "__devAnywhereFakeRelayInstalled", {
      configurable: true,
      value: true,
    });

    const now = Date.now();
    let createCount = 0;
    let customProxies: Array<Record<string, unknown>> | null = null;
    const sessionStorageKey = "__dev_anywhere_e2e_sessions";
    const directoryStorageKey = "__dev_anywhere_e2e_dirs";
    const initializedKey = "__dev_anywhere_e2e_initialized";
    let imagePreviewDataBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=";
    let imagePreviewMimeType = "image/png";
    let imagePreviewMtime = now;
    const initialized = sessionStorage.getItem(initializedKey) === "1";
    if (!initialized) {
      localStorage.clear();
      sessionStorage.clear();
      sessionStorage.setItem(initializedKey, "1");
    }

    type FakeSession = {
      sessionId: string;
      kind: "agent" | "terminal";
      name?: string;
      state: "idle" | "working" | "compacting" | "waiting_approval" | "error" | "terminated";
      mode: "pty" | "json";
      provider: ProviderId;
      ptyOwner?: "local-terminal" | "proxy-hosted";
      lastActive: number;
      cwd: string;
      nameLocked?: boolean;
    };

    const defaultSessions: FakeSession[] = [
      {
        sessionId: "claude-pty",
        kind: "agent",
        name: "/home/dev/projects/sample-app/",
        cwd: "/home/dev/projects/sample-app/",
        state: "idle",
        mode: "pty",
        provider: "claude",
        ptyOwner: "proxy-hosted",
        lastActive: now - 60_000,
      },
      {
        sessionId: "codex-pty",
        kind: "agent",
        name: "/home/dev/projects/dev-anywhere/",
        cwd: "/home/dev/projects/dev-anywhere/",
        state: "working",
        mode: "pty",
        provider: "codex",
        ptyOwner: "proxy-hosted",
        lastActive: now - 120_000,
      },
      ...[
        "json-sess",
        "test-sess",
        "hist-sess",
        "f-sess",
        "fo-sess",
        "d51-sess",
        "voice-input-sess",
        "voice-mic-sess",
        "voice-recovery-sess",
        "voice-second-turn-sess",
      ].map((sessionId, index) => ({
        sessionId,
        kind: "agent" as const,
        name: sessionId,
        cwd: `/home/dev/projects/${sessionId}`,
        state: "idle" as const,
        mode: "json" as const,
        provider: resources[sessionId]?.provider ?? ("claude" as const),
        lastActive: now - (index + 3) * 60_000,
      })),
    ];
    const persistedSessions = localStorage.getItem(sessionStorageKey);
    const sessions: FakeSession[] = persistedSessions
      ? (JSON.parse(persistedSessions) as FakeSession[])
      : defaultSessions;
    for (const session of defaultSessions) {
      if (!sessions.some((existing) => existing.sessionId === session.sessionId)) {
        sessions.push(session);
      }
    }
    const defaultDirectories = [
      "/home/dev",
      "/home/dev/projects/sample-app",
      "/home/dev/projects",
      "/home/dev/projects/dev-anywhere",
    ];
    const persistedDirectories = localStorage.getItem(directoryStorageKey);
    const directories = new Set<string>(
      persistedDirectories ? (JSON.parse(persistedDirectories) as string[]) : defaultDirectories,
    );
    const heldSockets = new Set<FakeRelayWebSocket>();
    const events: string[] = [];
    let holdConnections = false;
    let proxyOnlineState = true;
    let proxyRemovedState = false;
    let proxySelectDelayMs = 0;
    let sessionListDelayMs = 0;
    let sessionHistoryDelayMs = 0;
    let imagePreviewDelayMs = 0;
    let holdImagePreviews = false;
    let relayLivenessPongEnabled = true;
    const heldImagePreviewResponses: Array<() => void> = [];
    const ptyBuffers = new Map<string, string>();
    const voiceSent: FakeVoiceSocketPayload[] = [];
    const voice: { socket?: FakeRelayWebSocket } = {};

    function persistSessions(): void {
      localStorage.setItem(sessionStorageKey, JSON.stringify(sessions));
    }

    function persistDirectories(): void {
      localStorage.setItem(directoryStorageKey, JSON.stringify([...directories]));
    }

    function parseSessionTerminate(message: FakeRelayMessage): {
      type: "session_terminate";
      sessionId: string;
    } {
      const keys = Object.keys(message);
      if (
        keys.length !== 2 ||
        !Object.prototype.hasOwnProperty.call(message, "type") ||
        !Object.prototype.hasOwnProperty.call(message, "sessionId") ||
        message.type !== "session_terminate" ||
        typeof message.sessionId !== "string" ||
        message.sessionId.length === 0 ||
        message.sessionId.length > 256
      ) {
        throw new Error("invalid session_terminate fixture input");
      }
      return { type: "session_terminate", sessionId: message.sessionId };
    }

    const history = [
      {
        id: "hist-claude-1",
        title: "Claude history",
        projectDir: "/home/dev/projects/sample-app",
        updatedAt: now - 300_000,
        provider: "claude",
      },
      {
        id: "hist-codex-1",
        title: "Codex history",
        projectDir: "/home/dev/projects/dev-anywhere",
        updatedAt: now - 600_000,
        provider: "codex",
      },
    ];

    function sessionEnvelope(type: string, sessionId: string, payload: unknown) {
      return {
        seq: Date.now(),
        sessionId,
        timestamp: Date.now(),
        source: "proxy",
        version: currentEnvelopeVersion,
        type,
        payload,
      };
    }

    let selectedProxyId = "proxy-1";
    let layoutRevision = now;
    function layoutKey() {
      return `__dev_anywhere_e2e_layout_${selectedProxyId}`;
    }
    function savedLayout() {
      return JSON.parse(localStorage.getItem(layoutKey()) ?? "null") as ActiveSessionLayout | null;
    }
    function sessionListEnvelope() {
      return {
        seq: layoutRevision,
        timestamp: Date.now(),
        source: "proxy",
        version: currentEnvelopeVersion,
        type: "session_list",
        payload: { sessions, recentExits, layout: savedLayout() ?? undefined },
      };
    }

    type FakeHistoryMessage = {
      role: "user" | "assistant" | "system";
      text: string;
      timestamp: number;
      cursor: string;
    };

    function makeHistoryMessage(index: number, label: string): FakeHistoryMessage {
      const role = index % 2 === 0 ? "assistant" : "user";
      return {
        role,
        text:
          index === 27
            ? "移动端历史问题：请检查 JSON 渲染。"
            : index === 28
              ? "移动端历史回复：历史消息已经加载。"
              : `${label} ${String(index).padStart(2, "0")}\n这是一条用于移动端上滑分页冒烟的 JSON 历史消息，内容较长以形成真实滚动高度。`,
        timestamp: now - (30 - index) * 1_000,
        cursor: `hist-${String(index).padStart(2, "0")}`,
      };
    }

    function emitHistoryPage(socket: FakeRelayWebSocket, msg: FakeRelayMessage): void {
      const sessionId = String(msg.sessionId);
      const before = typeof msg.before === "string" ? msg.before : undefined;
      if (sessionId !== "hist-sess") {
        socket.emitJson({
          type: "session_history_messages",
          requestId: msg.requestId,
          sessionId,
          messages: [],
          hasMore: false,
        });
        return;
      }

      if (before === "hist-before-13") {
        socket.emitJson({
          type: "session_history_messages",
          requestId: msg.requestId,
          sessionId,
          before,
          messages: Array.from({ length: 12 }, (_, i) => makeHistoryMessage(i + 1, "更早历史")),
          hasMore: false,
        });
        return;
      }

      socket.emitJson({
        type: "session_history_messages",
        requestId: msg.requestId,
        sessionId,
        messages: Array.from({ length: 16 }, (_, i) => makeHistoryMessage(i + 13, "最近历史")),
        hasMore: true,
        nextBefore: "hist-before-13",
      });
    }

    const outputSeqBySession = new Map<string, number>();

    function nextOutputSeq(sessionId: string): number {
      const next = (outputSeqBySession.get(sessionId) ?? 0) + 1;
      outputSeqBySession.set(sessionId, next);
      return next;
    }

    function currentOutputSeq(sessionId: string): number {
      return outputSeqBySession.get(sessionId) ?? 0;
    }

    function encodePtyFrame(sessionId: string, data: string): ArrayBuffer {
      const sid = new TextEncoder().encode(sessionId);
      const payload = new TextEncoder().encode(data);
      const frame = new Uint8Array(1 + sid.length + 4 + payload.length);
      frame[0] = sid.length;
      frame.set(sid, 1);
      new DataView(frame.buffer).setUint32(1 + sid.length, nextOutputSeq(sessionId), true);
      frame.set(payload, 1 + sid.length + 4);
      return frame.buffer;
    }

    class FakeRelayWebSocket extends EventTarget {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;

      readonly url: string;
      readonly kind: "relay" | "voice";
      onopen?: () => void;
      onmessage?: (event: MessageEvent) => void;
      onclose?: () => void;
      binaryType: BinaryType = "arraybuffer";
      readyState = FakeRelayWebSocket.CONNECTING;
      readonly sent: string[] = [];

      constructor(url: string) {
        super();
        this.url = url;
        const path = new URL(url, window.location.href).pathname;
        this.kind = path === "/voice/realtime" || path === "/voice/asr" ? "voice" : "relay";
        if (this.kind === "voice") {
          voice.socket = this;
        } else {
          window.__devAnywhereE2E!.socket = this;
        }
        setTimeout(() => {
          if (this.readyState !== FakeRelayWebSocket.CONNECTING) return;
          if (holdConnections) {
            heldSockets.add(this);
            return;
          }
          this.open();
        }, 0);
      }

      open(): void {
        if (this.readyState !== FakeRelayWebSocket.CONNECTING) return;
        heldSockets.delete(this);
        this.readyState = FakeRelayWebSocket.OPEN;
        events.push(`${this.kind}:open`);
        this.dispatchEvent(new Event("open"));
        this.onopen?.();
      }

      send(raw: FakeVoiceSocketPayload): void {
        if (this.kind === "voice") {
          voiceSent.push(raw);
          if (typeof raw === "string") {
            const message = JSON.parse(raw);
            events.push("voice:send:" + message.type);
            if (message.type === "start")
              this.emitJson({ type: "ready", dialogId: "dialog", speaker: "S_demo" });
          }
          return;
        }
        if (typeof raw !== "string") return;
        this.sent.push(raw);
        window.__devAnywhereE2E!.sent.push(raw);
        let msg: FakeRelayMessage;
        try {
          msg = JSON.parse(raw) as FakeRelayMessage;
        } catch {
          return;
        }
        events.push(`relay:send:${String(msg.type ?? "unknown")}`);

        switch (msg.type) {
          case "client_register":
            if (msg.protocolVersion !== currentControlProtocolVersion) {
              throw new Error("invalid client_register fixture protocolVersion");
            }
            this.emitJson({
              type: "client_register_response",
              protocolVersion: currentControlProtocolVersion,
              status: "new",
            });
            break;
          case "latency_web_relay_ping":
            if (relayLivenessPongEnabled) {
              this.emitJson({
                type: "latency_web_relay_pong",
                requestId: msg.requestId,
                relayNow: Date.now(),
              });
            }
            break;
          case "proxy_list_request":
            this.emitProxyList(typeof msg.requestId === "string" ? msg.requestId : undefined);
            break;
          case "proxy_remove":
            if (proxyOnlineState && !proxyRemovedState) {
              this.emitJson({
                type: "proxy_remove_response",
                requestId: msg.requestId,
                proxyId: String(msg.proxyId),
                success: false,
                errorCode: "PROXY_ONLINE",
                error: "开发机仍在线",
              });
              break;
            }
            if (proxyRemovedState) {
              this.emitJson({
                type: "proxy_remove_response",
                requestId: msg.requestId,
                proxyId: String(msg.proxyId),
                success: false,
                errorCode: "PROXY_NOT_FOUND",
                error: "开发机不存在",
              });
              break;
            }
            proxyRemovedState = true;
            this.emitJson({
              type: "proxy_remove_response",
              requestId: msg.requestId,
              proxyId: String(msg.proxyId),
              success: true,
            });
            this.emitJson({ type: "proxy_removed", proxyId: String(msg.proxyId) });
            this.emitProxyList();
            break;
          case "proxy_select":
            setTimeout(() => {
              selectedProxyId = String(msg.proxyId);
              this.emitJson({
                type: "proxy_select_response",
                requestId: msg.requestId,
                success: true,
                proxyId: String(msg.proxyId),
                bindingId: `e2e-binding-${String(msg.requestId)}`,
                e2eeRequired: false,
              });
            }, proxySelectDelayMs);
            break;
          case "session_layout_update": {
            if (!msg.scope || typeof msg.scope !== "object" || !msg.change || !msg.requestId) {
              throw new Error("invalid session_layout_update fixture input");
            }
            const key = layoutKey();
            const ids = sessions
              .filter((s) => s.kind === "agent" && s.state !== "terminated")
              .map((s) => s.sessionId);
            void window
              .__applySessionLayout(savedLayout(), ids, msg.change as ActiveSessionLayoutChange)
              .then((result) => {
                if (key !== layoutKey()) return;
                localStorage.setItem(key, JSON.stringify(result.layout));
                this.emitJson({
                  type: "session_layout_update_response",
                  requestId: msg.requestId,
                  scope: msg.scope,
                  revision: ++layoutRevision,
                  ...result,
                });
                this.emitJson(sessionListEnvelope());
              });
            break;
          }
          case "session_list_request":
            setTimeout(() => {
              this.emitJson(sessionListEnvelope());
            }, sessionListDelayMs);
            break;
          case "session_history_request":
            {
              if (typeof msg.requestId !== "string" || msg.requestId.length === 0) {
                throw new Error("invalid session_history_request fixture input");
              }
              const emitHistory = () => {
                this.emitJson({
                  type: "session_history_response",
                  requestId: msg.requestId,
                  success: true,
                  sessions: history,
                });
              };
              if (sessionHistoryDelayMs > 0) setTimeout(emitHistory, sessionHistoryDelayMs);
              else emitHistory();
            }
            break;
          case "proxy_info_request":
            this.emitJson({
              type: "proxy_info",
              requestId: msg.requestId,
              homePath: "/home/dev",
              agentCli: {
                claude: {
                  available: true,
                  command: "/home/dev/.local/bin/claude",
                },
                codex: {
                  available: true,
                  command: "/home/dev/.local/bin/codex",
                },
                kimi: {
                  available: true,
                  command: "/home/dev/.local/bin/kimi",
                },
                cursor: {
                  available: true,
                  command: "/home/dev/.local/bin/agent",
                },
              },
            });
            break;
          case "preview_capability_request":
            if (
              typeof msg.requestId !== "string" ||
              msg.requestId.length === 0 ||
              msg.scope === null ||
              typeof msg.scope !== "object" ||
              typeof msg.refreshPath !== "boolean"
            ) {
              throw new Error("invalid preview_capability_request fixture input");
            }
            this.emitJson({
              type: "preview_capability_response",
              requestId: msg.requestId,
              scope: msg.scope,
              success: true,
              capability: {
                cloudflared: {
                  available: true,
                  command: "/usr/local/bin/cloudflared",
                },
                cpolar: { available: false, error: "Cpolar not found" },
              },
            });
            break;
          case "preview_static_inspect_request": {
            if (
              typeof msg.requestId !== "string" ||
              msg.requestId.length === 0 ||
              msg.scope === null ||
              typeof msg.scope !== "object" ||
              typeof msg.path !== "string" ||
              msg.path.length === 0
            ) {
              throw new Error("invalid preview_static_inspect_request fixture input");
            }
            const path = msg.path;
            const selectedHtml = /\.html?$/i.test(path) ? path.split("/").pop() : undefined;
            this.emitJson({
              type: "preview_static_inspect_response",
              requestId: msg.requestId,
              scope: msg.scope,
              success: true,
              entryPath: selectedHtml ?? "index.html",
              htmlEntries: selectedHtml ? [selectedHtml] : ["index.html", "pages/docs.html"],
            });
            break;
          }
          case "device_preview_capability_request":
            if (
              typeof msg.requestId !== "string" ||
              msg.requestId.length === 0 ||
              msg.scope === null ||
              typeof msg.scope !== "object" ||
              typeof msg.refreshPath !== "boolean"
            ) {
              throw new Error("invalid device_preview_capability_request fixture input");
            }
            this.emitJson({
              type: "device_preview_capability_response",
              requestId: msg.requestId,
              scope: msg.scope,
              success: true,
              capability: {
                ios: {
                  supported: true,
                  available: true,
                  interactive: true,
                  command: "/usr/bin/xcrun",
                },
                android: {
                  supported: true,
                  available: true,
                  interactive: true,
                  command: "/usr/local/bin/adb",
                },
              },
            });
            break;
          case "device_preview_targets_request":
            if (
              typeof msg.requestId !== "string" ||
              msg.requestId.length === 0 ||
              msg.scope === null ||
              typeof msg.scope !== "object" ||
              typeof msg.refresh !== "boolean"
            ) {
              throw new Error("invalid device_preview_targets_request fixture input");
            }
            this.emitJson({
              type: "device_preview_targets_response",
              requestId: msg.requestId,
              scope: msg.scope,
              success: true,
              targets: [
                {
                  targetId: "device-preview-target-one",
                  platform: "ios",
                  name: "DEV Anywhere Device Preview Test 2 20260902",
                  model: "iPhone 17 Pro",
                  osVersion: "26.4",
                  interactive: true,
                },
                {
                  targetId: "device-preview-target-two",
                  platform: "ios",
                  name: "DEV Anywhere Device Preview Test 20260902",
                  model: "iPhone 17 Pro",
                  osVersion: "26.4",
                  interactive: true,
                },
              ],
            });
            break;
          case "voice_config_request":
            this.emitJson({
              type: "voice_config_response",
              requestId: msg.requestId,
              config: {
                provider: "volcengine-doubao",
                configured: true,
                appId: "demo",
                hasAccessToken: true,
                openApiAccessKeyId: "",
                hasOpenApiSecretKey: false,
                speaker: "zh_female_vv_uranus_bigtts",
                speakerGender: "female",
                speechStyle: "natural",
                botName: "小助",
                resourceId: "volc.seedasr.sauc.duration",
              },
            });
            break;
          case "voice_capabilities_request":
            this.emitJson({
              type: "voice_capabilities_response",
              requestId: msg.requestId,
              capabilities: {
                voices: [{ value: "S_demo", label: "豆姐", source: "custom" }],
                supportsCustomSpeaker: true,
              },
            });
            break;
          case "filesystem_roots_request":
            this.emitJson({
              type: "filesystem_roots_response",
              requestId: msg.requestId,
              roots: fileSystemRoots,
            });
            break;
          case "dir_list_request": {
            const allowedKeys = new Set(["type", "requestId", "path", "includeHidden"]);
            if (
              Object.keys(msg).some((key) => !allowedKeys.has(key)) ||
              (msg.requestId !== undefined &&
                (typeof msg.requestId !== "string" ||
                  msg.requestId.length === 0 ||
                  msg.requestId.length > 256)) ||
              typeof msg.path !== "string" ||
              typeof msg.includeHidden !== "boolean"
            ) {
              throw new Error("invalid dir_list_request fixture input");
            }
            this.emitJson({
              type: "dir_list_response",
              requestId: msg.requestId,
              path: msg.path,
              includeHidden: msg.includeHidden,
              entries:
                msg.path === "/home/dev"
                  ? [
                      { name: "sample-app", isDir: true },
                      { name: "projects", isDir: true },
                      { name: "notes.md", isDir: false },
                    ]
                  : [
                      { name: "src", isDir: true },
                      { name: "README.md", isDir: false },
                    ],
            });
            break;
          }
          case "dir_create_request": {
            const path = String(msg.path ?? "");
            directories.add(path);
            persistDirectories();
            this.emitJson({
              type: "dir_create_response",
              requestId: msg.requestId,
              path,
              success: true,
            });
            break;
          }
          case "remote_file_upload_url_request": {
            const sid = String(msg.sessionId);
            const kind = String(msg.kind).replace("_", "-");
            this.emitJson({
              type: "remote_file_upload_url_response",
              requestId: msg.requestId,
              sessionId: sid,
              success: true,
              uploadUrl: `/api/remote-uploads/e2e-${kind}-${String(
                msg.requestId,
              )}?sessionId=${encodeURIComponent(sid)}&kind=${encodeURIComponent(kind)}`,
              expiresAt: Date.now() + 60_000,
            });
            break;
          }
          case "remote_file_url_request": {
            const sid = String(msg.sessionId);
            const emitResponse = () =>
              this.emitJson({
                type: "remote_file_url_response",
                requestId: msg.requestId,
                sessionId: sid,
                success: true,
                path: String(msg.path),
                ...(msg.imageSnapshot === true && {
                  size: atob(imagePreviewDataBase64).length,
                  mimeType: imagePreviewMimeType,
                  mtimeMs: imagePreviewMtime,
                }),
                url:
                  msg.disposition === "inline"
                    ? `data:${imagePreviewMimeType};base64,${imagePreviewDataBase64}`
                    : "data:text/plain;base64,QUJD",
                expiresAt: Date.now() + 60_000,
              });
            if (msg.disposition !== "inline") {
              emitResponse();
            } else if (holdImagePreviews) {
              heldImagePreviewResponses.push(emitResponse);
            } else {
              setTimeout(emitResponse, imagePreviewDelayMs);
            }
            break;
          }
          case "session_resources_request":
            if (
              typeof msg.sessionId !== "string" ||
              msg.sessionId.length === 0 ||
              typeof msg.requestId !== "string" ||
              msg.requestId.length === 0
            ) {
              throw new Error("invalid session_resources_request fixture input");
            }
            this.emitResources(msg.sessionId, msg.requestId);
            break;
          case "agent_status_request":
            if (
              typeof msg.requestId !== "string" ||
              msg.requestId.length === 0 ||
              (msg.sessionId !== undefined && (typeof msg.sessionId !== "string" || !msg.sessionId))
            ) {
              throw new Error("invalid agent_status_request fixture input");
            }
            this.emitJson({
              type: "agent_status_response",
              requestId: msg.requestId,
              statuses: sessions
                .filter(
                  (item) =>
                    item.kind === "agent" && (!msg.sessionId || item.sessionId === msg.sessionId),
                )
                .map(({ sessionId, provider }) => ({
                  sessionId,
                  payload: { provider, phase: "idle", seq: 1, updatedAt: Date.now() },
                })),
            });
            break;
          case "session_messages_request":
            emitHistoryPage(this, msg);
            break;
          case "session_subscribe":
            if (
              typeof msg.requestId !== "string" ||
              msg.requestId.length === 0 ||
              typeof msg.sessionId !== "string" ||
              msg.sessionId.length === 0
            ) {
              throw new Error("invalid session_subscribe fixture input");
            }
            this.emitJson({
              type: "session_snapshot",
              sessionId: msg.sessionId,
              requestId: msg.requestId,
              cols: 80,
              rows: 24,
              data: ptyBuffers.get(String(msg.sessionId)) ?? "Dev Anywhere PTY ready\r\n$ ",
              outputSeq: currentOutputSeq(String(msg.sessionId)),
            });
            this.emitJson({
              type: "terminal_title",
              sessionId: String(msg.sessionId),
              title: "Claude Code",
            });
            break;
          case "session_create": {
            if (typeof msg.requestId !== "string" || msg.requestId.length === 0) {
              throw new Error("invalid session_create fixture requestId");
            }
            if (msg.kind === "terminal") {
              if (
                msg.mode !== "pty" ||
                typeof msg.cols !== "number" ||
                !Number.isSafeInteger(msg.cols) ||
                msg.cols <= 0 ||
                typeof msg.rows !== "number" ||
                !Number.isSafeInteger(msg.rows) ||
                msg.rows <= 0
              ) {
                throw new Error("invalid terminal session_create fixture input");
              }
              const sessionId = `created-terminal-${++createCount}`;
              const cwd = "/home/dev/workspace";
              const name = "~/workspace";
              const lastActive = Date.now();
              sessions.unshift({
                sessionId,
                kind: "terminal",
                name,
                cwd,
                state: "idle",
                mode: "pty",
                provider: "claude",
                ptyOwner: "proxy-hosted",
                lastActive,
              });
              persistSessions();
              this.emitJson({
                type: "session_create_response",
                requestId: msg.requestId,
                success: true,
                sessionId,
                kind: "terminal",
                name,
                cwd,
                lastActive,
                mode: "pty",
                provider: "claude",
                ptyOwner: "proxy-hosted",
              });
              this.emitJson(sessionListEnvelope());
              break;
            }
            if (
              msg.kind !== "agent" ||
              (msg.provider !== "claude" &&
                msg.provider !== "codex" &&
                msg.provider !== "kimi" &&
                msg.provider !== "cursor") ||
              (msg.mode !== "json" && msg.mode !== "pty") ||
              typeof msg.cwd !== "string" ||
              (msg.mode === "pty" &&
                (typeof msg.cols !== "number" ||
                  !Number.isSafeInteger(msg.cols) ||
                  msg.cols <= 0 ||
                  typeof msg.rows !== "number" ||
                  !Number.isSafeInteger(msg.rows) ||
                  msg.rows <= 0))
            ) {
              throw new Error("invalid session_create fixture input");
            }
            const provider = msg.provider;
            const mode = msg.mode;
            const cwd = msg.cwd;
            const cwdKey = cwd.replace(/\/+$/, "") || "/";
            if (!directories.has(cwdKey)) {
              this.emitJson({
                type: "session_create_response",
                requestId: msg.requestId,
                success: false,
                errorCode: "PATH_NOT_FOUND",
                error: `工作目录不存在或不可访问: ${cwd}`,
              });
              break;
            }
            const sessionId = `created-${provider}-${mode}-${++createCount}`;
            const lastActive = Date.now();
            sessions.unshift({
              sessionId,
              kind: "agent",
              name: cwd,
              cwd,
              state: "idle",
              mode,
              provider,
              ...(mode === "pty" ? { ptyOwner: "proxy-hosted" as const } : {}),
              lastActive,
            });
            persistSessions();
            this.emitJson({
              type: "session_create_response",
              requestId: msg.requestId,
              success: true,
              sessionId,
              kind: "agent",
              cwd,
              lastActive,
              mode,
              provider,
              ...(mode === "pty" ? { ptyOwner: "proxy-hosted" } : {}),
            });
            this.emitJson(sessionListEnvelope());
            break;
          }
          case "session_model_update": {
            const { sessionId, requestId, modelId, reasoningEffort } = msg;
            if (typeof sessionId !== "string" || typeof modelId !== "string")
              throw new Error("invalid model request");
            const controls = resources[sessionId]?.controls;
            if (!controls?.models.some((model) => model.id === modelId))
              throw new Error("unsupported model");
            controls.currentModelId = modelId;
            controls.currentReasoningEffort =
              typeof reasoningEffort === "string" ? reasoningEffort : undefined;
            this.emitJson({ type: "session_controls_push", sessionId, controls });
            this.emitJson({
              type: "session_model_update_response",
              sessionId,
              requestId,
              success: true,
              controls,
            });
            break;
          }
          case "session_compact_request": {
            const { sessionId, requestId } = msg;
            if (typeof sessionId !== "string" || !resources[sessionId]?.controls?.canCompact)
              throw new Error("unsupported compaction");
            this.emitJson({
              type: "session_compact_response",
              sessionId,
              requestId,
              success: true,
            });
            break;
          }
          case "session_rename": {
            if (
              typeof msg.requestId !== "string" ||
              msg.requestId.length === 0 ||
              typeof msg.sessionId !== "string" ||
              msg.sessionId.length === 0 ||
              typeof msg.name !== "string"
            ) {
              throw new Error("invalid session_rename fixture input");
            }
            const sid = msg.sessionId;
            const nextName = msg.name.trim();
            const session = sessions.find((s) => s.sessionId === sid);
            if (!session || !nextName) {
              this.emitJson({
                type: "session_rename_response",
                requestId: msg.requestId,
                sessionId: sid,
                success: false,
                error: !session ? "Session not found" : "Session title cannot be empty",
                errorCode: !session ? "SESSION_NOT_FOUND" : "UNKNOWN",
              });
              break;
            }
            session.name = nextName;
            session.nameLocked = true;
            session.lastActive = Date.now();
            persistSessions();
            this.emitJson({
              type: "session_rename_response",
              requestId: msg.requestId,
              sessionId: sid,
              success: true,
              name: nextName,
            });
            this.emitJson(sessionListEnvelope());
            break;
          }
          case "session_terminate": {
            const command = parseSessionTerminate(msg);
            sessions.splice(
              0,
              sessions.length,
              ...sessions.filter((s) => s.sessionId !== command.sessionId),
            );
            persistSessions();
            this.emitJson(sessionListEnvelope());
            break;
          }
          case "tool_approve":
          case "tool_deny":
            this.emitJson({
              type: "permission_decision_result",
              sessionId: String(msg.sessionId),
              requestId: String((msg.payload as { toolId?: string } | undefined)?.toolId),
              outcome: msg.type === "tool_approve" ? "allow" : "deny",
              delivered: true,
            });
            break;
          case "user_input": {
            const payload = msg.payload;
            if (
              typeof msg.sessionId !== "string" ||
              msg.sessionId.length === 0 ||
              typeof msg.seq !== "number" ||
              !Number.isSafeInteger(msg.seq) ||
              msg.seq < 0 ||
              typeof msg.timestamp !== "number" ||
              msg.source !== "client" ||
              msg.version !== currentEnvelopeVersion ||
              payload === null ||
              typeof payload !== "object" ||
              typeof (payload as { text?: unknown }).text !== "string" ||
              (payload as { text: string }).text.length === 0 ||
              ((payload as { messageId?: unknown }).messageId !== undefined &&
                (typeof (payload as { messageId?: unknown }).messageId !== "string" ||
                  (payload as { messageId: string }).messageId.length === 0))
            ) {
              throw new Error("invalid user_input fixture envelope");
            }
            const sessionId = msg.sessionId;
            const input = payload as { text: string; messageId?: string };
            this.emitJson(
              sessionEnvelope("user_input", sessionId, {
                text: input.text,
                ...(input.messageId !== undefined ? { messageId: input.messageId } : {}),
              }),
            );
            this.emitJson(
              sessionEnvelope("session_status", sessionId, {
                sessionId,
                state: "working",
                lastActive: Date.now(),
              }),
            );
            this.emitJson(
              sessionEnvelope("assistant_message", sessionId, {
                turnId: `${sessionId}-fake-turn`,
                revision: 1,
                text: "收到。",
                status: "completed",
              }),
            );
            this.emitJson({
              type: "turn_result",
              sessionId,
              success: true,
              isError: false,
            });
            this.emitJson(
              sessionEnvelope("session_status", sessionId, {
                sessionId,
                state: "idle",
                lastActive: Date.now(),
              }),
            );
            break;
          }
          default:
            break;
        }
      }

      close(): void {
        this.readyState = FakeRelayWebSocket.CLOSED;
        events.push(`${this.kind}:close`);
        if (this === voice.socket) voice.socket = undefined;
        this.onclose?.();
        this.dispatchEvent(new Event("close"));
      }

      emitJson(payload: FakeRelayMessage): void {
        if (this.kind === "voice") {
          queueMicrotask(() =>
            this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(payload) })),
          );
          return;
        }
        if (
          payload.type === "proxy_list_response" &&
          !payload.requestId &&
          !(payload as { __fromFixture?: boolean }).__fromFixture &&
          Array.isArray(payload.proxies)
        ) {
          customProxies = payload.proxies as Array<Record<string, unknown>>;
        }
        const dispatchPayload =
          payload.type === "proxy_list_response"
            ? (() => {
                const clone = { ...payload };
                delete (clone as { __fromFixture?: boolean }).__fromFixture;
                return clone;
              })()
            : payload;
        const statusEchoes: FakeRelayMessage[] = [];
        if (payload.type === "pty_state") {
          const session = sessions.find((s) => s.sessionId === payload.sessionId);
          const ptyPayload = payload.payload as { state?: string } | undefined;
          if (session && ptyPayload?.state === "approval_wait") {
            session.state = "waiting_approval";
            session.lastActive = Date.now();
          }
          if (session && ptyPayload?.state === "working") {
            session.state = "working";
            session.lastActive = Date.now();
          }
          if (session && ptyPayload?.state === "turn_complete") {
            session.state = "idle";
            session.lastActive = Date.now();
          }
          if (session) {
            statusEchoes.push(
              sessionEnvelope("session_status", session.sessionId, {
                sessionId: session.sessionId,
                state: session.state,
                lastActive: session.lastActive,
              }),
            );
            persistSessions();
          }
        }
        if (payload.type === "session_status" && typeof payload.payload === "object") {
          const status = payload.payload as {
            sessionId?: unknown;
            state?: unknown;
            lastActive?: unknown;
          };
          if (
            typeof status.sessionId !== "string" ||
            status.sessionId.length === 0 ||
            typeof status.state !== "string" ||
            typeof status.lastActive !== "number"
          ) {
            throw new Error("invalid session_status fixture payload");
          }
          const session = sessions.find((s) => s.sessionId === status.sessionId);
          if (session) {
            session.state = status.state as typeof session.state;
            session.lastActive = status.lastActive;
            persistSessions();
          }
        }
        setTimeout(() => {
          for (const statusEcho of statusEchoes) {
            this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(statusEcho) }));
          }
          this.dispatchEvent(
            new MessageEvent("message", { data: JSON.stringify(dispatchPayload) }),
          );
        }, 0);
      }

      emitPty(sessionId: string, data: string): void {
        ptyBuffers.set(sessionId, `${ptyBuffers.get(sessionId) ?? ""}${data}`);
        this.dispatchEvent(new MessageEvent("message", { data: encodePtyFrame(sessionId, data) }));
      }

      private emitProxyList(requestId?: string): void {
        const list = proxyRemovedState
          ? []
          : customProxies
            ? customProxies.map((entry) => ({
                version: typeof entry.version === "string" ? entry.version : "0.9.0",
                ...entry,
                ...(entry.proxyId === "proxy-1" ? { online: proxyOnlineState } : {}),
              }))
            : [
                {
                  proxyId: "proxy-1",
                  name: "Local Mac",
                  version: "0.9.0",
                  online: proxyOnlineState,
                  sessions: sessions.map((s) => s.sessionId),
                },
              ];
        this.emitJson({
          type: "proxy_list_response",
          requestId,
          proxies: list,
          __fromFixture: true,
        });
      }

      private emitResources(sessionId: string, requestId?: string): void {
        const selected = sessions.find((s) => s.sessionId === sessionId);
        const commands =
          resources[sessionId]?.commands ??
          (selected?.provider === "claude"
            ? [
                {
                  name: "/review",
                  description: "Review changes",
                  argumentHint: "[branch]",
                  source: "project-skill",
                },
              ]
            : []);
        this.emitJson({
          type: "session_resources_response",
          requestId,
          sessionId,
          commands,
          controls: resources[sessionId]?.controls,
          groups: [
            {
              path: "/home/dev/projects/sample-app",
              entries: [
                { name: "src", isDir: true },
                { name: "README.md", isDir: false },
              ],
            },
          ],
        });
        this.emitJson({ type: "command_list_push", sessionId, commands });
        this.emitJson({
          type: "file_tree_push",
          groups: [
            {
              path: "/home/dev/projects/sample-app",
              entries: [
                { name: "src", isDir: true },
                { name: "README.md", isDir: false },
              ],
            },
          ],
        });
        if (sessionId === "json-sess") {
          this.emitJson({
            type: "pending_approvals_push",
            sessionId,
            approvals: [
              {
                requestId: "approval-1",
                toolName: "Bash",
                input: { command: "pnpm test" },
              },
            ],
          });
        }
      }
    }

    window.__devAnywhereE2E = {
      sent: [],
      socket: null,
      events,
      holdConnections() {
        holdConnections = true;
      },
      releaseConnections() {
        holdConnections = false;
        for (const socket of [...heldSockets]) {
          socket.open();
        }
      },
      holdImagePreviews() {
        holdImagePreviews = true;
      },
      releaseImagePreviews() {
        holdImagePreviews = false;
        for (const emitResponse of heldImagePreviewResponses.splice(0)) {
          emitResponse();
        }
      },
      setImagePreviewDelay(ms: number) {
        imagePreviewDelayMs = Math.max(0, ms);
      },
      setImagePreviewDataBase64(value: string, mimeType = "image/png") {
        imagePreviewDataBase64 = value;
        imagePreviewMimeType = mimeType;
        imagePreviewMtime++;
      },
      setProxySelectDelay(ms: number) {
        proxySelectDelayMs = Math.max(0, ms);
      },
      setSessionListDelay(ms: number) {
        sessionListDelayMs = Math.max(0, ms);
      },
      setSessionHistoryDelay(ms: number) {
        sessionHistoryDelayMs = Math.max(0, ms);
      },
      setRelayLivenessPongEnabled(enabled: boolean) {
        relayLivenessPongEnabled = enabled;
      },
      setProxyOnline(online: boolean) {
        if (proxyOnlineState === online && !proxyRemovedState) return;
        proxyOnlineState = online;
        if (online) proxyRemovedState = false;
        const socket = window.__devAnywhereE2E!.socket as FakeRelayWebSocket | null;
        if (!socket) return;
        socket.emitJson({
          type: online ? "proxy_online" : "proxy_offline",
          proxyId: "proxy-1",
        });
      },
      voice: {
        sent: voiceSent,
        path: () => (voice.socket ? new URL(voice.socket.url).pathname : undefined),
        emit(payload) {
          voice.socket?.emitJson(payload);
        },
        play(pcm) {
          queueMicrotask(() =>
            voice.socket?.onmessage?.(
              new MessageEvent("message", { data: new Int16Array(pcm).buffer }),
            ),
          );
        },
      },
    };
    window.WebSocket = FakeRelayWebSocket as unknown as typeof WebSocket;
  };
  await page.addInitScript(installFakeRelayInDocument, {
    currentControlProtocolVersion: RELAY_CONTROL_PROTOCOL_VERSION,
    currentEnvelopeVersion: MESSAGE_ENVELOPE_VERSION,
    fileSystemRoots: options.fileSystemRoots ?? [{ name: "/", path: "/" }],
    recentExits: options.recentExits ?? [],
    resources: options.resources ?? {},
  });
}

export async function selectFakeProxy(page: Page): Promise<void> {
  await page.goto(`${BASE_URL}/#/`);
  const desktop = (page.viewportSize()?.width ?? 0) >= 768;
  const desktopTrigger = page.locator('[data-slot="proxy-switcher-trigger"]');
  if (desktop) {
    await desktopTrigger.click();
  }
  await page.locator('[data-slot="proxy-item"][data-proxy-id="proxy-1"]:visible').last().click();
  if (desktop) {
    await expect(desktopTrigger).toHaveAttribute("aria-expanded", "false");
    // aria-expanded changes before the closing popover restores focus. Finish that interaction
    // before navigating, otherwise its late focus restoration can steal the first terminal input.
    await expect(
      page.locator('[data-slot="popover-content"]').filter({
        has: page.locator('[data-slot="proxy-item"]'),
      }),
    ).toHaveCount(0);
    await expect(desktopTrigger).toBeFocused();
  }
  await expect(
    page
      .locator(
        '[data-slot="create-session-trigger"]:visible, [data-slot="create-session-mobile-trigger"]:visible',
      )
      .first(),
  ).toBeVisible();
}

export async function openCreateAgentSessionDialog(page: Page) {
  if ((page.viewportSize()?.width ?? 0) < 768) {
    await page.locator('[data-slot="create-session-mobile-trigger"]:visible').click();
    await page.locator('[data-slot="create-agent-session-sheet-item"]').click();
  } else {
    await page.locator('[data-slot="create-session-trigger"]:visible').last().click();
    await page.locator('[data-slot="create-agent-session-item"]').click();
  }
  const dialog = page.locator('[data-slot="create-session-dialog"]');
  await expect(dialog).toBeVisible();
  return dialog;
}

export async function gotoWithFakeProxy(page: Page, path: string): Promise<void> {
  await selectFakeProxy(page);
  await page.goto(`${BASE_URL}${path}`);
  const desktopTrigger = page.locator('[data-slot="proxy-switcher-trigger"]');
  if (
    (page.viewportSize()?.width ?? 0) >= 768 &&
    (await desktopTrigger.getAttribute("aria-expanded")) === "true"
  ) {
    await page.keyboard.press("Escape");
    await expect(desktopTrigger).toHaveAttribute("aria-expanded", "false");
  }
}

export async function sentFakeRelayMessages(page: Page): Promise<FakeRelayMessage[]> {
  return page.evaluate(() =>
    (window.__devAnywhereE2E?.sent ?? []).flatMap((raw) => {
      try {
        return [JSON.parse(raw) as Record<string, unknown>];
      } catch {
        return [];
      }
    }),
  );
}
