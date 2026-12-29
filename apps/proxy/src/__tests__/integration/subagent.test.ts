import { createHmac, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, type Socket } from "node:net";
import { localIpcEndpointPath } from "#src/common/paths.js";
import { localApprover } from "#src/common/local-pairing.js";
import { loadIdentity, saveIdentity } from "#src/common/device-identity.js";
import { pairDevice } from "#src/common/pair-device.js";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
  readFileSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRelayServer, type RelayServer } from "@dev-anywhere/relay/server";
import { createLogger } from "@dev-anywhere/shared/logger";
import {
  RelayControlSchema,
  SessionState,
  type SubagentAction,
  type SubagentOperation,
} from "@dev-anywhere/shared";
import {
  requestDelegation,
  startServiceControl,
  type SubagentReply,
} from "#src/common/service-control.js";
import { SessionManager } from "#src/serve/session-manager.js";
import { Subagents } from "#src/serve/subagents.js";
import { SubagentJournal, subagentPath } from "#src/serve/subagent-journal.js";
import { RelayConnection } from "#src/serve/relay-connection.js";
import { broadcastSessionList, broadcastSessionSync } from "#src/serve/session-broadcast.js";
import { AgentDelegation } from "#src/serve/agent-delegation.js";
import { DelegationReplies } from "#src/serve/delegation-replies.js";
import { RelayInputHandlers } from "#src/serve/relay-input-handlers.js";
import { FileUploadReceiver } from "#src/serve/file-upload-receiver.js";
import { PermissionBroker } from "#src/serve/permission-broker.js";
import { JsonObserver } from "#src/serve/json-observer.js";
import { WorkerRegistry } from "#src/serve/worker-registry.js";
import { serializeWorkerMsg } from "#src/ipc/ipc-protocol.js";
import { serializeWorkerHandshake } from "../unit/test-fakes.js";

let root: string;
let url: string;
let relay: RelayServer;
let pairedByDefault: boolean;
const cleanup: (() => void)[] = [];
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "da-sub-")));
});
afterEach(async () => {
  for (const fn of cleanup.splice(0)) fn();
  await relay.close();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});
async function start(auth = true) {
  pairedByDefault = auth;
  relay = createRelayServer({
    dataDir: join(root, "relay"),
    clientToken: auth ? "client-token" : undefined,
    logger: createLogger({ name: "test", silent: true }),
  });
  relay.httpServer.listen(0, "127.0.0.1");
  await once(relay.httpServer, "listening");
  const addr = relay.httpServer.address();
  if (!addr || typeof addr === "string") throw new Error("Missing address");
  url = "ws://127.0.0.1:" + addr.port;
}

