// 资源数据 dispatcher: 把 proxy 主动推送的 command_list_push / file_tree_push
// 写进 command-store / file-store，喂给 SlashCommandPicker 与 FilePathPicker。
// 请求-响应式的 dir_list_response 由发起请求的 FilePathPicker 独占处理，避免双写缓存。
import type { RelayControlMessage } from "@dev-anywhere/shared";
import { beginSessionRequest, createProxyContext, type ProxyContext } from "./proxy-context";
import type { InboundMessage, RelayClient, SessionResourcesSnapshot } from "./relay-client";

function handleCommandListPush(
  ctx: ProxyContext,
  msg: Extract<RelayControlMessage, { type: "command_list_push" }>,
): void {
  ctx.commands.getState().setSessionCommands(msg.sessionId, msg.commands);
}

function handleFileTreePush(
  ctx: ProxyContext,
  msg: Extract<RelayControlMessage, { type: "file_tree_push" }>,
): void {
  applyFileTreeGroups(ctx, msg.groups);
}

function applyFileTreeGroups(
  ctx: ProxyContext,
  groups: Extract<RelayControlMessage, { type: "file_tree_push" }>["groups"],
): void {
  const store = ctx.file.getState();
  if (groups.length === 0) return;
  // proxy 约定 groups[0] 即 session cwd; 其余为 cwd 下直接子目录, 作为第二层预热
  store.setCwd(groups[0].path);
  for (const g of groups) {
    store.setDirEntries(g.path, g.entries);
  }
}

// Apply only after RelayClient has matched both requestId and sessionId.
export function applySessionResources(
  snapshot: SessionResourcesSnapshot,
  ctx = createProxyContext(),
): void {
  if (snapshot.error || snapshot.errorCode) return;
  ctx.controls.getState().setControls(snapshot.sessionId, snapshot.controls);
  ctx.commands.getState().setSessionCommands(snapshot.sessionId, snapshot.commands);
  // Directory keys are absolute and already isolated by owner. A new session
  // changes the relative-path base, not the other warmed directory listings.
  if (!snapshot.groups.length) ctx.file.getState().setCwd("");
  applyFileTreeGroups(ctx, snapshot.groups);
}

export function syncSessionResources(relay: RelayClient, sessionId: string) {
  const { ctx, current } = beginSessionRequest(relay, sessionId, "resources");
  let cancelled = false;
  void relay
    .requestSessionResources(sessionId)
    .then((resources) => {
      if (current(cancelled)) applySessionResources(resources, ctx);
    })
    .catch((err: unknown) => {
      if (current(cancelled))
        console.error("[chat] requestSessionResources failed", { sessionId }, err);
    });
  void relay
    .requestAgentStatuses(sessionId)
    .then((statuses) => {
      if (!current(cancelled)) return;
      for (const status of statuses)
        ctx.session.getState().setAgentStatus(status.sessionId, status.payload);
    })
    .catch((err: unknown) => {
      if (current(cancelled))
        console.error("[chat] requestAgentStatuses failed", { sessionId }, err);
    });
  return () => {
    cancelled = true;
  };
}

export function dispatchResourceMessage(msg: InboundMessage, ctx = createProxyContext()): void {
  switch (msg.type) {
    case "session_controls_push":
      ctx.controls.getState().setControls(msg.sessionId, msg.controls);
      break;
    case "command_list_push":
      handleCommandListPush(ctx, msg);
      break;
    case "file_tree_push":
      handleFileTreePush(ctx, msg);
      break;
    case "proxy_info":
      // 请求响应由带 binding scope 校验的调用方写入，避免旧开发机响应污染新绑定。
      if (!msg.requestId) {
        const app = ctx.connection.getState();
        const scope = ctx.previews.getActiveScope();
        if (app.connected && app.proxyOnline && scope?.proxyId === app.selectedProxyId) {
          const fileStore = ctx.file.getState();
          fileStore.setHomePath(msg.homePath);
          fileStore.setAgentCli(msg.agentCli);
          app.setTerminalShells(msg.terminalShells);
        }
      }
      break;
    default:
      break;
  }
}
