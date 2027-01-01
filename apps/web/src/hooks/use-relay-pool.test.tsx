import type { ReactNode } from "react";
import { generateKeyPairSync, sign } from "node:crypto";
import { getOrCreateBrowserIdentity, registerBrowserIdentity } from "@/lib/browser-identity";
import {
  acceptE2ee,
  E2eeVerifiedInitSchema,
  encodeBinaryFrame,
  RELAY_CONTROL_PROTOCOL_VERSION,
  RelayCloseCode,
  PtySemanticState,
} from "@dev-anywhere/shared";
import { act, cleanup, render, renderHook } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { ChatPage } from "@/pages/chat";
import { TooltipProvider } from "@/components/ui/tooltip";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PtyKeepAliveProvider,
  PtyKeepAliveViewport,
} from "@/components/chat/pty-keepalive-provider";
import { ChatJsonView } from "@/components/chat/chat-json-view";
import { MediaPreviewHost } from "@/components/chat/media-preview";
import { DeviceApiError } from "@/lib/device-api";
import { toast } from "@/components/toast";
import {
  RemoteDesktopBinding,
  useRemoteDesktopClient,
} from "@/components/remote-desktop/remote-desktop-binding";
import { usePreviewStore } from "@/stores/preview-store";
import { previewController } from "@/services/preview-controller";
import { applyExplicitProxyRemovalState } from "@/services/proxy-removal-state";
import { switchProxy } from "@/services/proxy-navigation";
import { useProxyRuntimes } from "@/services/proxy-runtime";
import { STORAGE_KEYS } from "@/lib/storage-keys";
import { syncSessionResources } from "@/services/resource-dispatcher";
import { useCommandStore } from "@/stores/command-store";
import { useSessionControlsStore } from "@/stores/session-controls-store";
import { useAppStore } from "@/stores/app-store";
import { useChatStore } from "@/stores/chat-store";
import { useFileStore } from "@/stores/file-store";
import { sessionPreferenceKey, useSessionStore } from "@/stores/session-store";
import { browserSession, installIdentityStorage } from "@/test/device-auth";
import {
  logoutRelayClient,
  reconnectRelayClient,
  relayClientRef,
  useRelaySetup,
  wsManagerRef,
} from "./use-relay-setup";

const { preflight, navigate, forget, logout } = vi.hoisted(() => ({
  preflight: vi.fn(),
  navigate: vi.fn(),
  forget: vi.fn(),
  logout: vi.fn(),
}));
vi.mock("@/lib/router", () => ({ router: { navigate } }));
vi.mock("@/lib/font-assets", () => ({ loadFontCSS: vi.fn() }));
vi.mock("@/lib/relay-client-auth", () => ({ checkRelayClientPreflight: preflight }));
vi.mock("@/lib/browser-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/browser-identity")>()),
  forgetBrowserIdentity: forget,
}));
vi.mock("@/lib/device-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/device-api")>()),
  deviceRequest: logout,
}));

// Replace the canvas terminal only. The provider, hook, terminal controller,
// subscription/snapshot/sequence recovery and WS binary demultiplexer are real.
interface Screen {
  text: string;
  canFocus?: () => boolean;
  canInput?: () => boolean;
  dispose: () => void;
}
const screens = new Map<string, Screen>();
vi.mock("@/lib/pty-terminal-controller", async (importOriginal) => {
  const { attachPtyTerminalController } =
    await importOriginal<typeof import("@/lib/pty-terminal-controller")>();
  return {
    attachPtyTerminalController(options: Parameters<typeof attachPtyTerminalController>[0]) {
      const owner = Array.from(useProxyRuntimes.getState()).find(
        ([, slot]) => slot.ws === options.ws,
      );
      if (!owner || owner[1].relay !== options.relay)
        throw new Error("Mismatched terminal transport");
      const screen: Screen = {
        text: "",
        canFocus: options.canFocus,
        canInput: options.isInputEnabled,
        dispose: vi.fn(),
      };
      screens.set(owner[0], screen);
      return attachPtyTerminalController({
        ...options,
        onTerminalReady: undefined,
        attachRawInput: () => ({ dispose: vi.fn() }),
        createTerminal: async () => ({
          terminal: {
            reset: () => {
              screen.text = "";
            },
            resize: vi.fn(),
            focus: vi.fn(),
            onData: () => ({ dispose: vi.fn() }),
            write: (data, done) => {
              screen.text += typeof data === "string" ? data : new TextDecoder().decode(data);
              done?.();
            },
          },
          dispose: screen.dispose,
        }),
      });
    },
  };
});

const sockets: TestSocket[] = [];
const offline = new Set<string>();
const working = new Set<string>();
let manualSelection = false;
let restoredProxy: string | null = null;
const sessionId = "same";
type Request = {
  type: string;
  requestId: string;
  proxyId: string;
  sessionId: string;
  clientId: string;
  scope: unknown;
};

class TestSocket extends EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 3;
  readyState = TestSocket.CONNECTING;
  requests: Request[] = [];
  proxyId = "";
  constructor(readonly url: string) {
    super();
    sockets.push(this);
    queueMicrotask(() => {
      if (this.readyState === TestSocket.CLOSED) return;
      this.readyState = TestSocket.OPEN;
      this.dispatchEvent(new Event("open"));
    });
  }
  close(code = 1000, reason = "") {
    this.readyState = TestSocket.CLOSED;
    this.dispatchEvent(new CloseEvent("close", { code, reason }));
  }
  receive(message: object) {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(message) }));
  }
  frame(outputSeq: number, text: string) {
    const data = encodeBinaryFrame(sessionId, outputSeq, new TextEncoder().encode(text));
    this.dispatchEvent(new MessageEvent("message", { data: data.buffer }));
  }
  envelope(type: string, payload: object, timestamp = Date.now()) {
    this.receive({
      type,
      ...(type === "session_list" ? {} : { sessionId }),
      seq: 1,
      timestamp,
      source: "proxy",
      version: "1.0",
      payload,
    });
  }
  list(requestId?: string) {
    this.receive({
      type: "proxy_list_response",
      requestId,
      proxies: ["a", "b", "c", "d"].map((id) => ({
        proxyId: id,
        version: "1.0.0",
        online: !offline.has(id),
        sessions: [sessionId],
      })),
    });
  }
  sent(type: string) {
    return this.requests.filter((msg) => msg.type === type);
  }
  send(raw: string | Uint8Array) {
    if (typeof raw !== "string") return;
    const msg: Request = JSON.parse(raw);
    this.requests.push(msg);
    queueMicrotask(() => {
      if (this.readyState !== TestSocket.OPEN) return;
      const { requestId, scope } = msg;
      switch (msg.type) {
        case "client_register":
          if (restoredProxy) {
            this.proxyId = restoredProxy;
            this.receive({
              type: "client_register_response",
              protocolVersion: RELAY_CONTROL_PROTOCOL_VERSION,
              status: offline.has(restoredProxy) ? "proxy_offline" : "restored",
              proxyId: restoredProxy,
              bindingId: "binding-" + sockets.indexOf(this),
              e2eeRequired: false,
            });
            break;
          }
          this.receive({
            type: "client_register_response",
            protocolVersion: RELAY_CONTROL_PROTOCOL_VERSION,
            status: "new",
          });
          break;
        case "proxy_list_request":
          this.list(requestId);
          break;
        case "proxy_select":
          if (manualSelection) return;
          this.proxyId = msg.proxyId;
          this.receive({
            type: "proxy_select_response",
            requestId,
            success: true,
            proxyId: msg.proxyId,
            bindingId: "binding-" + sockets.indexOf(this),
            e2eeRequired: false,
          });
          break;
        case "session_list_request":
          this.envelope("session_list", {
            sessions: [
              {
                sessionId,
                kind: "agent",
                mode: "pty",
                state: working.has(this.proxyId) ? "working" : "idle",
                provider: "claude",
                ptyOwner: "proxy-hosted",
                lastActive: 1,
                cwd: "/" + this.proxyId,
              },
            ],
          });
          break;
        case "session_subscribe":
          this.receive({
            type: "session_snapshot",
            requestId,
            sessionId,
            outputSeq: 0,
            cols: 80,
            rows: 24,
            data: this.proxyId,
          });
          break;
        case "proxy_info_request":
          this.receive({
            type: "proxy_info",
            requestId,
            homePath: "/home/" + this.proxyId,
            agentCli: {},
          });
          break;
        case "session_history_request":
          this.receive({
            type: "session_history_response",
            requestId,
            success: true,
            sessions: [],
          });
          break;
        case "agent_status_request":
          this.receive({ type: "agent_status_response", requestId, statuses: [] });
          break;
        case "preview_list_request":
        case "device_preview_list_request":
          this.receive({
            type: msg.type.replace("request", "response"),
            scope,
            requestId,
            epoch: "e",
            revision: 1,
            previews: [],
          });
          break;
      }
    });
  }
}

