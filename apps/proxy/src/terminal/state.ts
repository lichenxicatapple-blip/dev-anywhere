import type { Socket } from "node:net";
import { createFSM } from "@dev-anywhere/shared";
import { serializeIpc } from "../ipc/ipc-protocol.js";

// terminal 进程生命周期状态
export const TerminalState = {
  INIT: "init",
  CONNECTING_SERVICE: "connecting_service",
  CREATING_SESSION: "creating_session",
  RUNNING: "running",
  RECONNECTING: "reconnecting",
  EXITED: "exited",
} as const;
export type TerminalState = (typeof TerminalState)[keyof typeof TerminalState];

// 允许的状态转换。CREATING_SESSION/RUNNING 下可被 socket close 打断进入 RECONNECTING；
// 任意非终态都可能被 PTY 退出或 SIGTERM 打断进入 EXITED。
export const TERMINAL_TRANSITIONS: Record<TerminalState, readonly TerminalState[]> = {
  init: ["connecting_service"],
  connecting_service: ["creating_session", "exited"],
  creating_session: ["running", "reconnecting", "exited"],
  running: ["reconnecting", "exited"],
  reconnecting: ["creating_session", "running", "exited"],
  exited: [],
};

// 重连会替换 socket，远程分离会清空 sessionId。退出时读取两者的最新值。
interface ExitHandlerDeps {
  fsm: ReturnType<typeof createFSM<TerminalState>>;
  getSocket: () => Socket;
  getSessionId: () => string | null;
  stopIdleChecker: () => void;
  // 释放 xterm headless 渲染资源（HeadlessTerminal、SerializeAddon、UnicodeGraphemesAddon
  // 等）。process 退出后 OS 会回收文件描述符等系统资源，但 wasm 模块状态、addon listener
  // 留到 process 末期会让多次 spawn-exit 循环（如测试场景）累积内存。
  disposeRenderResources?: () => void;
  // 测试注入点，production 默认 process.exit
  exit?: (code: number) => void;
}

// 构造统一的收尾函数：转 EXITED → 停 idle 定时器 → 给 serve 发 pty_deregister → 退进程。
// onSessionExit 与 SIGTERM handler 共享同一实例；Ctrl+C 两连击或 PTY 退出与 SIGTERM 竞争时，
// 第二次调用通过 fsm EXITED 检查直接短路。
export function createExitHandler(
  deps: ExitHandlerDeps,
): (code: number, errorTail?: string) => void {
  const exit = deps.exit ?? ((code: number) => process.exit(code));
  return (code: number, errorTail?: string) => {
    if (deps.fsm.is(TerminalState.EXITED)) return;
    deps.fsm.transitionTo(TerminalState.EXITED);
    deps.stopIdleChecker();
    deps.disposeRenderResources?.();
    const socket = deps.getSocket();
    const sessionId = deps.getSessionId();
    if (socket.writable && sessionId) {
      socket.end(
        serializeIpc({
          type: "pty_deregister",
          sessionId,
          exitCode: code,
          ...(errorTail ? { errorTail } : {}),
        }),
        () => exit(code),
      );
    } else {
      exit(code);
    }
  };
}
