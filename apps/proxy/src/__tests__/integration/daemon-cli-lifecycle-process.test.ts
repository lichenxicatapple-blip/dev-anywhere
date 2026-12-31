import { createHash } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { spawn as spawnPty, type IPty } from "node-pty";
import { WebSocket } from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { createRelayServer } from "@dev-anywhere/relay/server";
import { createLogger } from "@dev-anywhere/shared/logger";
import {
  BrowserE2ee,
  pairRequestText,
  sasCode,
  type PairRequest,
  decodeBinaryFrame,
  RELAY_CONTROL_PROTOCOL_VERSION,
  type ControlMessage,
  type RelayControlMessage,
  type RelayControlType,
} from "@dev-anywhere/shared";
import { tryAcquireFileLock } from "#src/common/file-lock.js";
import {
  processArgvMatchesManagedSession,
  readProcessArgv,
} from "#src/common/managed-session-process.js";
import { identityPath, loadIdentity } from "#src/common/device-identity.js";
import { localApprover } from "#src/common/local-pairing.js";
import { enrollBrowser } from "./e2ee-fixture.js";
import { buildProxyProfilePaths } from "#src/common/paths.js";
import { requestServiceControl, type ServiceStatus } from "#src/common/service-control.js";
import { requestServiceHost } from "#src/common/service-host-control.js";
import { serializeIpc, TERMINAL_IPC_PROTOCOL_VERSION } from "#src/ipc/ipc-protocol.js";
import { requestTerminalAdmission } from "#src/terminal/admission-client.js";
import { waitForMessage as waitForTerminalMessage } from "#src/terminal/serve-bootstrap.js";

const PROCESS_TIMEOUT_MS = 45_000;
const OUTPUT_LIMIT_BYTES = 128 * 1024;
const REPO_ROOT = fileURLToPath(new URL("../../../../../", import.meta.url));
const CLI_PATH = fileURLToPath(new URL("../../index.ts", import.meta.url));
const AUTO_START_PATH = fileURLToPath(
  new URL("./fixtures/daemon-auto-start-client.ts", import.meta.url),
);
const FAKE_AGENT_SOURCE = fileURLToPath(new URL("./fixtures/fake-agent.ts", import.meta.url));

interface Fixture {
  root: string;
  profile: string;
  env: NodeJS.ProcessEnv;
  paths: ReturnType<typeof buildProxyProfilePaths>;
  observedInstances: Map<string, number>;
}
interface ProcessResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}
const fixtures = new Set<Fixture>();
const commandChildren = new Map<ChildProcess, Promise<void>>();
const terminalPtys = new Set<IPty>();

function interactiveCli(fixture: Fixture, args: string[], cols = 94, rows = 27) {
  const pty = spawnPty(
    process.execPath,
    ["--import", "tsx", CLI_PATH, "--profile", fixture.profile, ...args],
    {
      cwd: REPO_ROOT,
      env: fixture.env as Record<string, string>,
      name: "xterm-256color",
      cols,
      rows,
    },
  );
  terminalPtys.add(pty);
  let output = "";
  let exitCode: number | undefined;
  pty.onData((text) => {
    output += text;
    if (Buffer.byteLength(output) > OUTPUT_LIMIT_BYTES) pty.kill();
  });
  pty.onExit((event) => {
    terminalPtys.delete(pty);
    exitCode = event.exitCode;
  });
  return {
    pty,
    output: () => output,
    wait: (pattern: RegExp) => expect.poll(() => output, { timeout: 10_000 }).toMatch(pattern),
    exited: (code = 0) => expect.poll(() => exitCode, { timeout: 10_000 }).toBe(code),
  };
}

async function reservePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Could not reserve fixture port");
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  return address.port;
}

async function createFixture(profile = "default", sharedRoot?: string): Promise<Fixture> {
  // Keep real Unix socket paths below macOS's length limit, including non-default profiles.
  const root =
    sharedRoot ?? mkdtempSync(join(process.platform === "win32" ? tmpdir() : "/tmp", "da-"));
  const paths = buildProxyProfilePaths(root, profile);
  mkdirSync(paths.appDir, { recursive: true });
  const config = sharedRoot
    ? JSON.parse(readFileSync(paths.configPath, "utf8"))
    : {
        defaultProfile: profile,
        autoUpdate: false,
        profiles: {},
        relays: { fixture: { url: "ws://127.0.0.1:1" } },
      };
  config.profiles[profile] = { relay: "fixture" };
  writeFileSync(paths.configPath, JSON.stringify(config), { mode: 0o600 });
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (
      key.startsWith("DEV_ANYWHERE_") ||
      key.startsWith("RELAY_") ||
      ["CLAUDE_BIN", "CODEX_BIN", "KIMI_BIN", "CURSOR_BIN", "LOG_LEVEL"].includes(key)
    )
      delete env[key];
  }
  Object.assign(env, {
    HOME: root,
    USERPROFILE: root,
    NODE_ENV: "test",
    VITEST: "1",
    // Some lifecycle cases remove VITEST to inspect real service logs.
    DEV_ANYWHERE_KEEP_AWAKE_ON_AC: "0",
    DEV_ANYWHERE_HOOK_PORT: String(await reservePort()),
  });
  const fixture = { root, profile, env, paths, observedInstances: new Map<string, number>() };
  fixtures.add(fixture);
  return fixture;
}

function startNode(args: string[], env: NodeJS.ProcessEnv, keepStdin = false): ChildProcess {
  const child = spawn(process.execPath, ["--import", "tsx", ...args], {
    cwd: REPO_ROOT,
    env,
    stdio: [keepStdin ? "pipe" : "ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  commandChildren.set(child, new Promise<void>((resolve) => child.once("close", () => resolve())));
  return child;
}

async function collectProcess(child: ChildProcess): Promise<ProcessResult> {
  let stdout = "";
  let stderr = "";
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    stdout = `${stdout}${chunk}`;
    if (Buffer.byteLength(stdout) > OUTPUT_LIMIT_BYTES) child.kill("SIGKILL");
  });
  child.stderr?.on("data", (chunk: string) => {
    stderr = `${stderr}${chunk}`;
    if (Buffer.byteLength(stderr) > OUTPUT_LIMIT_BYTES) child.kill("SIGKILL");
  });
  const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`Daemon CLI fixture timed out: ${stdout}\n${stderr}`));
      }, PROCESS_TIMEOUT_MS);
      child.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once("close", (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal });
      });
    },
  );
  return { ...result, stdout, stderr };
}