function App() {
  useRelaySetup();
  const selected = useAppStore((s) => s.selectedProxyId);
  return (
    <PtyKeepAliveProvider>
      {selected && <PtyKeepAliveViewport sessionId={sessionId} />}
    </PtyKeepAliveProvider>
  );
}

async function start() {
  const view = render(<App />);
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(sockets).toHaveLength(1);
  expect(useAppStore.getState().connected).toBe(true);
  return view;
}

function openChatRoute(path: string) {
  const router = createMemoryRouter(
    [
      { path: "/chat/:id", element: <ChatPage /> },
      { path: "/sessions", element: <div /> },
    ],
    { initialEntries: [path] },
  );
  render(
    <TooltipProvider>
      <PtyKeepAliveProvider>
        <RouterProvider router={router} />
      </PtyKeepAliveProvider>
    </TooltipProvider>,
  );
  return router;
}

async function visit(proxyId: string, warm = false) {
  const onBound = vi.fn();
  await act(async () => {
    const visited = switchProxy(proxyId, proxyId, onBound);
    if (warm) {
      expect(onBound).toHaveBeenCalledOnce();
      expect(useAppStore.getState()).toMatchObject({
        selectedProxyId: proxyId,
        proxySwitchTarget: null,
      });
      expect(relayClientRef).toBe(useProxyRuntimes.getState().get(proxyId)?.relay);
      expect(wsManagerRef).toBe(useProxyRuntimes.getState().get(proxyId)?.ws);
      expect(useSessionStore.getState().sessions[0]?.cwd).toBe("/" + proxyId);
    }
    await visited;
  });
  expect(onBound).toHaveBeenCalledOnce();
  await act(async () => vi.advanceTimersByTimeAsync(50));
  expect(useAppStore.getState()).toMatchObject({
    selectedProxyId: proxyId,
    connected: true,
    proxyOnline: true,
  });
  expect(useFileStore.getState().homePath).toBe("/home/" + proxyId);
  const refs = Reflect.get(globalThis, "__devAnywhereRelayRuntime");
  expect(refs.wsManagerRef).toBe(wsManagerRef);
  expect(refs.relayClientRef).toBe(relayClientRef);
}

