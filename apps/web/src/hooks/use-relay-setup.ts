// WebSocket + RelayClient + phase-machine 初始化 hook，应用启动时在 App 组件中调用一次
import { useEffect, useRef } from "react";
import { useVoicePilotStore } from "@/voice/voice-pilot-store";
import { useAppStore } from "@/stores/app-store";
import { WebSocketManager } from "@/services/websocket";
import { RelayClient } from "@/services/relay-client";
import {
  createPhaseMachineTimers,
  disposePhaseMachineTimers,
  handleWsStatusChange,
  handleRelayMessage,
} from "@/services/phase-machine";
import type { Timers } from "@/services/phase-machine";
import { registerChatDispatcher } from "@/services/chat-dispatcher";
import { registerSessionDispatcher } from "@/services/session-dispatcher";
import { registerResourceDispatcher } from "@/services/resource-dispatcher";
import { registerPreviewDispatcher } from "@/services/preview-dispatcher";
import { previewController } from "@/services/preview-controller";
import { loadFontCSS } from "@/lib/font-assets";
import { checkRelayClientPreflight } from "@/lib/relay-client-auth";
import { forgetBrowserIdentity } from "@/lib/browser-identity";
import { deviceRequest } from "@/lib/device-api";
import type { BrowserAuth } from "@/lib/device-auth";
import { isRelayProtocolIssue, type RelayProtocolIssue } from "@/lib/relay-protocol-admission";
import {
  createRelayReconnectLoop,
  RelayReconnectAttemptTimeoutError,
  type RelayReconnectLoop,
} from "@/services/relay-reconnect-loop";
import {
  clearRelayClientToken,
  consumeInitialRelayClientToken,
  takeRelayTokenFromHash,
  toClientWsUrl,
} from "@/lib/relay-client-token";

// 模块级单例引用，供 pty-test 等页面直接访问 WebSocket 和 RelayClient 实例
const RELAY_RUNTIME_KEY = "__devAnywhereRelayRuntime";

interface RelayRuntime {
  wsManagerRef: WebSocketManager | null;
  relayClientRef: RelayClient | null;
}

function relayRuntime(): RelayRuntime {
  const host = globalThis as typeof globalThis & { [RELAY_RUNTIME_KEY]?: RelayRuntime };
  host[RELAY_RUNTIME_KEY] ??= { wsManagerRef: null, relayClientRef: null };
  return host[RELAY_RUNTIME_KEY];
}

export let wsManagerRef: WebSocketManager | null = relayRuntime().wsManagerRef;
export let relayClientRef: RelayClient | null = relayRuntime().relayClientRef;
let relayReconnectGeneration = 0;
let activeRelayReconnectController: AbortController | null = null;
let activeRelayReconnectLoop: RelayReconnectLoop | null = null;

function setRuntimeRefs(refs: RelayRuntime): void {
  const runtime = relayRuntime();
  runtime.wsManagerRef = refs.wsManagerRef;
  runtime.relayClientRef = refs.relayClientRef;
  wsManagerRef = refs.wsManagerRef;
  relayClientRef = refs.relayClientRef;
}

function requireLogin(auth: BrowserAuth): void {
  const store = useAppStore.getState();
  wsManagerRef?.close();
  relayClientRef?.clearBoundProxy();
  useAppStore.setState({ relayAuth: auth });
  store.setProxySwitchTarget(null);
  store.setRelayConnectionIssue(null);
  store.setConnected(false);
  store.setProxyOnline(false);
  store.setProxy(null, null);
  store.setProxies([]);
  store.setPhase("proxy_selecting");
  previewController.dispose();
}

function applyRelayProtocolIssue(issue: RelayProtocolIssue): void {
  const store = useAppStore.getState();
  useAppStore.setState({ relayAuth: null });
  store.setRelayConnectionIssue(issue);
  store.setConnected(false);
  store.setProxyOnline(false);
  store.invalidateProxyList();
  previewController.dispose();
}

function prepareRelayReconnect(): void {
  const store = useAppStore.getState();
  const hasSelectedProxy = store.selectedProxyId !== null;
  store.setConnected(false);
  store.setProxyOnline(false);
  store.invalidateProxyList();
  previewController.dispose();

  if (hasSelectedProxy) {
    if (store.phase !== "reconnecting") store.setPhase("reconnecting");
  } else {
    store.setPhase("connecting");
  }
}

function stopDeviceSession(revoked: boolean) {
  relayReconnectGeneration += 1;
  activeRelayReconnectLoop?.stop();
  activeRelayReconnectController?.abort();
  clearRelayClientToken();
  requireLogin({ authMode: "login", issue: "missing_client_token", revoked });
}