async function observeService(fixture: Fixture): Promise<ServiceStatus | null> {
  const service = await requestServiceControl(fixture.paths.serviceControlPath, "status", 1_000);
  if (service) {
    expect(service.profile).toBe(fixture.profile);
    fixture.observedInstances.set(service.instanceId, service.pid);
  }
  return service;
}
async function readyService(fixture: Fixture): Promise<ServiceStatus> {
  const service = await observeService(fixture);
  if (!service || service.state !== "ready") throw new Error("Fixture service is not ready");
  return service;
}
async function waitForReady(fixture: Fixture): Promise<ServiceStatus> {
  const deadline = performance.now() + 15_000;
  while (performance.now() < deadline) {
    const service = await observeService(fixture);
    if (service?.state === "ready") return service;
    await sleep(25);
  }
  throw new Error("Fixture service did not become ready");
}
async function runCli(
  fixture: Fixture,
  args: string[],
  envOverrides: NodeJS.ProcessEnv = {},
): Promise<ProcessResult> {
  const result = await collectProcess(
    startNode([CLI_PATH, "--profile", fixture.profile, ...args], {
      ...fixture.env,
      ...envOverrides,
    }),
  );
  await observeService(fixture);
  return result;
}
async function login(
  fixture: Fixture,
  url: string,
  approver: Awaited<ReturnType<typeof localApprover>>,
  args: string[] = [],
) {
  const cli = startNode(
    [
      CLI_PATH,
      "--profile",
      fixture.profile,
      "login",
      ...args,
      "--no-open",
      "--timeout",
      "12",
      "--name",
      "Office Mac",
    ],
    fixture.env,
  );
  let stdout = "";
  cli.stdout!.on("data", (data) => {
    stdout += String(data);
  });
  const done = collectProcess(cli);
  await expect
    .poll(
      () =>
        (stdout.includes("/#/pair/") && /[A-Z2-9]{3}-[A-Z2-9]{3}/u.test(stdout)) ||
        cli.exitCode !== null,
      { timeout: 10_000 },
    )
    .toBe(true);
  if (cli.exitCode !== null) expectSuccess(await done);
  const approvalUrl = stdout.split(/\s+/u).find((line) => line.includes("/#/pair/"))!;
  const link = new URL(approvalUrl);
  expect(link.origin).toBe(url);
  expect(link.search).toBe("");
  const [path, query] = link.hash.slice(1).split("?");
  const requestHash = new URLSearchParams(query).get("h")!;
  const response = await fetch(url + "/api" + path.replace("/pair/", "/pair/requests/"), {
    headers: approver.headers,
  });
  const request = (await response.json()) as PairRequest & { requestHash: string };
  expect(request.deviceName).toBe("Office Mac");
  expect(request.requestHash).toBe(requestHash);
  expect(createHash("sha256").update(pairRequestText(request)).digest("base64url")).toBe(
    requestHash,
  );
  const code = await sasCode(requestHash);
  expect(stdout).toContain(code);
  await approver.approve({ request, requestHash, code, approvalUrl });
  const result = await done;
  expectSuccess(result);
  expect(result.stdout).not.toMatch(/pollToken|PrivateKey|legacy-secret/u);
  const identity = loadIdentity(fixture.paths.profileDir, url)!;
  expect(identity.ed25519PublicKey).toBe(request.ed25519PublicKey);
  expect(readFileSync(fixture.paths.proxyIdPath, "utf8").trim()).toBe(identity.proxyId);
  if (process.platform !== "win32") {
    expect(statSync(join(fixture.paths.profileDir, "identity")).mode & 0o777).toBe(0o700);
    expect(statSync(identityPath(fixture.paths.profileDir, url)).mode & 0o777).toBe(0o600);
  }
  return identity;
}

async function runAutoStart(
  fixture: Fixture,
  intent: "initial" | "reconnect" = "initial",
): Promise<ProcessResult> {
  const result = await collectProcess(
    startNode([AUTO_START_PATH, "--profile", fixture.profile, "--intent", intent], fixture.env),
  );
  await observeService(fixture);
  return result;
}
function expectSuccess(result: ProcessResult): void {
  expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);
  expect(result.signal).toBeNull();
}
function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
async function waitForProcessToExit(pid: number, timeoutMs = 5_000): Promise<boolean> {
  const deadline = performance.now() + timeoutMs;
  while (processIsAlive(pid)) {
    if (performance.now() >= deadline) return false;
    await sleep(25);
  }
  return true;
}
function runtimeIsFree(fixture: Fixture): boolean {
  const lock = tryAcquireFileLock(fixture.paths.serviceRuntimeLockPath);
  if (!lock) return false;
  lock.release();
  return true;
}
function fixtureFailureLogs(fixture: Fixture, sessionId?: string): string {
  try {
    const files = readdirSync(fixture.paths.logDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && /^(service|terminal)-.*\.log$/.test(entry.name))
      .map((entry) => ({
        name: entry.name,
        path: join(fixture.paths.logDir, entry.name),
        modified: statSync(join(fixture.paths.logDir, entry.name)).mtimeMs,
      }))
      .sort((a, b) => b.modified - a.modified);
    // A failed worker can exit before newer CLI/service logs are created. Keep its
    // own log even when several management commands follow the failure.
    return ["terminal", "service"]
      .flatMap((kind) => files.filter((file) => file.name.startsWith(`${kind}-`)).slice(0, 2))
      .map(({ name, path }) => {
        const contents = readFileSync(path, "utf8");
        if (name.startsWith("terminal-")) {
          return `${name} (worker/terminal head/tail):\n${contents.slice(0, 4_096)}\n...\n${contents.slice(-2_048)}`;
        }
        const related = contents
          .split(/\r?\n/)
          .filter(
            (line) =>
              (sessionId !== undefined && line.includes(sessionId)) ||
              /process identity|identityVerified|load|pending|handshake|foreign.generation|handover/i.test(
                line,
              ),
          );
        if (related.length === 0) {
          return `${name} (no matching events; head/tail):\n${contents.slice(0, 4_096)}\n...\n${contents.slice(-2_048)}`;
        }
        const events = related.join("\n");
        // Preserve startup/load events even when later relay retries fill the end of the file.
        const excerpt =
          events.length <= 8_192
            ? events
            : `${events.slice(0, 6_144)}\n...[matching events truncated]...\n${events.slice(-2_048)}`;
        return `${name} (${related.length} matching events):\n${excerpt}`;
      })
      .join("\n");
  } catch (error) {
    return `Fixture logs unavailable: ${String(error)}`;
  }
}
async function cleanupFixture(fixture: Fixture): Promise<void> {
  // PID files are intentionally corrupted by these tests; only control identifies test services.
  const service = await observeService(fixture);
  if (!service) {
    if (!runtimeIsFree(fixture))
      throw new Error(`Fixture service is unresponsive: ${fixture.root}`);
    return;
  }
  await requestServiceControl(fixture.paths.serviceControlPath, "stop", 1_000);
  if (!(await waitForProcessToExit(service.pid))) {
    const current = await observeService(fixture);
    if (
      current?.instanceId === service.instanceId &&
      fixture.observedInstances.get(service.instanceId) === service.pid
    ) {
      process.kill(service.pid, "SIGKILL");
      if (!(await waitForProcessToExit(service.pid)))
        throw new Error("Fixture service could not be stopped");
    }
  }
}
afterEach(async () => {
  for (const terminal of terminalPtys) terminal.kill();
  await Promise.all([...terminalPtys].map((terminal) => waitForProcessToExit(terminal.pid)));
  terminalPtys.clear();
  for (const [child] of commandChildren) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
  await Promise.all(commandChildren.values());
  commandChildren.clear();
  for (const fixture of fixtures) {
    await cleanupFixture(fixture);
    for (const pid of new Set(fixture.observedInstances.values())) {
      if (!(await waitForProcessToExit(pid)))
        throw new Error(`Fixture process is still running: ${pid}`);
    }
  }
  for (const root of new Set([...fixtures].map((fixture) => fixture.root)))
    // Windows may release process/antivirus directory handles shortly after process exit.
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  fixtures.clear();
});