async function proxy(
  id: string,
  options: { pty?: boolean; restore?: boolean; start?: Promise<void>; paired?: boolean } = {},
) {
  const path = join(root, id + ".json");
  const profile = join(root, "profiles", id);
  mkdirSync(profile, { recursive: true });
  const proxyIdPath = join(profile, "proxy-id");
  writeFileSync(proxyIdPath, id);
  if ((options.paired ?? pairedByDefault) && !loadIdentity(profile, url)) {
    const approver = await localApprover(url, "client-token");
    const identity = await pairDevice({
      relayUrl: url,
      requestedProxyId: id,
      deviceName: id,
      osName: "test",
      timeoutMs: 5000,
      onPending: approver.approve,
    });
    saveIdentity(proxyIdPath, identity);
  }
  const connection = new RelayConnection(url, { proxyIdPath, name: "machine-" + id });
  const key = randomBytes(32);
  const sessions = new SessionManager({
    persistPath: path,
    allowSessionRuntimeHandover: { terminal: true, worker: true },
    isProcessAlive: () => true,
    isManagedSessionProcess: () => true,
    onSessionRemoved: () => {
      broadcastSessionSync(connection, sessions);
      broadcastSessionList(connection, sessions);
    },
  });
  const parentId = "parent-" + id;
  if (!options.restore) {
    if (options.pty) {
      sessions.createSession(
        "agent",
        "pty",
        "claude",
        root,
        11,
        "sensitive title",
        parentId,
        "local-terminal",
      );
      sessions.registerTerminalPermission(parentId, "default");
    } else
      sessions.createSession(
        "agent",
        "json",
        "claude",
        root,
        11,
        "Root",
        parentId,
        undefined,
        true,
        { spawnCeiling: "default" },
      );
  }
  const ready = new Set(sessions.listSessions().map((s) => s.id));
  const spawn = vi.fn(
    async (source: string, op: Extract<SubagentOperation, { kind: "create" }>) => {
      await options.start;
      const { relation: r } = op;
      const session = sessions.createSession(
        "agent",
        "json",
        op.provider,
        op.cwd,
        13,
        op.name ?? op.provider,
        r.sessionId,
        undefined,
        !!op.name,
        {
          parentProxyId: source,
          parentSessionId: r.parentSessionId,
          parentName: op.parent.name,
          parentMode: op.parent.mode,
          instanceId: r.relationId,
          spawnCeiling: op.permission,
        },
      );
      ready.add(r.sessionId);
      return session;
    },
  );
  const pending = new Map<string, number>();
  const journal = subagentPath(path, id, url);
  const delegate = new AgentDelegation(
    key,
    sessions,
    connection,
    new DelegationReplies(key, join(root, "receipt-" + id)),
    new FileUploadReceiver(join(root, "upload-" + id)),
  );
  const subagents = new Subagents({
    proxyId: id,
    name: "machine-" + id,
    relay: connection,
    path: journal,
    key,
    subagentReplies: delegate.subagentReplies,
    sessions,
    creator: { createFreshJsonAgent: spawn, cancelFreshJsonAgent: vi.fn() },
    ptyConnected: () => true,
    canSend: (sessionId) => ready.has(sessionId),
    pendingSince: (sessionId) => pending.get(sessionId),
    terminate: (sessionId) =>
      sessions.terminateSession(sessionId, { exit: { reason: "user-terminated" } }).success,
    publishRoutes: () => broadcastSessionSync(connection, sessions),
    broadcast: () => broadcastSessionList(connection, sessions),
    getProviderEnv: () => ({ PATH: "", CLAUDE_BIN: process.execPath }),
  });
  const jsonObserver = new JsonObserver({
    changeSessionState: (id, state) => sessions.updateState(id, state),
  });
  const workerRegistry = new WorkerRegistry({
    sessionManager: sessions,
    relayConnection: connection,
    jsonObserver,
    subagentReplies: delegate.subagentReplies,
    permissionBroker: new PermissionBroker(),
    getProviderEnv: () => ({}),
  });
  const worker = vi.spyOn(workerRegistry, "send").mockReturnValue(true);
  const canSend = vi.spyOn(workerRegistry, "canSend").mockImplementation((id) => ready.has(id));
  const handlers = new RelayInputHandlers({
    sessionManager: sessions,
    workerRegistry,
    relayConnection: connection,
    jsonObserver,
    terminalSockets: new Map(),
  });
  const proof = (sessionId: string) =>
    createHmac("sha256", key).update("session\0").update(sessionId).digest("base64url");
  const execute = (action: SubagentAction, requestId = "req", sessionId = parentId) =>
    subagents.execute({ sessionId, proof: proof(sessionId), action, requestId });
  const send = (target: string, source = parentId) =>
    delegate.send({
      sessionId: source,
      proof: proof(source),
      files: [],
      text: "Work",
      mode: "directive",
      destination: { kind: "targets", ids: [target] },
    });
  const summaries = () => sessions.subagents!.summaries().remoteSubagents;
  const close = () => {
    workerRegistry.destroyAll();
    connection.close();
    delegate.disconnect();
    subagents.disconnect();
  };
  cleanup.push(close);
  connection.on("connected", () => broadcastSessionSync(connection, sessions));
  connection.on("disconnected", () => subagents.disconnect());
  const received = vi.fn();
  connection.on("message", (raw) => {
    const message = RelayControlSchema.parse(raw);
    received(message);
    if (message.type.startsWith("agent_delegate_")) delegate.handle(message, handlers);
    else subagents.handle(message);
  });
  subagents.restore();
  connection.connect();
  await vi.waitFor(
    () =>
      expect(received).toHaveBeenCalledWith(
        expect.objectContaining({ type: "agent_subagent_peers" }),
      ),
    { interval: 10 },
  );
  return {
    connection,
    sessions,
    parentId,
    spawn,
    ready,
    worker,
    delegate,
    async connectWorker(sessionId: string): Promise<Socket> {
      worker.mockRestore();
      canSend.mockRestore();
      const session = sessions.getSession(sessionId)!;
      const path = localIpcEndpointPath(join(root, "worker.sock"));
      const server = createServer();
      server.listen(path);
      await once(server, "listening");
      cleanup.push(() => server.close());
      const connected = once(server, "connection");
      expect(await workerRegistry.connect(sessionId, path)).not.toBeNull();
      const [socket] = await connected;
      cleanup.push(() => socket.destroy());
      socket.write(
        serializeWorkerHandshake(sessionId, session.pid, session.provider, {
          type: "worker_ready",
          pid: session.pid,
        }),
      );
      await workerRegistry.waitForReady(sessionId, 1000);
      return socket;
    },
    execute,
    subagents,
    send,
    close,
    summaries,
    pending,
    journal,
    received,
  };
}

