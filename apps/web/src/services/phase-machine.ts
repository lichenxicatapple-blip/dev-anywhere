// One phase machine per transport. Only the foreground owner may navigate,
// persist a selection or present connection state to the user.
import { ControlErrorCode, type ProxyInfo } from "@dev-anywhere/shared";
import { useAppStore } from "@/stores/app-store";
import { toast } from "@/components/toast";
import { router } from "@/lib/router";
import { isStandaloneLinkRoute } from "@/lib/route-restore";
import { ensureBinding, isBindingError } from "@/services/ensure-binding";
import type { RelayClient } from "@/services/relay-client";
import type { WebSocketStatusDetails } from "@/services/websocket";
import { createProxyContext, type ProxyContext } from "./proxy-context";
import type { PreviewScope } from "@/services/preview-scope";
import { readStorageValue, STORAGE_KEYS, writeStorageValue } from "@/lib/storage-keys";
import { invalidateDisconnectedProxyList, isAuthoritativeProxyListSource } from "./proxy-runtime";
import { requestProxyState } from "./proxy-sync";
import {
  applyExplicitProxyRemovalState,
  clearPendingProxyRemoval,
  getPendingProxyRemovals,
} from "@/services/proxy-removal-state";

const RECONNECT_GRACE_PERIOD_MS = 30_000;
const RECONNECT_BINDING_RETRY_INITIAL_MS = 500;
const RECONNECT_BINDING_RETRY_MAX_MS = 2_000;

export interface Timers {
  readonly context: ProxyContext;
  selecting: boolean;
  reconnect: ReturnType<typeof setTimeout> | null;
  bindingRetry: ReturnType<typeof setTimeout> | null;
  bindingRetryAttempt: number;
  bindingAttemptGeneration: number | null;
  recoveryGeneration: number;
  coldStartDone: boolean;
  disposed: boolean;
}

export function createPhaseMachineTimers(context = createProxyContext()): Timers {
  return {
    context,
    selecting: false,
    reconnect: null,
    bindingRetry: null,
    bindingRetryAttempt: 0,
    bindingAttemptGeneration: null,
    recoveryGeneration: 0,
    coldStartDone: false,
    disposed: false,
  };
}

