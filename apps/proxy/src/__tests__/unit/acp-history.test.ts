import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { spawnCommand } from "#src/common/command-launch.js";
import { serviceLogger } from "#src/common/logger.js";
import { AcpSession } from "#src/providers/acp-session.js";
import {
  closeAcpHistoryClients,
  readAntigravityMessages,
  scanAcpHistory,
} from "#src/serve/history/acp.js";
import { createChildProcessFake } from "./test-fakes.js";

vi.mock("#src/common/command-launch.js", () => ({ spawnCommand: vi.fn() }));
vi.mock("#src/common/logger.js", () => ({
  serviceLogger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

const env = { AGY_BIN: "agy", GROK_BIN: "grok" };
const first = { sessionId: "first", cwd: "/project", title: "First" };
const second = { sessionId: "second", cwd: "/other", title: "Second" };

// Drive the real ACP transport over fake stdio, including the initialize handshake.
function agent() {
  const child = createChildProcessFake();
  vi.mocked(spawnCommand).mockReturnValueOnce(child);
  const requests: { id: number; method: string; params: Record<string, unknown> }[] = [];
  const send = (message: unknown) => child.mockStdout.write(JSON.stringify(message) + "\n");
  const respond = (result: unknown) => send({ id: requests.at(-1)!.id, result });
  const fail = (code: number, message: string) =>
    send({ id: requests.at(-1)!.id, error: { code, message } });
  child.mockStdin.on("data", (line) => {
    const request = JSON.parse(line.toString());
    requests.push(request);
    if (request.method === "initialize") {
      respond({ agentCapabilities: { sessionCapabilities: { list: {} }, loadSession: true } });
    }
  });
  const chunk = (sessionId: string, text: string) =>
    send({
      method: "session/update",
      params: {
        sessionId,
        update: { sessionUpdate: "user_message_chunk", content: { type: "text", text } },
      },
    });
  return { child, requests, respond, chunk, fail };
}

async function warm(provider: "antigravity" | "grok" = "antigravity") {
  const server = agent();
  const scan = scanAcpHistory(provider, env);
  await vi.advanceTimersByTimeAsync(0);
  server.respond({ sessions: [first] });
  await expect(scan).resolves.toMatchObject([{ id: "first", provider }]);
  return server;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(AcpSession.prototype, "stop").mockResolvedValue();
});

afterEach(async () => {
  await closeAcpHistoryClients();
  vi.mocked(spawnCommand).mockReset();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("limits the cold wait and reuses the process after background warmup", async () => {
  const agy = agent();
  const scan = scanAcpHistory("antigravity", env);
  const settled = vi.fn();
  void scan.then(settled);
  await vi.advanceTimersByTimeAsync(7_499);
  expect(settled).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await expect(scan).resolves.toEqual([]);
  expect(serviceLogger.info).toHaveBeenCalledWith(
    expect.objectContaining({ provider: "antigravity", cachedCount: 0 }),
    expect.stringMatching(/background/i),
  );
  expect(AcpSession.prototype.stop).not.toHaveBeenCalled();

  const retry = scanAcpHistory("antigravity", { ...env });
  await vi.advanceTimersByTimeAsync(5_150);
  expect(agy.requests.map((r) => r.method)).toEqual(["initialize", "session/list"]);
  agy.respond({ sessions: [first] });
  await expect(retry).resolves.toMatchObject([{ id: "first" }]);

  const warm = scanAcpHistory("antigravity", env);
  await vi.advanceTimersByTimeAsync(23);
  expect(agy.requests.map((r) => r.method)).toEqual(["initialize", "session/list", "session/list"]);
  agy.respond({ sessions: [second] });
  await expect(warm).resolves.toMatchObject([{ id: "second" }]);
  expect(spawnCommand).toHaveBeenCalledOnce();
  expect(AcpSession.prototype.stop).not.toHaveBeenCalled();
});

it("serves the latest successful snapshot while a refresh is slow", async () => {
  const grok = await warm("grok");
  const slow = scanAcpHistory("grok", env);
  await vi.advanceTimersByTimeAsync(7_500);
  await expect(slow).resolves.toMatchObject([{ id: "first", provider: "grok" }]);
  grok.respond({ sessions: [second] });
  await vi.advanceTimersByTimeAsync(0);
  const again = scanAcpHistory("grok", env);
  await vi.advanceTimersByTimeAsync(7_500);
  await expect(again).resolves.toMatchObject([{ id: "second", provider: "grok" }]);
  grok.respond({ sessions: [] });
  await vi.advanceTimersByTimeAsync(0);
  expect(spawnCommand).toHaveBeenCalledOnce();
});

it("isolates providers and launch environments but coalesces equivalent scans", async () => {
  const agy = agent();
  const grok = agent();
  const other = agent();
  const scans = [
    scanAcpHistory("antigravity", env),
    scanAcpHistory("grok", env),
    scanAcpHistory("antigravity", { ...env, HOME: "/another" }),
    scanAcpHistory("antigravity", { GROK_BIN: "grok", AGY_BIN: "agy" }),
  ];
  await vi.advanceTimersByTimeAsync(0);
  expect(spawnCommand).toHaveBeenCalledTimes(3);
  agy.respond({ sessions: [first] });
  grok.respond({ sessions: [second] });
  await vi.advanceTimersByTimeAsync(7_500);
  await expect(Promise.all(scans)).resolves.toMatchObject([
    [{ id: "first", provider: "antigravity" }],
    [{ id: "second", provider: "grok" }],
    [],
    [{ id: "first", provider: "antigravity" }],
  ]);
  other.respond({ sessions: [] });
  await vi.advanceTimersByTimeAsync(0);
  await closeAcpHistoryClients();
  expect(AcpSession.prototype.stop).toHaveBeenCalledTimes(3);
  expect(vi.getTimerCount()).toBe(0);
});

it("serializes loads with the requested cwd and only the matching session updates", async () => {
  const agy = await warm();
  const one = readAntigravityMessages("first", first.cwd, env);
  const two = readAntigravityMessages("second", second.cwd, env);
  await vi.advanceTimersByTimeAsync(12_650);
  expect(agy.requests.map((r) => r.method)).toEqual(["initialize", "session/list", "session/load"]);
  expect(agy.requests.at(-1)?.params).toMatchObject({ sessionId: "first", cwd: first.cwd });
  agy.chunk("second", "too early");
  agy.chunk("first", "one");
  agy.respond({});
  await expect(one).resolves.toEqual([{ role: "user", text: "one" }]);
  await vi.advanceTimersByTimeAsync(0);
  expect(agy.requests.at(-1)?.params).toMatchObject({ sessionId: "second", cwd: second.cwd });
  agy.chunk("first", "too late");
  agy.chunk("second", "two");
  agy.respond({});
  await expect(two).resolves.toEqual([{ role: "user", text: "two" }]);
  expect(spawnCommand).toHaveBeenCalledOnce();
});

it("discards a partial replay when another read of the same session is queued", async () => {
  const failed = agent();
  const fresh = agent();
  const initial = readAntigravityMessages("first", first.cwd, env);
  const retry = readAntigravityMessages("first", first.cwd, env);
  await vi.advanceTimersByTimeAsync(0);
  expect(fresh.requests).toHaveLength(0);
  failed.chunk("first", "partial");
  failed.fail(-32603, "read failed");
  await expect(initial).rejects.toThrow("read failed");
  await vi.advanceTimersByTimeAsync(0);
  expect(fresh.requests.at(-1)?.method).toBe("session/load");
  failed.chunk("first", "late");
  fresh.chunk("first", "complete");
  fresh.respond({});
  await expect(retry).resolves.toEqual([{ role: "user", text: "complete" }]);
});

it("rebuilds an exited process and stops its replacement after five idle minutes", async () => {
  const old = await warm();
  const fresh = agent();
  old.child.emit("exit", 1);

  const retry = scanAcpHistory("antigravity", env);
  await vi.advanceTimersByTimeAsync(0);
  fresh.respond({ sessions: [second] });
  await expect(retry).resolves.toMatchObject([{ id: "second" }]);
  await vi.advanceTimersByTimeAsync(299_999);
  const next = scanAcpHistory("antigravity", env);
  await vi.advanceTimersByTimeAsync(500);
  fresh.respond({ sessions: [] });
  await next;
  await vi.advanceTimersByTimeAsync(299_999);
  expect(AcpSession.prototype.stop).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(AcpSession.prototype.stop).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it("keeps the last snapshot across idle eviction only for the matching environment", async () => {
  await warm();
  await vi.advanceTimersByTimeAsync(300_000);
  expect(AcpSession.prototype.stop).toHaveBeenCalledOnce();

  const other = agent();
  const returning = agent();
  const different = scanAcpHistory("antigravity", { ...env, AGY_BIN: "other-agy" });
  const matching = scanAcpHistory("antigravity", env);
  await vi.advanceTimersByTimeAsync(7_500);
  await expect(different).resolves.toEqual([]);
  await expect(matching).resolves.toMatchObject([{ id: "first" }]);
  other.respond({ sessions: [] });
  returning.respond({ sessions: [] });
  await vi.advanceTimersByTimeAsync(0);
});

it("discards an old snapshot when the provider requires authentication", async () => {
  const agy = await warm();
  const denied = scanAcpHistory("antigravity", env);
  await vi.advanceTimersByTimeAsync(0);
  agy.fail(-32000, "login required");
  await expect(denied).resolves.toEqual([]);
  const fresh = agent();
  const retry = scanAcpHistory("antigravity", env);
  await vi.advanceTimersByTimeAsync(7_500);
  await expect(retry).resolves.toEqual([]);
  fresh.respond({ sessions: [] });
  await vi.advanceTimersByTimeAsync(0);
});

it("retires a stalled process at the RPC deadline and ignores its late replies", async () => {
  const stalled = agent();
  const replacement = agent();
  const scan = scanAcpHistory("antigravity", env);
  await vi.advanceTimersByTimeAsync(24_999);
  await expect(scan).resolves.toEqual([]);
  expect(AcpSession.prototype.stop).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(AcpSession.prototype.stop).toHaveBeenCalledOnce();

  const history = readAntigravityMessages("first", first.cwd, env);
  await vi.advanceTimersByTimeAsync(0);
  stalled.chunk("first", "stale");
  stalled.child.emit("exit", 1);
  replacement.chunk("first", "current");
  replacement.respond({});
  await expect(history).resolves.toEqual([{ role: "user", text: "current" }]);
});

it("does not start queued work after shutdown or restart a stopped background scan", async () => {
  const agy = agent();
  const scan = scanAcpHistory("antigravity", env);
  await vi.advanceTimersByTimeAsync(7_500);
  await expect(scan).resolves.toEqual([]);
  const queued = readAntigravityMessages("first", first.cwd, env);
  const rejected = expect(queued).rejects.toThrow(/closed/i);
  const closing = closeAcpHistoryClients();
  agy.child.emit("exit", 0);
  await closing;
  await rejected;
  await closeAcpHistoryClients();
  expect(spawnCommand).toHaveBeenCalledOnce();
  expect(AcpSession.prototype.stop).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it("awaits an idle stop already in progress when the service shuts down", async () => {
  await warm();
  vi.mocked(AcpSession.prototype.stop).mockImplementationOnce(
    () => new Promise((resolve) => setTimeout(resolve, 200)),
  );
  await vi.advanceTimersByTimeAsync(300_000);
  const closed = vi.fn();
  const closing = closeAcpHistoryClients().then(closed);
  await vi.advanceTimersByTimeAsync(199);
  expect(closed).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await closing;
  expect(AcpSession.prototype.stop).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it("does not block foreground message loading behind a slow background catalog refresh", async () => {
  const agy = agent();
  const scan = scanAcpHistory("antigravity", env);
  await vi.advanceTimersByTimeAsync(7_500);
  await expect(scan).resolves.toEqual([]);
  const listReq = agy.requests.find((r) => r.method === "session/list")!;
  expect(listReq).toBeDefined();

  const history = readAntigravityMessages("first", first.cwd, env);
  await vi.advanceTimersByTimeAsync(0);
  const loadReq = agy.requests.find((r) => r.method === "session/load")!;
  expect(loadReq).toBeDefined();
  agy.chunk("first", "hello while list is still running");
  agy.child.mockStdout.write(JSON.stringify({ id: loadReq.id, result: {} }) + "\n");
  await expect(history).resolves.toEqual([
    { role: "user", text: "hello while list is still running" },
  ]);

  agy.child.mockStdout.write(
    JSON.stringify({ id: listReq.id, result: { sessions: [first] } }) + "\n",
  );
  await vi.advanceTimersByTimeAsync(0);
  const cachedCheck = scanAcpHistory("antigravity", env);
  await vi.advanceTimersByTimeAsync(0);
  agy.respond({ sessions: [first] });
  await expect(cachedCheck).resolves.toMatchObject([{ id: "first" }]);
});
