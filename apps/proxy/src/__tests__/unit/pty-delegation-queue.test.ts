import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionState } from "@dev-anywhere/shared";
import { PermissionBroker } from "#src/serve/permission-broker.js";
import { PtyDelegationQueue } from "#src/serve/pty-delegation-queue.js";
import { SessionManager, type SessionInfo } from "#src/serve/session-manager.js";
import { RelayInputHandlers } from "#src/serve/relay-input-handlers.js";
import {
  createJsonObserverFake,
  createRelayConnectionFake,
  createWorkerRegistryFake,
} from "./test-fakes.js";

type Target = Extract<SessionInfo, { kind: "agent"; mode: "pty" }>;
function target(id = "one"): Target {
  return {
    id,
    kind: "agent",
    mode: "pty",
    provider: "codex",
    ptyOwner: "proxy-hosted",
    createdAt: 17,
    updatedAt: 17,
    state: SessionState.IDLE,
    pid: process.pid,
    cwd: tmpdir(),
  };
}

function terminal() {
  const write = vi.fn((_data: string, _done?: (err?: Error) => void) => true);
  const socket = Object.assign(new EventEmitter(), { writable: true, write }) as unknown as Socket;
  return {
    socket,
    write,
    data: () => write.mock.calls.map(([frame]) => JSON.parse(frame).data),
    complete: (index: number, error?: Error) => write.mock.calls[index][1]!(error),
  };
}

const submission = (id: string) => ({ messageId: id, deliveryId: "delivery-" + id, prompt: id });
const tick = (ms: number) => vi.advanceTimersByTime(ms);