export async function logoutRelayClient(): Promise<void> {
  const { relayUrl } = useAppStore.getState();
  await deviceRequest(relayUrl, "/api/auth/client/logout", { body: {} });
  stopDeviceSession(false);
  // Stay signed out even on an open dev stack until the user explicitly reconnects/logs in.
  await forgetBrowserIdentity();
}

export async function reconnectRelayClient(
  signal?: AbortSignal,
  loginToken: string | null = null,
): Promise<void> {
  const ws = wsManagerRef;
  if (!ws) return;
  const generation = ++relayReconnectGeneration;
  activeRelayReconnectController?.abort(
    new DOMException("Superseded by a newer Relay connection attempt", "AbortError"),
  );
  const attemptController = new AbortController();
  activeRelayReconnectController = attemptController;
  const abortFromParent = (): void => attemptController.abort(signal?.reason);
  if (signal?.aborted) {
    abortFromParent();
  } else {
    signal?.addEventListener("abort", abortFromParent, { once: true });
  }
  const attemptSignal = attemptController.signal;
  const ownTimeout = signal
    ? null
    : setTimeout(() => {
        const error = new RelayReconnectAttemptTimeoutError();
        attemptController.abort(error);
      }, 5_000);
  const isCurrent = (): boolean => generation === relayReconnectGeneration;
  const relayUrl = useAppStore.getState().relayUrl || window.location.origin;
  let result: BrowserAuth | RelayProtocolIssue;
  try {
    result = await checkRelayClientPreflight(relayUrl, loginToken, attemptSignal);
  } catch (err) {
    if (
      !isCurrent() ||
      (signal?.aborted && !(signal.reason instanceof RelayReconnectAttemptTimeoutError))
    ) {
      return;
    }
    useAppStore.getState().setRelayConnectionIssue("unreachable");
    // A manual attempt has no owning retry cycle. Hand recovery back to the restartable startup
    // supervisor so the unavailable screen never claims to retry while no retry is scheduled.
    if (!signal) activeRelayReconnectLoop?.start();
    if (attemptSignal.reason instanceof RelayReconnectAttemptTimeoutError) {
      throw attemptSignal.reason;
    }
    throw err;
  } finally {
    if (ownTimeout) clearTimeout(ownTimeout);
    signal?.removeEventListener("abort", abortFromParent);
    if (activeRelayReconnectController === attemptController) {
      activeRelayReconnectController = null;
    }
  }
  if (!isCurrent()) return;
  if (attemptSignal.aborted) {
    if (attemptSignal.reason instanceof RelayReconnectAttemptTimeoutError) {
      useAppStore.getState().setRelayConnectionIssue("unreachable");
      throw attemptSignal.reason;
    }
    return;
  }
  useAppStore.getState().setRelayConnectionIssue(null);
  if (isRelayProtocolIssue(result)) {
    ws.failPermanently(result);
    applyRelayProtocolIssue(result);
    activeRelayReconnectLoop?.stop();
    return;
  }
  if (result.authMode === "login" || (result.authMode === "unsupported" && result.required)) {
    requireLogin(result);
    if (!signal) activeRelayReconnectLoop?.stop();
    return;
  }
  useAppStore.setState({ relayAuth: result });
  prepareRelayReconnect();
  ws.connect(toClientWsUrl(relayUrl));
  // A successful user-triggered reconnect supersedes any retry which the cold-start loop already
  // scheduled. Attempts owned by that loop carry its signal and stop naturally after success.
  if (!signal) activeRelayReconnectLoop?.stop();
}

