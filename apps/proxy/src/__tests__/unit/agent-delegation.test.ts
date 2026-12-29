import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionState, type ControlMessage } from "@dev-anywhere/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { signDelegationReceipt } from "../../common/delegation-identity.js";
import { generateDeviceKeys, type DeviceIdentity } from "../../common/device-identity.js";
import { AgentDelegation } from "../../serve/agent-delegation.js";
import { FileUploadReceiver } from "../../serve/file-upload-receiver.js";
import { DelegationReplies } from "../../serve/delegation-replies.js";
import type { SessionInfo } from "../../serve/session-manager.js";

describe("Agent delegation reply IDs", () => {
  let directory: string;
  const key = randomBytes(32);
  const getSession = (id: string): SessionInfo => ({
    id,
    kind: "agent",
    mode: "json",
    provider: "claude",
    state: SessionState.IDLE,
    pid: 1,
    createdAt: 0,
    updatedAt: 0,
    cwd: "/project",
  });
  const reply = (reference: string) => ({
    text: "The result",
    files: [],
    mode: "collaborative" as const,
    destination: { kind: "reply", reference } as const,
  });

  const handlers = {
    queuedDeliveryId: () => undefined,
    checkDelegation: () => undefined,
    onDelegation: vi.fn(
      (_session: string, _prompt: string, _display: string, _id: string) => "delivered" as const,
    ),
  };
  beforeEach(() => {
    handlers.onDelegation.mockClear();
    directory = mkdtempSync(join(tmpdir(), "da-delegation-"));
  });
  afterEach(() => {
    vi.useRealTimers();
    rmSync(directory, { recursive: true, force: true });
  });

  function createProxy(getSessionById: (id: string) => SessionInfo | undefined = getSession) {
    const send = vi.fn((_message: string) => true);
    const replies = new DelegationReplies(key, join(directory, "state"));
    const proxy = new AgentDelegation(
      key,
      { getSession: getSessionById },
      { sendRawNow: send, getProxyId: () => "receiver" },
      replies,
      new FileUploadReceiver(join(directory, "uploads")),
    );
    return { proxy, send, replies };
  }

  function prepare(
    sourceSessionId = "sender",
    messageId = "message",
    replyTo?: string,
  ): ControlMessage<"agent_delegate_prepare"> {
    return {
      type: "agent_delegate_prepare",
      deliveryId: "delivery-" + messageId,
      messageId,
      sourceProxyId: "origin",
      targetProxyId: "receiver",
      sourceSessionId,
      targetSessionId: "recipient",
      mode: replyTo ? "directive" : "collaborative",
      files: [],
      replyTo,
      replyProof: "a".repeat(43),
      text: "Look at this task.\nThese are its details.",
    };
  }

  function deliver(
    proxy: AgentDelegation,
    sourceSessionId: string,
    messageId: string,
    replyTo?: string,
  ) {
    const message = prepare(sourceSessionId, messageId, replyTo);
    proxy.handle(message, handlers);
    proxy.handle(
      { type: "agent_delegate_commit", requestId: messageId, deliveryId: message.deliveryId },
      handlers,
    );
    const [, prompt, display] = handlers.onDelegation.mock.lastCall!;
    const replyId = /回复编号 ([A-Z0-9]{6})\n\n/.exec(prompt)?.[1];
    expect(replyId).toBeDefined();
    return { prompt, display, replyId: replyId! };
  }

  it("shows one header line and resolves multiple replies to the correct task after a Proxy restart", async () => {
    const { proxy } = createProxy();
    const first = deliver(proxy, "sender-a", "first-task");
    const second = deliver(proxy, "sender-b", "second-task", "previous-message-id");
    expect(first.replyId).not.toBe(second.replyId);
    expect(first.prompt).toBe(
      `来自会话 sender-a · 协作模式 · da-delegate 回复编号 ${first.replyId}\n\nLook at this task.\nThese are its details.`,
    );
    expect(second.display).toBe(
      "来自会话 sender-b · 原消息 previous · 命令模式\n\nLook at this task.\nThese are its details.",
    );
    expect(second.prompt.split("\n")[0]).toBe(
      `来自会话 sender-b · 原消息 previous · 命令模式 · da-delegate 回复编号 ${second.replyId}`,
    );

    const { proxy: restarted, send } = createProxy(() => undefined);
    const missing = ["000000", "000001", "000002"].find(
      (id) => id !== first.replyId && id !== second.replyId,
    )!;
    await expect(restarted.send(reply(missing))).rejects.toThrow("找不到这个回复编号");
    expect(send).not.toHaveBeenCalled();

    for (const [id, targetSessionId, replyTo] of [
      [second.replyId, "sender-b", "second-task"],
      [first.replyId.toLowerCase(), "sender-a", "first-task"],
    ]) {
      const result = restarted.send(reply(id));
      const message = JSON.parse(send.mock.lastCall![0]);
      expect(message).toMatchObject({ targetSessionId, replyTo, sourceSessionId: "recipient" });
      restarted.handle(
        {
          type: "agent_delegate_result",
          requestId: message.requestId,
          status: "delivered",
        },
        handlers,
      );
      await expect(result).resolves.toEqual([
        { targetSessionId, status: "delivered", messageId: message.requestId },
      ]);
    }
  });

  it("fails closed without a paired identity or when it disappears during attachment hashing", async () => {
    const sendRawNow = vi.fn((_message: string) => true);
    let identity: DeviceIdentity | undefined;
    const relay = {
      sendRawNow,
      getProxyId: () => "receiver",
      get deviceIdentity() {
        return identity;
      },
    };
    const replies = new DelegationReplies(key, join(directory, "state"));
    const agent = new AgentDelegation(
      key,
      { getSession },
      relay,
      replies,
      new FileUploadReceiver(directory),
    );
    const reference = replies.store({
      sourceSessionId: "sender",
      targetSessionId: "recipient",
      messageId: "message",
    });
    const rejected = [{ targetSessionId: "sender", status: "transfer_failed" }];
    await expect(agent.send(reply(reference))).resolves.toEqual(rejected);
    identity = {
      ...generateDeviceKeys(),
      version: 1,
      deviceId: "device",
      networkId: "network",
      relayUrl: "ws://localhost",
      proxyId: "receiver",
      authEpoch: 1,
    };
    const file = join(directory, "private.txt");
    writeFileSync(file, "attachment");
    const result = agent.send({ ...reply(reference), files: [file] });
    identity = undefined;
    await expect(result).resolves.toEqual(rejected);
    expect(sendRawNow).not.toHaveBeenCalled();
    agent.handle(prepare(), handlers);
    expect(JSON.parse(sendRawNow.mock.lastCall![0])).toMatchObject({
      type: "agent_delegate_ack",
      status: "transfer_failed",
    });
    expect(handlers.onDelegation).not.toHaveBeenCalled();
  });

  it("only creates a reply ID at commit and deduplicates delivery and message retries", () => {
    const { proxy, replies, send } = createProxy();
    const store = vi.spyOn(replies, "store");
    const message = prepare();
    const commit = {
      type: "agent_delegate_commit",
      requestId: message.messageId,
      deliveryId: message.deliveryId,
    } as const;
    proxy.handle(message, handlers);
    proxy.handle(message, handlers);
    expect(store).not.toHaveBeenCalled();
    expect(handlers.onDelegation).not.toHaveBeenCalled();
    proxy.handle({ ...commit, requestId: "wrong" }, handlers);
    expect(store).not.toHaveBeenCalled();
    proxy.handle(commit, handlers);
    proxy.handle(commit, handlers);
    expect(JSON.parse(send.mock.lastCall![0])).toMatchObject({
      type: "agent_delegate_ack",
      status: "delivered",
    });
    proxy.handle({ ...message, deliveryId: "second" }, handlers);
    proxy.handle({ ...commit, deliveryId: "second" }, handlers);
    expect(store).toHaveBeenCalledTimes(1);
    expect(handlers.onDelegation).toHaveBeenCalledTimes(1);
    proxy.disconnect();
  });

  it("does not create receipts or write input on preflight failure, abort, timeout or lost readiness", () => {
    vi.useFakeTimers();
    const { proxy, replies, send } = createProxy();
    const store = vi.spyOn(replies, "store");
    const message = prepare();
    const stopped = { ...handlers, checkDelegation: () => "target_unavailable" as const };
    const commit = {
      type: "agent_delegate_commit",
      requestId: message.messageId,
      deliveryId: message.deliveryId,
    } as const;
    proxy.handle(message, stopped);
    expect(JSON.parse(send.mock.lastCall![0])).toMatchObject({ status: "target_unavailable" });
    proxy.handle(message, handlers);
    proxy.handle({ type: "agent_delegate_abort", deliveryId: message.deliveryId }, handlers);
    proxy.handle(commit, handlers);
    proxy.handle(message, handlers);
    vi.advanceTimersByTime(32_000);
    expect(JSON.parse(send.mock.lastCall![0])).toMatchObject({ status: "transfer_failed" });
    proxy.handle(commit, handlers);
    proxy.handle(message, handlers);
    proxy.handle(commit, stopped);
    expect(store).not.toHaveBeenCalled();
    expect(handlers.onDelegation).not.toHaveBeenCalled();
  });

  it("cancels a stalled attachment before commit, even with duplicate offset callbacks", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { proxy, send } = createProxy();
    const path = join(directory, "attachment");
    writeFileSync(path, "data");
    const reference = signDelegationReceipt(key, {
      messageId: "task",
      sourceSessionId: "sender",
      targetSessionId: "recipient",
    });
    let requested!: () => void;
    const started = new Promise<void>((resolve) => {
      requested = resolve;
    });
    send.mockImplementationOnce(() => {
      requested();
      return true;
    });
    const progress = vi.fn();
    vi.spyOn(proxy.peers, "offer").mockReturnValue(undefined);
    const transfer = vi.spyOn(proxy.sender, "send").mockImplementation(async ({ signal }) => {
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      signal.throwIfAborted();
    });
    const pending = proxy.send(
      { ...reply(reference), files: [path] },
      { signal: new AbortController().signal, progress },
    );
    await started;
    const { requestId } = JSON.parse(send.mock.lastCall![0]);
    proxy.handle(
      { type: "agent_delegate_ready", requestId, deliveryId: "d", targetProxyId: "origin" },
      handlers,
    );
    const { written, signal } = transfer.mock.calls[0][0];
    for (const offset of [1, 2, 3]) {
      vi.advanceTimersByTime(20_000);
      written(offset);
    }
    expect(signal.aborted).toBe(false);
    vi.advanceTimersByTime(20_000);
    written(3);
    written(2);
    vi.advanceTimersByTime(10_000);
    await expect(pending).resolves.toEqual([
      { targetSessionId: "sender", status: "transfer_failed" },
    ]);
    expect(signal.aborted).toBe(true);
    expect(progress.mock.calls.map(([e]) => e.phase)).toEqual([
      "prepared",
      "written",
      "written",
      "written",
    ]);
    expect(JSON.parse(send.mock.lastCall![0])).toEqual({
      type: "agent_delegate_cancel",
      requestId,
    });
  });

  it("keeps the outcome unknown if the commit was sent but its ACK never arrived", async () => {
    vi.useFakeTimers();
    const { proxy, send } = createProxy();
    const reference = signDelegationReceipt(key, {
      messageId: "task",
      sourceSessionId: "sender",
      targetSessionId: "recipient",
    });
    const pending = proxy.send(reply(reference));
    const { requestId } = JSON.parse(send.mock.lastCall![0]);
    proxy.handle(
      { type: "agent_delegate_ready", requestId, deliveryId: "d", targetProxyId: "origin" },
      handlers,
    );
    expect(JSON.parse(send.mock.lastCall![0])).toEqual({
      type: "agent_delegate_commit",
      requestId,
      deliveryId: "d",
    });
    vi.advanceTimersByTime(5_000);
    await expect(pending).resolves.toEqual([
      { targetSessionId: "sender", status: "delivery_unknown" },
    ]);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("accepts the signed reply reference on a previously delivered message", async () => {
    const { proxy, send } = createProxy();
    const reference = signDelegationReceipt(key, {
      messageId: "old-task",
      sourceSessionId: "sender",
      targetSessionId: "recipient",
    });
    const pending = proxy.send(reply(reference));
    const message = JSON.parse(send.mock.lastCall![0]);
    expect(message).toMatchObject({ targetSessionId: "sender", replyTo: "old-task" });
    proxy.disconnect();
    await pending;
  });

  it("imports released reply IDs without depending on the recipient's runtime directory", async () => {
    const dataDir = join(directory, "data");
    const runtime = join(dataDir, "recipient", "delegation-replies");
    mkdirSync(runtime, { recursive: true });
    writeFileSync(
      join(runtime, "0OLD00"),
      signDelegationReceipt(key, {
        messageId: "old-task",
        sourceSessionId: "sender",
        targetSessionId: "recipient",
      }),
    );
    const { replies } = createProxy();
    replies.importLegacy(dataDir);
    replies.importLegacy(dataDir);
    rmSync(dataDir, { recursive: true });

    const { proxy, send } = createProxy(() => undefined);
    const result = proxy.send(reply("0old00"));
    const message = JSON.parse(send.mock.lastCall![0]);
    expect(message).toMatchObject({
      sourceSessionId: "recipient",
      targetSessionId: "sender",
      replyTo: "old-task",
    });
    proxy.handle(
      {
        type: "agent_delegate_result",
        requestId: message.requestId,
        status: "session_missing",
      },
      handlers,
    );
    await expect(result).resolves.toEqual([
      { targetSessionId: "sender", status: "session_missing" },
    ]);
  });
});