function create(proxyId?: string): Extract<SubagentAction, { kind: "create" }> {
  return { kind: "create", provider: "codex", proxyId, cwd: root, plan: false, name: "Review" };
}
function children(result: SubagentReply) {
  return result.children as SubagentReply[];
}

function firstReference(target: Awaited<ReturnType<typeof proxy>>) {
  const input = target.worker.mock.calls[0][1];
  if (input.type !== "worker_input") throw new Error("Missing delegation");
  const reference = /回复编号 ([A-Z0-9]{6})/.exec(input.content)?.[1];
  if (!reference) throw new Error("Missing reference");
  return reference;
}

describe("subagent routing over the real Relay", () => {
  it("resumes a full local queue after a reply without losing earlier assignments", async () => {
    await start();
    const a = await proxy("A");
    const { sessionId } = await a.execute(create());
    for (let i = 0; i < 32; i++)
      expect(await a.send(sessionId!)).toMatchObject([{ status: "delivered" }]);
    expect(await a.send(sessionId!)).toMatchObject([{ status: "target_unavailable" }]);
    expect(a.worker).toHaveBeenCalledTimes(32);
    expect(
      await a.delegate.send({
        destination: { kind: "reply", reference: firstReference(a) },
        text: "Done",
        mode: "collaborative",
        files: [],
      }),
    ).toMatchObject([{ status: "delivered" }]);
    expect(a.worker).toHaveBeenLastCalledWith(
      a.parentId,
      expect.objectContaining({
        content: expect.stringContaining("Done"),
      }),
    );
    expect(await a.send(sessionId!)).toMatchObject([{ status: "delivered" }]);
    const send = vi.spyOn(a.delegate, "send");
    await a.execute({ kind: "close", sessionId: sessionId!, force: true });
    expect(send).not.toHaveBeenCalled();
  });

  it("never requests another receipt for a receipt, even between children", async () => {
    await start();
    const a = await proxy("A");
    const first = (await a.execute(create(), "one")).sessionId!;
    const second = (await a.execute(create(), "two")).sessionId!;
    expect(await a.send(second, first)).toMatchObject([{ status: "delivered" }]);
    const send = vi.spyOn(a.delegate, "send");
    a.sessions.terminateSession(second);
    await vi.waitFor(() =>
      expect(a.worker).toHaveBeenLastCalledWith(
        first,
        expect.objectContaining({
          content: expect.stringContaining("[系统回执]"),
        }),
      ),
    );
    a.sessions.terminateSession(first);
    expect(send).toHaveBeenCalledOnce();
  });

  it("ignores ordinary targets and unsuccessful submissions", async () => {
    await start();
    const a = await proxy("A");
    const b = await proxy("B");
    const { sessionId } = await a.execute(create("B"));
    const send = vi.spyOn(b.delegate, "send");
    b.worker.mockReturnValueOnce(false);
    expect(await a.send(sessionId!)).toMatchObject([{ status: "target_unavailable" }]);
    expect(await a.send(b.parentId)).toMatchObject([{ status: "delivered" }]);
    b.sessions.terminateSession(sessionId!);
    b.sessions.terminateSession(b.parentId);
    expect(send).not.toHaveBeenCalled();
  });

  it.each(["worker", "provider"])(
    "keeps the next assignment pending after a duplicate Codex interrupt (%s first)",
    async (first) => {
      await start();
      const a = await proxy("A");
      const b = await proxy("B");
      const { sessionId } = await a.execute(create("B"));
      const socket = await b.connectWorker(sessionId!);
      const [one] = await a.send(sessionId!);
      const [two] = await a.send(sessionId!);
      let seq = 0;
      const event = (id: string, status?: string) =>
        serializeWorkerMsg({
          type: "worker_event",
          seq: ++seq,
          event: {
            type: "codex_app_server",
            method: status ? "turn/completed" : "turn/started",
            params: { turn: { id, status } },
          },
        });
      const startFirst = event("one");
      const worker = serializeWorkerMsg({ type: "worker_interrupted" });
      const provider = event("one", "interrupted");
      socket.write(
        startFirst +
          (first === "worker" ? worker + provider : provider + worker) +
          event("two") +
          event("two", "completed"),
      );
      await vi.waitFor(() => expect(a.worker).toHaveBeenCalledTimes(2));
      for (const [task, text] of [
        [one, "异常中断"],
        [two, "回到空闲"],
      ] as const) {
        expect(a.worker).toHaveBeenCalledWith(a.parentId, {
          type: "worker_input",
          content: expect.stringMatching(
            new RegExp(task.messageId!.slice(0, 8) + ".*" + text, "s"),
          ),
        });
      }
    },
  );

  it("waits for an IPC reply already delivered across proxies but awaiting its ACK", async () => {
    await start();
    const a = await proxy("A");
    const b = await proxy("B");
    const { sessionId } = await a.execute(create("B"));
    expect(await a.send(sessionId!)).toMatchObject([{ status: "delivered" }]);
    const reference = firstReference(b);
    const worker = await b.connectWorker(sessionId!);
    const socketPath = localIpcEndpointPath(join(root, "ipc.sock"));
    const ipc = await startServiceControl({
      socketPath,
      getStatus: () => {
        throw new Error("Unexpected status request");
      },
      onStop: vi.fn(),
      delegate: (command, context) => b.delegate.send(command, context),
    });
    cleanup.push(() => ipc.close());
    let acknowledge: (() => void) | undefined;
    const handle = b.delegate.handle.bind(b.delegate);
    vi.spyOn(b.delegate, "handle").mockImplementation((msg, handlers) => {
      if (msg.type === "agent_delegate_result") acknowledge = () => handle(msg, handlers);
      else handle(msg, handlers);
    });
    const send = vi.spyOn(b.delegate, "send");
    const result = requestDelegation(socketPath, {
      destination: { kind: "reply", reference },
      text: "Done",
      mode: "collaborative",
      files: [],
    });
    await vi.waitFor(() => expect(acknowledge).toBeDefined());
    expect(b.sessions.getSession(sessionId!)?.state).toBe("working");
    worker.write(serializeWorkerMsg({ type: "worker_interrupted" }));
    await vi.waitFor(() => expect(b.sessions.getSession(sessionId!)?.state).toBe("idle"));
    expect(send).toHaveBeenCalledOnce();
    acknowledge!();
    await expect(result).resolves.toMatchObject([{ status: "delivered" }]);
    b.sessions.terminateSession(sessionId!);
    expect(send).toHaveBeenCalledOnce();
    expect(a.worker).toHaveBeenCalledOnce();
  });

  it.each([
    {
      provider: "claude",
      event: { type: "result", subtype: "error", is_error: false, result: "quota\ntoken=private" },
      expected: "本轮执行异常中断（quota token=[redacted]）",
    },
    {
      provider: "codex",
      event: {
        type: "codex_app_server",
        method: "turn/completed",
        params: { turn: { status: "failed", error: { message: "timeout token=private" } } },
      },
      expected: "本轮执行异常中断（timeout token=[redacted]）",
    },
    {
      provider: "codex",
      event: {
        type: "codex_app_server",
        method: "turn/completed",
        params: { turn: { status: "completed" } },
      },
      expected: "已完成当前轮次并回到空闲",
    },
    {
      provider: "kimi",
      event: { type: "kimi_acp", method: "session/prompt/error", params: { message: "busy" } },
      expected: "本轮执行异常中断（busy）",
    },
    {
      provider: "cursor",
      event: {
        type: "cursor_acp",
        method: "session/prompt/result",
        params: { response: { stopReason: "end_turn" } },
      },
      expected: "已完成当前轮次并回到空闲",
    },
  ] as const)(
    "returns one encrypted receipt after a $provider turn ($expected)",
    async ({ provider, event, expected }) => {
      await start();
      const a = await proxy("A");
      const b = await proxy("B");
      const { sessionId } = await a.execute({ ...create("B"), provider });
      const socket = await b.connectWorker(sessionId!);
      const outgoing = vi.spyOn(b.connection, "sendRawNow");
      const reply = vi.spyOn(b.delegate, "send");
      const [assignment] = await a.send(sessionId!);
      expect(assignment.status).toBe("delivered");
      socket.write(serializeWorkerMsg({ type: "worker_event", seq: 1, event }));
      await vi.waitFor(() => expect(a.worker).toHaveBeenCalledOnce());
      expect(b.sessions.getSession(sessionId!)?.state).toBe("idle");
      const input = a.worker.mock.calls[0][1];
      if (input.type !== "worker_input") throw new Error("Missing receipt");
      expect(input.content).toContain(
        `来自会话 ${sessionId} · 原消息 ${assignment.messageId!.slice(0, 8)} · 协作模式`,
      );
      expect(input.content).toContain("[系统回执] 子会话" + expected);
      expect(input.content).not.toContain("private");
      expect(JSON.stringify(outgoing.mock.calls)).not.toContain("[系统回执]");
      socket.write(serializeWorkerMsg({ type: "worker_exit", code: 1 }));
      await vi.waitFor(() => expect(b.sessions.getSession(sessionId!)).toBeUndefined());
      expect(reply).toHaveBeenCalledOnce();
    },
  );

  it.each(["exited", "user_terminated"] as const)(
    "uses the original reply route for every unanswered assignment on %s",
    async (reason) => {
      await start();
      const a = await proxy("A");
      const b = await proxy("B");
      const { sessionId } = await a.execute(create("B"));
      const socket = await b.connectWorker(sessionId!);
      const tasks = [await a.send(sessionId!), await a.send(sessionId!)];
      if (reason === "exited") socket.write(serializeWorkerMsg({ type: "worker_exit", code: 1 }));
      else
        a.subagents.handle({
          type: "subagent_close",
          bindingId: "web",
          parentSessionId: a.parentId,
          relationId: a.summaries()[0].relationId,
        });
      await vi.waitFor(() => expect(a.worker).toHaveBeenCalledTimes(2));
      expect(b.sessions.getSession(sessionId!)).toBeUndefined();
      for (const [task] of tasks) {
        expect(a.worker).toHaveBeenCalledWith(a.parentId, {
          type: "worker_input",
          content: expect.stringContaining("原消息 " + task.messageId!.slice(0, 8)),
        });
      }
      for (const [, input] of a.worker.mock.calls)
        expect(input).toMatchObject({
          content: expect.stringContaining(`[系统回执] 子会话已终止（原因：${reason}）`),
        });
    },
  );

  it.each(["closed", "parent_terminated"] as const)(
    "silently clears a delegated child when the parent requests %s",
    async (reason) => {
      await start();
      const a = await proxy("A");
      const b = await proxy("B");
      const { sessionId } = await a.execute(create("B"));
      const reply = vi.spyOn(b.delegate, "send");
      expect(await a.send(sessionId!)).toMatchObject([{ status: "delivered" }]);
      if (reason === "closed")
        expect(
          await a.execute({ kind: "close", sessionId: sessionId!, force: true }),
        ).toMatchObject({
          status: "closed",
          closeReason: reason,
        });
      else a.sessions.terminateSession(a.parentId);
      await vi.waitFor(() => expect(b.sessions.getSession(sessionId!)).toBeUndefined());
      expect(reply).not.toHaveBeenCalled();
    },
  );

  it.each([true, false])(
    "isolates anonymous peers from paired peers on an open Relay (source paired=%s)",
    async (paired) => {
      await start(false);
      const a = await proxy("A", { paired });
      await proxy("B", { paired: !paired });
      expect(await a.execute(create("B"))).toMatchObject({
        code: paired ? "proxy_offline" : "cross_proxy_untrusted_relay",
      });
      expect((await a.execute({ kind: "targets" })).targets?.map((t) => t.proxyId)).toEqual(["A"]);
      expect(await a.execute(create())).toMatchObject({ status: "ready" });
    },
  );

  it("isolates tokenless profiles and refuses unpaired delegation even on a local route", async () => {
    await start(false);
    const a = await proxy("A");
    await proxy("B");
    expect((await a.execute({ kind: "targets" })).targets).toEqual([
      expect.objectContaining({ proxyId: "A", current: true, status: "ready" }),
    ]);
    for (const id of ["B", "unknown"])
      expect(await a.execute(create(id))).toMatchObject({ code: "cross_proxy_untrusted_relay" });
    const child = await a.execute(create());
    expect(child).toMatchObject({ status: "ready", effectivePermission: "default" });
    expect(await a.send(String(child.sessionId))).toMatchObject([{ status: "transfer_failed" }]);
    expect(a.worker).not.toHaveBeenCalled();
    expect(a.spawn).toHaveBeenCalledTimes(1);
    expect(a.summaries()).toEqual([]);
    expect(JSON.stringify(a.sessions.sessionLayout.snapshot().layout)).not.toContain(
      child.sessionId,
    );
    expect(
      a.sessions.sessionLayout.update({
        kind: "move_session",
        sessionId: String(child.sessionId),
        destination: { kind: "pinned", side: "before" },
      }),
    ).toBe(false);
    expect(await a.execute(create(), "nested", String(child.sessionId))).toMatchObject({
      code: "subagent_depth_exceeded",
    });
    expect(await a.execute({ kind: "close", sessionId: a.parentId, force: true })).toMatchObject({
      code: "forbidden",
    });
    expect(
      await a.execute({ kind: "close", sessionId: String(child.sessionId), force: false }),
    ).toMatchObject({ status: "closed" });
    expect(a.sessions.listSessions()).toHaveLength(1);
  });

  it("reserves before spawning, coalesces retries and holds the eighth slot until termination", async () => {
    await start();
    let ready!: () => void;
    const a = await proxy("A", {
      start: new Promise((resolve) => {
        ready = resolve;
      }),
    });
    const results = Array.from({ length: 8 }, (_, i) => a.execute(create(), String(i)));
    const retry = a.execute(create(), "1");
    expect(
      await a.execute({ ...create(), provider: "cursor" } as SubagentAction, "1"),
    ).toMatchObject({ code: "request_conflict" });
    expect(await a.execute(create(), "ninth")).toMatchObject({ code: "quota_exceeded" });
    expect(a.spawn).toHaveBeenCalledTimes(8);
    expect(
      children(await a.execute({ kind: "list", all: false })).every((e) => e.status === "starting"),
    ).toBe(true);
    ready();
    const list = await Promise.all(results);
    expect(await retry).toEqual(list[1]);
    expect(await a.execute(create(), "1")).toEqual(list[1]);
    const id = String(list[1].sessionId);
    a.sessions.terminateSession(id, { exit: { reason: "user-terminated" } });
    expect(await a.execute(create(), "1")).toMatchObject({
      status: "closed",
      closeReason: "user_terminated",
    });
    expect(await a.execute(create(), "ninth")).toMatchObject({ status: "ready" });
    if (process.platform !== "win32") expect(statSync(a.journal).mode & 0o777).toBe(0o600);
    expect(readFileSync(a.journal, "utf8")).not.toContain(root);
    a.sessions.terminateSession(a.parentId);
    expect(a.sessions.listSessions()).toEqual([]);
  });

  it("publishes a fresh child before immediate delegation, mirrors approvals and reclaims manual exits without an injection", async () => {
    await start();
    const a = await proxy("A", { pty: true });
    const b = await proxy("B");
    await vi.waitFor(async () =>
      expect((await a.execute({ kind: "targets", proxyId: "B" })).targets).toHaveLength(1),
    );
    expect(
      await a.execute({ kind: "create", provider: "claude", proxyId: "B", plan: false }),
    ).toMatchObject({ code: "invalid_cwd" });
    const child = await a.execute(create("B"));
    const id = String(child.sessionId);
    expect(child).toMatchObject({ status: "ready", proxyId: "B" });
    expect(await a.send(id)).toMatchObject([{ status: "delivered" }]);
    expect(b.worker).toHaveBeenCalledOnce();
    expect(b.sessions.getSession(id)).toMatchObject({
      parentMode: "pty",
      parentName: a.parentId.slice(0, 8),
      parentProxyId: "A",
    });
    expect(a.sessions.listSessions()).toHaveLength(1);
    a.sessions.renameSession(a.parentId, "Lead");
    b.sessions.renameSession(id, "Reviewer");
    b.sessions.updateState(id, SessionState.WORKING);
    b.pending.set(id, 51);
    b.subagents.changed(id);
    b.sessions.updateState(id, SessionState.IDLE);
    await vi.waitFor(() =>
      expect(a.summaries()).toMatchObject([
        { name: "Reviewer", state: "waiting_approval", approvalSince: 51, proxyOnline: true },
      ]),
    );
    expect(b.sessions.getSession(id)?.parentName).toBe("Lead");
    expect(await a.execute({ kind: "close", sessionId: id, force: false })).toMatchObject({
      code: "child_busy",
    });
    b.pending.set(id, 99);
    b.subagents.changed(id);
    await vi.waitFor(() =>
      expect(a.summaries()).toMatchObject([{ state: "waiting_approval", approvalSince: 99 }]),
    );
    b.pending.delete(id);
    b.subagents.changed(id);
    await vi.waitFor(() => expect(a.summaries()[0]?.state).toBe("idle"));
    b.sessions.terminateSession(id, { exit: { reason: "user-terminated" } });
    await vi.waitFor(() => expect(a.summaries()).toEqual([]));
    expect(a.worker).not.toHaveBeenCalled();
    expect(await a.execute({ kind: "close", sessionId: id, force: true })).toMatchObject({
      status: "closed",
      closeReason: "user_terminated",
    });
    expect(await a.send(id)).toMatchObject([{ status: "session_missing" }]);
  });

  it("rejects a forged identity or another active root and never treats a busy worker as idle", async () => {
    await start();
    const a = await proxy("A");
    const b = await proxy("B");
    expect(
      await a.subagents.execute({
        sessionId: a.parentId,
        proof: "x".repeat(43),
        requestId: "bad",
        action: create(),
      }),
    ).toMatchObject({ code: "invalid_identity" });
    const { sessionId: id } = await a.execute(create("B"));
    expect(id).toBeTruthy();
    const other = a.sessions.createSession("agent", "json", "grok", root, 14, "Other");
    a.ready.add(other.id);
    expect(
      await a.execute({ kind: "close", sessionId: id!, force: true }, "close", other.id),
    ).toMatchObject({ code: "forbidden" });
    expect(await a.execute(create(), "unresolved", other.id)).toMatchObject({
      code: "permission_unresolved",
    });
    b.sessions.updateState(id!, SessionState.WORKING);
    expect(await a.execute({ kind: "close", sessionId: id!, force: false })).toMatchObject({
      code: "child_busy",
    });
    expect(await a.execute({ kind: "close", sessionId: id!, force: true })).toMatchObject({
      status: "closed",
      closeReason: "closed",
    });
    expect(b.sessions.getSession(id!)).toBeUndefined();
  });

  it("reclaims a child if its parent terminates during startup without activating a route", async () => {
    await start();
    const a = await proxy("A");
    let finish!: () => void;
    const b = await proxy("B", {
      start: new Promise((resolve) => {
        finish = resolve;
      }),
    });
    const job = a.execute(create("B"));
    await vi.waitFor(() => expect(b.spawn).toHaveBeenCalledOnce());
    a.sessions.terminateSession(a.parentId);
    await vi.waitFor(() =>
      expect(JSON.parse(readFileSync(b.journal, "utf8"))[0].child.status).toBe("closing"),
    );
    finish();
    await job;
    await vi.waitFor(() =>
      expect(JSON.parse(readFileSync(a.journal, "utf8"))[0].child.closeReason).toBe(
        "parent_terminated",
      ),
    );
    expect(b.sessions.listSessions().map((s) => s.id)).toEqual([b.parentId]);
  });

  it("rechecks routes after a late terminal registration and mirrors a close missed while offline", async () => {
    await start();
    const a = await proxy("A", { pty: true });
    const b = await proxy("B");
    const { sessionId: id } = await a.execute(create("B"));
    const instance = a.sessions.getSession(a.parentId)!.instanceId;
    a.close();
    b.sessions.renameSession(id!, "Updated");
    const handover = async () => {
      const fresh = await proxy("A", { restore: true });
      expect(fresh.sessions.getRuntimeSession(a.parentId)?.instanceId).toBe(instance);
      expect(fresh.sessions.getSession(a.parentId)).toBeUndefined();
      fresh.sessions.claimPtySession({
        sessionId: a.parentId,
        kind: "agent",
        provider: "claude",
        ptyOwner: "local-terminal",
        pid: 11,
        cwd: root,
      });
      fresh.sessions.registerTerminalPermission(a.parentId, "default");
      broadcastSessionSync(fresh.connection, fresh.sessions);
      fresh.sessions.subagents!.reconnected(a.parentId);
      return fresh;
    };
    const again = await handover();
    await vi.waitFor(() =>
      expect(again.summaries()).toMatchObject([{ name: "Updated", proxyOnline: true }]),
    );
    expect(await again.send(id!)).toMatchObject([{ status: "delivered" }]);
    again.close();
    b.sessions.terminateSession(id!, { exit: { reason: "user-terminated" } });
    const final = await handover();
    await vi.waitFor(async () =>
      expect((await final.execute({ kind: "list", all: true })).children).toMatchObject([
        { sessionId: id, status: "closed", closeReason: "user_terminated" },
      ]),
    );
    expect(final.summaries()).toEqual([]);
    expect(b.spawn).toHaveBeenCalledOnce();
  });

  it("keeps a released PTY alive and reconciles a durable close after both Proxies restart", async () => {
    await start();
    const a = await proxy("A", { pty: true });
    const b = await proxy("B");
    const child = await a.execute(create("B"));
    expect(child.status).toBe("ready");
    const instance = a.sessions.getSession(a.parentId)?.instanceId;
    a.sessions.releasePtyBinding(a.parentId, 11);
    expect(b.sessions.getSession(String(child.sessionId))).toBeDefined();
    const claim = a.sessions.claimPtySession({
      sessionId: a.parentId,
      kind: "agent",
      provider: "claude",
      ptyOwner: "local-terminal",
      pid: 11,
      cwd: root,
    });
    a.sessions.registerTerminalPermission(a.parentId, "bypassPermissions");
    expect(claim.session).toMatchObject({ instanceId: instance, spawnCeiling: "default" });
    b.close();
    await vi.waitFor(() => expect(a.summaries()[0]?.proxyOnline).toBe(false));
    a.sessions.terminateSession(a.parentId);
    expect(JSON.parse(readFileSync(a.journal, "utf8"))[0].closing).toBe("parent_terminated");
    a.close();
    const newA = await proxy("A", { restore: true });
    const newB = await proxy("B", { restore: true });
    await vi.waitFor(() =>
      expect(newB.sessions.getSession(String(child.sessionId))).toBeUndefined(),
    );
    await vi.waitFor(() =>
      expect(JSON.parse(readFileSync(newA.journal, "utf8"))[0].child.closeReason).toBe(
        "parent_terminated",
      ),
    );
  });

  it("recovers a failed durable ready write without spawning again on retry or list", async () => {
    await start();
    const a = await proxy("A");
    const b = await proxy("B");
    const save = SubagentJournal.prototype.save;
    let reject = true;
    vi.spyOn(SubagentJournal.prototype, "save").mockImplementation(function (
      this: SubagentJournal,
      entry,
      patch,
    ) {
      if (reject && patch?.child?.status === "ready") {
        reject = false;
        throw new Error("disk full");
      }
      return save.call(this, entry, patch);
    });
    expect(await a.execute(create("B"))).toMatchObject({
      code: "service_unavailable",
      retryable: true,
    });
    const id = b.spawn.mock.calls[0][1].relation.sessionId;
    expect(JSON.parse(readFileSync(b.journal, "utf8"))[0].child.status).toBe("starting");
    expect(children(await a.execute({ kind: "list", all: false }))).toMatchObject([
      { sessionId: id, status: "ready" },
    ]);
    expect(await a.execute(create("B"))).toMatchObject({ sessionId: id, status: "ready" });
    expect(b.spawn).toHaveBeenCalledOnce();
    expect(await a.send(id)).toMatchObject([{ status: "delivered" }]);
  });

  it("recovers a committed worker after losing the create ACK, and closes through its parent exactly once", async () => {
    await start();
    const a = await proxy("A");
    const b = await proxy("B");
    const send = b.connection.sendRawNow.bind(b.connection);
    let dropped = false;
    vi.spyOn(b.connection, "sendRawNow").mockImplementation((raw) => {
      if (!dropped && raw.includes("agent_subagent_result")) {
        dropped = true;
        b.close();
        return true;
      }
      return send(raw);
    });
    const lost = await a.execute(create("B"));
    expect(lost.retryable).toBe(true);
    const newB = await proxy("B", { restore: true });
    await vi.waitFor(() => expect(a.summaries()[0]?.proxyOnline).toBe(true));
    const recovered = await a.execute(create("B"));
    expect(recovered.status).toBe("ready");
    expect(newB.spawn).not.toHaveBeenCalled();
    expect(recovered.sessionId).toBe(b.spawn.mock.calls[0][1].relation.sessionId);
    const relation = a.summaries()[0].relationId;
    a.subagents.handle({
      type: "subagent_close",
      bindingId: "binding",
      parentSessionId: a.parentId,
      relationId: relation,
    });
    await vi.waitFor(() => expect(a.summaries()).toEqual([]));
    expect(children(await a.execute({ kind: "list", all: true }))[0]).toMatchObject({
      closeReason: "user_terminated",
    });
  });
});