function queueFollowup() {
  useChatStore.getState().addUserMessage(sessionId, {
    id: "queued-1",
    role: "user",
    text: "do this next",
    isPartial: false,
    timestamp: Date.now(),
    toolCalls: [],
    deliveryStatus: "queued",
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", TestSocket);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  preflight.mockResolvedValue({ ...browserSession, openDevelopment: true });
  forget.mockResolvedValue(undefined);
  logout.mockResolvedValue(undefined);
  localStorage.clear();
  sessionStorage.clear();
  history.replaceState(null, "", "#/");
});
afterEach(() => {
  cleanup();
  sockets.length = 0;
  screens.clear();
  offline.clear();
  working.clear();
  manualSelection = false;
  restoredProxy = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

describe("warm proxy slots", () => {
  it("keeps an unpaired chat usable without a Git button, probe or idle refresh", async () => {
    renderHook(() => useRelaySetup());
    await act(async () => vi.advanceTimersByTimeAsync(1));
    await visit("a");
    expect(relayClientRef?.e2eeActive).toBe(false);
    const probe = vi.spyOn(relayClientRef!, "requestSourceControlStatus");
    openChatRoute("/chat/same?mode=pty&proxy=a");
    await act(async () => vi.advanceTimersByTimeAsync(50));
    expect(screens.get("a")).toBeDefined();
    expect(document.querySelector('[data-slot="source-control-trigger"]')).toBeNull();
    act(() => {
      const { updateSessionState } = useSessionStore.getState();
      updateSessionState(sessionId, "working");
      updateSessionState(sessionId, "idle");
    });
    await act(async () => vi.advanceTimersByTimeAsync(10_500));
    expect(probe).not.toHaveBeenCalled();
    expect(sockets[0].requests.some((msg) => msg.type.startsWith("source_control_"))).toBe(false);
  });

  it("keeps Git probes and the full reader on their owning chat while the PTY stays alive", async () => {
    renderHook(() => useRelaySetup());
    await act(async () => vi.advanceTimersByTimeAsync(1));
    for (const id of ["a", "b", "c"]) await visit(id);
    // TestSocket records JSON. Simulate the two paired slots only in this test.
    for (const id of ["a", "b"]) {
      vi.spyOn(useProxyRuntimes.getState().get(id)!.ws, "e2eeActive", "get").mockReturnValue(true);
    }
    const [a, b, c] = sockets;
    const router = openChatRoute("/chat/same?mode=pty&proxy=a");
    await act(async () => vi.advanceTimersByTimeAsync(50));
    const probe = (socket: TestSocket) => socket.sent("source_control_status_request");
    const reply = (request: Request, totalChangedCount: number) => ({
      type: "source_control_status_response",
      requestId: request.requestId,
      sessionId,
      available: true,
      staged: [],
      unstaged: [],
      commits: [],
      totalChangedCount,
    });
    const trigger = () =>
      document.querySelector<HTMLButtonElement>('[data-slot="source-control-trigger"]')!;
    expect(probe(a)).toMatchObject([{ sessionId, includeStats: false, commitLimit: 0 }]);
    expect(probe(b)).toHaveLength(0);
    expect(probe(c)).toHaveLength(0);
    await act(async () => a.receive(reply(probe(a)[0], 3)));
    expect(trigger().textContent).toBe("3");
    const pty = screens.get("a")!;
    await act(async () => {
      trigger().click();
      await vi.dynamicImportSettled();
    });
    expect(probe(a)[1]).toMatchObject({ sessionId, includeStats: true });
    expect(pty.dispose).not.toHaveBeenCalled();
    expect(screens.get("a")).toBe(pty);
    await act(async () => router.navigate("/chat/same?mode=pty&proxy=b"));
    await act(async () => vi.advanceTimersByTimeAsync(50));
    expect(probe(b)).toMatchObject([{ sessionId, includeStats: false, commitLimit: 0 }]);
    await act(async () => {
      b.receive(reply(probe(b)[0], 5));
      a.receive(reply(probe(a)[1], 99));
    });
    expect(trigger().textContent).toBe("5");
    expect(trigger()).toHaveAttribute("aria-expanded", "false");
    await act(async () => router.navigate(-1));
    await act(async () => vi.advanceTimersByTimeAsync(50));
    expect(trigger().textContent).toBe("3");
    expect(trigger()).toHaveAttribute("aria-expanded", "true");
    expect(probe(a).at(-1)).toMatchObject({ includeStats: true });
    expect(screens.get("a")).toBe(pty);
    expect(pty.dispose).not.toHaveBeenCalled();
    expect(a.sent("session_subscribe")).toHaveLength(1);
  });

  it("honors an explicit machine on cold start ahead of the saved selection and duplicate session IDs", async () => {
    const path = "/chat/same?mode=pty&proxy=b";
    localStorage.setItem(STORAGE_KEYS.proxyId, "a");
    history.replaceState(null, "", "#" + path);
    renderHook(() => useRelaySetup());
    openChatRoute(path);
    await act(async () => vi.advanceTimersByTimeAsync(50));
    await act(async () => vi.advanceTimersByTimeAsync(50));
    expect(sockets).toHaveLength(1);
    expect(sockets[0].sent("proxy_select").map((m) => m.proxyId)).toEqual(["b"]);
    expect(useAppStore.getState().selectedProxyId).toBe("b");
    expect(localStorage.getItem(STORAGE_KEYS.proxyId)).toBe("b");
    expect(screens.get("b")?.text).toBe("b");
  });

  it("switches before rendering a linked session and uses the original PTY on back navigation", async () => {
    renderHook(() => useRelaySetup());
    await act(async () => vi.advanceTimersByTimeAsync(1));
    await visit("a");
    await visit("b");
    const [a, b] = sockets;
    const router = openChatRoute("/chat/same?mode=pty&proxy=a");
    expect(useAppStore.getState().selectedProxyId).toBe("a");
    expect(b.sent("session_resources_request")).toHaveLength(0);
    expect(b.sent("session_subscribe")).toHaveLength(0);
    await act(async () => vi.advanceTimersByTimeAsync(50));
    const first = screens.get("a")!;
    expect(first.text).toBe("a");
    await act(async () => router.navigate("/chat/same?mode=pty&proxy=b"));
    expect(useAppStore.getState().selectedProxyId).toBe("b");
    await act(async () => vi.advanceTimersByTimeAsync(50));
    act(() => a.frame(1, "!"));
    await act(async () => vi.advanceTimersByTimeAsync(50));
    expect(first.text).toBe("a!");
    await act(async () => router.navigate(-1));
    expect(useAppStore.getState().selectedProxyId).toBe("a");
    expect(screens.get("a")).toBe(first);
    expect(first.text).toBe("a!");
    for (const socket of sockets) {
      expect(socket.sent("proxy_select")).toHaveLength(1);
      expect(socket.sent("session_subscribe")).toHaveLength(1);
    }
    await act(async () => switchProxy("b", "b", () => void router.navigate("/sessions")));
    expect(useAppStore.getState().selectedProxyId).toBe("b");
    expect(router.state.location.pathname).toBe("/sessions");
  });

  it("does not display the current machine's duplicate session or retry forever when a link fails", async () => {
    renderHook(() => useRelaySetup());
    await act(async () => vi.advanceTimersByTimeAsync(1));
    await visit("a");
    manualSelection = true;
    const router = openChatRoute("/chat/same?mode=pty&proxy=b");
    await act(async () => vi.advanceTimersByTimeAsync(5));
    const [a, b] = sockets;
    await act(async () => {
      b.receive({
        type: "proxy_select_response",
        requestId: b.sent("proxy_select")[0].requestId,
        success: false,
        error: "unavailable",
      });
    });
    await act(async () => vi.advanceTimersByTimeAsync(50));
    expect(document.querySelector("a")?.textContent).toBe("选择开发机");
    expect(sockets).toHaveLength(2);
    expect(a.sent("session_resources_request")).toHaveLength(0);
    expect(a.sent("session_subscribe")).toHaveLength(0);
    expect(useAppStore.getState().selectedProxyId).toBe("a");
    await act(async () => router.navigate("/chat/same?mode=pty"));
    await act(async () => vi.advanceTimersByTimeAsync(50));
    expect(screens.get("a")?.text).toBe("a");
  });

  it("keeps three separate live bindings and terminals, then evicts only the least recently visited owner", async () => {
    const { container } = await start();
    await visit("a");
    const a = useProxyRuntimes.getState().get("a")!;
    const scope = a.relay.getPreviewScope()!;
    const first = screens.get("a")!;
    expect(first.text).toBe("a");
    expect(first.canInput?.()).toBe(true);
    await visit("b");
    await visit("c");
    expect(new Set(sockets.map((s) => s.sent("client_register")[0].clientId)).size).toBe(3);
    expect(first.canFocus?.()).toBe(false);
    expect(first.canInput?.()).toBe(false);
    const [socketA, socketB, socketC] = sockets;
    act(() => {
      socketA.frame(2, "2");
      socketA.frame(1, "1");
      socketB.frame(1, "B");
      socketA.envelope("user_input", { text: "from A", messageId: "user-a" });
      socketA.envelope("assistant_message", {
        turnId: "turn-a",
        revision: 1,
        text: "A only",
        status: "streaming",
      });
      socketA.receive({
        type: "turn_result",
        sessionId,
        success: true,
        isError: false,
        result: "A only",
      });
      socketA.envelope("tool_use_request", {
        toolId: "req-a",
        toolName: "Bash",
        parameters: { command: "pwd" },
      });
      socketA.receive({
        type: "agent_status",
        sessionId,
        payload: { provider: "claude", phase: "thinking", seq: 1, updatedAt: 7 },
      });
      socketA.receive({
        type: "pty_state",
        sessionId,
        payload: { state: PtySemanticState.WORKING, seq: 1, title: "waiting" },
      });
    });
    await act(async () => vi.advanceTimersByTimeAsync(50));
    expect(first.text).toBe("a12");
    expect(screens.get("b")?.text).toBe("bB");
    expect(screens.get("c")?.text).toBe("c");
    expect(useChatStore.getState().bySessionId.same).toBeUndefined();
    expect(useSessionStore.getState().agentStatusBySessionId.same).toBeUndefined();
    await visit("a", true);
    expect(previewController.isActive(a.relay, scope)).toBe(true);
    expect(a.relay.getPreviewScope()).toBe(scope);
    expect(screens.get("a")).toBe(first);
    expect(first.canInput?.()).toBe(true);
    expect(useChatStore.getState().bySessionId.same).toMatchObject({
      messages: expect.arrayContaining([
        expect.objectContaining({ text: "from A", role: "user" }),
        expect.objectContaining({ text: "A only" }),
      ]),
      pendingApprovals: [expect.objectContaining({ status: "pending" })],
      turnCompletionVersion: 1,
    });
    expect(useSessionStore.getState().agentStatusBySessionId.same.phase).toBe("thinking");
    expect(useSessionStore.getState().ptyStateBySessionId.same.title).toBe("waiting");
    await visit("b", true);
    await visit("c", true);
    await visit("a", true);
    expect(sockets).toHaveLength(3);
    for (const socket of sockets) {
      expect(socket.sent("proxy_select")).toHaveLength(1);
      expect(socket.sent("session_subscribe")).toHaveLength(1);
      expect(socket.sent("terminal_resize_request")).toHaveLength(0);
    }
    const b = useProxyRuntimes.getState().get("b")!;
    await visit("d");
    expect(socketB.readyState).toBe(TestSocket.CLOSED);
    expect(socketA.readyState).toBe(TestSocket.OPEN);
    expect(socketC.readyState).toBe(TestSocket.OPEN);
    expect(b.relay.getPreviewScope()).toBeNull();
    expect(b.context.session.getState().sessions).toEqual([]);
    expect(screens.get("b")?.dispose).toHaveBeenCalledOnce();
    expect(first.dispose).not.toHaveBeenCalled();
    expect(container.querySelectorAll('[data-slot="pty-keepalive-entry"]')).toHaveLength(3);
    expect(container.querySelector('[data-proxy-id="b"]')).toBeNull();
  });
  it("keeps the foreground intact when registration succeeds but selection fails", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("pointer: coarse"),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    useAppStore.setState({ inputModePreference: "auto" });
    await start();
    await visit("a");
    const first = wsManagerRef;
    const original = screens.get("a")!;
    manualSelection = true;
    const onBound = vi.fn();
    await act(async () => {
      const switching = switchProxy("b", "b", onBound);
      expect(original.canInput?.()).toBe(false);
      expect(original.canFocus?.()).toBe(false);
      const enter = new KeyboardEvent("keydown", {
        key: "Enter",
        code: "Enter",
        cancelable: true,
        bubbles: true,
      });
      document.body.dispatchEvent(enter);
      expect(enter.defaultPrevented).toBe(false);
      expect(sockets[0].sent("remote_input_raw")).toEqual([]);
      await vi.advanceTimersByTimeAsync(5);
      sockets[0].receive({ type: "proxy_info", homePath: "/still-a", agentCli: {} });
      expect(useFileStore.getState().homePath).toBe("/still-a");
      expect(wsManagerRef).toBe(first);
      const b = sockets[1];
      b.receive({
        type: "proxy_select_response",
        requestId: b.sent("proxy_select")[0].requestId,
        success: false,
        error: "unavailable",
      });
      await switching;
    });
    expect(onBound).not.toHaveBeenCalled();
    expect(wsManagerRef).toBe(first);
    expect(useAppStore.getState()).toMatchObject({ selectedProxyId: "a", proxySwitchTarget: null });
    expect(useProxyRuntimes.getState().size).toBe(1);
    expect(sockets[1].readyState).toBe(TestSocket.CLOSED);
    expect(screens.get("a")).toBe(original);
    expect(original.canInput?.()).toBe(true);
    expect(sockets[0].sent("session_subscribe")).toHaveLength(1);
    const enter = new KeyboardEvent("keydown", {
      key: "Enter",
      code: "Enter",
      cancelable: true,
      bubbles: true,
    });
    act(() => {
      document.body.dispatchEvent(enter);
    });
    expect(enter.defaultPrevented).toBe(true);
    expect(sockets[0].sent("remote_input_raw")).toMatchObject([{ sessionId, data: "\r" }]);
  });

  it("keeps all three slots, bindings and screens if the fourth admission fails", async () => {
    await start();
    for (const id of ["a", "b", "c"]) await visit(id);
    const before = useProxyRuntimes.getState();
    manualSelection = true;
    await act(async () => {
      const switching = switchProxy("d", "d", vi.fn());
      await vi.advanceTimersByTimeAsync(5);
      const d = sockets[3];
      expect(useProxyRuntimes.getState()).toBe(before);
      d.receive({
        type: "proxy_select_response",
        requestId: d.sent("proxy_select")[0].requestId,
        success: false,
        error: "unavailable",
      });
      await switching;
    });
    expect(sockets[3].readyState).toBe(TestSocket.CLOSED);
    for (const [id, slot] of before) {
      expect(slot.relay.getBoundProxyId()).toBe(id);
      expect(screens.get(id)?.dispose).not.toHaveBeenCalled();
      await visit(id, true);
    }
  });

  it.each(["draft", "attachment", "quote", "queued"])(
    "evicts the oldest unprotected slot before a machine with an unsent %s",
    async (kind) => {
      await start();
      await visit("a");
      const chat = useChatStore.getState();
      if (kind === "draft") chat.setInputDraft(sessionId, "unfinished");
      if (kind === "attachment")
        chat.addDraftAttachment(sessionId, {
          id: "f",
          kind: "file",
          path: "/f",
          file: new File([], "f"),
        });
      if (kind === "quote") chat.setQuotedMessage(sessionId, { from: "assistant", text: "quote" });
      if (kind === "queued") queueFollowup();
      await visit("b");
      useChatStore.getState().setInputDraft(sessionId, "  ");
      await visit("c");
      await visit("d");
      expect([...useProxyRuntimes.getState().keys()]).toEqual(["a", "c", "d"]);
      expect(sockets[1].readyState).toBe(TestSocket.CLOSED);
      expect(screens.get("a")?.dispose).not.toHaveBeenCalled();
      await visit("a", true);
    },
  );

  it("restores just unsent input after a forced eviction and flushes it once on a fresh idle", async () => {
    await start();
    const hint = vi.spyOn(toast, "info");
    working.add("a");
    await visit("a");
    const chat = useChatStore.getState();
    const file = new File(["a"], "note");
    chat.appendAssistantText(sessionId, "old history");
    chat.setInputDraft(sessionId, "  unsent\n");
    chat.addDraftAttachment(sessionId, { id: "file", kind: "file", path: "/note", file });
    chat.setQuotedMessage(sessionId, { from: "assistant", text: "quote" });
    queueFollowup();
    for (const id of ["b", "c"]) {
      await visit(id);
      useChatStore.getState().setInputDraft(sessionId, "draft " + id);
    }
    await visit("d");
    expect(sockets[0].readyState).toBe(TestSocket.CLOSED);
    expect(screens.get("a")?.dispose).toHaveBeenCalledOnce();
    expect(hint).toHaveBeenCalledWith(expect.stringMatching(/a.*切回/));
    expect(useChatStore.getState().bySessionId.same).toBeUndefined();
    await visit("a");
    expect(useChatStore.getState().bySessionId.same).toMatchObject({
      inputDraft: "  unsent\n",
      draftAttachments: [{ id: "file", file }],
      quotedMessage: { text: "quote" },
      messages: [{ id: "queued-1", deliveryStatus: "queued" }],
    });
    const reopened = sockets[4];
    expect(reopened.sent("user_input")).toHaveLength(0);
    act(() => reopened.envelope("session_status", { sessionId, state: "idle", lastActive: 3 }));
    expect(reopened.sent("user_input")).toHaveLength(1);
    expect(useSessionStore.getState().sessions[0].state).toBe("working");
    // The optimistic working timestamp comes from the browser. A newer Proxy
    // event is valid even if its clock is behind the browser's.
    act(() => reopened.envelope("session_status", { sessionId, state: "idle", lastActive: 2 }));
    expect(useSessionStore.getState().sessions[0].state).toBe("working");
    act(() => reopened.envelope("session_status", { sessionId, state: "idle", lastActive: 4 }));
    expect(useSessionStore.getState().sessions[0].state).toBe("idle");
    expect(reopened.sent("user_input")).toHaveLength(1);
    await visit("b", true);
    expect(useChatStore.getState().bySessionId.same.inputDraft).toBe("draft b");
  });

  it.each(["removal", "logout", "revocation"])("forgets a displaced draft on %s", async (event) => {
    await start();
    for (const id of ["a", "b", "c"]) {
      await visit(id);
      useChatStore.getState().setInputDraft(sessionId, id);
    }
    await visit("d");
    if (event === "removal") {
      act(() => {
        applyExplicitProxyRemovalState("a");
      });
    } else {
      await act(async () => {
        if (event === "logout") await logoutRelayClient();
        else sockets[2].close(RelayCloseCode.CLIENT_KICKED, "auth_revoked");
        await reconnectRelayClient(undefined, "new-session");
        await vi.advanceTimersByTimeAsync(50);
      });
    }
    await visit("a");
    expect(useChatStore.getState().bySessionId.same).toBeUndefined();
  });

  it("retains 16 evicted machines' drafts and warns when that limit is exceeded", async () => {
    renderHook(() => useRelaySetup());
    await act(async () => vi.advanceTimersByTimeAsync(1));
    const warn = vi.spyOn(toast, "warning");
    for (let i = 0; i < 20; i++) {
      await visit("machine-" + i);
      useChatStore.getState().setInputDraft(sessionId, "draft " + i);
    }
    expect(useProxyRuntimes.getState().size).toBe(3);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("machine-0"));
    await visit("machine-1");
    expect(useChatStore.getState().bySessionId.same.inputDraft).toBe("draft 1");
    await visit("machine-0");
    expect(useChatStore.getState().bySessionId.same).toBeUndefined();
  });

  it("never sends a queued follow-up from a rejected background idle snapshot", async () => {
    await start();
    working.add("a");
    await visit("a");
    const original = useSessionStore.getState().sessions[0];
    queueFollowup();
    await visit("b");
    const a = sockets[0];
    const ctx = useProxyRuntimes.getState().get("a")!.context;
    const idle = { sessions: [{ ...original, state: "idle" }] };
    act(() => a.envelope("session_list", idle, Date.now() - 1000));
    act(() => a.envelope("session_status", { sessionId, state: "idle", lastActive: 0 }));
    expect(a.sent("user_input")).toHaveLength(0);
    expect(ctx.chat.getState().bySessionId.same.messages[0].deliveryStatus).toBe("queued");
    vi.spyOn(useProxyRuntimes.getState().get("a")!.relay, "sendEnvelope").mockReturnValueOnce(
      false,
    );
    act(() => a.envelope("session_list", idle));
    expect(ctx.chat.getState().bySessionId.same.messages[0].deliveryStatus).toBe("queued");
    expect(ctx.session.getState().sessions[0].state).toBe("idle");
    act(() => a.envelope("session_list", idle));
    expect(a.sent("user_input")).toHaveLength(1);
    expect(ctx.session.getState().sessions[0].state).toBe("working");
    expect(useSessionStore.getState().sessions[0].state).toBe("idle");
    expect(sockets[1].sent("user_input")).toHaveLength(0);
  });

  it("retains newer activity when a delayed list also contains fresh metadata", async () => {
    await start();
    await visit("a");
    const session = useSessionStore.getState().sessions[0];
    const [a] = sockets;
    act(() => a.envelope("session_status", { sessionId, state: "working", lastActive: 10 }));
    queueFollowup();
    act(() =>
      a.envelope("session_list", {
        sessions: [{ ...session, name: "renamed", state: "idle", lastActive: 9 }],
      }),
    );
    expect(a.sent("user_input")).toHaveLength(0);
    expect(useSessionStore.getState().sessions[0]).toMatchObject({
      name: "renamed",
      state: "working",
      lastActive: 10,
    });
    act(() => a.envelope("session_status", { sessionId, state: "idle", lastActive: 11 }));
    expect(a.sent("user_input")).toHaveLength(1);
  });

  it("releases the previous Remote Desktop client when a hot binding takes over", async () => {
    await start();
    await visit("a");
    await visit("b");
    const desktop = renderHook(useRemoteDesktopClient, {
      wrapper: function DesktopHost({ children }: { children: ReactNode }) {
        const scope = usePreviewStore((s) => s.authoritative?.scope);
        return <RemoteDesktopBinding scope={scope ?? null}>{children}</RemoteDesktopBinding>;
      },
    });
    const previous = desktop.result.current!;
    const dispose = vi.spyOn(previous, "dispose");
    await visit("a", true);
    expect(dispose).toHaveBeenCalledOnce();
    expect(desktop.result.current).not.toBe(previous);
    expect(sockets[1].readyState).toBe(TestSocket.OPEN);
  });

  it("clears preview images on the relay that created the old binding", async () => {
    await start();
    await visit("a");
    const scope = relayClientRef!.getPreviewScope()!;
    const clearA = vi.spyOn(relayClientRef!, "clearImages");
    const host = render(<MediaPreviewHost scope={scope}>{null}</MediaPreviewHost>);
    await visit("b");
    const clearB = vi.spyOn(relayClientRef!, "clearImages");
    host.rerender(
      <MediaPreviewHost scope={relayClientRef!.getPreviewScope()}>{null}</MediaPreviewHost>,
    );
    expect(clearA).toHaveBeenCalledWith(scope);
    expect(clearB).not.toHaveBeenCalled();
  });

  it("keeps same-named session permissions independent across eviction, reopen and explicit removal", async () => {
    await start();
    const keyA = sessionPreferenceKey("a", sessionId)!;
    const keyB = sessionPreferenceKey("b", sessionId)!;
    const enable = (key: string) => {
      useSessionStore.getState().setPtyAutoYes(key, true);
      useSessionStore.getState().setVoiceAutoStart(key, true);
    };
    await visit("a");
    enable(keyA);
    await visit("b");
    expect(useSessionStore.getState().ptyAutoYesBySessionKey).toEqual({});
    enable(keyB);
    await visit("c");
    await visit("d");
    await visit("a");
    expect(useSessionStore.getState().ptyAutoYesBySessionKey).toEqual({ [keyA]: true });
    expect(useSessionStore.getState().voiceAutoStartBySessionKey).toEqual({ [keyA]: true });
    act(() => {
      applyExplicitProxyRemovalState("b");
    });
    expect(JSON.parse(sessionStorage.getItem(STORAGE_KEYS.ptyAutoYesSessions)!)).toEqual({
      [keyA]: true,
    });
    expect(JSON.parse(localStorage.getItem(STORAGE_KEYS.voicePilotAutoStartSessions)!)).toEqual({
      [keyA]: true,
    });
  });

  it("adopts the only cold-start socket and keeps the saved machine in the ordinary LRU", async () => {
    localStorage.setItem(STORAGE_KEYS.proxyId, "a");
    await start();
    await act(async () => vi.advanceTimersByTimeAsync(50));
    expect(sockets).toHaveLength(1);
    expect(useAppStore.getState().selectedProxyId).toBe("a");
    expect(useProxyRuntimes.getState().get("a")?.ws).toBe(wsManagerRef);
    expect(screens.get("a")?.text).toBe("a");
    await visit("b");
    await visit("c");
    await visit("d");
    expect(sockets[0].readyState).toBe(TestSocket.CLOSED);
    expect(screens.get("a")?.dispose).toHaveBeenCalledOnce();
    expect(useProxyRuntimes.getState().size).toBe(3);
  });

  it("does not query or subscribe to a sleeping saved binding until it comes online", async () => {
    localStorage.setItem(STORAGE_KEYS.proxyId, "a");
    restoredProxy = "a";
    offline.add("a");
    await start();
    const [a] = sockets;
    expect(useAppStore.getState()).toMatchObject({
      selectedProxyId: "a",
      connected: true,
      proxyOnline: false,
    });
    expect(a.sent("session_list_request")).toHaveLength(0);
    expect(a.sent("session_subscribe")).toHaveLength(0);
    offline.clear();
    await act(async () =>
      a.receive({ type: "proxy_online", proxyId: "a", bindingId: "resumed", e2eeRequired: false }),
    );
    await act(async () => vi.advanceTimersByTimeAsync(50));
    expect(a.sent("proxy_select")).toHaveLength(0);
    expect(a.sent("session_subscribe")).toHaveLength(1);
    expect(screens.get("a")?.text).toBe("a");
  });

  it("resubscribes a hidden terminal exactly once when the server rotates its actual binding", async () => {
    await start();
    await visit("a");
    await visit("b");
    const [a, b] = sockets;
    const original = screens.get("a")!;
    await act(async () =>
      a.receive({
        type: "proxy_online",
        proxyId: "a",
        bindingId: "new-binding",
        e2eeRequired: false,
      }),
    );
    await act(async () => vi.advanceTimersByTimeAsync(100));
    expect(a.sent("session_subscribe")).toHaveLength(2);
    expect(b.sent("session_subscribe")).toHaveLength(1);
    expect(original.canFocus?.()).toBe(false);
    await visit("a", true);
    expect(a.sent("session_subscribe")).toHaveLength(2);
    expect(screens.get("a")).toBe(original);
  });

  it("exposes a consistent foreground to synchronous selection and store observers", async () => {
    await start();
    await visit("a");
    await visit("b");
    const observed: unknown[] = [];
    const capture = () =>
      observed.push([
        useAppStore.getState().selectedProxyId,
        relayClientRef?.getBoundProxyId(),
        previewController.getActiveScope()?.proxyId,
        useSessionStore.getState().ownerProxyId,
        useFileStore.getState().homePath,
      ]);
    const stopApp = useAppStore.subscribe((next, old) => {
      if (next.selectedProxyId !== old.selectedProxyId) capture();
    });
    const stopSession = useSessionStore.subscribe(capture);
    try {
      await visit("a", true);
    } finally {
      stopApp();
      stopSession();
    }
    expect(observed).toHaveLength(2);
    for (const view of observed) expect(view).toEqual(["a", "a", "a", "a", "/home/a"]);
  });

  it("settles the removal ACK even when it retires its own socket", async () => {
    await start();
    await visit("a");
    const [a] = sockets;
    offline.add("a");
    await act(async () => a.receive({ type: "proxy_offline", proxyId: "a" }));
    await act(async () => {
      const removing = relayClientRef!.removeOfflineProxy("a");
      const { requestId } = a.sent("proxy_remove")[0];
      a.receive({ type: "proxy_remove_response", requestId, proxyId: "a", success: true });
      await expect(removing).resolves.toMatchObject({ success: true });
    });
    expect(screens.get("a")?.dispose).toHaveBeenCalledOnce();
    expect(useAppStore.getState().selectedProxyId).toBeNull();
    expect(a.readyState).toBe(TestSocket.CLOSED);
    expect(navigate).toHaveBeenCalledWith("/");
  });

  it("discards a late binding ACK when the target is removed during selection", async () => {
    await start();
    await visit("a");
    const [a] = sockets;
    manualSelection = true;
    const onBound = vi.fn();
    await act(async () => {
      const attempt = switchProxy("b", "b", onBound);
      await vi.advanceTimersByTimeAsync(5);
      const b = sockets[1];
      const { requestId } = b.sent("proxy_select")[0];
      b.receive({
        type: "proxy_select_response",
        requestId,
        success: true,
        proxyId: "b",
        bindingId: "removed",
        e2eeRequired: false,
      });
      a.receive({ type: "proxy_removed", proxyId: "b" });
      await attempt;
    });
    expect(onBound).not.toHaveBeenCalled();
    expect(sockets[1].readyState).toBe(TestSocket.CLOSED);
    expect(useProxyRuntimes.getState().size).toBe(1);
    expect(useAppStore.getState()).toMatchObject({ selectedProxyId: "a", proxySwitchTarget: null });
    expect(relayClientRef?.getBoundProxyId()).toBe("a");
  });

  it("keeps authenticated E2EE channels usable across hot visits, including background binary traffic", async () => {
    vi.useRealTimers();
    manualSelection = true;
    vi.stubGlobal("location", new URL("https://relay/#/"));
    installIdentityStorage();
    const identity = await getOrCreateBrowserIdentity();
    const { deviceId, networkId } = browserSession;
    await registerBrowserIdentity(identity, deviceId, networkId);
    preflight.mockResolvedValue(browserSession);
    renderHook(() => useRelaySetup());
    await act(async () => vi.waitFor(() => expect(useAppStore.getState().connected).toBe(true)));

    const bind = async (proxyId: string) => {
      const selecting = switchProxy(proxyId, proxyId, vi.fn());
      await vi.waitFor(() =>
        expect(sockets.at(-1)?.sent("proxy_select")[0]?.proxyId).toBe(proxyId),
      );
      const socket = sockets.at(-1)!;
      const signing = generateKeyPairSync("ed25519");
      const agreement = generateKeyPairSync("x25519");
      const spki = { type: "spki", format: "der" } as const;
      const self = { networkId, deviceId: "device-" + proxyId, proxyId };
      socket.receive({
        type: "proxy_select_response",
        requestId: socket.sent("proxy_select")[0].requestId,
        success: true,
        proxyId,
        bindingId: "binding-" + proxyId,
        clientDeviceId: deviceId,
        networkId,
        e2eeRequired: true,
        peerDevice: {
          deviceId: self.deviceId,
          authEpoch: 1,
          ed25519PublicKey: signing.publicKey.export(spki).toString("base64url"),
          x25519PublicKey: agreement.publicKey.export(spki).toString("base64url"),
        },
      });
      await vi.waitFor(() => expect(socket.sent("e2ee_init")).toHaveLength(1));
      const init = E2eeVerifiedInitSchema.parse({
        ...socket.sent("e2ee_init")[0],
        clientId: socket.sent("client_register")[0].clientId,
        e2eeRequired: true,
        peerDevice: {
          deviceId,
          authEpoch: 1,
          ed25519PublicKey: identity.ed25519PublicKey,
          x25519PublicKey: identity.x25519PublicKey,
        },
      });
      const { ack, channel } = await acceptE2ee(init, self, (text) =>
        sign(null, Buffer.from(text), signing.privateKey).toString("base64url"),
      );
      socket.receive(ack);
      await selecting;
      expect(wsManagerRef?.secureDesktopTransport).toBe(true);
      return channel;
    };
    const frame = vi.fn();
    await act(async () => {
      const a = await bind("a");
      const manager = wsManagerRef!;
      const unsubscribe = manager.subscribeBinary(sessionId, frame);
      const b = await bind("b");
      try {
        const sealed = await a.seal(encodeBinaryFrame(sessionId, 7, new Uint8Array([11, 22])));
        sockets[0].dispatchEvent(new MessageEvent("message", { data: sealed.buffer }));
        await vi.waitFor(() => expect(frame).toHaveBeenCalledWith(new Uint8Array([11, 22]), 7));
        const bound = vi.fn();
        const switched = switchProxy("a", "a", bound);
        expect(bound).toHaveBeenCalledOnce();
        expect(wsManagerRef).toBe(manager);
        expect(wsManagerRef?.secureDesktopTransport).toBe(true);
        await switched;
        expect(sockets.map((socket) => socket.sent("e2ee_init").length)).toEqual([1, 1]);
        expect(sockets.map((socket) => socket.sent("proxy_select").length)).toEqual([1, 1]);
      } finally {
        unsubscribe();
        a.destroy();
        b.destroy();
      }
    });
  });

  it("revokes device stream access on demotion without invalidating the preview snapshot", async () => {
    await start();
    await visit("a");
    const a = useProxyRuntimes.getState().get("a")!;
    const scope = a.relay.getPreviewScope()!;
    const snapshot = a.context.web.getState().authoritative;
    const request = vi.spyOn(a.relay, "requestDevicePreviewStream").mockResolvedValue({
      previewId: "p1",
      success: true,
      leaseId: "lease",
      url: "wss://stream",
      expiresAt: Date.now() + 60_000,
      controlMode: "controller",
      grantEpoch: 1,
    });
    const controller = previewController;
    const access = await controller.requestDevicePreviewStream(scope, "p1", { format: "jpeg" });
    expect(access?.signal.aborted).toBe(false);
    await visit("b");
    expect(access?.signal.aborted).toBe(true);
    await expect(
      controller.requestDevicePreviewStream(scope, "p1", { format: "jpeg" }),
    ).resolves.toBeNull();
    expect(request).toHaveBeenCalledOnce();
    await visit("a", true);
    expect(previewController).toBe(controller);
    expect(controller.isActive(a.relay, scope)).toBe(true);
    expect(a.context.web.getState().authoritative).toBe(snapshot);
    expect(
      (await controller.requestDevicePreviewStream(scope, "p1", { format: "jpeg" }))?.signal
        .aborted,
    ).toBe(false);
  });

  it("keeps a delayed first page and newer live chat output when the route unmounts on demotion", async () => {
    await start();
    await visit("a");
    const [a] = sockets;
    function Route() {
      return useAppStore((s) => s.selectedProxyId) === "a" ? (
        <ChatJsonView sessionId={sessionId} />
      ) : null;
    }
    render(<Route />);
    await act(async () => vi.advanceTimersByTimeAsync(1));
    const { requestId } = a.sent("session_messages_request")[0];
    await visit("b");
    await act(async () => {
      a.envelope("assistant_message", {
        turnId: "live",
        revision: 1,
        text: "background",
        status: "streaming",
      });
      a.receive({
        type: "turn_result",
        sessionId,
        success: true,
        isError: false,
        result: "background",
      });
      a.receive({
        type: "session_history_messages",
        requestId,
        sessionId,
        messages: [{ role: "user", text: "earlier", timestamp: 100, cursor: "b:100" }],
      });
    });
    expect(useChatStore.getState().bySessionId.same).toBeUndefined();
    const beforeReturn = useProxyRuntimes.getState().get("a")!.context.chat.getState()
      .bySessionId.same;
    expect(beforeReturn.messages.map((m) => m.text)).toEqual(["earlier", "background"]);
    await visit("a", true);
    const refresh = a.sent("session_messages_request")[1];
    await act(async () =>
      a.receive({
        type: "session_history_messages",
        requestId: refresh.requestId,
        sessionId,
        messages: [{ role: "user", text: "earlier", timestamp: 100, cursor: "b:100" }],
      }),
    );
    expect(useChatStore.getState().bySessionId.same.messages.map((m) => m.text)).toEqual([
      "earlier",
      "background",
    ]);
  });

  it("finishes request-scoped resource snapshots on the original machine and keeps unrelated directories warm", async () => {
    await start();
    await visit("a");
    const [a] = sockets;
    const relay = relayClientRef!;
    useFileStore.getState().setDirEntries("/other", [{ name: "nested", isDir: true }], true);
    const cancel = syncSessionResources(relay, sessionId);
    const { requestId } = a.sent("session_resources_request")[0];
    await visit("b");
    cancel();
    const payload = {
      type: "session_resources_response",
      requestId,
      sessionId,
      commands: [{ name: "/review", description: "Review", source: "codex-skill" }],
      controls: { models: [], canCompact: true },
      groups: [{ path: "/a", entries: [{ name: "src", isDir: true }] }],
    };
    await act(async () => {
      a.receive({ ...payload, requestId: "other", groups: [] });
      a.receive(payload);
    });
    expect(useFileStore.getState().tree.size).toBe(0);
    expect(useSessionControlsStore.getState().bySessionId.same).toBeUndefined();
    expect(useCommandStore.getState().commandsBySessionId.same).toBeUndefined();
    await visit("a", true);
    expect(useFileStore.getState().tree.get("/a")).toEqual(payload.groups[0].entries);
    expect(useFileStore.getState().treeWithHidden.has("/other")).toBe(true);
    expect(useCommandStore.getState().commandsBySessionId.same).toEqual(payload.commands);
    expect(useSessionControlsStore.getState().bySessionId.same).toEqual(payload.controls);
    syncSessionResources(relay, sessionId);
    const second = a.sent("session_resources_request")[1];
    act(() => a.envelope("session_list", { sessions: [] }));
    await act(async () => a.receive({ ...payload, requestId: second.requestId }));
    expect(useSessionControlsStore.getState().bySessionId.same).toBeUndefined();
    expect(useCommandStore.getState().commandsBySessionId.same).toBeUndefined();
  });

  it("never expires an idle owner and unmounts only the owner's ended sessions", async () => {
    await start();
    await visit("a");
    await visit("b");
    const first = screens.get("a")!;
    await act(async () => vi.advanceTimersByTimeAsync(8 * 60 * 60 * 1000));
    await visit("a", true);
    expect(first.dispose).not.toHaveBeenCalled();
    expect(sockets).toHaveLength(2);
    const [a, b] = sockets;
    act(() => b.envelope("session_list", { sessions: [] }));
    expect(screens.get("b")?.dispose).toHaveBeenCalledOnce();
    expect(first.dispose).not.toHaveBeenCalled();
    act(() =>
      a.envelope("session_list", {
        sessions: [{ ...useSessionStore.getState().sessions[0], state: "terminated" }],
      }),
    );
    expect(first.dispose).toHaveBeenCalledOnce();
    expect(a.readyState).toBe(TestSocket.OPEN);
    expect(b.readyState).toBe(TestSocket.OPEN);
  });

  it.each(["list", "visit"])(
    "suspends a sleeping machine until an online %s or explicit selection",
    async (wake) => {
      await start();
      await visit("a");
      await visit("b");
      const [a, b] = sockets;
      const before = screens.get("a")!;
      offline.add("a");
      await act(async () => a.receive({ type: "proxy_offline", proxyId: "a" }));
      expect(a.readyState).toBe(TestSocket.CLOSED);
      expect(useAppStore.getState().proxies.find((p) => p.proxyId === "a")?.online).toBe(false);
      expect(before.dispose).not.toHaveBeenCalled();
      await act(async () => vi.advanceTimersByTimeAsync(60 * 60 * 1000));
      expect(preflight).toHaveBeenCalledTimes(2);
      expect(sockets).toHaveLength(2);
      offline.clear();
      if (wake === "list") {
        await act(async () => b.list());
        expect(useAppStore.getState().selectedProxyId).toBe("b");
        await act(async () => vi.advanceTimersByTimeAsync(50));
      }
      await visit("a", wake === "list");
      expect(sockets).toHaveLength(3);
      expect(sockets[2].sent("proxy_select")).toHaveLength(1);
      expect(sockets[2].sent("session_subscribe")).toHaveLength(1);
      expect(screens.get("a")).toBe(before);
      expect(b.readyState).toBe(TestSocket.OPEN);
      expect(navigate).not.toHaveBeenCalled();
    },
  );

  it.each(["#/pair/p1", "#/preview/web/b/p1?launch=1"])(
    "guards %s on disconnection and explicit removal",
    async (hash) => {
      await start();
      await visit("a");
      await visit("b");
      await visit("c");
      history.replaceState(null, "", hash);
      const [a, b, c] = sockets;
      act(() => a.close());
      act(() => b.receive({ type: "proxy_removed", proxyId: "a" }));
      expect(useProxyRuntimes.getState().has("a")).toBe(false);
      expect(screens.get("a")?.dispose).toHaveBeenCalledOnce();
      expect(useAppStore.getState().selectedProxyId).toBe("c");
      act(() => {
        applyExplicitProxyRemovalState("b");
      });
      expect(b.readyState).toBe(TestSocket.CLOSED);
      expect(screens.get("b")?.dispose).toHaveBeenCalledOnce();
      expect(c.readyState).toBe(TestSocket.OPEN);
      await act(async () => c.receive({ type: "proxy_removed", proxyId: "c" }));
      expect(c.readyState).toBe(TestSocket.CLOSED);
      expect(useAppStore.getState().selectedProxyId).toBeNull();
      expect(useProxyRuntimes.getState().size).toBe(0);
      await act(async () => vi.advanceTimersByTimeAsync(60_000));
      expect(sockets).toHaveLength(4);
      expect(navigate).not.toHaveBeenCalled();
      expect(location.hash).toBe(hash);
    },
  );

  it.each(["auth_revoked", "logged_out", "logout"])(
    "clears every runtime and refuses retries on %s",
    async (reason) => {
      const { container } = await start();
      await visit("a");
      await visit("b");
      await visit("c");
      const retired = Array.from(useProxyRuntimes.getState().values());
      const [a, b] = sockets;
      act(() => a.close());
      await act(async () => {
        if (reason === "logout") await logoutRelayClient();
        else b.close(RelayCloseCode.CLIENT_KICKED, reason);
      });
      expect(forget).toHaveBeenCalledOnce();
      expect(useProxyRuntimes.getState().size).toBe(0);
      expect(relayClientRef).toBeNull();
      expect(wsManagerRef).toBeNull();
      expect(container.querySelector('[data-slot="pty-keepalive-entry"]')).toBeNull();
      for (const { context, relay } of retired) {
        expect(relay.getPreviewScope()).toBeNull();
        expect(context.file.getState().homePath).toBe("");
        expect(context.session.getState().sessions).toEqual([]);
        expect(context.chat.getState().bySessionId).toEqual({});
      }
      expect(useAppStore.getState()).toMatchObject({
        connected: false,
        selectedProxyId: null,
        proxies: [],
        relayAuth: { authMode: "login", revoked: reason === "auth_revoked" },
      });
      await act(async () => {
        window.dispatchEvent(new Event("online"));
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(preflight).toHaveBeenCalledTimes(3);
      expect(sockets).toHaveLength(3);
      expect(sockets.every((s) => s.readyState === TestSocket.CLOSED)).toBe(true);
    },
  );

  it("can hot-switch to a surviving connection while the former foreground is reconnecting", async () => {
    await start();
    await visit("a");
    await visit("b");
    const [a, b] = sockets;
    vi.spyOn(Math, "random").mockReturnValue(0.75);
    act(() => b.close());
    expect(useAppStore.getState()).toMatchObject({
      selectedProxyId: "b",
      connected: false,
      proxyListLoaded: true,
    });
    offline.add("d");
    act(() => a.list());
    expect(useAppStore.getState().proxies.find((p) => p.proxyId === "d")?.online).toBe(false);
    await visit("a", true);
    expect(useAppStore.getState().relayConnectionIssue).toBeNull();
    expect(sockets).toHaveLength(2);
    expect(a.sent("proxy_select")).toHaveLength(1);
    expect(a.sent("session_subscribe")).toHaveLength(1);
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(sockets).toHaveLength(3);
    expect(sockets[2].proxyId).toBe("b");
    expect(useAppStore.getState().selectedProxyId).toBe("a");
    await visit("b", true);
  });

  it("uses a peer's requested list to wake a sleeping slot during a foreground outage", async () => {
    await start();
    for (const id of ["a", "b", "c"]) await visit(id);
    const [a, b, c] = sockets;
    offline.add("a");
    await act(async () => a.receive({ type: "proxy_offline", proxyId: "a" }));
    const before = b.sent("proxy_list_request").length;
    vi.spyOn(Math, "random").mockReturnValue(0.75);
    await act(async () => c.close());
    expect(b.sent("proxy_list_request").length).toBeGreaterThan(before);
    expect(sockets).toHaveLength(3);
    offline.delete("a");
    offline.add("d");
    await act(async () => {
      await useProxyRuntimes.getState().get("b")!.relay.requestProxyList();
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(
      useAppStore
        .getState()
        .proxies.filter((p) => p.online)
        .map((p) => p.proxyId),
    ).toEqual(["a", "b", "c"]);
    expect(sockets[3].proxyId).toBe("a");
    expect(useAppStore.getState()).toMatchObject({ selectedProxyId: "c", connected: false });
    await visit("a", true);
    expect(sockets).toHaveLength(4);
  });

  it("shares an automatic recovery handshake with a concurrent manual visit", async () => {
    await start();
    await visit("a");
    await visit("b");
    const [a, b] = sockets;
    offline.add("a");
    await act(async () => a.receive({ type: "proxy_offline", proxyId: "a" }));
    offline.clear();
    manualSelection = true;
    await act(async () => b.list());
    const resumed = sockets[2];
    const [select] = resumed.sent("proxy_select");
    expect(select.proxyId).toBe("a");
    const onBound = vi.fn();
    await act(async () => {
      const visit = switchProxy("a", "a", onBound);
      await vi.advanceTimersByTimeAsync(1);
      expect(resumed.sent("proxy_select")).toHaveLength(1);
      resumed.receive({
        type: "proxy_select_response",
        requestId: select.requestId,
        success: true,
        proxyId: "a",
        bindingId: "resumed-a",
        e2eeRequired: false,
      });
      await visit;
    });
    expect(onBound).toHaveBeenCalledOnce();
    expect(resumed.sent("session_list_request")).toHaveLength(1);
    expect(useAppStore.getState()).toMatchObject({ selectedProxyId: "a", proxyOnline: true });
    expect(b.readyState).toBe(TestSocket.OPEN);
  });

  it("cancels a pending admission before the logout HTTP request completes and ignores late preflight results", async () => {
    await start();
    await visit("a");
    let admit!: () => void;
    let complete!: () => void;
    preflight.mockReturnValueOnce(
      new Promise((resolve) => {
        admit = () => resolve(browserSession);
      }),
    );
    logout.mockReturnValueOnce(
      new Promise((resolve) => {
        complete = () => resolve(undefined);
      }),
    );
    const onBound = vi.fn();
    await act(async () => {
      const switching = switchProxy("b", "b", onBound);
      const signingOut = logoutRelayClient();
      expect(preflight.mock.calls.at(-1)?.[2].aborted).toBe(true);
      expect(sockets[0].readyState).toBe(TestSocket.CLOSED);
      expect(relayClientRef).toBeNull();
      expect(forget).not.toHaveBeenCalled();
      expect(useAppStore.getState().relayAuth?.authMode).toBe("device");
      await switching;
      complete();
      await signingOut;
      admit();
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(sockets).toHaveLength(1);
    expect(onBound).not.toHaveBeenCalled();
    expect(useAppStore.getState()).toMatchObject({
      selectedProxyId: null,
      proxySwitchTarget: null,
      relayAuth: { authMode: "login" },
    });
  });

  it.each([new TypeError("offline"), new DeviceApiError(503)])(
    "keeps identity and restores only previously live machines on logout failure (%s)",
    async (failure) => {
      await start();
      for (const id of ["a", "b", "c"]) await visit(id);
      offline.add("a");
      await act(async () => sockets[0].receive({ type: "proxy_offline", proxyId: "a" }));
      useChatStore.getState().setInputDraft(sessionId, "unsent");
      const prior = relayClientRef;
      logout.mockImplementationOnce(async () => {
        expect(sockets.every((s) => s.readyState === TestSocket.CLOSED)).toBe(true);
        window.dispatchEvent(new Event("online"));
        await vi.advanceTimersByTimeAsync(30_000);
        expect(sockets).toHaveLength(3);
        throw failure;
      });
      await act(async () => {
        await expect(logoutRelayClient()).rejects.toBe(failure);
        await vi.advanceTimersByTimeAsync(50);
      });
      expect(forget).not.toHaveBeenCalled();
      expect(useAppStore.getState()).toMatchObject({
        relayAuth: { authMode: "device" },
        selectedProxyId: "c",
        connected: true,
        proxyOnline: true,
      });
      expect(useChatStore.getState().bySessionId.same.inputDraft).toBe("unsent");
      expect(relayClientRef).toBe(prior);
      expect(
        sockets
          .slice(3)
          .map((s) => s.proxyId)
          .sort(),
      ).toEqual(["b", "c"]);
      await visit("b", true);
      await act(async () => logoutRelayClient());
      expect(forget).toHaveBeenCalledOnce();
      expect(useProxyRuntimes.getState().size).toBe(0);
    },
  );

  it("treats an already expired logout session as signed out", async () => {
    await start();
    await visit("a");
    logout.mockRejectedValueOnce(new DeviceApiError(401));
    await act(async () => logoutRelayClient());
    expect(forget).toHaveBeenCalledOnce();
    expect(useAppStore.getState().relayAuth).toMatchObject({ authMode: "login", revoked: false });
    expect(relayClientRef).toBeNull();
    expect(useProxyRuntimes.getState().size).toBe(0);
  });

  it("shares a mobile wake cookie check even if online races visibility and one machine disappears", async () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("iPhone");
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    await start();
    await visit("a");
    await visit("b");
    await visit("c");
    preflight.mockClear();
    let resolve!: (session: typeof browserSession) => void;
    preflight.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      }),
    );
    act(() => {
      visibility.mockReturnValue("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
      visibility.mockReturnValue("visible");
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("online"));
      applyExplicitProxyRemovalState("a");
    });
    expect(preflight).toHaveBeenCalledOnce();
    expect(preflight.mock.calls[0][2].aborted).toBe(false);
    expect(sockets).toHaveLength(3);
    await act(async () => resolve({ ...browserSession, ...{ openDevelopment: true } }));
    expect(sockets).toHaveLength(5);
    expect(
      sockets
        .slice(3)
        .map((s) => s.proxyId)
        .sort(),
    ).toEqual(["b", "c"]);
    expect(useAppStore.getState()).toMatchObject({
      selectedProxyId: "c",
      connected: true,
      proxyOnline: true,
    });
  });
});
