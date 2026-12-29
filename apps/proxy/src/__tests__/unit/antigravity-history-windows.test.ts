import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ControlErrorCode } from "@dev-anywhere/shared";
import { AcpSession } from "#src/providers/acp-session.js";
import { closeAcpHistoryClients, scanAcpHistory } from "#src/serve/history/acp.js";
import { buildHistoryCatalog } from "#src/serve/history/catalog.js";
import { RelaySessionCreateHandler } from "#src/serve/relay-session-create-handler.js";
import { createSessionManagerFake, createWorkerRegistryFake } from "./test-fakes.js";

// Simulate a proxy running on C: even when the test host uses POSIX paths.
vi.mock("node:path", async (importOriginal) => {
  const path = await importOriginal<typeof import("node:path")>();
  return {
    ...path,
    sep: path.win32.sep,
    isAbsolute: path.win32.isAbsolute,
    resolve: (...parts: string[]) => path.win32.resolve("C:\\proxy", ...parts),
  };
});

const { statSync } = vi.hoisted(() => ({ statSync: vi.fn() }));
vi.mock("node:fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs")>()),
  statSync,
}));

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
beforeEach(() => {
  Object.defineProperty(process, "platform", { value: "win32" });
});

afterEach(async () => {
  await closeAcpHistoryClients();
  Object.defineProperty(process, "platform", platform);
  statSync.mockReset();
  vi.restoreAllMocks();
});

it.each([
  ["/C:/Users/example", "C:\\Users\\example"],
  ["\\d:\\项目\\a b", "d:\\项目\\a b"],
  ["/D:/projects/100%20ready", "D:\\projects\\100%20ready"],
  ["/E:/", "E:\\"],
  ["C:\\D:\\projects\\demo", "D:\\projects\\demo"],
  ["C:/projects/demo", "C:\\projects\\demo"],
  ["\\\\server\\share\\demo", "\\\\server\\share\\demo"],
  ["\\\\?\\C:\\projects\\demo", "\\\\?\\C:\\projects\\demo"],
])(
  "restores the Windows Antigravity history cwd %s without duplicating the drive",
  async (cwd, expected) => {
    vi.spyOn(AcpSession.prototype, "listSessions").mockResolvedValue([
      { sessionId: "restore-me", cwd },
    ]);
    const entries = buildHistoryCatalog(await scanAcpHistory("antigravity", {}));
    expect(entries[0]?.projectDir).toBe(expected);
  },
);

it("preserves a POSIX directory that looks like a Windows drive", async () => {
  Object.defineProperty(process, "platform", { value: "linux" });
  vi.spyOn(AcpSession.prototype, "listSessions").mockResolvedValue([
    { sessionId: "posix", cwd: "/C:/projects/demo" },
  ]);
  expect((await scanAcpHistory("antigravity", {}))[0]?.projectDir).toBe("/C:/projects/demo");
});

it("keeps invalid paths out of the history catalog before resolving dot segments", async () => {
  vi.spyOn(AcpSession.prototype, "listSessions").mockResolvedValue([
    { sessionId: "nul", cwd: "/C:/invalid\0/../work" },
    { sessionId: "relative", cwd: "C:work" },
  ]);
  expect(buildHistoryCatalog(await scanAcpHistory("antigravity", {}))).toEqual([]);
});

function createHandler() {
  const relaySend = vi.fn();
  const spawn = vi.fn(() => 123);
  const start = vi.fn(() => ({ pid: 123 }));
  const sessionManager = createSessionManagerFake();
  sessionManager.createSession = vi.fn((kind, mode, provider, cwd) => ({
    id: "restored",
    kind,
    mode,
    provider,
    cwd,
    updatedAt: 1,
  })) as never;
  const handler = new RelaySessionCreateHandler({
    relaySend,
    sessionManager,
    workerRegistry: createWorkerRegistryFake({ spawn, connect: async () => ({}) }),
    terminalWorkerSpawner: { start } as never,
    controlHandlers: { pushFileTree: vi.fn() } as never,
    permissionBroker: {} as never,
    agentStatusRegistry: {} as never,
    getProviderEnv: () => ({}),
    createHookContext: vi.fn(),
    cleanupHookContext: vi.fn(),
    broadcastSessionSync: vi.fn(),
    broadcastSessionList: vi.fn(),
  });
  return { handler, spawn, start, relaySend };
}

const request = {
  type: "session_create",
  requestId: "test",
  kind: "agent",
  provider: "antigravity",
  cwd: "C:\\C:\\Users\\example",
  permissionMode: "bypassPermissions",
} as const;

it.each(["json", "pty"] as const)(
  "repairs stale %s history before validation and startup",
  async (mode) => {
    const { handler, spawn, start, relaySend } = createHandler();
    const cwd = "C:\\Users\\example";
    statSync.mockImplementation((path) => {
      if (path !== cwd) throw Object.assign(new Error("missing"), { code: "ENOENT" });
      return { isDirectory: () => true };
    });
    const resumeSessionId = "existing";
    await handler.onSessionCreate({ ...request, mode, cols: 80, rows: 24, resumeSessionId });
    expect(JSON.parse(relaySend.mock.calls[0][0])).toMatchObject({ success: true, cwd, mode });
    if (mode === "json") {
      expect(spawn).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ cwd, resumeSessionId }),
      );
    } else {
      expect(start).toHaveBeenCalledWith(
        expect.objectContaining({ cwd, args: ["--conversation", resumeSessionId] }),
      );
    }
  },
);

it("leaves manual paths alone and still rejects inaccessible directories on resume", async () => {
  const { handler, spawn, relaySend } = createHandler();
  statSync.mockImplementation(() => {
    throw Object.assign(new Error("denied"), { code: "EACCES" });
  });
  await handler.onSessionCreate({ ...request, mode: "json" });
  await handler.onSessionCreate({ ...request, mode: "json", resumeSessionId: "existing" });
  expect(statSync.mock.calls).toEqual([[request.cwd], ["C:\\Users\\example"]]);
  expect(spawn).not.toHaveBeenCalled();
  expect(JSON.parse(relaySend.mock.calls[1][0])).toMatchObject({
    success: false,
    errorCode: ControlErrorCode.PATH_ACCESS_DENIED,
  });
});
