import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SessionState } from "@dev-anywhere/shared";
import { spawnScript } from "#src/common/env.js";
import { localIpcEndpointMayExist } from "#src/common/local-ipc-endpoint.js";
import { localIpcEndpointPath } from "#src/common/paths.js";
import { serviceLogger } from "#src/common/logger.js";
import { JsonObserver } from "#src/serve/json-observer.js";
import { PermissionBroker } from "#src/serve/permission-broker.js";
import { WorkerRegistry } from "#src/serve/worker-registry.js";
import { createRelayConnectionFake, createSessionManagerFake } from "../unit/test-fakes.js";

function writeCrossPlatformNodeCli(dir: string, name: string, source: string): string {
  const scriptPath = join(dir, `${name}.mjs`);
  writeFileSync(scriptPath, `#!${process.execPath}\n${source}`, "utf8");
  if (process.platform === "win32") {
    const cmdPath = join(dir, `${name}.cmd`);
    writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`, "utf8");
    return cmdPath;
  }
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

describe("session-worker active turn state across serve reconnect", () => {
  let tempDir: string;
  const cleanups: Array<() => Promise<void> | void> = [];

  beforeEach(() => {
    tempDir = mkdtempSync(join(process.platform === "win32" ? tmpdir() : "/tmp", "da-sw-reconn-"));
  });

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
    rmSync(tempDir, { recursive: true, force: true });
  });

  function buildRegistry(
    sessionId: string,
    provider: "codex" | "claude",
    workerPid: number,
    initialState: SessionState = SessionState.IDLE,
  ) {
    const relay = createRelayConnectionFake();
    const sessionManager = createSessionManagerFake([
      {
        id: sessionId,
        kind: "agent",
        mode: "json",
        provider,
        state: initialState,
        createdAt: 1,
        updatedAt: 1,
        cwd: tempDir,
        pid: workerPid,
      },
    ]);
    const session = sessionManager.getSession(sessionId)!;
    const jsonObserver = new JsonObserver({
      changeSessionState: (_id, next) => {
        session.state = next;
        return true;
      },
    });
    const registry = new WorkerRegistry({
      sessionManager,
      permissionBroker: new PermissionBroker(),
      relayConnection: relay.relayConnection,
      jsonObserver,
      getProviderEnv: () => ({}),
    });
    cleanups.push(() => registry.destroyAll());
    return { registry, session, jsonObserver, relay };
  }

  it(
    "restores WORKING across a mid-turn serve restart for Codex app-server workers",
    { timeout: 20_000 },
    async () => {
      const releaseFile = join(tempDir, "release-codex-turn");
      const turnStartedFile = join(tempDir, "codex-turn-started");
      const codexBin = writeCrossPlatformNodeCli(
        tempDir,
        "fake-codex",
        `
import { existsSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.method === "thread/start") {
    send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "thread-reconn-1" } } });
  } else if (msg.method === "model/list" || msg.method === "skills/list") {
    send({ jsonrpc: "2.0", id: msg.id, result: { data: [] } });
  } else if (msg.method === "turn/start") {
    send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: "turn-reconn-1" } } });
    send({ method: "turn/started", params: { threadId: "thread-reconn-1", turn: { id: "turn-reconn-1" } } });
    writeFileSync(${JSON.stringify(turnStartedFile)}, "1");
    const poll = setInterval(() => {
      if (!existsSync(${JSON.stringify(releaseFile)})) return;
      clearInterval(poll);
      send({
        method: "item/agentMessage/delta",
        params: { threadId: "thread-reconn-1", itemId: "item-1", delta: "done" },
      });
      send({
        method: "turn/completed",
        params: { threadId: "thread-reconn-1", turn: { id: "turn-reconn-1", status: "completed" } },
      });
    }, 25);
  }
});
`,
      );

      const sessionId = "codex-reconn";
      const sockPath = localIpcEndpointPath(join(tempDir, "codex-worker.sock"));
      const child = spawnScript(
        "session-worker",
        [sessionId, sockPath, "--provider", "codex", "--cwd", tempDir, "--"],
        {
          logger: serviceLogger,
          env: { ...process.env, CODEX_BIN: codexBin },
        },
      );
      cleanups.push(async () => {
        if (!child.killed) child.kill("SIGTERM");
        await new Promise<void>((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null) return resolve();
          child.once("exit", () => resolve());
          setTimeout(resolve, 2_000).unref();
        });
      });

      await expect.poll(() => localIpcEndpointMayExist(sockPath), { timeout: 5_000 }).toBe(true);
      const first = buildRegistry(sessionId, "codex", child.pid!);
      expect(await first.registry.connect(sessionId, sockPath, 3_000)).not.toBeNull();
      await first.registry.waitForReady(sessionId, 5_000);

      expect(
        first.registry.send(sessionId, { type: "worker_input", content: "run long task" }),
      ).toBe(true);
      first.jsonObserver.onTurnStart(sessionId);
      await expect.poll(() => existsSync(turnStartedFile), { timeout: 5_000 }).toBe(true);
      expect(first.session.state).toBe(SessionState.WORKING);

      // Simulate serve restart (auto-update handover): old serve disconnects while turn is silent,
      // new serve loads session from disk as IDLE and reconnects to the surviving worker socket.
      first.registry.destroyAll();

      const second = buildRegistry(sessionId, "codex", child.pid!, SessionState.IDLE);
      expect(second.session.state).toBe(SessionState.IDLE);
      expect(await second.registry.connect(sessionId, sockPath, 3_000)).not.toBeNull();
      await second.registry.waitForReady(sessionId, 5_000);

      // Even before any post-reconnect output arrives, replayServeState restores WORKING.
      await expect.poll(() => second.session.state, { timeout: 3_000 }).toBe(SessionState.WORKING);

      writeFileSync(releaseFile, "1");
      await expect.poll(() => second.session.state, { timeout: 5_000 }).toBe(SessionState.IDLE);
    },
  );

  it(
    "restores WORKING across a mid-turn serve restart for Claude stream-json workers",
    { timeout: 20_000 },
    async () => {
      const releaseFile = join(tempDir, "release-claude-turn");
      const turnStartedFile = join(tempDir, "claude-turn-started");
      const claudeBin = writeCrossPlatformNodeCli(
        tempDir,
        "fake-claude",
        `
import { existsSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === "user") {
    writeFileSync(${JSON.stringify(turnStartedFile)}, "1");
    const poll = setInterval(() => {
      if (!existsSync(${JSON.stringify(releaseFile)})) return;
      clearInterval(poll);
      send({ type: "result", subtype: "success", is_error: false, result: "ok" });
    }, 25);
  }
});
`,
      );

      const sessionId = "claude-reconn";
      const sockPath = localIpcEndpointPath(join(tempDir, "claude-worker.sock"));
      const child = spawnScript(
        "session-worker",
        [sessionId, sockPath, "--provider", "claude", "--cwd", tempDir, "--stream-delta", "--"],
        {
          logger: serviceLogger,
          env: { ...process.env, CLAUDE_BIN: claudeBin },
        },
      );
      cleanups.push(async () => {
        if (!child.killed) child.kill("SIGTERM");
        await new Promise<void>((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null) return resolve();
          child.once("exit", () => resolve());
          setTimeout(resolve, 2_000).unref();
        });
      });

      await expect.poll(() => localIpcEndpointMayExist(sockPath), { timeout: 5_000 }).toBe(true);
      const first = buildRegistry(sessionId, "claude", child.pid!);
      expect(await first.registry.connect(sessionId, sockPath, 3_000)).not.toBeNull();
      await first.registry.waitForReady(sessionId, 5_000);

      expect(
        first.registry.send(sessionId, { type: "worker_input", content: "run silent job" }),
      ).toBe(true);
      first.jsonObserver.onTurnStart(sessionId);
      await expect.poll(() => existsSync(turnStartedFile), { timeout: 5_000 }).toBe(true);
      expect(first.session.state).toBe(SessionState.WORKING);

      first.registry.destroyAll();

      const second = buildRegistry(sessionId, "claude", child.pid!, SessionState.IDLE);
      expect(second.session.state).toBe(SessionState.IDLE);
      expect(await second.registry.connect(sessionId, sockPath, 3_000)).not.toBeNull();
      await second.registry.waitForReady(sessionId, 5_000);

      await expect.poll(() => second.session.state, { timeout: 3_000 }).toBe(SessionState.WORKING);

      writeFileSync(releaseFile, "1");
      await expect.poll(() => second.session.state, { timeout: 5_000 }).toBe(SessionState.IDLE);
    },
  );
});
