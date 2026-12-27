import { describe, expect, it, vi } from "vitest";
import { PermissionBroker } from "#src/serve/permission-broker.js";

describe("PermissionBroker", () => {
  it("keeps permission requests pending indefinitely until explicit resolution", async () => {
    vi.useFakeTimers();
    try {
      const broker = new PermissionBroker();
      const decisionPromise = broker.request({
        requestId: "req-wait",
        sessionId: "s1",
        provider: "claude",
        toolName: "Bash",
        input: {},
      });
      let resolved = false;
      decisionPromise.then(() => {
        resolved = true;
      });

      await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);

      expect(resolved).toBe(false);
      expect(broker.listSession("s1")).toHaveLength(1);
      expect(broker.resolve("req-wait", { behavior: "allow" })).toBe(true);
      await expect(decisionPromise).resolves.toEqual({ behavior: "allow" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("resolves a pending permission request by requestId", async () => {
    const broker = new PermissionBroker();
    const decisionPromise = broker.request({
      requestId: "req-1",
      sessionId: "s1",
      provider: "claude",
      toolName: "Bash",
      input: { command: "pwd" },
    });

    expect(broker.listSession("s1")).toHaveLength(1);
    expect(broker.resolve("req-1", { behavior: "allow" })).toBe(true);
    await expect(decisionPromise).resolves.toEqual({ behavior: "allow" });
    expect(broker.listSession("s1")).toHaveLength(0);
  });

  it("denies pending requests when a session is cleaned up", async () => {
    const broker = new PermissionBroker();
    const decisionPromise = broker.request({
      requestId: "req-1",
      sessionId: "s1",
      provider: "claude",
      toolName: "Write",
      input: {},
    });

    broker.cleanupSession("s1", "session ended");

    await expect(decisionPromise).resolves.toEqual({
      behavior: "deny",
      message: "session ended",
    });
    expect(broker.listSession("s1")).toHaveLength(0);
  });

  it("registers worker permission requests on the same pending path", () => {
    const broker = new PermissionBroker();
    const decisions: unknown[] = [];

    expect(
      broker.registerWorkerRequest(
        {
          requestId: "worker-req-1",
          sessionId: "s1",
          provider: "claude",
          toolName: "Write",
          input: { file_path: "/tmp/a" },
        },
        (decision) => decisions.push(decision),
      ),
    ).toBe(true);

    expect(broker.listSession("s1")[0]).toMatchObject({
      requestId: "worker-req-1",
      source: "worker",
      provider: "claude",
      toolName: "Write",
      input: { file_path: "/tmp/a" },
    });
    expect(broker.resolve("worker-req-1", { behavior: "deny", message: "No." })).toBe(true);
    expect(decisions).toEqual([{ behavior: "deny", message: "No." }]);
    expect(broker.listSession("s1")).toHaveLength(0);
  });

  it("marks pending requests as delivered", () => {
    const broker = new PermissionBroker();
    void broker.request({
      requestId: "req-1",
      sessionId: "s1",
      provider: "claude",
      toolName: "Bash",
      input: {},
    });

    expect(broker.markDelivered("req-1")).toBe(true);
    expect(broker.get("req-1")?.deliveredAt).toBeTypeOf("number");
    expect(broker.markDelivered("missing")).toBe(false);
  });
});

it("keeps only the last 32 unique decisions of a living session", () => {
  const broker = new PermissionBroker();
  for (let i = 1; i <= 34; i++) {
    const decision = { requestId: String(i), decisionKind: "tool_denied" as const, decidedAt: i };
    broker.recordDecision("s1", decision);
    broker.recordDecision("s1", decision);
  }
  expect(broker.recentDecisions("s1")).toHaveLength(32);
  expect(broker.recentDecisions("s1")[0].requestId).toBe("3");
  expect(broker.recentDecisions("s2")).toEqual([]);
  broker.forgetDecisions("s1");
  expect(broker.recentDecisions("s1")).toEqual([]);
});
it("registers before issuing a hook and ignores invalid provider identifiers", async () => {
  const broker = new PermissionBroker();
  const request = {
    sessionId: "s",
    requestId: "rq",
    provider: "claude" as const,
    toolName: "Bash",
    input: {},
    toolCallId: "x".repeat(257),
  };
  const decision = broker.request(request, () => {
    expect(broker.get("rq")).not.toHaveProperty("toolCallId");
    expect(broker.resolve("rq", { behavior: "deny" })).toBe(true);
  });
  await expect(decision).resolves.toEqual({ behavior: "deny" });
});
