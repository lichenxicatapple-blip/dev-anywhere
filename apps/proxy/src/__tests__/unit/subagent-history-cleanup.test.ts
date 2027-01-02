import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanupClosedSubagentHistory } from "#src/serve/history/cleanup.js";
import { readSessionHistoryMetadata } from "#src/serve/session-history-metadata.js";
import { SubagentJournal } from "#src/serve/subagent-journal.js";
import { SubagentTarget, type TargetDeps } from "#src/serve/subagent-target.js";

describe("cleanupClosedSubagentHistory", () => {
  let dir: string;
  let metadataPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "subagent-cleanup-test-"));
    metadataPath = join(dir, "history-metadata.json");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("archives closed Codex subagents after the session becomes idle", async () => {
    let activeChecks = 0;
    const archiveCodex = vi.fn(async () => {});
    const trashHistory = vi.fn();

    const outcome = await cleanupClosedSubagentHistory({
      provider: "codex",
      nativeSessionId: "01951234-5678-7abc-8def-1234567890ab",
      devAnywhereSessionId: "child-session-1234567",
      cwd: "/repo",
      env: process.env,
      metadataPath,
      delaysMs: [0, 0, 0],
      isActive: () => ++activeChecks < 2,
      hasCodexWriter: () => false,
      archiveCodex,
      trashHistory,
    });

    expect(outcome).toBe("archived");
    expect(archiveCodex).toHaveBeenCalledWith("01951234-5678-7abc-8def-1234567890ab", process.env);
    expect(trashHistory).not.toHaveBeenCalled();
  });

  it("retries non-Codex trash while busy and succeeds once idle", async () => {
    const trashHistory = vi
      .fn()
      .mockResolvedValueOnce([{ provider: "antigravity", id: "conv_1", error: "会话正在使用" }])
      .mockResolvedValueOnce([{ provider: "antigravity", id: "conv_1" }]);

    const outcome = await cleanupClosedSubagentHistory({
      provider: "antigravity",
      nativeSessionId: "conv_1",
      devAnywhereSessionId: "child-session-1234567",
      cwd: "/repo",
      env: process.env,
      metadataPath,
      delaysMs: [0, 0],
      isActive: () => false,
      trashHistory,
    });

    expect(outcome).toBe("trashed");
    expect(trashHistory).toHaveBeenCalledTimes(2);
  });

  it("hides Grok subagents in metadata instead of calling trash or permanent delete", async () => {
    const trashHistory = vi.fn();

    const outcome = await cleanupClosedSubagentHistory({
      provider: "grok",
      nativeSessionId: "grok_child_1",
      devAnywhereSessionId: "child-session-1234567",
      cwd: "/repo",
      env: process.env,
      metadataPath,
      delaysMs: [0],
      isActive: () => false,
      trashHistory,
    });

    expect(outcome).toBe("hidden");
    expect(trashHistory).not.toHaveBeenCalled();
    expect(readSessionHistoryMetadata(metadataPath)).toEqual([
      expect.objectContaining({
        provider: "grok",
        nativeSessionId: "grok_child_1",
        hidden: true,
      }),
    ]);
  });

  it("skips unsafe session IDs without running cleanup commands", async () => {
    const archiveCodex = vi.fn();
    const trashHistory = vi.fn();
    const outcome = await cleanupClosedSubagentHistory({
      provider: "codex",
      nativeSessionId: "../bad",
      devAnywhereSessionId: "child-session-1234567",
      cwd: "/repo",
      env: process.env,
      metadataPath,
      delaysMs: [0],
      isActive: () => false,
      archiveCodex,
      trashHistory,
    });
    expect(outcome).toBe("skipped");
    expect(archiveCodex).not.toHaveBeenCalled();
    expect(trashHistory).not.toHaveBeenCalled();
  });

  it("notifies onChildClosed only for idle explicit close on the owning session", async () => {
    const onChildClosed = vi.fn();
    const journal = new SubagentJournal(join(dir, "subagents.json"));
    const deps: TargetDeps = {
      proxyId: "proxy-1",
      sessions: {
        getSession: (id: string) => ({
          id,
          cwd: "/repo",
          mode: "json",
          provider: "codex",
          pid: 4242,
          instanceId: id === "child-stale-1234567890" ? "other-instance" : `rel-${id}`,
          parentSessionId: "parent-session-123456",
          parentProxyId: "proxy-1",
          historySessionId: `native-${id}`,
        }),
      } as TargetDeps["sessions"],
      creator: {
        createFreshJsonAgent: vi.fn(),
        cancelFreshJsonAgent: vi.fn(),
      },
      canSend: () => true,
      terminate: () => true,
      pendingSince: () => undefined,
      publishRoutes: () => 1,
      broadcast: () => {},
      getProviderEnv: () => process.env,
      onChildClosed,
    };
    const target = new SubagentTarget(deps, journal, () => {});
    const makeEntry = (
      relationId: string,
      sessionId: string,
      state: "idle" | "working" = "idle",
    ) => ({
      parentProxyId: "proxy-1",
      targetProxyId: "proxy-1",
      targetName: "proxy-1",
      parent: { name: "parent", mode: "json" as const, revision: 0 },
      provider: "codex" as const,
      effectivePermission: "bypassPermissions" as const,
      fingerprint: "a".repeat(64),
      child: {
        relation: {
          relationId,
          requestId: `req-${relationId}`,
          parentSessionId: "parent-session-123456",
          parentInstanceId: "parent-instance-12345",
          sessionId,
        },
        revision: 0,
        status: "ready" as const,
        state,
        name: "child",
      },
    });

    target.closed(makeEntry("rel-child-normal-123456", "child-normal-123456"), "closed");
    target.closed(makeEntry("rel-child-working-12345", "child-working-12345", "working"), "closed");
    target.closed(makeEntry("rel-child-user-12345678", "child-user-12345678"), "user_terminated");
    target.closed(makeEntry("rel-child-fail-12345678", "child-fail-12345678"), "start_failed");
    target.closed(makeEntry("rel-child-exit-12345678", "child-exit-12345678"), "exited");
    target.closed(makeEntry("rel-child-parent-123456", "child-parent-123456"), "parent_terminated");
    target.closed(makeEntry("rel-child-stale-1234567", "child-stale-1234567890"), "closed");
    await Promise.resolve();

    expect(onChildClosed).toHaveBeenCalledTimes(1);
    expect(onChildClosed).toHaveBeenCalledWith({
      provider: "codex",
      nativeSessionId: "native-child-normal-123456",
      devAnywhereSessionId: "child-normal-123456",
      cwd: "/repo",
      workerPid: 4242,
      reason: "closed",
    });
  });

  it("waits for workerPid exit and retries busy Codex archive errors", async () => {
    let checks = 0;
    const archiveCodex = vi
      .fn()
      .mockRejectedValueOnce(new Error("session file locked"))
      .mockResolvedValueOnce(undefined);

    const outcome = await cleanupClosedSubagentHistory({
      provider: "codex",
      nativeSessionId: "01951234-5678-7abc-8def-1234567890ab",
      devAnywhereSessionId: "child-session-1234567",
      cwd: "/repo",
      env: process.env,
      metadataPath,
      workerPid: 99999,
      delaysMs: [0, 0, 0],
      isActive: () => false,
      isProcessAlive: () => ++checks < 2,
      hasCodexWriter: () => false,
      archiveCodex,
    });

    expect(outcome).toBe("archived");
    expect(archiveCodex).toHaveBeenCalledTimes(2);
  });

  it("skips cleanup when workerPid never exits before retries exhaust", async () => {
    const trashHistory = vi.fn();
    const outcome = await cleanupClosedSubagentHistory({
      provider: "cursor",
      nativeSessionId: "cursor_child_1",
      devAnywhereSessionId: "child-session-1234567",
      cwd: "/repo",
      env: process.env,
      metadataPath,
      workerPid: 99999,
      delaysMs: [0, 0],
      isActive: () => false,
      isProcessAlive: () => true,
      trashHistory,
    });

    expect(outcome).toBe("failed");
    expect(trashHistory).not.toHaveBeenCalled();
  });
});
