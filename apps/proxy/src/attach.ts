import type { Socket } from "node:net";
import { StringDecoder } from "node:string_decoder";
import { ATTACH_SOCK_PATH, PROFILE_NAME } from "./common/paths.js";
import { findClosestAncestorPid } from "./common/process-ancestry.js";
import { tryConnectSocket } from "./common/socket-connect.js";
import {
  attachLine,
  AttachResponseSchema,
  readAttachMessages,
  type AttachResponse,
  type AttachSession,
} from "./ipc/attach-protocol.js";
import {
  rawInput,
  resolveAttachTarget,
  resumeHint,
  selectAttachSession,
  sessionRow,
  sessionTitle,
} from "./terminal/attach-selector.js";
import { createAttachInput, createAttachOutputFilter } from "./terminal/attach-streams.js";
import { restoreHostTerminalModes } from "./terminal/tty.js";

async function connect(): Promise<Socket> {
  const socket = await tryConnectSocket(ATTACH_SOCK_PATH);
  if (!socket) {
    throw new Error(`本机 Proxy（${PROFILE_NAME}）未运行或不支持 attach，请启动或升级服务。`);
  }
  return socket;
}

type SessionList = Extract<AttachResponse, { type: "list" }>;

async function listSessions(): Promise<SessionList> {
  const socket = await connect();
  try {
    return await new Promise<SessionList>((resolve, reject) => {
      const invalid = () => reject(new Error("无法获取本机会话列表。"));
      socket.setTimeout(5_000, invalid);
      socket.once("error", reject);
      socket.once("close", invalid);
      readAttachMessages(
        socket,
        AttachResponseSchema,
        (message) => (message.type === "list" ? resolve(message) : invalid()),
        invalid,
        invalid,
      );
      socket.write(attachLine({ type: "list" }));
    });
  } finally {
    socket.destroy();
  }
}

export function ownSessions(ptyPids: SessionList["ptyPids"], env: NodeJS.ProcessEnv): Set<string> {
  const self = new Set<string>();
  if (env.DEV_ANYWHERE_ATTACH_SESSION) self.add(env.DEV_ANYWHERE_ATTACH_SESSION);
  if (env.DEV_ANYWHERE_DELEGATE_SESSION) self.add(env.DEV_ANYWHERE_DELEGATE_SESSION);
  if (!self.size) {
    // A pre-upgrade shell PTY did not inherit either ID. Do the process lookup here,
    // never on Serve's input/output path.
    const owner = findClosestAncestorPid(process.ppid, Object.values(ptyPids));
    for (const [id, pid] of Object.entries(ptyPids)) {
      if (pid === owner) self.add(id);
    }
  }
  return self;
}

function failure(message: Extract<AttachResponse, { type: "error" }>): string {
  if (message.code === "json_session" && message.session) return resumeHint(message.session);
  return {
    invalid_request: "挂载请求无效。",
    session_missing: "会话已不存在。",
    json_session: "对话模式没有终端画面。",
    terminal_unavailable: "会话的终端尚未连接，请稍后重试。",
    snapshot_timeout: "等待终端画面超时，请重新挂载。",
    buffer_overflow: "终端输入或输出积压过多，请重新挂载。",
  }[message.code];
}

const ATTACH_SPLASH_MS = 700;
const SPLASH_BUFFER_LIMIT = 4 * 1024 * 1024;