describe("PTY delegation scheduling", () => {
  let directory: string;
  let path: string;
  const queues: PtyDelegationQueue[] = [];
  beforeEach(() => {
    vi.useFakeTimers();
    directory = mkdtempSync(join(tmpdir(), "da-pty-queue-"));
    path = join(directory, "pending.json");
  });
  afterEach(() => {
    for (const queue of queues.splice(0)) queue.destroy();
    vi.useRealTimers();
    rmSync(directory, { recursive: true, force: true });
  });

  function setup(persist = true) {
    const one = target();
    const two = target("two");
    const sessions = new Map([
      [one.id, one],
      [two.id, two],
    ]);
    const sessionManager = {
      getSession: (id: string) => sessions.get(id),
      getRuntimeSession: (id: string) => sessions.get(id),
    } as SessionManager;
    const first = terminal();
    const second = terminal();
    const terminalSockets = new Map([
      [one.id, first.socket],
      [two.id, second.socket],
    ]);
    const broker = new PermissionBroker((id) => queue.onApprovalChange(id));
    const queue = new PtyDelegationQueue({
      sessionManager,
      terminalSockets,
      permissionBroker: broker,
      platform: "win32",
      persistPath: persist ? path : undefined,
    });
    queues.push(queue);
    const handlers = new RelayInputHandlers({
      sessionManager,
      terminalSockets,
      ptyDelegations: queue,
      workerRegistry: createWorkerRegistryFake(),
      jsonObserver: createJsonObserverFake(),
      relayConnection: createRelayConnectionFake().relayConnection,
    });
    const send = (messageId: string, id = one.id) =>
      handlers.onDelegation(id, messageId, "", messageId, "delivery-" + messageId);
    return { one, two, first, second, terminalSockets, send, broker, queue, handlers };
  }

  function snapshot() {
    return JSON.parse(readFileSync(path, "utf8")).items.map(
      (item: { messageId: string }) => item.messageId,
    );
  }

  it("uses the synchronous single-frame fast path when idle or working, including the exact deadline", () => {
    const { one, first, queue, send } = setup();
    one.state = SessionState.WORKING;
    expect(send("first")).toBe("delivered");
    queue.recordInput(one.id, "a");
    tick(4_000);
    expect(send("next")).toBe("delivered");
    expect(first.data()).toEqual([
      "\x1b[200~first\x1b[201~\x1b[F\r",
      "\x1b[200~next\x1b[201~\x1b[F\r",
    ]);
    expect(first.write.mock.calls.map((call) => call.length)).toEqual([1, 1]);
    expect(existsSync(path)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("counts a backpressured human write but passes all reports unchanged without prolonging the hold", () => {
    const { first, handlers, send } = setup(false);
    first.write.mockReturnValueOnce(false);
    handlers.onRemoteInputRaw({ type: "remote_input_raw", data: "a", sessionId: "one" });
    expect(send("prompt")).toBe("delivered");
    tick(3_999);
    const reports = "\x1b[I\x1b[0n\x1b[?12;6R\x1b[O";
    handlers.onRemoteInputRaw({ type: "remote_input_raw", data: reports, sessionId: "one" });
    expect(first.data()).toEqual(["a", reports]);
    tick(1);
    expect(first.data()[2]).toBe("\x1b[200~prompt\x1b[201~\x1b[F\r");
    expect(existsSync(path)).toBe(false);
  });

  it("keeps protecting a draft beyond 30s, independently per session, without rewriting on input", () => {
    const { one, two, first, second, queue, send } = setup();
    queue.recordInput(one.id, "draft");
    expect(send("queued")).toBe("delivered");
    const inode = statSync(path).ino;
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(send("immediate", two.id)).toBe("delivered");
    expect(second.write).toHaveBeenCalledOnce();
    for (let i = 0; i < 12; i++) {
      tick(3_900);
      queue.recordInput(one.id, "more");
    }
    tick(3_999);
    expect(first.write).not.toHaveBeenCalled();
    expect(statSync(path).ino).toBe(inode);
    tick(1);
    expect(first.write).toHaveBeenCalledOnce();
    expect(snapshot()).toEqual(["queued"]);
    first.complete(0);
    expect(readdirSync(directory)).toEqual([]);
  });

  it("keeps FIFO during an outstanding write and restarts the quiet period between pastes", () => {
    const { one, first, queue, send } = setup();
    queue.recordInput(one.id, "\r");
    send("A");
    tick(4_000);
    tick(5_000);
    send("B");
    send("C");
    expect(snapshot()).toEqual(["A", "B", "C"]);
    expect(first.write).toHaveBeenCalledOnce();
    first.complete(0);
    expect(snapshot()).toEqual(["B", "C"]);
    tick(249);
    expect(first.write).toHaveBeenCalledOnce();
    queue.recordInput(one.id, "\x03");
    tick(3_999);
    expect(first.write).toHaveBeenCalledOnce();
    tick(1);
    first.complete(1);
    tick(249);
    expect(first.write).toHaveBeenCalledTimes(2);
    tick(1);
    expect(first.data()).toEqual(
      ["A", "B", "C"].map((text) => `\x1b[200~${text}\x1b[201~\x1b[F\r`),
    );
    first.complete(2);
    expect(existsSync(path)).toBe(false);
  });

  it.each(["drain first", "callback first"])(
    "waits for callback and drain before starting the gap (%s)",
    (order) => {
      const { one, first, queue, send } = setup();
      first.write.mockReturnValueOnce(false);
      queue.recordInput(one.id, "x");
      send("first");
      send("second");
      tick(4_000);
      const drain = () => first.socket.emit("drain");
      const complete = () => first.complete(0);
      if (order === "drain first") drain();
      else complete();
      tick(2_000);
      expect(first.write).toHaveBeenCalledOnce();
      expect(snapshot()).toEqual(order === "drain first" ? ["first", "second"] : ["second"]);
      if (order === "drain first") complete();
      else drain();
      tick(249);
      expect(first.write).toHaveBeenCalledOnce();
      tick(1);
      expect(first.write).toHaveBeenCalledTimes(2);
    },
  );

  it("blocks an otherwise idle fast path until the last broker request has settled", () => {
    const { one, send, first, broker } = setup();
    for (const requestId of ["first", "second"]) {
      void broker.request({
        sessionId: one.id,
        requestId,
        provider: one.provider,
        toolName: "tool",
        input: {},
      });
    }
    expect(send("pending")).toBe("delivered");
    expect(snapshot()).toEqual(["pending"]);
    broker.resolve("first", { behavior: "deny" });
    tick(10_000);
    expect(first.write).not.toHaveBeenCalled();
    broker.resolve("second", { behavior: "deny" });
    tick(1);
    expect(first.write).toHaveBeenCalledOnce();
  });

  it("requires both semantic and broker approval to clear, then respects recent input", () => {
    const { one, queue, first, send, broker } = setup();
    one.state = SessionState.WAITING_APPROVAL;
    send("first");
    tick(60_000);
    expect(first.write).not.toHaveBeenCalled();
    const decision = broker.request({
      sessionId: one.id,
      requestId: "permission",
      provider: one.provider,
      toolName: "tool",
      input: {},
    });
    one.state = SessionState.WORKING;
    queue.onApprovalChange(one.id);
    tick(60_000);
    expect(first.write).not.toHaveBeenCalled();
    queue.recordInput(one.id, "1");
    broker.resolve("permission", { behavior: "deny" });
    void decision;
    tick(3_999);
    expect(first.write).not.toHaveBeenCalled();
    tick(1);
    expect(first.write).toHaveBeenCalledOnce();
  });

  it("uses the session manager's approval release callback even when no new input arrives", () => {
    const manager = new SessionManager({
      persistPath: join(directory, "sessions.json"),
      allowSessionRuntimeHandover: { terminal: true, worker: true },
      onPtyApprovalReleased: (id) => queue.onApprovalChange(id),
      onSessionRemoved: (id) => queue.removeSession(id),
    });
    const { id } = manager.claimPtySession({
      kind: "agent",
      provider: "codex",
      ptyOwner: "proxy-hosted",
      cwd: directory,
      pid: process.pid,
    }).session;
    const session = manager.getSession(id) as Target;
    const { socket, write } = terminal();
    const queue = new PtyDelegationQueue({
      terminalSockets: new Map([[id, socket]]),
      sessionManager: manager,
      persistPath: path,
    });
    queues.push(queue);
    queue.recordInput(id, "input");
    queue.deliver(session, submission("defer"));
    manager.updateState(id, SessionState.WAITING_APPROVAL);
    tick(5_000);
    expect(write).not.toHaveBeenCalled();
    manager.updateState(id, SessionState.IDLE);
    tick(1);
    expect(write).toHaveBeenCalledOnce();
    manager.terminateSession(id);
    expect(existsSync(path)).toBe(false);
    expect(socket.listenerCount("drain")).toBe(0);
  });

  it("keeps pending PTY metadata across a daemon restart and transport-only disconnect", () => {
    const restart = () =>
      new SessionManager({
        persistPath: join(directory, "sessions.json"),
        allowSessionRuntimeHandover: { terminal: true, worker: true },
      });
    const claim = {
      kind: "agent",
      provider: "codex",
      ptyOwner: "proxy-hosted",
      cwd: directory,
      pid: process.pid,
    } as const;
    const initial = restart();
    const session = initial.claimPtySession(claim).session as Target;
    const { id } = session;
    const { socket, write, complete } = terminal();
    const terminalSockets = new Map([[id, socket]]);
    const old = new PtyDelegationQueue({
      sessionManager: initial,
      terminalSockets,
      persistPath: path,
    });
    old.recordInput(id, "typing");
    old.deliver(session, submission("pending"));
    old.destroy();
    terminalSockets.clear();
    tick(30_000);
    expect(write).not.toHaveBeenCalled();

    const manager = restart();
    expect(manager.getSession(id)).toBeUndefined();
    expect(manager.getRuntimeSession(id)?.createdAt).toBe(session.createdAt);
    const restored = new PtyDelegationQueue({
      sessionManager: manager,
      terminalSockets,
      persistPath: path,
    });
    queues.push(restored);
    expect(snapshot()).toEqual(["pending"]);
    const register = () => {
      manager.claimPtySession({ ...claim, sessionId: id });
      terminalSockets.set(id, socket);
      restored.onTerminalRegistered(id);
    };
    register();
    tick(3_999);
    terminalSockets.clear();
    manager.releasePtyBinding(id, process.pid);
    tick(30_000);
    expect(write).not.toHaveBeenCalled();
    expect(snapshot()).toEqual(["pending"]);
    register();
    tick(3_999);
    expect(write).not.toHaveBeenCalled();
    tick(1);
    expect(write).toHaveBeenCalledOnce();
    complete(0);
    expect(existsSync(path)).toBe(false);
  });

  it("keeps both sessions independent when removing a queue with an outstanding write", () => {
    const { one, two, queue, send, first, second } = setup();
    queue.recordInput(one.id, "one");
    queue.recordInput(two.id, "two");
    send("a", one.id);
    send("b", two.id);
    tick(4_000);
    queue.removeSession(one.id);
    first.complete(0);
    expect(snapshot()).toEqual(["b"]);
    second.complete(0);
    expect(existsSync(path)).toBe(false);
  });

  it.each(["throw", "callback", "close", "error", "destroyed", "replacement"])(
    "holds the same head across %s and ignores old socket callbacks",
    (kind) => {
      const { one, first, queue, send, terminalSockets } = setup();
      queue.recordInput(one.id, "x");
      if (kind === "throw")
        first.write.mockImplementationOnce(() => {
          throw new Error("write failed");
        });
      send("old");
      tick(4_000);
      if (kind === "callback") first.complete(0, new Error("write failed"));
      if (kind === "close") first.socket.emit("close");
      if (kind === "error") first.socket.emit("error", new Error("lost"));
      if (kind === "destroyed") {
        Object.defineProperty(first.socket, "destroyed", { value: true });
        first.complete(0);
      }
      tick(8_000);
      expect(first.write).toHaveBeenCalledOnce();
      expect(snapshot()).toEqual(["old"]);
      const replacement = terminal();
      terminalSockets.set(one.id, replacement.socket);
      queue.onTerminalRegistered(one.id);
      first.complete(0);
      first.socket.emit("close");
      tick(3_999);
      expect(replacement.write).not.toHaveBeenCalled();
      expect(snapshot()).toEqual(["old"]);
      tick(1);
      expect(replacement.write).toHaveBeenCalledOnce();
      replacement.complete(0);
      expect(existsSync(path)).toBe(false);
      expect(first.socket.listenerCount("close")).toBe(0);
      expect(first.socket.listenerCount("drain")).toBe(0);
    },
  );

  it("preserves the disk queue on shutdown, prunes stale sessions, and waits for fresh registration", () => {
    const { one, first, queue, send } = setup();
    queue.recordInput(one.id, "x");
    send("first");
    send("second");
    tick(4_000);
    queue.destroy();
    first.complete(0);
    expect(snapshot()).toEqual(["first", "second"]);
    expect(first.socket.eventNames()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    expect(send("after shutdown")).toBe("target_unavailable");
    const [a, b] = JSON.parse(readFileSync(path, "utf8")).items;
    writeFileSync(
      path,
      JSON.stringify({
        version: 1,
        items: [
          null,
          { ...a, prompt: "\x1b[201~" },
          { ...a, sessionCreatedAt: 1 },
          { ...a, sessionId: "gone" },
          { ...a, enqueuedAt: 300 },
          a,
          { ...b, enqueuedAt: 100 },
        ],
      }),
    );
    const restored = setup();
    expect(snapshot()).toEqual(["first", "second"]);
    expect(restored.queue.queuedDeliveryId("first")).toBe("delivery-first");
    tick(20_000);
    expect(restored.first.write).not.toHaveBeenCalled();
    restored.queue.onTerminalRegistered(one.id);
    tick(3_999);
    expect(restored.first.write).not.toHaveBeenCalled();
    tick(1);
    expect(restored.first.data()[0]).toContain("first");
    restored.first.complete(0);
    expect(snapshot()).toEqual(["second"]);
    restored.queue.removeSession(one.id);
    tick(4_000);
    expect(restored.first.write).toHaveBeenCalledOnce();
    expect(existsSync(path)).toBe(false);
  });
});
