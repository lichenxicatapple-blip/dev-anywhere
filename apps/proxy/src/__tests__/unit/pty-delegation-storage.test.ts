import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import type { Socket } from "node:net";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DirectFileChannel, SessionState, type ControlMessage } from "@dev-anywhere/shared";
import { DelegationInbox } from "#src/serve/delegation-inbox.js";
import { DelegationReplies } from "#src/serve/delegation-replies.js";
import { FileUploadReceiver } from "#src/serve/file-upload-receiver.js";
import { PtyDelegationQueue } from "#src/serve/pty-delegation-queue.js";
import { RelayInputHandlers } from "#src/serve/relay-input-handlers.js";
import type { SessionInfo } from "#src/serve/session-manager.js";
import {
  createJsonObserverFake,
  createRelayConnectionFake,
  createSessionManagerFake,
  createWorkerRegistryFake,
} from "./test-fakes.js";

const { warn } = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock("#src/common/logger.js", () => ({ serviceLogger: { warn, info: vi.fn() } }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, readFileSync: vi.fn(fs.readFileSync), renameSync: vi.fn(fs.renameSync) };
});

const item = (n: number) => ({
  sessionId: "s" + Math.floor(n / 32),
  sessionCreatedAt: 10,
  messageId: "m" + n,
  deliveryId: "d" + n,
  prompt: "private message",
  enqueuedAt: 20,
});

function message(): ControlMessage<"agent_delegate_prepare"> {
  return {
    type: "agent_delegate_prepare",
    deliveryId: "new-d",
    messageId: "new-m",
    targetSessionId: "s0",
    sourceSessionId: "source",
    sourceProxyId: "other",
    targetProxyId: "here",
    text: "private message",
    files: [],
    replyProof: "a".repeat(43),
    mode: "collaborative",
  };
}