describe.sequential("daemon CLI lifecycle process boundary", () => {
  it("waits for pty_register before reporting restart handover complete", async () => {
    const fixture = await createFixture("attach-wait");
    expectSuccess(await runCli(fixture, ["serve", "start"]));
    const claim = async (sessionId?: string) => {
      const socket = connect(fixture.paths.sockPath);
      await requestTerminalAdmission(socket, {
        clientKind: "local-terminal",
        terminalProtocolVersion: TERMINAL_IPC_PROTOCOL_VERSION,
        sessionId,
      });
      const created = waitForTerminalMessage(socket, "session_create_response");
      socket.write(
        serializeIpc({
          type: "session_create_request",
          protocolVersion: TERMINAL_IPC_PROTOCOL_VERSION,
          sessionId,
          kind: "agent",
          provider: "kimi",
          mode: "pty",
          cwd: fixture.root,
          pid: process.pid,
        }),
      );
      const response = await created;
      if (!response.success) throw new Error(response.error);
      return { socket, id: response.sessionId };
    };
    const { socket, id } = await claim();
    const register = serializeIpc({ type: "pty_register", sessionId: id, pid: process.pid });
    socket.write(register);
    await expect
      .poll(async () => (await readyService(fixture)).info?.sessions[0]?.terminalConnected)
      .toBe(true);
    const disconnected = new Promise<void>((resolve) => socket.once("close", () => resolve()));
    const restart = startNode(
      [CLI_PATH, "--profile", fixture.profile, "serve", "restart", "--json"],
      fixture.env,
    );
    const done = collectProcess(restart);
    await disconnected;
    await waitForReady(fixture);
    const reconnected = await claim(id);
    try {
      expect((await readyService(fixture)).info?.sessions[0]).toMatchObject({
        id,
        terminalConnected: false,
      });
      // Hold this exact handshake boundary beyond two handover polls.
      await sleep(600);
      expect(restart.exitCode).toBeNull();
      reconnected.socket.write(register);
      const result = await done;
      expectSuccess(result);
      expect(JSON.parse(result.stdout).missingSessionIds).toEqual([]);
      expect((await readyService(fixture)).info?.sessions[0]).toMatchObject({
        id,
        terminalConnected: true,
      });
      expect(JSON.parse((await runCli(fixture, ["attach", "--json"])).stdout)[0]).toMatchObject({
        id,
        attachable: true,
      });
    } finally {
      reconnected.socket.end(serializeIpc({ type: "pty_deregister", sessionId: id, exitCode: 0 }));
    }
  }, 30_000);

  it.skipIf(process.platform === "win32")(
    "attaches to a real offline hosted shell across detach and Serve handover",
    async () => {
      const fixture = await createFixture("attach");
      const { root, env, profile, paths } = fixture;
      const id = "-test-shell-attach";
      const name = "Hosted Shell";
      const kind = "terminal";
      const provider = "claude";
      const workerPath = fileURLToPath(new URL("../../terminal-worker.ts", import.meta.url));
      const worker = startNode(
        [workerPath, "--profile", profile, "--session", id, "--kind", kind, "--provider", provider],
        { ...env, PS1: "ATTACH_READY> ", ENV: "" },
        true,
      );
      // Seed the normal persisted ownership record so no Relay is needed to create a shell.
      // The worker still has to complete admission, registration and the real PTY handshake.
      const record = {
        id,
        name,
        kind,
        provider,
        mode: "pty",
        ptyOwner: "proxy-hosted",
        pid: worker.pid,
        cwd: root,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      mkdirSync(paths.stateDir, { recursive: true });
      writeFileSync(paths.sessionsPath, JSON.stringify([record]));
      writeFileSync(paths.sessionRuntimeIpcVersionPath, JSON.stringify({ terminal: 2, worker: 1 }));
      expectSuccess(await runCli(fixture, ["serve", "start", "--json"]));
      worker.stdin!.end(
        JSON.stringify({
          name,
          kind,
          provider,
          cwd: root,
          shell: "/bin/sh",
          cols: 80,
          rows: 24,
        }),
      );
      await expect
        .poll(async () => (await readyService(fixture)).info?.sessions[0], { timeout: 10_000 })
        .toMatchObject({ id, terminalConnected: true });
      expect((await readyService(fixture)).info?.relay?.connected).toBe(false);
      expect(statSync(paths.attachPath).mode & 0o777).toBe(0o600);
      const listed = await runCli(fixture, ["attach", "--list", "--json"]);
      expectSuccess(listed);
      expect(JSON.parse(listed.stdout)).toEqual([
        expect.objectContaining({
          id,
          name,
          kind,
          provider,
          mode: "pty",
          ptyOwner: "proxy-hosted",
          attachable: true,
        }),
      ]);
      expect(listed.stdout).not.toContain('"pid"');
      const first = interactiveCli(fixture, ["attach", "hosted shell"]);
      await first.wait(/按 Ctrl\+\] 退出/);
      await first.wait(/ATTACH_READY>/);
      first.pty.write("stty size\r");
      await first.wait(/\n27 94\r*\n/);
      first.pty.resize(115, 36);
      first.pty.write(
        "printf 'LIVE_%s\\n' output; until [ \"$(stty size)\" = '36 115' ]; do sleep 0.05; done; stty size\r",
      );
      await first.wait(/LIVE_output/);
      await first.wait(/\n36 115\r*\n/);
      first.pty.write("printf 'BLOCK_%s\\n' start; sleep 30\r");
      await first.wait(/BLOCK_start/);
      first.pty.write("\x03");
      await first.wait(/BLOCK_start[\s\S]*ATTACH_READY>/);
      const paste = Buffer.from("\x1b[200~a\x1db\x1b[201~");
      first.pty.write(
        `stty raw -echo; printf 'PASTE_%s\\n' ready; dd bs=1 count=${paste.length} 2>/dev/null | od -An -tx1 | tr -d ' \\n'; stty sane; echo\r`,
      );
      await first.wait(/PASTE_ready/);
      first.pty.write(paste.toString());
      await first.wait(new RegExp(paste.toString("hex") + "[\\s\\S]*ATTACH_READY>"));
      first.pty.write(
        "while [ ! -f release ]; do sleep 0.05; done; printf 'OFFLINE_%s\\n' done; touch finished\r\x1d",
      );
      await first.exited();
      expect(first.output()).toContain("已退出 Hosted Shell (-test-sh)，后台继续运行");
      expect(first.output()).not.toContain("OFFLINE_done");
      expect(processIsAlive(worker.pid!)).toBe(true);
      writeFileSync(join(root, "release"), "ok");
      await expect.poll(() => existsSync(join(root, "finished")), { timeout: 5_000 }).toBe(true);

      const second = interactiveCli(fixture, ["attach"]);
      await second.wait(/Enter 挂载/);
      second.pty.write("\r");
      await second.wait(/OFFLINE_done/);
      const restarted = await runCli(fixture, ["serve", "restart", "--json"]);
      expectSuccess(restarted);
      expect(JSON.parse(restarted.stdout)).toMatchObject({
        status: "ready",
        missingSessionIds: [],
      });
      await second.exited(1);
      expect(second.output()).toContain("Proxy 正在停止");
      expect(JSON.parse(readFileSync(paths.sessionsPath, "utf8"))[0].pid).toBe(worker.pid);
      expect(processIsAlive(worker.pid!)).toBe(true);

      const last = interactiveCli(fixture, ["attach", id.slice(0, 8)]);
      await last.wait(/OFFLINE_done/);
      last.pty.write("printf 'OSC_\\033]10;?\\007\\033]11;?\\033\\\\ok\\n'; exit 7\r");
      await last.exited();
      expect(last.output()).toContain("OSC_ok");
      expect(last.output()).toContain("会话已结束（退出码 7）");
      await expect.poll(() => worker.exitCode).toBe(7);
      expect((await readyService(fixture)).info?.sessions).toEqual([]);
      expectSuccess(await runCli(fixture, ["serve", "stop"]));
      expect(existsSync(paths.attachPath)).toBe(false);
    },
    60_000,
  );

  it("attaches to a local terminal after restart and preserves its physical PTY", async () => {
    const fixture = await createFixture("attach-local");
    const agentPath = join(fixture.root, "fake-agent.mjs");
    copyFileSync(FAKE_AGENT_SOURCE, agentPath);
    fixture.env.KIMI_BIN = process.execPath;
    fixture.env.DEV_ANYWHERE_CWD = fixture.root;
    const original = interactiveCli(fixture, ["kimi", agentPath], 100, 30);
    await original.wait(/FAKE_AGENT_READY:\d+/);
    const agentPid = original.output().match(/FAKE_AGENT_READY:(\d+)/)![1];
    const id = (await readyService(fixture)).info!.sessions[0].id;
    expectSuccess(await runCli(fixture, ["serve", "restart", "--json"]));
    const listed = await runCli(fixture, ["attach", "--list"], {
      DEV_ANYWHERE_DELEGATE_SESSION: id,
    });
    expectSuccess(listed);
    expect(listed.stdout).toContain("local");
    expect(listed.stdout).toContain(id.slice(0, 8));
    const nested = { DEV_ANYWHERE_ATTACH_SESSION: "another-session" };
    const json = await runCli(fixture, ["attach", "--json"], nested);
    expectSuccess(json);
    expect(JSON.parse(json.stdout)[0]).toMatchObject({ id, attachable: true });
    for (const [marker, args] of [
      [{ DEV_ANYWHERE_DELEGATE_SESSION: id }, ["attach", "--", id]],
      [nested, ["attach", "--", id]],
      [nested, ["attach"]],
    ] as const) {
      const blocked = interactiveCli({ ...fixture, env: { ...fixture.env, ...marker } }, [...args]);
      await blocked.exited(1);
      expect(blocked.output()).toContain("请在外层本地终端执行 attach");
      expect(blocked.output()).not.toContain("Enter 挂载");
    }
    const piped = await runCli(fixture, ["attach", "--", id]);
    expect(piped.code).toBe(1);
    expect(piped.stderr).toContain("交互式终端");
    expect(piped.stderr).not.toContain("已退出");
    const attached = interactiveCli(fixture, ["attach", "--", id]);
    await attached.wait(/FAKE_AGENT_READY:\d+/);
    expect(attached.output()).toContain(`FAKE_AGENT_READY:${agentPid}`);
    attached.pty.write("ping\r");
    await attached.wait(/FAKE_AGENT_PONG:\d+/);
    await original.wait(/FAKE_AGENT_PONG:\d+/);
    if (process.platform === "win32") attached.pty.write("\x1d");
    else process.kill(attached.pty.pid, "SIGTERM");
    await attached.exited();
    expect(attached.output()).toContain("后台继续运行");
    expect(processIsAlive(original.pty.pid)).toBe(true);
    original.pty.write("exit\r");
    await original.exited();
  }, 45_000);

  it("keeps starts, restarts and updater recovery in the system host's environment", async () => {
    const fixture = await createFixture();
    const config = JSON.parse(readFileSync(fixture.paths.configPath, "utf8"));
    config.relays.selected = { url: "ws://127.0.0.1:22105" };
    writeFileSync(fixture.paths.configPath, JSON.stringify(config));
    mkdirSync(fixture.paths.runDir, { recursive: true });
    writeFileSync(fixture.paths.desiredRelayPath, "selected\n");
    writeFileSync(fixture.paths.systemAutostartPath, "fixture-system-service");
    const hostRelay = "ws://127.0.0.1:22103";
    const desktopRelay = "ws://127.0.0.1:22104";
    const host = startNode(
      [CLI_PATH, "--profile", fixture.profile, "serve", "autostart", "run", "--system"],
      { ...fixture.env, RELAY_URL: hostRelay },
      true,
    );
    const hostResult = collectProcess(host);
    const first = await waitForReady(fixture);
    expect(first.pid).not.toBe(host.pid);
    expect(first.info?.config.relayUrl).toBe(hostRelay);
    expect(first.info?.config.relayName).toBe("selected");
    expectSuccess(await runAutoStart(fixture));
    expect(readFileSync(fixture.paths.desiredRelayPath, "utf8").trim()).toBe("selected");
    const starts = await Promise.all([
      runCli(fixture, ["serve", "start"], { RELAY_URL: desktopRelay }),
      runAutoStart(fixture),
    ]);
    starts.forEach(expectSuccess);
    expect((await readyService(fixture)).instanceId).toBe(first.instanceId);
    expect((await runCli(fixture, ["serve", "status"])).stdout).toContain(
      "Manager: system service",
    );

    expectSuccess(
      await runCli(fixture, ["serve", "restart", "--relay", "selected", "--if-running", "--json"], {
        RELAY_URL: desktopRelay,
      }),
    );
    const replacement = await readyService(fixture);
    expect(replacement.instanceId).not.toBe(first.instanceId);
    expect(replacement.info?.config.relayUrl).toBe(hostRelay);
    expect(replacement.info?.config.relayName).toBe("selected");
    expect(await waitForProcessToExit(first.pid)).toBe(true);
    expectSuccess(await runCli(fixture, ["serve", "stop"]));
    expect(await observeService(fixture)).toBeNull();
    expect(
      await requestServiceHost(fixture.paths.serviceHostPath, fixture.profile, { action: "probe" }),
    ).toEqual({ status: "host", pid: host.pid });

    const recovery = await runCli(fixture, ["serve", "restart", "--if-running", "--json"]);
    expect(JSON.parse(recovery.stdout)).toMatchObject({ status: "failed", code: "STOPPED" });
    expect(await observeService(fixture)).toBeNull();
    expectSuccess(await runCli(fixture, ["serve", "start"], { RELAY_URL: desktopRelay }));
    expect((await readyService(fixture)).info?.config.relayUrl).toBe(hostRelay);
    if (process.platform === "win32") host.stdin!.end("stop\n");
    else host.kill("SIGTERM");
    expectSuccess(await hostResult);
    expect(await observeService(fixture)).toBeNull();
    expect(runtimeIsFree(fixture)).toBe(true);
  }, 40_000);

  it("does not fall back to a desktop process while configured system startup is pending", async () => {
    const fixture = await createFixture();
    writeFileSync(fixture.paths.systemAutostartPath, "fixture-system-service");
    const result = await runCli(fixture, ["serve", "start", "--json"]);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout).message).toContain("system service is not running");
    expect(await observeService(fixture)).toBeNull();
    expectSuccess(await runCli(fixture, ["serve", "stop"]));
  }, 15_000);

  it("starts normally when a stale PID file names an unrelated process", async () => {
    const fixture = await createFixture();
    const unrelated = startNode(["-e", "setInterval(() => {}, 1000)"], fixture.env);
    expect(unrelated.pid).toBeDefined();
    mkdirSync(fixture.paths.runDir, { recursive: true });
    writeFileSync(fixture.paths.pidPath, String(unrelated.pid));
    expectSuccess(await runCli(fixture, ["serve", "start"]));
    const service = await readyService(fixture);
    expect(service.pid).not.toBe(unrelated.pid);
    expect(runtimeIsFree(fixture)).toBe(false);
    expect(processIsAlive(unrelated.pid!)).toBe(true);
  }, 20_000);

  it("cleans up an immediately failing daemon without publishing readiness", async () => {
    const fixture = await createFixture();
    writeFileSync(
      fixture.paths.configPath,
      JSON.stringify({
        defaultProfile: fixture.profile,
        autoUpdate: false,
        profiles: { [fixture.profile]: { relay: "missing" } },
        relays: {},
      }),
    );
    const result = await runCli(fixture, ["serve", "start"]);
    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(1);
    expect(result.signal).toBeNull();
    expect(await observeService(fixture)).toBeNull();
    expect(runtimeIsFree(fixture)).toBe(true);
  }, 20_000);

  it("uses one ready instance across parallel CLI starts and initial terminal connections", async () => {
    const fixture = await createFixture();
    const [first, second, ...terminals] = await Promise.all([
      runCli(fixture, ["serve", "start"]),
      runCli(fixture, ["serve", "start"]),
      runAutoStart(fixture),
      runAutoStart(fixture),
      runAutoStart(fixture),
    ]);
    for (const result of [first, second, ...terminals]) expectSuccess(result);
    const service = await readyService(fixture);
    for (const terminal of terminals)
      expect(JSON.parse(terminal.stdout)).toEqual({
        connected: true,
        pid: service.pid,
        instanceId: service.instanceId,
      });
    expect(fixture.observedInstances.size).toBe(1);
    expect(runtimeIsFree(fixture)).toBe(false);
  }, 30_000);

  it.each(["missing", "unrelated"] as const)(
    "stops and restarts through control when the PID file is %s",
    async (damage) => {
      const fixture = await createFixture();
      const unrelated = startNode(["-e", "setInterval(() => {}, 1000)"], fixture.env);
      expect(unrelated.pid).toBeDefined();
      expectSuccess(await runCli(fixture, ["serve", "start"]));
      const original = await readyService(fixture);
      const damagePid = () => {
        if (damage === "missing") rmSync(fixture.paths.pidPath, { force: true });
        else writeFileSync(fixture.paths.pidPath, String(unrelated.pid));
      };
      damagePid();
      expectSuccess(await runCli(fixture, ["serve", "restart"]));
      const replacement = await readyService(fixture);
      expect(replacement.pid).not.toBe(original.pid);
      expect(replacement.instanceId).not.toBe(original.instanceId);
      expect(await waitForProcessToExit(original.pid)).toBe(true);
      expect(processIsAlive(unrelated.pid!)).toBe(true);
      damagePid();
      expectSuccess(await runCli(fixture, ["serve", "stop"]));
      expect(await waitForProcessToExit(replacement.pid)).toBe(true);
      expect(await observeService(fixture)).toBeNull();
      expect(runtimeIsFree(fixture)).toBe(true);
      expect(processIsAlive(unrelated.pid!)).toBe(true);
    },
    30_000,
  );

  it("keeps stopped services stopped for reconnects and allows an explicit new invocation", async () => {
    const fixture = await createFixture();
    expectSuccess(await runAutoStart(fixture));
    const original = await readyService(fixture);
    expectSuccess(await runCli(fixture, ["serve", "stop"]));
    expect(await waitForProcessToExit(original.pid)).toBe(true);
    expect(existsSync(fixture.paths.stoppedPath)).toBe(true);
    const reconnect = await runAutoStart(fixture, "reconnect");
    expect(reconnect.code, `${reconnect.stdout}\n${reconnect.stderr}`).toBe(1);
    expect(await observeService(fixture)).toBeNull();
    expect(runtimeIsFree(fixture)).toBe(true);
    expectSuccess(await runAutoStart(fixture, "initial"));
    expect((await readyService(fixture)).instanceId).not.toBe(original.instanceId);
    expect(existsSync(fixture.paths.stoppedPath)).toBe(false);
  }, 30_000);

  it("does not add a background instance while the foreground service is running", async () => {
    const fixture = await createFixture();
    const child = startNode([CLI_PATH, "--profile", fixture.profile, "serve"], fixture.env);
    const foregroundResult = collectProcess(child);
    const foreground = await waitForReady(fixture);
    expect(foreground.pid).toBe(child.pid);
    expectSuccess(await runCli(fixture, ["serve", "start"]));
    expect((await readyService(fixture)).instanceId).toBe(foreground.instanceId);
    expectSuccess(await runCli(fixture, ["serve", "stop"]));
    expectSuccess(await foregroundResult);
  }, 30_000);

  it("does not add a foreground instance while the background service is running", async () => {
    const fixture = await createFixture();
    expectSuccess(await runCli(fixture, ["serve", "start"]));
    const background = await readyService(fixture);
    expectSuccess(await runCli(fixture, ["serve"]));
    expect((await readyService(fixture)).instanceId).toBe(background.instanceId);
    expect(fixture.observedInstances.size).toBe(1);
  }, 30_000);

  it("isolates different profiles under the same home directory", async () => {
    const first = await createFixture("one");
    const second = await createFixture("two", first.root);
    for (const result of await Promise.all([
      runCli(first, ["serve", "start"]),
      runCli(second, ["serve", "start"]),
    ]))
      expectSuccess(result);
    const firstService = await readyService(first);
    const secondService = await readyService(second);
    expect(firstService.pid).not.toBe(secondService.pid);
    expect(firstService.instanceId).not.toBe(secondService.instanceId);
    expectSuccess(await runCli(first, ["serve", "stop"]));
    expect(await waitForProcessToExit(firstService.pid)).toBe(true);
    expect((await readyService(second)).instanceId).toBe(secondService.instanceId);
    const stopped = await runCli(first, ["attach", "--json"]);
    expect(stopped.code).toBe(1);
    expect(stopped.stderr).toContain("one");
    const active = await runCli(second, ["attach", "--json"]);
    expectSuccess(active);
    expect(JSON.parse(active.stdout)).toEqual([]);
    const noTty = await runCli(second, ["attach"]);
    expect(noTty.code).toBe(1);
    expect(noTty.stderr).toContain("<session-id>");
    expect(noTty.stderr).toContain("--list");
    expect(runtimeIsFree(second)).toBe(false);
  }, 30_000);

  it.each(["foreground", "daemon"] as const)(
    "starts through the %s login entry without replacing an existing service",
    async (mode) => {
      const fixture = await createFixture();
      const child = startNode(
        [
          CLI_PATH,
          "--profile",
          fixture.profile,
          "serve",
          "autostart",
          "run",
          ...(mode === "daemon" ? ["--daemon"] : []),
        ],
        fixture.env,
      );
      const loginResult = collectProcess(child);
      const original = await waitForReady(fixture);
      if (mode === "foreground") expect(original.pid).toBe(child.pid);
      else {
        expect(original.pid).not.toBe(child.pid);
        expectSuccess(await loginResult);
      }

      // These invoke the entry point directly; no actual login item or scheduled task is registered.
      for (const args of [
        ["serve", "autostart", "run"],
        ["serve", "autostart", "run", "--daemon"],
        ["serve", "start"],
      ]) {
        expectSuccess(await runCli(fixture, args));
        const current = await readyService(fixture);
        expect(current.pid).toBe(original.pid);
        expect(current.instanceId).toBe(original.instanceId);
      }
      expect(fixture.observedInstances.size).toBe(1);
      expectSuccess(await runCli(fixture, ["serve", "stop"]));
      expectSuccess(await loginResult);
      expect(await waitForProcessToExit(original.pid)).toBe(true);
      expect(runtimeIsFree(fixture)).toBe(true);
    },
    30_000,
  );

  it("restarts with the environment prepared by the restart command", async () => {
    const fixture = await createFixture();
    const oldRelay = "ws://127.0.0.1:22101";
    const newRelay = "ws://127.0.0.1:22102";
    expectSuccess(await runCli(fixture, ["serve", "start"], { RELAY_URL: oldRelay }));
    const original = await readyService(fixture);
    expectSuccess(await runCli(fixture, ["serve", "restart"], { RELAY_URL: newRelay }));
    const replacement = await readyService(fixture);
    expect(replacement.pid).not.toBe(original.pid);
    expect(await waitForProcessToExit(original.pid)).toBe(true);
    expect(replacement.info?.config.relayUrl).toBe(newRelay);
    expect(replacement.info?.config.relayUrlSource).toBe("env");
  }, 30_000);

  it("keeps a local terminal session and its original PTY child alive across restart", async () => {
    const fixture = await createFixture();
    let phase = "ready";
    // Enable real fixture file logs for failure diagnostics.
    delete fixture.env.VITEST;
    const agentPath = join(fixture.root, "fake-agent.mjs");
    copyFileSync(FAKE_AGENT_SOURCE, agentPath);
    const terminal = spawnPty(
      process.execPath,
      ["--import", "tsx", CLI_PATH, "--profile", fixture.profile, "kimi", agentPath],
      {
        name: "xterm-256color",
        cols: 100,
        rows: 30,
        cwd: REPO_ROOT,
        env: {
          ...fixture.env,
          KIMI_BIN: process.execPath,
          DEV_ANYWHERE_CWD: fixture.root,
        } as Record<string, string>,
      },
    );
    terminalPtys.add(terminal);
    let output = "";
    let exited = false;
    terminal.onData((chunk) => {
      output += chunk;
      if (Buffer.byteLength(output) > OUTPUT_LIMIT_BYTES) terminal.kill();
    });
    const terminalResult = new Promise<{ exitCode: number; signal?: number }>((resolve) =>
      terminal.onExit((result) => {
        exited = true;
        terminalPtys.delete(terminal);
        resolve(result);
      }),
    );
    const waitForOutput = async (pattern: RegExp): Promise<RegExpMatchArray> => {
      const deadline = performance.now() + 10_000;
      while (performance.now() < deadline) {
        const match = output.match(pattern);
        if (match) return match;
        if (exited) throw new Error(`Terminal exited before fixture output: ${output}`);
        await sleep(10);
      }
      throw new Error(`Timed out waiting for fixture output: ${output}`);
    };
    let agentPid: number | undefined;
    let sessionId: string | undefined;
    let failed = false;
    let failure: unknown;
    let failureDetails = "";
    const captureFailure = (): string => {
      const processState = {
        terminalPid: terminal.pid,
        terminalAlive: processIsAlive(terminal.pid),
        terminalExited: exited,
        agentPid,
        agentAlive: agentPid === undefined ? null : processIsAlive(agentPid),
      };
      // This single query diagnoses the still-owned fixture, not the earlier daemon's decision.
      const queryStarted = performance.now();
      const argv = readProcessArgv(terminal.pid);
      const postFailureIdentity = {
        elapsedMs: Math.round(performance.now() - queryStarted),
        argv,
        matches:
          argv === null || sessionId === undefined
            ? null
            : processArgvMatchesManagedSession(argv, {
                id: sessionId,
                mode: "pty",
                provider: "kimi",
                ptyOwner: "local-terminal",
              }),
      };
      return `Local terminal preservation failed during ${phase}:\n${JSON.stringify(processState)}\nPost-failure identity query:\n${JSON.stringify(postFailureIdentity)}\nTerminal output tail:\n${output.slice(-2_048)}\nFixture lifecycle events:\n${fixtureFailureLogs(fixture, sessionId)}`;
    };
    try {
      const ready = await waitForOutput(/FAKE_AGENT_READY:(\d+)/);
      agentPid = Number(ready[1]);
      const original = await readyService(fixture);
      expect(original.info?.sessions).toHaveLength(1);
      const originalSession = original.info!.sessions[0];
      sessionId = originalSession.id;
      expect(originalSession.mode).toBe("pty");
      expect(originalSession.hasWorker).toBe(false);
      expect(JSON.parse(readFileSync(fixture.paths.sessionsPath, "utf8"))).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: originalSession.id,
            pid: terminal.pid,
            ptyOwner: "local-terminal",
          }),
        ]),
      );
      expect(processIsAlive(agentPid)).toBe(true);
      expect(exited).toBe(false);

      phase = "restart";
      const restarted = await runCli(fixture, ["serve", "restart", "--json"]);
      expectSuccess(restarted);
      const response = JSON.parse(restarted.stdout);
      expect(response).toMatchObject({ status: "ready", missingSessionIds: [] });
      const replacement = await readyService(fixture);
      expect(replacement.pid).not.toBe(original.pid);
      expect(await waitForProcessToExit(original.pid)).toBe(true);
      expect(replacement.info?.sessions.map((session) => session.id)).toEqual([originalSession.id]);
      expect(exited).toBe(false);
      expect(processIsAlive(terminal.pid)).toBe(true);
      expect(processIsAlive(agentPid)).toBe(true);
      expect(output.match(/FAKE_AGENT_READY:/g)).toHaveLength(1);

      phase = "pong";
      terminal.write("ping\r");
      const pong = await waitForOutput(/FAKE_AGENT_PONG:(\d+)/);
      expect(Number(pong[1])).toBe(agentPid);
    } catch (error) {
      failed = true;
      failure = error;
      failureDetails = captureFailure();
      console.error(failureDetails);
    } finally {
      phase = "exit";
      try {
        if (!exited) terminal.write("exit\r");
        await expect.poll(() => exited, { timeout: 5_000 }).toBe(true);
        expect((await terminalResult).exitCode, output).toBe(0);
        if (agentPid !== undefined) expect(await waitForProcessToExit(agentPid)).toBe(true);
      } catch (error) {
        if (failed) {
          console.error(`Terminal cleanup also failed: ${String(error).slice(-1_024)}`);
        } else {
          failed = true;
          failure = error;
          failureDetails = captureFailure();
          console.error(failureDetails);
        }
      }
    }
    if (failed) {
      // Preserve the original failure and put pre-cleanup evidence in the reporter's message.
      throw new Error(`${String(failure)}\n${failureDetails}`, { cause: failure });
    }
  }, 30_000);

  it("pairs a protected profile in a running service and never uses a stale config token", async () => {
    const fixture = await createFixture("pairing");
    const relay = createRelayServer({
      logger: createLogger({ name: "login", silent: true }),
      dataDir: join(fixture.root, "relay"),
      proxyToken: "legacy-secret",
      clientToken: "browser-setup",
      webAssetDir: false,
    });
    try {
      await new Promise<void>((resolve) => relay.httpServer.listen(0, "127.0.0.1", resolve));
      const address = relay.httpServer.address();
      if (!address || typeof address === "string") throw new Error("Missing port");
      const url = "http://127.0.0.1:" + address.port;
      const config = JSON.parse(readFileSync(fixture.paths.configPath, "utf8"));
      config.relays.fixture = { url: url.replace("http:", "ws:"), proxyToken: "legacy-secret" };
      writeFileSync(fixture.paths.configPath, JSON.stringify(config));
      const admin = await localApprover(url, "browser-setup");
      const previewTickets = new Set<string>();
      relay.httpServer.on("upgrade", (request) => {
        const ticket = request.headers["x-proxy-ticket"];
        if (request.url === "/proxy-stream" && typeof ticket === "string") {
          previewTickets.add(createHash("sha256").update(ticket).digest("hex"));
        }
      });
      expectSuccess(await runCli(fixture, ["serve", "start", "--json"]));
      const original = await readyService(fixture);
      expect(original.info?.relay?.connected).toBe(false);
      await expect
        .poll(async () => (await readyService(fixture)).info?.relay?.authBlocked)
        .toBe(true);
      const device = await login(fixture, url, admin, ["--relay", "fixture"]);
      expect(device.proxyId).toBe(original.info!.relay!.proxyId);
      await expect.poll(() => relay.registry.isProxyOnline(device.proxyId)).toBe(true);
      await expect.poll(() => previewTickets.size, { timeout: 10_000 }).toBeGreaterThan(0);
      const repeated = await login(fixture, url, admin, [url]);
      expect(repeated.deviceId).toBe(device.deviceId);
      expect(repeated.ed25519PublicKey).toBe(device.ed25519PublicKey);
      expect((await readyService(fixture)).instanceId).toBe(original.instanceId);
      expect(JSON.parse(readFileSync(fixture.paths.configPath, "utf8"))).toEqual(config);
      await admin.revoke(device.deviceId);
      await expect
        .poll(async () => (await readyService(fixture)).info?.relay?.connected)
        .toBe(false);
      expect(relay.registry.hasProxy(device.proxyId)).toBe(false);
      expect((await readyService(fixture)).info?.relay).toMatchObject({
        authBlocked: true,
        queueDepth: 0,
      });
      const streamsBeforeReplacement = previewTickets.size;
      const replaced = await login(fixture, url, admin);
      expect(replaced.proxyId).toBe(device.proxyId);
      expect(replaced.ed25519PublicKey).not.toBe(device.ed25519PublicKey);
      expect((await readyService(fixture)).instanceId).toBe(original.instanceId);
      await expect.poll(() => relay.registry.isProxyOnline(replaced.proxyId)).toBe(true);
      await expect
        .poll(() => previewTickets.size, { timeout: 10_000 })
        .toBeGreaterThan(streamsBeforeReplacement);
      expectSuccess(await runCli(fixture, ["serve", "stop"]));
    } finally {
      await relay.close();
    }
  }, 45_000);

  it("preserves a hosted Agent's worker, PTY and offline output until explicit termination", async () => {
    const fixture = await createFixture("hosted");
    delete fixture.env.VITEST;
    const workDir = join(fixture.root, "工作 目录");
    mkdirSync(workDir);
    const agentPath = join(workDir, "fake-agent.mjs");
    const agentBin = join(workDir, process.platform === "win32" ? "kimi.cmd" : "kimi");
    const journalPath = join(fixture.root, "agent-journal.txt");
    const controlPath = join(fixture.root, "agent-control.txt");
    copyFileSync(FAKE_AGENT_SOURCE, agentPath);
    const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
    writeFileSync(
      agentBin,
      process.platform === "win32"
        ? `@echo off\r\n"${process.execPath}" "%~dp0fake-agent.mjs" %*\r\n`
        : `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(agentPath)} "$@"\n`,
      { mode: 0o755 },
    );
    Object.assign(fixture.env, {
      KIMI_BIN: agentBin,
      DA_LIFECYCLE_AGENT_JOURNAL: journalPath,
      DA_LIFECYCLE_AGENT_CONTROL: controlPath,
    });
    const relay = createRelayServer({
      logger: createLogger({ name: "hosted-lifecycle-fixture", silent: true }),
      dataDir: join(fixture.root, "relay"),
      webAssetDir: false,
      heartbeatInterval: 60_000,
    });
    let client: WebSocket | undefined;
    let clientE2ee: BrowserE2ee | undefined;
    const messages: RelayControlMessage[] = [];
    const output: Array<{ sessionId: string; outputSeq: number; text: string }> = [];
    let phase = "start";
    let requestNumber = 0;
    let proxyId: string | undefined;
    let sessionId: string | undefined;
    let workerPid: number | undefined;
    let agentPid: number | undefined;
    let socketError: string | undefined;
    let failure: unknown;
    const journal = () => (existsSync(journalPath) ? readFileSync(journalPath, "utf8") : "");
    const persistedSessions = () =>
      (existsSync(fixture.paths.sessionsPath)
        ? JSON.parse(readFileSync(fixture.paths.sessionsPath, "utf8"))
        : []) as Array<{ id: string; pid: number; ptyOwner: string }>;
    const send = (message: RelayControlMessage) => {
      if (client?.readyState !== WebSocket.OPEN || !clientE2ee)
        throw new Error("Fixture Web client is closed");
      if (!clientE2ee.send(JSON.stringify(message)))
        throw new Error(`Fixture Web E2EE rejected ${message.type}`);
    };
    const waitForMessage = async <T extends RelayControlType>(type: T, requestId?: string) => {
      const find = () =>
        messages.find(
          (message) =>
            message.type === type &&
            (requestId === undefined ||
              ("requestId" in message && message.requestId === requestId)),
        ) as ControlMessage<T> | undefined;
      await expect.poll(find, { timeout: 15_000, message: `Waiting for ${type}` }).toBeDefined();
      return find()!;
    };
    const snapshot = async () => {
      if (!sessionId) throw new Error("Fixture session was not created");
      const requestId = `snapshot-${++requestNumber}`;
      send({ type: "session_subscribe", sessionId, requestId });
      return waitForMessage("session_snapshot", requestId);
    };
    const selectProxy = async () => {
      if (!proxyId) throw new Error("Fixture Proxy did not register");
      await expect.poll(() => relay.registry.getProxy(proxyId!), { timeout: 10_000 }).toBeDefined();
      const requestId = `select-${++requestNumber}`;
      send({ type: "proxy_select", proxyId, requestId });
      expect(await waitForMessage("proxy_select_response", requestId)).toMatchObject({
        success: true,
      });
    };
    const expectSameSession = async () => {
      await expect
        .poll(
          async () => (await observeService(fixture))?.info?.sessions.map((session) => session.id),
          { timeout: 15_000 },
        )
        .toEqual([sessionId]);
      expect(persistedSessions()).toEqual([
        expect.objectContaining({ id: sessionId, pid: workerPid, ptyOwner: "proxy-hosted" }),
      ]);
      expect(processIsAlive(workerPid!)).toBe(true);
      expect(processIsAlive(agentPid!)).toBe(true);
      expect(journal().match(/FAKE_AGENT_READY:/g)).toHaveLength(1);
      // Relay unbinds clients while a Proxy is offline. Match the browser's selection
      // handshake before requesting the reconnected terminal's snapshot.
      await selectProxy();
    };
    const cleanupOwnedProcesses = async () => {
      // This out-of-band exit is only failure cleanup for our fake CLI, never the assertion
      // path. It does not use or signal the developer's active Proxy or terminal processes.
      writeFileSync(controlPath, "exit");
      agentPid ??= Number(journal().match(/FAKE_AGENT_READY:(\d+)/)?.[1]) || undefined;
      if (agentPid !== undefined && !(await waitForProcessToExit(agentPid))) {
        const argv = readProcessArgv(agentPid);
        if (!argv?.includes(agentPath)) {
          throw new Error("Refusing to clean up an unverified fixture Agent");
        }
        process.kill(agentPid, "SIGKILL");
        expect(await waitForProcessToExit(agentPid)).toBe(true);
      }
      if (workerPid !== undefined && !(await waitForProcessToExit(workerPid))) {
        const argv = readProcessArgv(workerPid);
        if (
          !sessionId ||
          !argv ||
          !processArgvMatchesManagedSession(argv, {
            id: sessionId,
            kind: "agent",
            mode: "pty",
            provider: "kimi",
            ptyOwner: "proxy-hosted",
          })
        ) {
          throw new Error("Refusing to clean up an unverified fixture worker");
        }
        process.kill(workerPid, "SIGTERM");
        expect(await waitForProcessToExit(workerPid)).toBe(true);
      }
    };

    try {
      await new Promise<void>((resolve, reject) => {
        relay.httpServer.once("error", reject);
        relay.httpServer.listen(0, "127.0.0.1", resolve);
      });
      const address = relay.httpServer.address();
      if (!address || typeof address === "string") throw new Error("Fixture Relay has no port");
      fixture.env.RELAY_URL = `ws://127.0.0.1:${address.port}`;
      expectSuccess(await runCli(fixture, ["serve", "start", "--json"]));
      const original = await readyService(fixture);
      proxyId = readFileSync(fixture.paths.proxyIdPath, "utf8").trim();

      const browser = await enrollBrowser(fixture.env.RELAY_URL, undefined);
      client = new WebSocket(`ws://127.0.0.1:${address.port}/client`, { headers: browser.headers });
      clientE2ee = new BrowserE2ee({
        device: browser,
        signer: async () => browser.sign,
        write: (wire) => client?.send(wire),
        fail: () => client?.close(4402, "e2ee_failed"),
        deliver: (wire) => {
          if (typeof wire !== "string") {
            const frame = decodeBinaryFrame(wire);
            if (frame)
              output.push({
                sessionId: frame.sessionId,
                outputSeq: frame.outputSeq,
                text: Buffer.from(frame.data).toString("utf8"),
              });
            if (output.length > 1_024) output.shift();
          } else {
            messages.push(JSON.parse(wire) as RelayControlMessage);
            if (messages.length > 256) messages.shift();
          }
        },
      });
      client.on("error", (error) => (socketError = String(error)));
      client.on("message", (data, isBinary) => {
        const buffer = Buffer.isBuffer(data)
          ? data
          : Array.isArray(data)
            ? Buffer.concat(data)
            : Buffer.from(data);
        clientE2ee?.receive(isBinary ? buffer : buffer.toString());
      });
      client.on("close", () => clientE2ee?.destroy());
      await expect.poll(() => client?.readyState, { timeout: 5_000 }).toBe(WebSocket.OPEN);
      send({
        type: "client_register",
        protocolVersion: RELAY_CONTROL_PROTOCOL_VERSION,
        clientId: "hosted-lifecycle-browser",
        browserName: "Chrome",
        osName: process.platform === "win32" ? "Windows" : "macOS",
        deviceKind: "desktop",
      });
      await waitForMessage("client_register_response");
      await selectProxy();

      phase = "create hosted Agent";
      send({
        type: "session_create",
        requestId: "create-hosted",
        kind: "agent",
        provider: "kimi",
        mode: "pty",
        cwd: workDir,
        cols: 100,
        rows: 30,
      });
      const created = await waitForMessage("session_create_response", "create-hosted");
      expect(created).toMatchObject({
        success: true,
        kind: "agent",
        mode: "pty",
        ptyOwner: "proxy-hosted",
      });
      if (!created.success) throw new Error(created.error);
      sessionId = created.sessionId;
      workerPid = persistedSessions().find((session) => session.id === sessionId)?.pid;
      await expect.poll(() => journal(), { timeout: 10_000 }).toMatch(/FAKE_AGENT_READY:\d+/);
      agentPid = Number(journal().match(/FAKE_AGENT_READY:(\d+)/)![1]);
      expect(workerPid).toBeGreaterThan(0);
      expect(workerPid).not.toBe(agentPid);
      expect(workerPid).not.toBe(original.pid);
      const initialSnapshot = await snapshot();

      phase = "local attach alongside a Web subscriber";
      const attached = interactiveCli(fixture, ["attach", "--", sessionId], 100, 30);
      await attached.wait(/FAKE_AGENT_READY:\d+/);
      attached.pty.write("ping\r");
      await attached.wait(/FAKE_AGENT_PONG:\d+/);
      await expect
        .poll(() => output.map((frame) => frame.text).join(""))
        .toContain(`FAKE_AGENT_PONG:${agentPid}`);
      expect((await snapshot()).data).toContain(`FAKE_AGENT_PONG:${agentPid}`);
      expect(messages.filter((msg) => msg.type === "session_snapshot")).toHaveLength(2);
      if (process.platform === "win32") {
        // Windows ConPTY's host VT input parser drops Kitty CSI-u sequences before stdin.
        attached.pty.write("\x1d");
      } else {
        attached.pty.write("\x1b[93;");
        attached.pty.write("5u");
      }
      await attached.exited();
      expect(processIsAlive(workerPid!)).toBe(true);

      phase = "pair with live PTY";
      const origin = fixture.env.RELAY_URL.replace("ws:", "http:");
      const admin = await localApprover(origin, "");
      const identity = await login(fixture, origin, admin);
      expect(identity.proxyId).toBe(proxyId);
      expect((await readyService(fixture)).instanceId).toBe(original.instanceId);
      await expectSameSession();
      expect((await snapshot()).data).toContain(`FAKE_AGENT_READY:${agentPid}`);

      phase = "revoke and re-pair without terminating Agent";
      await admin.revoke(identity.deviceId);
      await expect
        .poll(async () => (await readyService(fixture)).info?.relay?.connected)
        .toBe(false);
      expect(processIsAlive(workerPid!)).toBe(true);
      expect(processIsAlive(agentPid)).toBe(true);
      expect((await login(fixture, origin, admin)).deviceId).not.toBe(identity.deviceId);
      expect((await readyService(fixture)).instanceId).toBe(original.instanceId);
      await expectSameSession();
      expect((await snapshot()).data).toContain(`FAKE_AGENT_READY:${agentPid}`);

      phase = "restart";
      const restarted = await runCli(fixture, ["serve", "restart", "--json"]);
      expectSuccess(restarted);
      expect(JSON.parse(restarted.stdout)).toMatchObject({
        status: "ready",
        missingSessionIds: [],
      });
      const replacement = await readyService(fixture);
      expect(replacement.pid).not.toBe(original.pid);
      expect(await waitForProcessToExit(original.pid)).toBe(true);
      await expectSameSession();
      const restartedSnapshot = await snapshot();
      expect(restartedSnapshot).toMatchObject({ sessionId, cols: 100, rows: 30 });
      expect(restartedSnapshot.data).toContain(`FAKE_AGENT_READY:${agentPid}`);
      expect(restartedSnapshot.outputSeq).toBeGreaterThanOrEqual(initialSnapshot.outputSeq);

      phase = "output while Proxy is stopped";
      expectSuccess(await runCli(fixture, ["serve", "stop", "--json"]));
      expect(await waitForProcessToExit(replacement.pid)).toBe(true);
      expect(await observeService(fixture)).toBeNull();
      writeFileSync(controlPath, "offline");
      await expect
        .poll(() => journal().match(/FAKE_AGENT_OFFLINE:/g)?.length ?? 0, { timeout: 5_000 })
        .toBeGreaterThanOrEqual(3);
      writeFileSync(controlPath, "");
      const offlineLine = journal()
        .match(/FAKE_AGENT_OFFLINE:\d+:\d+/g)!
        .at(-1)!;
      expect(await observeService(fixture)).toBeNull();
      expect(processIsAlive(workerPid!)).toBe(true);
      expect(processIsAlive(agentPid)).toBe(true);

      phase = "reattach snapshot and input";
      expectSuccess(await runCli(fixture, ["serve", "start", "--json"]));
      await expectSameSession();
      const reattachedSnapshot = await snapshot();
      expect(reattachedSnapshot).toMatchObject({ sessionId, cols: 100, rows: 30 });
      expect(reattachedSnapshot.data).toContain(offlineLine);
      expect(reattachedSnapshot.outputSeq).toBeGreaterThan(restartedSnapshot.outputSeq);
      send({ type: "remote_input_raw", sessionId, data: "ping\r" });
      await expect
        .poll(
          () =>
            output
              .filter(
                (frame) =>
                  frame.sessionId === sessionId && frame.outputSeq > reattachedSnapshot.outputSeq,
              )
              .map((frame) => frame.text)
              .join(""),
          { timeout: 5_000 },
        )
        .toContain(`FAKE_AGENT_PONG:${agentPid}`);

      phase = "explicit session termination";
      send({ type: "session_terminate", sessionId });
      expect(await waitForProcessToExit(agentPid)).toBe(true);
      expect(await waitForProcessToExit(workerPid!)).toBe(true);
      await expect.poll(() => persistedSessions().map((session) => session.id)).toEqual([]);
      expectSuccess(await runCli(fixture, ["serve", "restart", "--json"]));
      expect((await readyService(fixture)).info?.sessions).toEqual([]);
      expect(journal().match(/FAKE_AGENT_READY:/g)).toHaveLength(1);
    } catch (error) {
      failure = new Error(
        `${String(error)}\nHosted lifecycle failed during ${phase}.\n` +
          `runtime=${process.version}, executable=${process.execPath}\n` +
          `sessionId=${sessionId}, workerPid=${workerPid}, agentPid=${agentPid}, socketError=${socketError}\n` +
          `Agent journal:\n${journal().slice(-4_096)}\n` +
          `Web messages:\n${JSON.stringify(messages.slice(-8)).slice(-4_096)}\n` +
          fixtureFailureLogs(fixture, sessionId),
        { cause: error },
      );
    } finally {
      try {
        await cleanupOwnedProcesses();
      } catch (error) {
        if (failure) console.error(`Hosted fixture cleanup also failed: ${String(error)}`);
        else failure = error;
      } finally {
        client?.terminate();
        await relay.close();
      }
    }
    if (failure) throw failure;
  }, 90_000);
});