function chatLinkFromHash() {
  const match = window.location.hash.match(/^#\/chat\/([^/?#]+)\/?(?:\?([^#]*))?/);
  if (!match) return null;
  try {
    return {
      sessionId: decodeURIComponent(match[1]),
      proxyId: new URLSearchParams(match[2]).get("proxy"),
    };
  } catch {
    return null;
  }
}

function clearChildSummaries(ctx: ProxyContext) {
  ctx.session.setState({ remoteSubagents: [], subagentRevision: -1 });
}

function activatePreviewBinding(
  ctx: ProxyContext,
  relay: RelayClient,
  proxyId: string,
): PreviewScope | null {
  const scope = relay.getPreviewScope();
  if (!scope || scope.proxyId !== proxyId) {
    ctx.previews.dispose();
    console.error("[phase-machine] Relay acknowledged a binding without a matching preview scope");
    return null;
  }
  if (scope.bindingId !== ctx.session.getState().layoutBindingId) clearChildSummaries(ctx);
  ctx.previews.activate(relay, scope);
  return scope;
}

async function restoreSelectedProxyBinding(
  timers: Timers,
  relay: RelayClient,
  proxy: ProxyInfo,
  shouldCommit: () => boolean = () => true,
): Promise<boolean> {
  const ctx = timers.context;
  const generation = timers.recoveryGeneration;
  const result = await ensureBinding(relay, { proxyId: proxy.proxyId });
  if (
    isBindingError(result) ||
    timers.disposed ||
    timers.selecting ||
    timers.recoveryGeneration !== generation ||
    ctx.connection.getState().selectedProxyId !== proxy.proxyId ||
    !shouldCommit()
  )
    return false;
  const scope = activatePreviewBinding(ctx, relay, result.proxyId);
  if (!scope) return false;

  if (ctx.isForeground()) writeStorageValue("local", STORAGE_KEYS.proxyId, proxy.proxyId);
  ctx.connection.getState().setProxy(proxy.proxyId, proxy.name ?? null);
  ctx.connection.getState().setProxyOnline(true);
  requestProxyState(ctx, relay, scope);
  return true;
}

function clearReconnectFallback(timers: Timers): void {
  if (!timers.reconnect) return;
  clearTimeout(timers.reconnect);
  timers.reconnect = null;
}

function invalidateBindingRecovery(timers: Timers): void {
  timers.recoveryGeneration += 1;
  timers.bindingAttemptGeneration = null;
  timers.bindingRetryAttempt = 0;
  if (!timers.bindingRetry) return;
  clearTimeout(timers.bindingRetry);
  timers.bindingRetry = null;
}

function clearReconnectRecovery(timers: Timers): void {
  clearReconnectFallback(timers);
  invalidateBindingRecovery(timers);
}

function navigateAfterProxyChange(timers: Timers, target: "/" | "/sessions") {
  if (timers.context.isForeground() && !isStandaloneLinkRoute()) void router.navigate(target);
}

function handleExplicitProxyRemoval(proxyId: string, timers: Timers, relay: RelayClient): void {
  // ACK 负责请求标签页、proxy_removed 负责其他标签页；两条消息都会走这里，因此清理必须幂等。
  const clearedSelection = applyExplicitProxyRemovalState(proxyId, relay);
  if (!clearedSelection) return;
  if (timers.context.isForeground() || timers.disposed) clearReconnectRecovery(timers);
  if (!isStandaloneLinkRoute()) void router.navigate("/");
}

function ensureReconnectFallback(timers: Timers): void {
  if (timers.reconnect || timers.disposed || !timers.context.isForeground()) return;
  timers.reconnect = setTimeout(() => {
    timers.reconnect = null;
    if (!timers.context.isForeground()) return;
    invalidateBindingRecovery(timers);
    const app = timers.context.connection.getState();
    if (timers.disposed || app.phase !== "reconnecting") return;

    timers.coldStartDone = false;
    timers.context.previews.dispose();
    app.setProxyOnline(false);
    invalidateDisconnectedProxyList();
    app.transitionToPhase("connecting");
    navigateAfterProxyChange(timers, "/");
  }, RECONNECT_GRACE_PERIOD_MS);
}

function reconnectBindingIsCurrent(timers: Timers, generation: number, proxyId: string): boolean {
  const app = timers.context.connection.getState();
  return (
    !timers.disposed &&
    timers.recoveryGeneration === generation &&
    timers.bindingAttemptGeneration === generation &&
    app.connected &&
    app.phase === "reconnecting" &&
    app.selectedProxyId === proxyId
  );
}

function scheduleReconnectBindingRetry(
  timers: Timers,
  relay: RelayClient,
  proxy: ProxyInfo,
  generation: number,
): void {
  if (timers.bindingRetry || timers.disposed || timers.recoveryGeneration !== generation) return;

  const backoffExponent = Math.min(timers.bindingRetryAttempt, 2);
  const delay = Math.min(
    RECONNECT_BINDING_RETRY_INITIAL_MS * 2 ** backoffExponent,
    RECONNECT_BINDING_RETRY_MAX_MS,
  );
  timers.bindingRetryAttempt += 1;
  timers.bindingRetry = setTimeout(() => {
    timers.bindingRetry = null;
    if (
      timers.disposed ||
      timers.recoveryGeneration !== generation ||
      timers.context.connection.getState().phase !== "reconnecting"
    ) {
      return;
    }
    void attemptReconnectBinding(timers, relay, proxy, generation);
  }, delay);
}

async function attemptReconnectBinding(
  timers: Timers,
  relay: RelayClient,
  proxy: ProxyInfo,
  generation = timers.recoveryGeneration,
): Promise<void> {
  const app = timers.context.connection.getState();
  if (
    timers.disposed ||
    timers.recoveryGeneration !== generation ||
    timers.bindingAttemptGeneration !== null ||
    !app.connected ||
    app.phase !== "reconnecting" ||
    app.selectedProxyId !== proxy.proxyId
  ) {
    return;
  }

  if (timers.bindingRetry) {
    clearTimeout(timers.bindingRetry);
    timers.bindingRetry = null;
  }
  timers.bindingAttemptGeneration = generation;
  const restored = await restoreSelectedProxyBinding(timers, relay, proxy, () =>
    reconnectBindingIsCurrent(timers, generation, proxy.proxyId),
  );

  if (!reconnectBindingIsCurrent(timers, generation, proxy.proxyId)) return;
  timers.bindingAttemptGeneration = null;

  if (restored) {
    clearReconnectRecovery(timers);
    app.transitionToPhase(app.phaseBeforeDisconnect ?? "session_browsing");
    return;
  }

  app.setProxyOnline(false);
  scheduleReconnectBindingRetry(timers, relay, proxy, generation);
}

export function resetBindingRecovery(timers: Timers): void {
  clearReconnectRecovery(timers);
  timers.coldStartDone = true;
}

export function disposePhaseMachineTimers(timers: Timers): void {
  timers.disposed = true;
  clearReconnectRecovery(timers);
  timers.context.previews.dispose();
}

function bindingErrorMessage(code: string): string {
  switch (code) {
    case ControlErrorCode.SESSION_NOT_FOUND:
      return "会话不存在或已关闭";
    case ControlErrorCode.PROXY_OFFLINE:
      return "开发机已离线";
    default:
      return "无法打开会话";
  }
}

export function handleWsStatusChange(
  connected: boolean,
  timers: Timers,
  relay: RelayClient,
  status?: WebSocketStatusDetails,
): void {
  if (timers.disposed) return;
  const ctx = timers.context;
  const s = ctx.connection.getState();

  // WebSocket open and Relay admission are separate phases. The raw transport may send exactly
  // one registration frame, but it must not make the application look connected or start proxy
  // restoration before a versioned client_register_response has been accepted.
  if (!connected || !status?.protocolReady) clearChildSummaries(ctx);
  if (status?.transportOpen === true && status.protocolReady === false) {
    s.setConnected(false);
    s.setProxyOnline(false);
    invalidateBindingRecovery(timers);
    ctx.previews.dispose();
    relay.register();
    if (s.phase === "connecting") {
      // Only a fresh, unbound connection restores the last machine or deep link.
      if (!s.selectedProxyId) timers.coldStartDone = false;
      s.setPhase("registering");
    }
    return;
  }

  const protocolReady = connected && status?.protocolReady === true;
  s.setConnected(protocolReady);
  if (protocolReady) {
    s.setRelayConnectionIssue(null);
    if (s.phase === "reconnecting" && !timers.selecting) {
      s.setProxyOnline(false);
      ensureReconnectFallback(timers);
      relay.listProxies();
    }
  } else {
    const willReconnect = status?.willReconnect ?? true;
    s.setRelayConnectionIssue(
      willReconnect
        ? "unreachable"
        : status?.disconnectReason
          ? status.disconnectReason
          : "disconnected",
    );
    invalidateBindingRecovery(timers);
    ctx.previews.dispose();
    s.setProxyOnline(false);
    invalidateDisconnectedProxyList();
    if (!willReconnect) {
      clearReconnectFallback(timers);
      return;
    }
    if (s.phase !== "connecting") {
      if (s.phase !== "reconnecting") {
        s.setPhase("reconnecting");
      }
      ensureReconnectFallback(timers);
    }
  }
}

export async function handleRelayMessage(
  msg: Record<string, unknown>,
  timers: Timers,
  relay: RelayClient,
): Promise<void> {
  if (timers.disposed) return;
  const ctx = timers.context;
  const s = ctx.connection.getState();

  // client_register_response: 从 registering 转入 proxy_selecting
  if (msg.type === "client_register_response") {
    if (
      (msg.status === "restored" || msg.status === "proxy_offline") &&
      typeof msg.proxyId === "string"
    ) {
      activatePreviewBinding(ctx, relay, msg.proxyId);
    } else {
      ctx.previews.dispose();
    }
    if (s.phase === "registering" && !timers.selecting) {
      relay.listProxies();
      s.setPhase("proxy_selecting");
    }
    return;
  }

  if (msg.type === "relay_client_kicked") {
    ctx.previews.dispose();
    if (msg.reason !== "auth_revoked" && msg.reason !== "logged_out") {
      if (ctx.isForeground()) toast.info("这个客户端已被断开");
    }
    return;
  }

  // 显式移除和 Relay 重启造成的临时空列表语义不同，必须由独立事件驱动清理。
  // 所有已打开的客户端都会收到该事件，避免其他标签页继续持有已删除 proxy 的绑定。
  if (msg.type === "proxy_removed" && typeof msg.proxyId === "string") {
    handleExplicitProxyRemoval(msg.proxyId, timers, relay);
    return;
  }

  // 成功 ACK 也代表权威删除：若紧接着断线导致广播丢失，请求标签页仍能完整清理。
  if (
    msg.type === "proxy_remove_response" &&
    (msg.success === true || msg.errorCode === ControlErrorCode.PROXY_NOT_FOUND) &&
    typeof msg.proxyId === "string"
  ) {
    handleExplicitProxyRemoval(msg.proxyId, timers, relay);
    return;
  }

  // proxy_offline: 更新标记并刷新列表
  if (msg.type === "proxy_offline") {
    relay.listProxies();
    if (msg.proxyId === s.selectedProxyId) {
      invalidateBindingRecovery(timers);
      ctx.previews.dispose();
      clearChildSummaries(timers.context);
      relay.clearBoundProxy(typeof msg.proxyId === "string" ? msg.proxyId : undefined);
      s.setProxyOnline(false);
      if (ctx.isForeground()) toast.warning("当前开发机已离线");
    }
    return;
  }

  // proxy_online: 更新标记并刷新列表
  if (msg.type === "proxy_online") {
    if (typeof msg.proxyId !== "string") return;
    relay.listProxies();
    if (msg.proxyId === s.selectedProxyId && !timers.selecting) {
      const alreadyBound = relay.getBoundProxyId() === msg.proxyId;
      if (alreadyBound && s.phase !== "reconnecting") {
        const scope = activatePreviewBinding(ctx, relay, msg.proxyId);
        if (!scope) return;
        s.setProxyOnline(true);
        requestProxyState(ctx, relay, scope);
        if (ctx.isForeground()) toast.success("当前开发机已恢复连接");
        return;
      }

      s.setProxyOnline(false);
      const proxy = useAppStore.getState().proxies.find((p) => p.proxyId === msg.proxyId);
      if (proxy) {
        const onlineProxy = { ...proxy, online: true };
        if (s.phase === "reconnecting") {
          await attemptReconnectBinding(timers, relay, onlineProxy);
        } else if (await restoreSelectedProxyBinding(timers, relay, onlineProxy)) {
          if (ctx.isForeground()) toast.success("当前开发机已恢复连接");
        }
      }
    }
    return;
  }

  if (msg.type === "proxy_list_response") {
    const proxies = msg.proxies as ProxyInfo[];
    // Use one authoritative connected slot (foreground when connected, otherwise
    // the first connected peer) so delayed peer broadcasts cannot overwrite a fresher list.
    if (isAuthoritativeProxyListSource(relay)) {
      useAppStore.getState().setProxies(proxies);
    }

    // If a remove request lost every response during a socket drop, its session-scoped intent
    // survives the reconnect. The first authoritative list resolves the ambiguity without ever
    // treating an ordinary Relay restart as a deletion.
    for (const pendingProxyId of ctx.isForeground() ? getPendingProxyRemovals() : []) {
      if (proxies.some((proxy) => proxy.proxyId === pendingProxyId)) {
        clearPendingProxyRemoval(pendingProxyId);
        continue;
      }
      const clearedSelection = applyExplicitProxyRemovalState(pendingProxyId, relay);
      if (clearedSelection) {
        clearReconnectRecovery(timers);
        if (!isStandaloneLinkRoute()) void router.navigate("/");
        return;
      }
    }

    if (timers.selecting) return;

    // 冷启动：首次 proxy_list_response 时在 proxy_selecting 阶段执行
    if (
      ctx.isForeground() &&
      !timers.coldStartDone &&
      s.phase === "proxy_selecting" &&
      !s.selectedProxyId
    ) {
      const generation = timers.recoveryGeneration;
      const stale = () =>
        timers.disposed ||
        timers.selecting ||
        useAppStore.getState().proxySwitchTarget !== null ||
        ctx.connection.getState().selectedProxyId !== null ||
        !ctx.isForeground() ||
        timers.recoveryGeneration !== generation;
      timers.coldStartDone = true;
      const link = chatLinkFromHash();
      // ChatPage owns an explicit proxy query on both first load and back/forward.
      // Never start a competing saved-machine restore on the initial socket.
      if (link?.proxyId || stale()) return;
      const savedProxyId = readStorageValue("local", STORAGE_KEYS.proxyId);
      const urlSessionId = link?.sessionId;

      if (!savedProxyId && urlSessionId) {
        // URL 粘贴场景: 无已保存 proxy 但 URL 里有 /chat/:id, 让 relay 按 sessionId 反查 proxy 自动绑
        const result = await ensureBinding(relay, {
          sessionId: urlSessionId,
          canSelect: () => !stale(),
        });
        if (stale()) return;
        if (isBindingError(result)) {
          const errMsg = bindingErrorMessage(result.code);
          useAppStore.getState().setPendingToast({ kind: "error", message: errMsg });
          navigateAfterProxyChange(timers, "/");
          timers.coldStartDone = false;
          return;
        }
        const proxyInfo = proxies.find((p) => p.proxyId === result.proxyId);
        const scope = activatePreviewBinding(ctx, relay, result.proxyId);
        if (!scope) {
          timers.coldStartDone = false;
          return;
        }
        s.setProxy(result.proxyId, proxyInfo?.name || null);
        s.setProxyOnline(true);
        writeStorageValue("local", STORAGE_KEYS.proxyId, result.proxyId);
        s.setPhase("chatting");
        requestProxyState(ctx, relay, scope);
        return;
      }

      if (!savedProxyId) {
        // no-op, coldStartDone already true
      } else {
        const result = await ensureBinding(relay, { proxyId: savedProxyId });
        if (stale()) return;
        if (!isBindingError(result)) {
          const scope = activatePreviewBinding(ctx, relay, result.proxyId);
          if (!scope) {
            timers.coldStartDone = false;
            return;
          }
          const proxyInfo = proxies.find((p) => p.proxyId === savedProxyId);
          s.setProxy(savedProxyId, proxyInfo?.name || null);
          // Relay can remember a binding while its proxy is asleep. Wait for
          // proxy_online before mounting transports or requesting a snapshot.
          const online = proxyInfo?.online !== false;
          s.setProxyOnline(online);
          if (online) requestProxyState(ctx, relay, scope);
          s.setPhase("session_browsing");
          return;
        }
        timers.coldStartDone = false;
      }
    }

    // 重连验证
    if (s.selectedProxyId) {
      const selected = proxies.find((p) => p.proxyId === s.selectedProxyId);
      const hasConfirmedBinding =
        selected?.online === true && relay.getBoundProxyId() === selected.proxyId;
      s.setProxyOnline(hasConfirmedBinding);
      const needsBindingRestore = selected?.online === true && !hasConfirmedBinding;

      if (s.phase === "reconnecting") {
        if (selected?.online) {
          await attemptReconnectBinding(timers, relay, selected);
        }
        return;
      }

      // relay 重启后 proxy 延迟上线：phase 已到 proxy_selecting 但 proxy 现在上线了，自动重新绑定
      if (s.phase === "proxy_selecting" && selected?.online) {
        const restored = await restoreSelectedProxyBinding(timers, relay, selected);
        if (restored) {
          s.transitionToPhase("session_browsing");
          navigateAfterProxyChange(timers, "/sessions");
        }
        return;
      }

      if (needsBindingRestore) {
        await restoreSelectedProxyBinding(timers, relay, selected);
      }
    }
  }
}
