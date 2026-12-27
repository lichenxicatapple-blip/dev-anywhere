import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { providerValues, type ProviderId, type SubagentOperation } from "@dev-anywhere/shared";
import { RelaySessionCreateHandler } from "#src/serve/relay-session-create-handler.js";

vi.mock("#src/common/paths.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#src/common/paths.js")>();
  return {
    ...actual,
    sessionPaths: (id: string) => ({ dir: join(tmpdir(), "da-test-" + id), workerSock: "unused" }),
  };
});

function fixture(provider: ProviderId = "codex") {
  const sessionId = randomUUID();
  const op: Extract<SubagentOperation, { kind: "create" }> = {
    kind: "create",
    parent: { name: "Parent", mode: "pty", revision: 1 },
    cwd: tmpdir(),
    relation: {
      sessionId,
      requestId: "r",
      relationId: "i",
      parentInstanceId: "root",
      parentSessionId: "lead",
    },
    provider,
    permission: "default",
    name: "Task",
  };
  let confirm!: () => void;
  const ready = new Promise<void>((resolve) => {
    confirm = resolve;
  });
  const workerRegistry = {
    spawn: vi.fn(() => 12345),
    has: () => true,
    hasProcess: () => true,
    canSend: vi.fn(() => true),
    waitForReady: vi.fn(() => ready),
    connect: vi.fn(async () => ({ destroy: vi.fn() })),
    getStartupFailure: () => undefined,
    takePendingNativeSession: vi.fn(),
    terminateProcess: vi.fn(),
    delete: vi.fn(),
  };
  const sessions = {
    getSession: vi.fn(),
    getRuntimeSession: vi.fn(),
    createSession: vi.fn(() => ({ id: sessionId })),
  };
  const broadcast = vi.fn();
  const handler = new RelaySessionCreateHandler({
    workerRegistry: workerRegistry as never,
    sessionManager: sessions as never,
    createHookContext: vi.fn(),
    cleanupHookContext: vi.fn(),
    controlHandlers: { cleanup: vi.fn() } as never,
    agentStatusRegistry: { delete: vi.fn() } as never,
    permissionBroker: { cleanupSession: vi.fn() } as never,
    broadcastSessionList: broadcast,
    broadcastSessionSync: broadcast,
    relaySend: vi.fn(),
    terminalWorkerSpawner: { start: vi.fn() } as never,
    getProviderEnv: () => ({}),
  });
  return { handler, op, workerRegistry, confirm, sessions, broadcast, sessionId };
}

describe("fresh JSON worker only", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  it.each(providerValues)(
    "does not publish %s before worker_ready and a writable socket",
    async (provider) => {
      const { handler, op, confirm, workerRegistry, sessions, broadcast, sessionId } =
        fixture(provider);
      const job = handler.createFreshJsonAgent("A", op);
      await vi.advanceTimersByTimeAsync(100);
      expect(workerRegistry.spawn).toHaveBeenCalledWith(
        sessionId,
        expect.objectContaining({
          provider,
          cwd: tmpdir(),
          permissionMode: provider === "codex" ? "subagent-default" : "default",
          resumeSessionId: undefined,
        }),
      );
      expect(workerRegistry.waitForReady).toHaveBeenCalledOnce();
      expect(sessions.createSession).not.toHaveBeenCalled();
      confirm();
      await expect(job).resolves.toMatchObject({ id: sessionId });
      expect(sessions.createSession).toHaveBeenCalledWith(
        "agent",
        "json",
        provider,
        tmpdir(),
        12345,
        "Task",
        sessionId,
        undefined,
        true,
        {
          instanceId: "i",
          parentSessionId: "lead",
          parentProxyId: "A",
          parentName: "Parent",
          parentMode: "pty",
          spawnCeiling: "default",
        },
      );
      expect(broadcast).not.toHaveBeenCalled();
    },
  );
  it("refuses invalid directories, existing identities and concurrent writer reuse", async () => {
    const { handler, op, confirm, workerRegistry, sessions } = fixture();
    await expect(handler.createFreshJsonAgent("A", { ...op, cwd: "relative" })).rejects.toThrow(
      "invalid_cwd",
    );
    sessions.getRuntimeSession.mockReturnValueOnce({});
    await expect(handler.createFreshJsonAgent("A", op)).rejects.toThrow("session_conflict");
    const job = handler.createFreshJsonAgent("A", op);
    await expect(handler.createFreshJsonAgent("A", op)).rejects.toThrow("session_conflict");
    expect(workerRegistry.spawn).toHaveBeenCalledOnce();
    confirm();
    await vi.advanceTimersByTimeAsync(100);
    await job;
  });
  it.each(["abort", "unwritable"])(
    "cleans a pending %s worker with no published child",
    async (reason) => {
      const { handler, op, confirm, workerRegistry, sessions, sessionId } = fixture();
      const job = handler.createFreshJsonAgent("A", op);
      await vi.advanceTimersByTimeAsync(100);
      if (reason === "abort") handler.cancelFreshJsonAgent(sessionId);
      else workerRegistry.canSend.mockReturnValue(false);
      confirm();
      await expect(job).rejects.toThrow();
      expect(workerRegistry.terminateProcess).toHaveBeenCalledWith(sessionId);
      expect(sessions.createSession).not.toHaveBeenCalled();
    },
  );
});
