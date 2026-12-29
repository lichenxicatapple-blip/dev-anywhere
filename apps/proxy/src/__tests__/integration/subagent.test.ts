import { createHmac, randomBytes } from "node:crypto";
import { once } from "node:events";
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
import type { SubagentReply } from "#src/common/service-control.js";
import { SessionManager } from "#src/serve/session-manager.js";
import { Subagents } from "#src/serve/subagents.js";
import { SubagentJournal, subagentPath } from "#src/serve/subagent-journal.js";
import { RelayConnection } from "#src/serve/relay-connection.js";
import { broadcastSessionList, broadcastSessionSync } from "#src/serve/session-broadcast.js";
import { AgentDelegation } from "#src/serve/agent-delegation.js";
import { DelegationReplies } from "#src/serve/delegation-replies.js";
import { RelayInputHandlers } from "#src/serve/relay-input-handlers.js";
import { FileUploadReceiver } from "#src/serve/file-upload-receiver.js";
import { createJsonObserverFake, createWorkerRegistryFake } from "../unit/test-fakes.js";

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
  const subagents = new Subagents({
    proxyId: id,
    name: "machine-" + id,
    relay: connection,
    path: journal,
    key,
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
  const delegate = new AgentDelegation(
    key,
    sessions,
    connection,
    new DelegationReplies(key, join(root, "receipt-" + id)),
    new FileUploadReceiver(join(root, "upload-" + id)),
  );
  const worker = vi.fn(() => true);
  const handlers = new RelayInputHandlers({
    sessionManager: sessions,
    workerRegistry: createWorkerRegistryFake({
      send: worker,
      canSend: (sessionId) => ready.has(sessionId),
    }),
    relayConnection: connection,
    jsonObserver: createJsonObserverFake(),
    terminalSockets: new Map(),
  });
  const proof = (sessionId: string) =>
    createHmac("sha256", key).update("session\0").update(sessionId).digest("base64url");
  const execute = (action: SubagentAction, requestId = "req", sessionId = parentId) =>
    subagents.execute({ sessionId, proof: proof(sessionId), action, requestId });
  const send = (target: string) =>
    delegate.send({
      sessionId: parentId,
      proof: proof(parentId),
      files: [],
      text: "Work",
      mode: "directive",
      destination: { kind: "targets", ids: [target] },
    });
  const summaries = () => sessions.subagents!.summaries().remoteSubagents;
  const close = () => {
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

function create(proxyId?: string): SubagentAction {
  return { kind: "create", provider: "codex", proxyId, cwd: root, plan: false, name: "Review" };
}
function children(result: SubagentReply) {
  return result.children as SubagentReply[];
}

describe("subagent routing over the real Relay", () => {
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

  it("isolates tokenless profiles but confirms local routes before delivery", async () => {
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
    expect(await a.send(String(child.sessionId))).toMatchObject([{ status: "delivered" }]);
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
