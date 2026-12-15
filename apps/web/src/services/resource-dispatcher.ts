// 资源数据 dispatcher: 把 proxy 主动推送的 command_list_push / file_tree_push
// 写进 command-store / file-store，喂给 SlashCommandPicker 与 FilePathPicker。
// 请求-响应式的 dir_list_response 由发起请求的 FilePathPicker 独占处理，避免双写缓存。
import type { RelayControlMessage } from "@dev-anywhere/shared";
import { useCommandStore } from "@/stores/command-store";
import { useAppStore } from "@/stores/app-store";
import { useSessionControlsStore } from "@/stores/session-controls-store";
import { useFileStore } from "@/stores/file-store";
import { registerDispatcher } from "./dispatcher-registry";
import type { InboundMessage, SessionResourcesSnapshot } from "./relay-client";

function handleCommandListPush(
  msg: Extract<RelayControlMessage, { type: "command_list_push" }>,
): void {
  useCommandStore.getState().setSessionCommands(msg.sessionId, msg.commands);
}

function handleFileTreePush(msg: Extract<RelayControlMessage, { type: "file_tree_push" }>): void {
  applyFileTreeGroups(msg.groups);
}

function applyFileTreeGroups(
  groups: Extract<RelayControlMessage, { type: "file_tree_push" }>["groups"],
): void {
  const store = useFileStore.getState();
  if (groups.length === 0) return;
  // proxy 约定 groups[0] 即 session cwd; 其余为 cwd 下直接子目录, 作为第二层预热
  store.setCwd(groups[0].path);
  for (const g of groups) {
    store.setDirEntries(g.path, g.entries);
  }
}

// Apply only after RelayClient has matched both requestId and sessionId.
export function applySessionResources(snapshot: SessionResourcesSnapshot): void {
  if (snapshot.error || snapshot.errorCode) return;
  useSessionControlsStore.getState().setControls(snapshot.sessionId, snapshot.controls);
  useCommandStore.getState().setSessionCommands(snapshot.sessionId, snapshot.commands);
  useFileStore.getState().clearTree();
  applyFileTreeGroups(snapshot.groups);
}

export function dispatchResourceMessage(msg: InboundMessage): void {
  switch (msg.type) {
    case "session_controls_push":
      useSessionControlsStore.getState().setControls(msg.sessionId, msg.controls);
      break;
    case "command_list_push":
      handleCommandListPush(msg);
      break;
    case "file_tree_push":
      handleFileTreePush(msg);
      break;
    case "proxy_info":
      // 请求响应由带 binding scope 校验的调用方写入，避免旧开发机响应污染新绑定。
      if (!msg.requestId) {
        const app = useAppStore.getState();
        if (app.selectedProxyId && app.proxyOnline && !app.proxySwitchTarget) {
          const fileStore = useFileStore.getState();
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

export function registerResourceDispatcher(): () => void {
  return registerDispatcher("registerResourceDispatcher", () => dispatchResourceMessage);
}
