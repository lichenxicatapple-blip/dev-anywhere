import { useAppStore } from "@/stores/app-store";
import { useSessionStore } from "@/stores/session-store";
import { useSessionControlsStore } from "@/stores/session-controls-store";
import { useFileStore } from "@/stores/file-store";
import { relayClientRef } from "@/hooks/use-relay-setup";
import { toast } from "@/components/toast";
import { STORAGE_KEYS, writeStorageValue } from "@/lib/storage-keys";
import { isStandaloneLinkRoute } from "@/lib/route-restore";
import { loadSessionHistory } from "@/services/session-history-loader";
import { previewController } from "@/services/preview-controller";
import type { NavigateFunction } from "react-router";
import { useChatStore } from "@/stores/chat-store";

// All navigation that changes machines commits stores and the route inside the
// same switch guard. A click from the old view cannot start another selection.
export async function switchProxy(
  proxyId: string,
  proxyName: string | undefined,
  onBound: () => void,
) {
  const { selectedProxyId, proxySwitchTarget } = useAppStore.getState();
  if (proxySwitchTarget) return;
  const relay = relayClientRef;
  if (!relay) {
    toast.error("请先连接开发机");
    return;
  }
  const displayName = proxyName ?? proxyId;
  const isChangingProxy = selectedProxyId !== null && selectedProxyId !== proxyId;
  const target = { proxyId, name: displayName };
  useAppStore.getState().setProxySwitchTarget(target);
  try {
    const result = await relay.selectProxy(proxyId);
    if (relay !== relayClientRef || useAppStore.getState().proxySwitchTarget !== target) return;
    if (!result.success) {
      toast.error(`无法连接 ${displayName}：${result.error ?? "未知错误"}`);
      return;
    }
    const scope = relay.getPreviewScope();
    if (
      result.proxyId !== proxyId ||
      !scope ||
      scope.proxyId !== proxyId ||
      scope.bindingId !== result.bindingId
    ) {
      previewController.dispose();
      relay.clearBoundProxy();
      throw new Error("开发机绑定状态无效，请重试");
    }
    previewController.activate(relay, scope);
    void previewController.syncWebSnapshot(scope).catch((error: unknown) => {
      if (error instanceof Error && error.name === "AbortError") return;
      console.error("[proxy-switcher] web preview snapshot failed", error);
    });
    void previewController.syncDeviceSnapshot(scope).catch((error: unknown) => {
      if (error instanceof Error && error.name === "AbortError") return;
      console.error("[proxy-switcher] device preview snapshot failed", error);
    });
    if (isChangingProxy) {
      useSessionStore.getState().prepareForProxySwitch(displayName);
      useFileStore.getState().prepareForProxySwitch();
      useSessionControlsStore.getState().clear();
      useChatStore.getState().clearAllSessions();
    }
    writeStorageValue("local", STORAGE_KEYS.proxyId, proxyId);
    useAppStore.getState().setProxy(proxyId, proxyName ?? null);
    useAppStore.getState().setProxyOnline(true);
    useAppStore.getState().transitionToPhase("session_browsing");
    // 绑定成功后刷新会话列表，并用 request-scoped snapshot 拉取历史和 provider 状态。
    relay.sendControl({ type: "session_list_request" });
    void relay
      .requestProxyInfo()
      .then((info) => {
        if (
          useAppStore.getState().selectedProxyId !== proxyId ||
          !previewController.isActive(relay, scope)
        ) {
          return;
        }
        const fileStore = useFileStore.getState();
        fileStore.setHomePath(info.homePath);
        fileStore.setAgentCli(info.agentCli);
        useAppStore.getState().setTerminalShells(info.terminalShells);
      })
      .catch((err: unknown) => {
        if (!previewController.isActive(relay, scope)) return;
        console.error("[proxy-switcher] post-bind proxy info fetch failed", err);
      });
    void relay
      .requestAgentStatuses()
      .then((statuses) => {
        if (
          useAppStore.getState().selectedProxyId !== proxyId ||
          !previewController.isActive(relay, scope)
        ) {
          return;
        }
        const store = useSessionStore.getState();
        for (const status of statuses) {
          store.setAgentStatus(status.sessionId, status.payload);
        }
      })
      .catch((err: unknown) => {
        if (!previewController.isActive(relay, scope)) return;
        console.error("[proxy-switcher] post-bind data fetch failed", err);
      });
    void loadSessionHistory(relay).then((result) => {
      if (result.status === "failed") {
        console.error("[proxy-switcher] post-bind data fetch failed", result.error);
      }
    });

    if (!isStandaloneLinkRoute()) onBound();
  } catch (err) {
    const message = err instanceof Error ? err.message : "未知错误";
    toast.error(`无法连接 ${displayName}：${message}`);
  } finally {
    if (useAppStore.getState().proxySwitchTarget === target)
      useAppStore.getState().setProxySwitchTarget(null);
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
  const open = () => navigate(`/chat/${encodeURIComponent(sessionId)}?mode=${mode}`);
  if (proxyId === selectedProxyId) return open();
  const proxy = proxies.find((p) => p.proxyId === proxyId);
  return switchProxy(proxyId, proxy?.name ?? name, open);
}
