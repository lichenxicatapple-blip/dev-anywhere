import { toast } from "@/components/toast";
import type { ProxyContext } from "./proxy-context";
import type { RelayClient } from "./relay-client";
import type { PreviewScope } from "./preview-scope";
import { loadSessionHistory } from "./session-history-loader";

// 本机 650+ 个历史文件约 2.2s 扫完；给移动弱网留充足余量，但不要让失败请求锁住刷新整整 30s。
const SESSION_HISTORY_LOAD_TIMEOUT_MS = 15_000;

function previewBindingIsCurrent(
  ctx: ProxyContext,
  relay: RelayClient,
  scope: PreviewScope,
): boolean {
  return (
    ctx.connection.getState().selectedProxyId === scope.proxyId &&
    ctx.previews.isActive(relay, scope)
  );
}

export function requestProxyState(
  ctx: ProxyContext,
  relay: RelayClient,
  scope: PreviewScope,
): void {
  if (!previewBindingIsCurrent(ctx, relay, scope)) return;
  relay.sendControl({ type: "session_list_request" });
  requestSessionHistory(ctx, relay);
  void ctx.previews.syncWebSnapshot(scope).catch((error: unknown) => {
    if (error instanceof Error && error.name === "AbortError") return;
    console.error("[proxy-sync] requestWebPreviewList failed", error);
  });
  void ctx.previews.syncDeviceSnapshot(scope).catch((error: unknown) => {
    if (error instanceof Error && error.name === "AbortError") return;
    console.error("[proxy-sync] requestDevicePreviewList failed", error);
  });
  void relay
    .requestProxyInfo()
    .then((info) => {
      if (!previewBindingIsCurrent(ctx, relay, scope)) return;
      const fileStore = ctx.file.getState();
      fileStore.setHomePath(info.homePath);
      fileStore.setAgentCli(info.agentCli);
      ctx.connection.getState().setTerminalShells(info.terminalShells);
    })
    .catch((err: unknown) => {
      if (!previewBindingIsCurrent(ctx, relay, scope)) return;
      console.error("[proxy-sync] requestProxyInfo failed", err);
      if (ctx.isForeground()) toast.error("无法获取开发机信息");
    });
  void relay
    .requestAgentStatuses()
    .then((statuses) => {
      if (!previewBindingIsCurrent(ctx, relay, scope)) return;
      const store = ctx.session.getState();
      for (const status of statuses) {
        store.setAgentStatus(status.sessionId, status.payload);
      }
    })
    .catch((err: unknown) => {
      if (!previewBindingIsCurrent(ctx, relay, scope)) return;
      // 后台辅助数据，失败仅日志，不打扰用户（避免每次重连飞 toast）
      console.error("[proxy-sync] requestAgentStatuses failed", err);
    });
}

function requestSessionHistory(ctx: ProxyContext, relay: RelayClient): void {
  void loadSessionHistory(relay, SESSION_HISTORY_LOAD_TIMEOUT_MS).then((result) => {
    if (result.status === "failed" && ctx.isForeground()) {
      console.error("[proxy-sync] requestSessionHistory failed", result.error);
      const app = ctx.connection.getState();
      // 手机唤醒时，旧连接上的请求会随 socket 断开而失败；新连接随后会重新同步。
      // 只有连接已经稳定后仍然失败，才向用户报告真正需要关注的问题。
      if (!app.connected || !app.proxyOnline || app.phase === "reconnecting") return;
      toast.warning("历史会话加载失败，可点击刷新重试");
    }
  });
}