describe("durable PTY delegation admission and commit", () => {
  const queues: PtyDelegationQueue[] = [];
  let directory: string;
  let path: string;
  beforeEach(() => {
    vi.useFakeTimers();
    directory = mkdtempSync(join(tmpdir(), "da-deferred-"));
    path = join(directory, "pending.json");
  });
  afterEach(() => {
    for (const queue of queues.splice(0)) queue.destroy();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    vi.useRealTimers();
    rmSync(directory, { recursive: true, force: true });
  });

  function create() {
    const sessions: SessionInfo[] = Array.from({ length: 5 }, (_, index) => ({
      id: "s" + index,
      kind: "agent",
      mode: "pty",
      provider: "codex",
      ptyOwner: "proxy-hosted",
      createdAt: 10,
      updatedAt: 10,
      state: SessionState.IDLE,
      pid: process.pid,
      cwd: directory,
    }));
    const manager = createSessionManagerFake(sessions);
    manager.getRuntimeSession = (id) => manager.getSession(id);
    const write = vi.fn();
    const socket = Object.assign(new EventEmitter(), {
      writable: true,
      write,
    }) as unknown as Socket;
    const terminalSockets = new Map(sessions.map(({ id }) => [id, socket]));
    const queue = new PtyDelegationQueue({
      sessionManager: manager,
      terminalSockets,
      persistPath: path,
    });
    queues.push(queue);
    const handlers = new RelayInputHandlers({
      sessionManager: manager,
      terminalSockets,
      ptyDelegations: queue,
      workerRegistry: createWorkerRegistryFake(),
      jsonObserver: createJsonObserverFake(),
      relayConnection: createRelayConnectionFake().relayConnection,
    });
    const replies = new DelegationReplies(randomBytes(32), join(directory, "receipts"));
    const store = vi.spyOn(replies, "store");
    const send = vi.fn((_frame: string) => true);
    const inbox = new DelegationInbox(
      { getProxyId: () => "here", sendRawNow: send },
      replies,
      new FileUploadReceiver(join(directory, "files")),
      () => [],
    );
    const last = () => JSON.parse(send.mock.lastCall![0]);
    const prepare = (msg = message()) => {
      inbox.prepare(msg, handlers);
      return last();
    };
    const commit = (msg = message()) => {
      inbox.commit(
        { type: "agent_delegate_commit", requestId: msg.messageId, deliveryId: msg.deliveryId },
        handlers,
      );
      return last();
    };
    return { manager, queue, handlers, write, store, inbox, prepare, commit };
  }

  it("recovers the original reply ID and ACK without a fresh prepare or duplicate input", () => {
    const first = create();
    first.queue.recordInput("s0", "typing");
    expect(first.prepare().type).toBe("agent_delegate_prepared");
    expect(first.commit().status).toBe("delivered");
    const contents = readFileSync(path, "utf8");
    const stored = JSON.parse(contents);
    expect(stored).toEqual({
      version: 1,
      items: [
        {
          sessionId: "s0",
          sessionCreatedAt: 10,
          messageId: "new-m",
          deliveryId: "new-d",
          prompt: expect.stringContaining("回复编号 " + first.store.mock.results[0].value),
          enqueuedAt: Date.now(),
        },
      ],
    });
    expect(first.write).not.toHaveBeenCalled();
    first.inbox.disconnect();
    first.queue.destroy();
    vi.mocked(renameSync).mockClear();
    const restored = create();
    expect(restored.commit().status).toBe("delivered");
    expect(restored.commit({ ...message(), deliveryId: "conflict" }).status).toBe(
      "target_unavailable",
    );
    expect(restored.prepare().status).toBe("target_unavailable");
    expect(restored.store).not.toHaveBeenCalled();
    expect(restored.write).not.toHaveBeenCalled();
    expect(renameSync).not.toHaveBeenCalled();
    expect(readFileSync(path, "utf8")).toBe(contents);
  });

  it("rejects before allocating a reply code at per-session or global capacity", () => {
    for (const [count, id] of [
      [32, "s0"],
      [128, "s4"],
    ] as const) {
      const snapshot = JSON.stringify({
        version: 1,
        items: Array.from({ length: count }, (_, i) => item(i)),
      });
      writeFileSync(path, snapshot);
      const { prepare, store, queue } = create();
      expect(prepare({ ...message(), targetSessionId: id }).status).toBe("target_unavailable");
      expect(store).not.toHaveBeenCalled();
      expect(readFileSync(path, "utf8")).toBe(snapshot);
      queue.destroy();
    }
  });

  it("removes orphaned entries for reused IDs that now belong to JSON agents or shells", () => {
    const base = {
      createdAt: 10,
      updatedAt: 10,
      state: SessionState.IDLE,
      cwd: directory,
      pid: process.pid,
    };
    const manager = createSessionManagerFake([
      { ...base, id: "s0", kind: "agent", mode: "json", provider: "codex" },
      {
        ...base,
        id: "s1",
        kind: "terminal",
        mode: "pty",
        provider: "claude",
        ptyOwner: "proxy-hosted",
      },
    ]);
    manager.getRuntimeSession = (id) => manager.getSession(id);
    writeFileSync(path, JSON.stringify({ version: 1, items: [item(0), item(32)] }));
    const queue = new PtyDelegationQueue({
      sessionManager: manager,
      terminalSockets: new Map(),
      persistPath: path,
    });
    queues.push(queue);
    expect(existsSync(path)).toBe(false);
    expect(queue.queuedDeliveryId("m0")).toBeUndefined();
    expect(queue.queuedDeliveryId("m32")).toBeUndefined();
  });

  it("rechecks capacity at commit when another prepared delivery takes the last slot", () => {
    writeFileSync(
      path,
      JSON.stringify({ version: 1, items: Array.from({ length: 31 }, (_, n) => item(n)) }),
    );
    const { prepare, commit, store } = create();
    const other = { ...message(), messageId: "other", deliveryId: "other-id" };
    expect(prepare().type).toBe("agent_delegate_prepared");
    expect(prepare(other).type).toBe("agent_delegate_prepared");
    expect(commit(other).status).toBe("delivered");
    expect(commit().status).toBe("target_unavailable");
    expect(store).toHaveBeenCalledOnce();
    expect(JSON.parse(readFileSync(path, "utf8")).items).toHaveLength(32);
  });

  it("keeps one prompt if concurrent preparations share a message ID", () => {
    const { queue, prepare, commit, store } = create();
    queue.recordInput("s0", "x");
    const conflict = { ...message(), deliveryId: "conflicting-id" };
    prepare();
    prepare(conflict);
    expect(commit().status).toBe("delivered");
    expect(commit(conflict).status).toBe("target_unavailable");
    expect(store).toHaveBeenCalledOnce();
    expect(JSON.parse(readFileSync(path, "utf8")).items).toHaveLength(1);
  });

  it("includes the actual UTF-8 prompt and envelope size before allocating a code", () => {
    const items = Array.from({ length: 64 }, (_, i) => ({
      ...item(i),
      sessionId: "s" + (i % 4),
      prompt: "字".repeat(21790),
    }));
    const snapshot = JSON.stringify({ version: 1, items });
    expect(Buffer.byteLength(snapshot)).toBeLessThan(4 * 1024 * 1024);
    writeFileSync(path, snapshot);
    const { prepare, commit, store, write } = create();
    const msg = { ...message(), text: "新".repeat(10_000) };
    expect(prepare(msg).type).toBe("agent_delegate_prepared");
    expect(commit(msg).status).toBe("target_unavailable");
    expect(store).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(readFileSync(path, "utf8")).toBe(snapshot);
  });

  it("rolls back a failed append and discards only the rejected cross-machine upload", async () => {
    const { queue, inbox, prepare, commit, write } = create();
    queue.recordInput("s0", "typing");
    const original = { ...message(), deliveryId: "old", messageId: "old" };
    prepare(original);
    expect(commit(original).status).toBe("delivered");
    const previous = readFileSync(path, "utf8");
    const codes = readdirSync(join(directory, "receipts"));
    const msg = { ...message(), files: [{ fileName: "note.txt", size: 1, mtimeMs: 1 }] };
    prepare(msg);
    const channel = new DirectFileChannel(vi.fn());
    channel.receive(Buffer.from("x"));
    channel.receive(JSON.stringify({ type: "finish" }));
    expect(inbox.receiver.bindPeer(msg.deliveryId, vi.fn())).toBe(true);
    await inbox.receiver.receiveDirect(msg.deliveryId, 0, channel, {
      written: vi.fn(),
      published: vi.fn(),
    });
    const [file] = inbox.receiver.paths(msg.deliveryId);
    expect(existsSync(file)).toBe(true);
    const release = vi.spyOn(inbox.receiver, "release");
    vi.mocked(renameSync).mockImplementationOnce(() => {
      throw Object.assign(new Error(), { code: "ENOSPC" });
    });
    expect(commit(msg).status).toBe("target_unavailable");
    expect(release).toHaveBeenCalledWith(msg.deliveryId, true);
    await release.mock.results[0].value;
    expect(existsSync(file)).toBe(false);
    expect(readdirSync(join(directory, "receipts"))).toEqual(codes);
    expect(readdirSync(directory).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    expect(readFileSync(path, "utf8")).toBe(previous);
    expect(queue.queuedDeliveryId(msg.messageId)).toBeUndefined();
    expect(write).not.toHaveBeenCalled();
  });

  it("preserves the reference on a fast write of unknown outcome", () => {
    const { prepare, commit, write, store } = create();
    write.mockImplementationOnce(() => {
      throw new Error("local connection lost");
    });
    prepare();
    expect(commit().status).toBe("delivery_unknown");
    expect(readdirSync(join(directory, "receipts"))).toEqual([store.mock.results[0].value]);
    expect(existsSync(path)).toBe(false);
  });

  it("does not repeat an IPC success after failing to save the shorter queue", () => {
    const { queue, write, handlers } = create();
    queue.recordInput("s0", "draft");
    for (const id of ["a", "b"]) expect(handlers.onDelegation("s0", id, "", id)).toBe("delivered");
    vi.advanceTimersByTime(4_000);
    vi.mocked(renameSync).mockImplementationOnce(() => {
      throw new Error("disk full");
    });
    write.mock.calls[0][1]();
    expect(queue.queuedDeliveryId("a")).toBeUndefined();
    expect(JSON.parse(readFileSync(path, "utf8")).items).toHaveLength(2);
    queue.onTerminalRegistered("s0");
    expect(JSON.parse(readFileSync(path, "utf8")).items).toHaveLength(1);
    vi.advanceTimersByTime(4_000);
    expect(JSON.parse(write.mock.calls[1][0]).data).toContain("~b\x1b");
    write.mock.calls[1][1]();
    expect(existsSync(path)).toBe(false);
  });

  it("fails soft on malformed JSON without logging a JSON fragment or prompt", () => {
    writeFileSync(path, '{"version": 1, "private draft",}');
    const { queue, prepare, commit } = create();
    expect(JSON.stringify(warn.mock.calls)).not.toContain("private draft");
    expect(warn).toHaveBeenCalledWith({ stage: "load", code: "INVALID_JSON" }, expect.any(String));
    queue.recordInput("s0", "a");
    prepare();
    expect(commit().status).toBe("delivered");
    expect(JSON.parse(readFileSync(path, "utf8")).items).toHaveLength(1);
  });

  it.each(["EACCES", "EPERM", "newer schema"])(
    "leaves an unreadable snapshot alone on %s",
    (code) => {
      const contents = JSON.stringify({
        version: code === "newer schema" ? 2 : 1,
        items: [item(1)],
      });
      writeFileSync(path, contents);
      if (code !== "newer schema")
        vi.mocked(readFileSync).mockImplementationOnce(() => {
          throw Object.assign(new Error(), { code });
        });
      const { prepare, queue, store, write } = create();
      queue.recordInput("s0", "x");
      expect(prepare().status).toBe("target_unavailable");
      expect(store).not.toHaveBeenCalled();
      queue.removeSession("s0");
      expect(write).not.toHaveBeenCalled();
      expect(readFileSync(path, "utf8")).toBe(contents);
    },
  );
});