export function useRelaySetup(): void {
  const connected = useAppStore((state) => state.connected);
  useEffect(() => {
    useVoicePilotStore.getState().setConfigured(null);
    if (!connected || !relayClientRef) return;
    let current = true;
    void relayClientRef
      .requestVoiceConfig()
      .then(({ config }) => {
        const store = useVoicePilotStore.getState();
        if (current && config && store.configured === null) store.setConfigured(config.configured);
      })
      .catch(() => {
        // A slow config request must never gate a direct user activation.
      });
    return () => {
      current = false;
    };
  }, [connected]);

  const wsRef = useRef<WebSocketManager | null>(null);
  const relayRef = useRef<RelayClient | null>(null);
  const timersRef = useRef<Timers | null>(null);
  const initialTokenRef = useRef<string | null>(null);

  useEffect(() => {
    // dev 经 vite.config.ts server.proxy 把 /client /fonts 反代到 localhost:3100, prod 同域部署走 nginx 分流
    const relayUrl = window.location.origin;
    useAppStore.getState().setRelayUrl(relayUrl);
    loadFontCSS(relayUrl);
    initialTokenRef.current ??= consumeInitialRelayClientToken();

    const ws = new WebSocketManager({
      device() {
        const auth = useAppStore.getState().relayAuth;
        return auth?.authMode === "device"
          ? { deviceId: auth.deviceId, networkId: auth.networkId, required: !auth.openDevelopment }
          : undefined;
      },
      onReconnect() {
        if (useAppStore.getState().relayAuth?.authMode !== "device") return false;
        // Route timer retries and foreground wakeups through the same abortable
        // preflight as startup, including when the HttpOnly cookie has expired.
        if (!activeRelayReconnectController) activeRelayReconnectLoop?.start();
        return true;
      },
    });
    wsRef.current = ws;

    const clientId = useAppStore.getState().clientId;
    const relay = new RelayClient(ws, clientId);
    relayRef.current = relay;
    setRuntimeRefs({ wsManagerRef: ws, relayClientRef: relay });

    const timers = createPhaseMachineTimers();
    timersRef.current = timers;

    const unsubStatus = ws.onStatusChange((connected, status) => {
      if (!connected) relay.resetFileRoutes();
      handleWsStatusChange(connected, timersRef.current!, relayRef.current!, status);
      if (status?.sessionEnded) {
        const auth = useAppStore.getState().relayAuth;
        stopDeviceSession(status.sessionEnded === "auth_revoked");
        if (auth?.authMode !== "device") return;
        void forgetBrowserIdentity({ deviceId: auth.deviceId }).catch(() => {
          // An inaccessible keystore cannot authenticate. The next preflight
          // will also discard the key if Relay reports device_revoked.
        });
      }
    });

    const unsubRelay = relay.onMessage((msg) => {
      void handleRelayMessage(
        msg as Record<string, unknown>,
        timersRef.current!,
        relayRef.current!,
      );
    });

    // Chat 模式消息 dispatcher: 订阅 MessageEnvelope + RelayControl chat 类 type, 写 chat-store.
    // 必须在 relayClientRef 赋值后注册 (上方 L35), 否则 registerChatDispatcher 会 no-op 并警告.
    const unregisterChat = registerChatDispatcher();
    // Session 生命周期 dispatcher: session_list / session_status / agent_status → session-store。
    // request-scoped session_history_response 由对应 loader 独占处理。
    const unregisterSession = registerSessionDispatcher();
    // 资源 dispatcher: command_list_push / file_tree_push → command-store / file-store。
    // dir_list_response 由发起请求的 FilePathPicker 接管响应和缓存。
    const unregisterResource = registerResourceDispatcher();
    // 网页和设备预览共享同一条按 Relay binding 隔离的事件分发链路。
    const unregisterPreview = registerPreviewDispatcher();

    const reconnectLoop = createRelayReconnectLoop(async (signal) => {
      try {
        await reconnectRelayClient(signal, initialTokenRef.current);
      } finally {
        // StrictMode tears down the first effect immediately, before preflight
        // can consume the link. Keep it for that remount only.
        if (!signal.aborted || signal.reason instanceof RelayReconnectAttemptTimeoutError) {
          initialTokenRef.current = null;
        }
      }
    });
    activeRelayReconnectLoop = reconnectLoop;
    reconnectLoop.start();

    // Opening a Quick Tunnel link in the same tab may only change the fragment.
    // Scrub it in the capture phase, before the hash router reads the new URL.
    const onTokenLink = () => {
      const token = takeRelayTokenFromHash();
      if (token && useAppStore.getState().relayAuth?.authMode !== "device") {
        void reconnectRelayClient(undefined, token).catch(() => {
          // The reconnect supervisor owns network errors and subsequent retries.
        });
      }
    };
    window.addEventListener("popstate", onTokenLink, true);
    window.addEventListener("hashchange", onTokenLink, true);

    return () => {
      window.removeEventListener("popstate", onTokenLink, true);
      window.removeEventListener("hashchange", onTokenLink, true);
      reconnectLoop.stop();
      if (activeRelayReconnectLoop === reconnectLoop) activeRelayReconnectLoop = null;
      // Invalidate an in-flight manual preflight before tearing down its WebSocket runtime. A late
      // successful /health response must not reconnect a socket whose handlers were just removed.
      if (wsManagerRef === ws) {
        relayReconnectGeneration += 1;
        activeRelayReconnectController?.abort(
          new DOMException("Relay runtime disposed", "AbortError"),
        );
        activeRelayReconnectController = null;
      }
      relay.resetFileRoutes();
      unsubStatus();
      unsubRelay();
      unregisterChat();
      unregisterSession();
      unregisterResource();
      unregisterPreview();
      previewController.dispose();
      disposePhaseMachineTimers(timers);
      ws.close();
      if (wsManagerRef === ws) {
        setRuntimeRefs({ wsManagerRef: null, relayClientRef: null });
      }
    };
  }, []);
}
