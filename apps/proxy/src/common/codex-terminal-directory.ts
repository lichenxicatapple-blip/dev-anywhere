import { execFile } from "node:child_process";
import { on, once } from "node:events";
import { Agent } from "node:http";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import { Duplex, Readable, Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import WebSocket from "ws";
import { resolveCodexCommand } from "../providers/codex.js";
import { prepareCommandLaunch, spawnCommand } from "./command-launch.js";
import { findExecutableCandidates } from "./executable.js";
import { terminalLogger as log } from "./logger.js";
import { codexDelegationContextArg } from "./delegation-identity.js";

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

// Keep CLI subcommands and custom backend/config selections on their original
// transport. These switches apply to the interactive client or the new thread.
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
function canAttach(args: string[]): boolean {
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

// Use Codex's own socket discovery on each platform. The proxy speaks WebSocket
// frames over its stdio. The HTTP upgrade travels only through that child.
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

async function ready(context: Context): Promise<boolean> {
  try {
    return await withServer(context, async (request) =>
      Array.isArray((await request("thread/loaded/list", { limit: 1 })).data),
    );
  } catch {
    return false;
  }
}

async function ensureServer(context: Context): Promise<boolean> {
  if (await ready(context)) return true;
  // Older CLIs and custom launchers must keep their native startup path.
  const probe = prepareCommandLaunch(
    context.command,
    ["--help"],
    context.env,
    process.platform,
    context.cwd,
  );
  const { stdout } = await promisify(execFile)(probe.command, probe.args, {
    cwd: context.cwd,
    env: probe.env,
    windowsVerbatimArguments: probe.windowsVerbatimArguments,
    windowsHide: true,
    timeout: 2000,
  });
  if (!stdout.includes("--no-daemon") || !stdout.includes("unix://")) return false;
  // The CLI locks its default socket during bind. Concurrent terminals can
  // race to start it, then attach to the winner. Other clients share its lifetime.
  // Start outside the opening project so its local config is not a daemon default.
  const home = homedir();
  const executable = isAbsolute(context.command)
    ? context.command
    : findExecutableCandidates(context.command, context.env, { cwd: context.cwd })[0];
  if (!executable) return false;
  const server = spawnCommand(executable, ["app-server", "--listen", "unix://"], {
    cwd: home,
    env: { ...context.env, PWD: home },
    detached: true,
    stdio: "ignore",
  });
  server.on("error", (error) => log.debug({ err: error.message }, "Codex App Server spawn failed"));
  server.unref();
  const deadline = Date.now() + 4000;
  let delay = 50;
  do {
    await sleep(delay);
    if (await ready(context)) return true;
    // A competing starter may have won the bind but still be initializing.
    delay = Math.min(delay * 2, 500);
  } while (Date.now() < deadline);
  return false;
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
  private prefix?: string;
  private lookup?: AbortController;

  constructor(
    private readonly readCwd: (prefix: string, signal: AbortSignal) => Promise<string | undefined>,
  ) {}

  static async prepare(
    args: string[],
    cwd: string,
    env: NodeJS.ProcessEnv,
  ): Promise<CodexTerminalDirectory | undefined> {
    if (env.CODEX_EXEC_SERVER_URL || !canAttach(args)) return;
    try {
      const context = { command: resolveCodexCommand(env, cwd), env, cwd };
      if (await ensureServer(context))
        return new CodexTerminalDirectory((prefix, signal) =>
          withServer(context, (request) => readCodexTerminalCwd(request, prefix), signal),
        );
    } catch (error) {
      log.debug({ err: String(error) }, "Codex terminal will use its native transport");
    }
  }

  launchArgs(args: string[], sessionId?: string): string[] {
    return [
      "--remote",
      "unix://",
      "-c",
      'tui.terminal_title=["project","session-id"]',
      ...codexDelegationContextArg(sessionId),
      ...args,
    ];
  }

  observeTitle(title: string, report: (cwd: string) => void): void {
    const prefix = codexTitleThreadPrefix(title);
    if (prefix === this.prefix) return;
    this.prefix = prefix;
    this.lookup?.abort();
    if (!prefix) return;
    this.lookup = new AbortController();
    const { signal } = this.lookup;
    void (async () => {
      for (const delay of [0, 150, 600]) {
        if (delay) await sleep(delay);
        if (signal.aborted) return;
        const cwd = await this.readCwd(prefix, signal).catch(() => undefined);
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
