import { on, once } from "node:events";
import { Agent } from "node:http";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { Duplex, Readable, Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import WebSocket from "ws";
import { resolveCodexCommand } from "../providers/codex.js";
import { spawnCommand } from "./command-launch.js";
import { terminalLogger as log } from "./logger.js";

type Request = (method: string, params: object) => Promise<Record<string, unknown>>;
interface Context {
  command: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
}

// Codex renders 29 UUID characters plus "..." in a 32-character title field.
const threadTitle =
  /(?:^| \| )([\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-(?:[\da-f]{12}|[\da-f]{5}\.\.\.))$/i;
export function codexTitleThreadPrefix(title: string): string | undefined {
  return threadTitle
    .exec(title)?.[1]
    .replace(/\.\.\.$/, "")
    .toLowerCase();
}

function directoryFromTitle(title: string, home: string): string | undefined {
  const separator = title.lastIndexOf(" | ");
  if (separator <= 0) return;
  const path = title.slice(0, separator);
  // Codex truncates long fields. Only use a complete, absolute directory.
  if (path.includes("...") || path.includes("…") || /[\0\r\n]/.test(path)) return;
  if (isAbsolute(path)) return path;
  if (!isAbsolute(home)) return;
  if (path === "~") return home;
  if (path.startsWith("~/") || (process.platform === "win32" && path.startsWith("~\\"))) {
    return join(home, path.slice(2));
  }
}

// Only customize the title for local interactive sessions. Leave explicit
// backends, user config overrides and non-interactive commands alone.
const valueOptions = new Set([
  "-m",
  "--model",
  "-C",
  "--cd",
  "-i",
  "--image",
  "-a",
  "--ask-for-approval",
  "-s",
  "--sandbox",
]);
const interactiveCommands = new Set(["resume", "fork"]);
const otherCommands = new Set([
  "agents",
  "exec",
  "e",
  "review",
  "login",
  "logout",
  "mcp",
  "plugin",
  "app-server",
  "remote-control",
  "app",
  "completion",
  "update",
  "doctor",
  "sandbox",
  "debug",
  "apply",
  "a",
  "queue",
  "archive",
  "delete",
  "migrate-rollouts",
  "migrate-nfs-db",
  "unarchive",
  "cloud",
  "features",
  "exec-server",
  "help",
]);
function canObserveTitle(args: string[]): boolean {
  let sawPositional = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") break;
    const option = arg.split("=", 1)[0];
    if (valueOptions.has(option)) {
      if (!arg.includes("=")) i++;
      continue;
    }
    if (arg.startsWith("-")) {
      if (
        ![
          "--no-alt-screen",
          "--dangerously-bypass-approvals-and-sandbox",
          "--last",
          "--all",
        ].includes(arg)
      )
        return false;
    } else if (!sawPositional) {
      if (otherCommands.has(arg)) return false;
      sawPositional = !interactiveCommands.has(arg);
    }
  }
  return true;
}

// A shortened directory can be resolved if the CLI chose a shared server.
// This temporary client only reads thread metadata. It never starts a server.
async function withServer<T>(
  context: Context,
  work: (request: Request) => Promise<T>,
  cancel?: AbortSignal,
): Promise<T> {
  cancel?.throwIfAborted();
  const child = spawnCommand(context.command, ["app-server", "proxy"], {
    cwd: context.cwd,
    env: context.env,
    stdio: ["pipe", "pipe", "ignore"],
  });
  const stream = Duplex.from({
    readable: Readable.toWeb(child.stdout!),
    writable: Writable.toWeb(child.stdin!),
  });
  const agent = new Agent({ keepAlive: false });
  agent.createConnection = () => stream;
  const socket = new WebSocket("ws://localhost/", { agent, perMessageDeflate: false });
  const stop = new AbortController();
  const signals = [stop.signal, AbortSignal.timeout(3000)];
  if (cancel) signals.push(cancel);
  const signal = AbortSignal.any(signals);
  socket.on("error", (error) => stop.abort(error));
  socket.on("close", () => stop.abort());
  child.on("error", (error) => stop.abort(error));
  child.on("exit", () => stop.abort());
  const messages = on(socket, "message", { signal });
  let id = 0;
  const request: Request = async (method, params) => {
    socket.send(JSON.stringify({ id: ++id, method, params }));
    for (;;) {
      const { value, done } = await messages.next();
      if (done) throw new Error("Codex App Server disconnected");
      const reply = JSON.parse(value[0].toString());
      if (reply.id !== id) continue;
      if (reply.error || !reply.result) throw new Error(`Codex App Server rejected ${method}`);
      return reply.result;
    }
  };
  try {
    await once(socket, "open", { signal });
    await request("initialize", { clientInfo: { name: "dev-anywhere", version: "1" } });
    socket.send(JSON.stringify({ method: "initialized" }));
    return await work(request);
  } finally {
    await messages.return?.();
    socket.terminate();
    child.kill();
    stream.destroy();
    agent.destroy();
  }
}

export async function readCodexTerminalCwd(
  request: Request,
  prefix: string,
): Promise<string | undefined> {
  let cursor: string | undefined;
  let match: string | undefined;
  do {
    const page = await request("thread/loaded/list", { cursor });
    if (!Array.isArray(page.data)) return;
    for (const id of page.data) {
      if (typeof id !== "string" || !id.startsWith(prefix)) continue;
      if (match && id !== match) return;
      match = id;
    }
    cursor = typeof page.nextCursor === "string" ? page.nextCursor : undefined;
  } while (cursor);
  if (!match) return;
  const { thread } = await request("thread/read", { threadId: match, includeTurns: false });
  if (
    thread &&
    typeof thread === "object" &&
    "id" in thread &&
    thread.id === match &&
    "cwd" in thread &&
    typeof thread.cwd === "string" &&
    isAbsolute(thread.cwd)
  )
    return thread.cwd;
}

export class CodexTerminalDirectory {
  private title?: string;
  private lookup?: AbortController;

  constructor(
    private readonly readCwd: (prefix: string, signal: AbortSignal) => Promise<string | undefined>,
    private readonly home = homedir(),
  ) {}

  static prepare(
    args: string[],
    cwd: string,
    env: NodeJS.ProcessEnv,
  ): CodexTerminalDirectory | undefined {
    if (env.CODEX_EXEC_SERVER_URL || !canObserveTitle(args)) return;
    return new CodexTerminalDirectory(
      async (prefix, signal) =>
        withServer(
          { command: resolveCodexCommand(env, cwd), env, cwd },
          (request) => readCodexTerminalCwd(request, prefix),
          signal,
        ),
      (process.platform === "win32" ? env.USERPROFILE : env.HOME) || homedir(),
    );
  }

  launchArgs(args: string[]): string[] {
    // Let Codex choose its native transport, including whether to use a daemon.
    return ["-c", 'tui.terminal_title=["current-dir","session-id"]', ...args];
  }

  observeTitle(title: string, report: (cwd: string) => void): void {
    if (title === this.title) return;
    this.title = title;
    this.lookup?.abort();
    const prefix = codexTitleThreadPrefix(title);
    if (!prefix) return;

    // An embedded session may not have a control socket at all.
    const directory = directoryFromTitle(title, this.home);
    if (directory) {
      report(directory);
      return;
    }
    this.lookup = new AbortController();
    const { signal } = this.lookup;
    void (async () => {
      for (const delay of [0, 150, 600]) {
        if (delay) await sleep(delay);
        if (signal.aborted) return;
        // Retry only when the server exists but the new thread isn't loaded yet.
        let cwd: string | undefined;
        try {
          cwd = await this.readCwd(prefix, signal);
        } catch {
          return;
        }
        if (signal.aborted) return;
        if (cwd) {
          report(cwd);
          return;
        }
      }
      log.debug("Could not identify the foreground Codex thread's directory");
    })();
  }

  dispose(): void {
    this.lookup?.abort();
  }
}