export function attachTerminal(
  socket: Socket,
  session: AttachSession,
  stdin: NodeJS.ReadStream,
  stdout: NodeJS.WriteStream,
  splashMs = ATTACH_SPLASH_MS,
): Promise<string> {
  const size = () => ({ cols: stdout.columns ?? 0, rows: stdout.rows ?? 0 });
  const label = `${sessionTitle(session)} (${session.id.slice(0, 8)})`;
  const decoder = new StringDecoder("utf8");
  return new Promise<string>((resolve, reject) => {
    let finished = false;
    let snapshotReceived = false;
    let screenRevealed = false;
    let splashShown = false;
    let ready = false;
    let restore = () => {};
    let splashTimer: NodeJS.Timeout | undefined;
    let pendingOutput: Buffer[] = [];
    let pendingBytes = 0;
    const filterOutput = createAttachOutputFilter();
    const timer = setTimeout(() => finish("等待终端画面超时。", true), 7_000);
    function revealScreen() {
      if (screenRevealed || finished) return;
      screenRevealed = true;
      clearTimeout(splashTimer);
      splashTimer = undefined;
      const chunks = pendingOutput;
      pendingOutput = [];
      pendingBytes = 0;
      let canContinue = true;
      if (stdout.isTTY && !stdout.write("\x1b[H\x1b[2J")) canContinue = false;
      for (const chunk of chunks) {
        if (!stdout.write(chunk)) canContinue = false;
      }
      if (!canContinue) socket.pause();
      else if (socket.isPaused()) socket.resume();
    }
    function finish(message: string, failed = false) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearTimeout(splashTimer);
      pendingOutput = [];
      pendingBytes = 0;
      keys.close();
      stdin.off("data", input);
      socket.off("drain", resumeInput);
      stdout.off("resize", resize);
      stdout.off("drain", drain);
      stdout.off("error", invalid);
      restore();
      if (!stdout.destroyed) {
        if (screenRevealed) restoreHostTerminalModes(stdout, true);
        else if (splashShown && stdout.isTTY) stdout.write("\r\x1b[K");
      }
      // Flush input preceding Ctrl+] in the same read. Never signal the remote process.
      if (failed) socket.destroy();
      else socket.destroySoon();
      if (failed) reject(new Error(message));
      else resolve(message);
    }
    const invalid = () => finish("本地挂载连接异常中断。", true);
    const detach = () => (ready ? finish(`已退出 ${label}，后台继续运行`) : invalid());
    const keys = createAttachInput((data) => {
      if (!data) return;
      revealScreen();
      if (!socket.write(attachLine({ type: "input", data }))) stdin.pause();
    }, detach);
    function input(chunk: Buffer) {
      // Keep escaped JSON below the request limit even for a large UTF-8 paste.
      for (let offset = 0; offset < chunk.length && !finished; offset += 32_768) {
        keys.write(decoder.write(chunk.subarray(offset, offset + 32_768)));
      }
    }
    function resumeInput() {
      if (ready && !finished) stdin.resume();
    }
    function startInput() {
      clearTimeout(timer);
      ready = true;
      stdin.on("data", input);
      if (!socket.writableNeedDrain) resumeInput();
      if (splashMs > 0 && stdout.isTTY) {
        splashShown = true;
        stdout.write("\r\x1b[K按 Ctrl+] 退出");
        splashTimer = setTimeout(revealScreen, splashMs);
      } else {
        revealScreen();
      }
    }
    function resize() {
      socket.write(attachLine({ type: "resize", ...size() }));
    }
    function drain() {
      if (screenRevealed || pendingBytes < SPLASH_BUFFER_LIMIT) socket.resume();
    }
    socket.on("error", invalid);
    socket.once("close", invalid);
    socket.on("drain", resumeInput);
    const inputClosed = () => finish("本地终端输入已关闭。", true);
    if (stdin.destroyed || stdin.readableEnded) return inputClosed();
    try {
      stdin.pause();
      restore = rawInput(stdin, detach, inputClosed);
    } catch {
      return finish("无法进入终端原始模式。", true);
    }
    readAttachMessages(
      socket,
      AttachResponseSchema,
      (message) => {
        switch (message.type) {
          case "error":
            return finish(failure(message), true);
          case "closed":
            if (message.reason === "service_stopping") return finish("本机 Proxy 正在停止。", true);
            if (message.reason === "terminal_disconnected")
              return finish("会话的终端连接已断开。", true);
            if (ready) revealScreen();
            return finish(
              "会话已结束" +
                (message.exitCode === undefined ? "" : `（退出码 ${message.exitCode}）`),
              !ready,
            );
          case "snapshot":
            if (snapshotReceived) return invalid();
            snapshotReceived = true;
            if (message.bytes === 0) startInput();
            break;
          case "output":
            if (!ready) invalid();
            break;
          default:
            invalid();
        }
      },
      invalid,
      (data, remaining) => {
        const output = filterOutput(data);
        if (output.length) {
          if (screenRevealed) {
            if (!stdout.write(output)) socket.pause();
          } else {
            pendingOutput.push(output);
            pendingBytes += output.length;
            if (pendingBytes >= SPLASH_BUFFER_LIMIT) socket.pause();
          }
        }
        if (!ready && !remaining) startInput();
      },
    );
    socket.write(attachLine({ type: "open", sessionId: session.id, ...size() }));
    stdout.on("resize", resize);
    stdout.on("drain", drain);
    stdout.on("error", invalid);
  });
}

export async function runAttach(
  target: string | undefined,
  options: { list?: boolean; json?: boolean },
): Promise<void> {
  const { stdin, stdout } = process;
  const listing = options.json || options.list;
  if (!listing && (!stdin.isTTY || !stdout.isTTY)) {
    throw new Error("请在本地或 SSH 交互式终端执行 attach <session-id>，或使用 attach --list。");
  }
  const { sessions, ptyPids } = await listSessions();
  if (listing) {
    console.log(
      options.json
        ? JSON.stringify(sessions)
        : sessions.map((s) => sessionRow(s)).join("\n") || "当前没有活跃会话。",
    );
    return;
  }
  const self = ownSessions(ptyPids, process.env);
  if (self.size > 0) {
    throw new Error("当前已在 DEV Anywhere 终端会话内，请在外层本地终端执行 attach。");
  }
  const session = target
    ? resolveAttachTarget(sessions, target)
    : await selectAttachSession(sessions, stdin, stdout);
  if (session) console.error(await attachTerminal(await connect(), session, stdin, stdout));
}
