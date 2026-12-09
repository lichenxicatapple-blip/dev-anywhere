import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionState } from "@dev-anywhere/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { signDelegationReceipt } from "../../common/delegation-identity.js";
import { AgentDelegation } from "../../serve/agent-delegation.js";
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
    destination: { kind: "reply", reference } as const,
  });

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "da-delegation-"));
  });
  afterEach(() => rmSync(directory, { recursive: true, force: true }));

  function createProxy(getSessionById: (id: string) => SessionInfo | undefined = getSession) {
    const send = vi.fn((_message: string) => true);
    const replies = new DelegationReplies(key, join(directory, "state"));
    const proxy = new AgentDelegation(key, { getSession: getSessionById }, send, replies);
    return { proxy, send, replies };
  }

  function deliver(
    proxy: AgentDelegation,
    sourceSessionId: string,
    messageId: string,
    replyTo?: string,
  ) {
    const submit = vi.fn((_prompt: string, _display: string) => "delivered" as const);
    proxy.deliver(
      {
        type: "agent_delegate_deliver",
        requestId: messageId,
        messageId,
        sourceSessionId,
        targetSessionId: "recipient",
        replyTo,
        text: "Look at this task.\nThese are its details.",
      },
      submit,
    );
    const [prompt, display] = submit.mock.calls[0];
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
      `来自会话 sender-a · da-delegate 回复编号 ${first.replyId}\n\nLook at this task.\nThese are its details.`,
    );
    expect(second.display).toBe(
      "来自会话 sender-b · 原消息 previous\n\nLook at this task.\nThese are its details.",
    );
    expect(second.prompt.split("\n")[0]).toBe(
      `来自会话 sender-b · 原消息 previous · da-delegate 回复编号 ${second.replyId}`,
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
      restarted.acknowledge({
        type: "agent_delegate_result",
        requestId: message.requestId,
        status: "delivered",
      });
      await expect(result).resolves.toEqual([
        { targetSessionId, status: "delivered", messageId: message.requestId },
      ]);
    }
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
    proxy.acknowledge({
      type: "agent_delegate_result",
      requestId: message.requestId,
      status: "session_missing",
    });
    await expect(result).resolves.toEqual([
      { targetSessionId: "sender", status: "session_missing" },
    ]);
  });
});
