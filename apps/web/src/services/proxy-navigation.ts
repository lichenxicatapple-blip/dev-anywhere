import { useAppStore } from "@/stores/app-store";
import { relayClientRef } from "@/hooks/use-relay-setup";
import { toast } from "@/components/toast";
import { STORAGE_KEYS, writeStorageValue } from "@/lib/storage-keys";
import { isStandaloneLinkRoute } from "@/lib/route-restore";
import { chatRoute } from "@/lib/chat-route";
import { proxyContext } from "./proxy-context";
import { proxyPool } from "./proxy-runtime";
import { requestProxyState } from "./proxy-sync";
import type { NavigateFunction } from "react-router";

export async function switchProxy(
  proxyId: string,
  proxyName: string | undefined,
  onBound: () => void,
) {
  if (useAppStore.getState().proxySwitchTarget) return;
  const current = relayClientRef;
  if (!current) {
    toast.error("请先连接开发机");
    return;
  }
  const pool = proxyPool;
  const navigate = () => {
    writeStorageValue("local", STORAGE_KEYS.proxyId, proxyId);
    if (!isStandaloneLinkRoute()) onBound();
  };
  // No promise boundary, loading indicator, subscription or handshake on a hit.
  if (pool?.activateWarm(proxyId, proxyName)) {
    navigate();
    return;
  }

  const target = { proxyId, name: proxyName ?? proxyId };
  const pending = () =>
    useAppStore.getState().proxySwitchTarget === target && current === relayClientRef;
  useAppStore.getState().setProxySwitchTarget(target);
  try {
    const relay = pool ? await pool.prepare(proxyId, target.name) : current;
    if (!pending()) return;
    const ctx = proxyContext(relay);
    const result = relay.getBoundProxyId?.() === proxyId ? null : await relay.selectProxy(proxyId);
    if (!pending()) return;
    if (result && !result.success) throw new Error(result.error ?? "未知错误");
    const scope = relay.getPreviewScope();
    if (
      !scope ||
      scope.proxyId !== proxyId ||
      (result && (result.proxyId !== proxyId || scope.bindingId !== result.bindingId))
    ) {
      ctx.previews.dispose();
      relay.clearBoundProxy();
      throw new Error("开发机绑定状态无效，请重试");
    }
    ctx.previews.activate(relay, scope);
    const app = ctx.connection.getState();
    app.setProxy(proxyId, proxyName ?? null);
    const online =
      !!result || !useAppStore.getState().proxies.some((p) => p.proxyId === proxyId && !p.online);
    app.setProxyOnline(online);
    app.transitionToPhase("session_browsing");
    pool?.finish(true);
    if (online) requestProxyState(ctx, relay, scope);
    navigate();
  } catch (err) {
    if (pending())
      toast.error(`无法连接 ${target.name}：${err instanceof Error ? err.message : "未知错误"}`);
  } finally {
    if (useAppStore.getState().proxySwitchTarget === target) {
      pool?.finish(false);
      useAppStore.getState().setProxySwitchTarget(null);
    }
  }
}

export function openRelatedSession(
  navigate: NavigateFunction,
  proxyId: string,
  sessionId: string,
  mode: "pty" | "json",
  name?: string,
) {
  const { selectedProxyId, proxies, proxySwitchTarget } = useAppStore.getState();
  if (proxySwitchTarget) return;
  const open = () => navigate(chatRoute(sessionId, mode, proxyId));
  if (proxyId === selectedProxyId) return open();
  const proxy = proxies.find((p) => p.proxyId === proxyId);
  return switchProxy(proxyId, proxy?.name ?? name, open);
}
