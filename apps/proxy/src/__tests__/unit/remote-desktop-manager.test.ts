import { EventEmitter } from "node:events";
import type { DataChannel } from "node-datachannel";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  RelayControlSchema,
  type RemoteDesktopAction,
  type RemoteDesktopResult,
  type RemoteDesktopInput,
  type RelayControlMessage,
} from "@dev-anywhere/shared";
import { RemoteDesktopManager } from "#src/serve/remote-desktop/manager.js";
import {
  DesktopError,
  type DesktopCapture,
  type DesktopCallbacks,
  type RemoteDesktopAdapter,
} from "#src/serve/remote-desktop/adapter.js";

const identity = (clientId = "a") => ({ scope: { bindingId: clientId, proxyId: "mac" }, clientId });
function channel(open = true) {
  const events = new EventEmitter();
  const data = {
    isOpen: () => open,
    close: vi.fn(),
    bufferedAmount: vi.fn(() => 0),
    maxMessageSize: () => 65536,
    sendMessageBinary: vi.fn((_bytes: Buffer) => true),
    sendMessage: vi.fn((_text: string) => true),
    onMessage: (f: () => void) => events.on("message", f),
    onClosed: (f: () => void) => events.on("closed", f),
    onError: (f: () => void) => events.on("error", f),
    onOpen: (f: () => void) => events.on("open", f),
    setBufferedAmountLowThreshold: vi.fn(),
    onBufferedAmountLow: (f: () => void) => events.on("low", f),
  };
  return { data, events, wire: data as unknown as DataChannel };
}
const auth = { kind: "auth", quality: "auto", username: "user", password: "sample" } as const;
const grants: RemoteDesktopManager[] = [];
function fixture(options: Partial<RemoteDesktopAdapter> = {}) {
  let hooks: DesktopCallbacks;
  const capture = {
    capture: vi.fn(),
    pause: vi.fn(),
    resync: vi.fn(),
    close: vi.fn(),
    input: vi.fn(async (_input: RemoteDesktopInput) => true),
  };
  const adapter: RemoteDesktopAdapter = {
    resumable: true,
    verifyViewer: vi.fn(async () => true),
    open: vi.fn(async (_credentials, callbacks) => {
      hooks = callbacks;
      return capture;
    }),
    probe: async () => ({ kind: "probe", username: "user", state: "ready" }),
    dispose: vi.fn(),
    ...options,
  };
  const sent: RelayControlMessage[] = [];
  const manager = new RemoteDesktopManager(
    {
      sendRawNow: (raw) => {
        sent.push(RelayControlSchema.parse(JSON.parse(raw)));
        return true;
      },
      getProxyId: () => "mac",
    },
    "wss://invalid.example",
    adapter,
  );
  grants.push(manager);
  manager.register("one");
  let n = 0;
  function command(action: RemoteDesktopAction, id = "a") {
    const requestId = String(++n);
    manager.handle({
      type: "remote_desktop_command",
      ...identity(id),
      requestId,
      action: { ...action },
    });
    return () => sent.find((m) => m.type === "remote_desktop_result" && m.requestId === requestId);
  }
  async function send(action: RemoteDesktopAction, id = "a"): Promise<RemoteDesktopResult> {
    const get = command(action, id);
    await vi.advanceTimersByTimeAsync(0);
    const result = get();
    if (result?.type !== "remote_desktop_result")
      throw new Error("missing " + action.kind + " response");
    return result.result;
  }
  async function login(id = "a") {
    const result = await send(auth, id);
    if (result.kind !== "authorized") throw new Error("not authorized");
    return result;
  }
  function attach(leaseId: string, id = "a", input = false, open = true) {
    const c = channel(open),
      lifetime = new AbortController();
    const done = vi.fn();
    manager.attach(
      { ...identity(id), valid: () => true, peerId: "peer" },
      leaseId,
      input,
      c.wire,
      lifetime.signal,
      done,
    );
    return { ...c, lifetime, done };
  }
  return { manager, adapter, capture, sent, send, command, login, attach, hooks: () => hooks };
}
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  for (const m of grants.splice(0)) m.dispose();
  vi.useRealTimers();
});

describe("desktop authority and capture lifetime", () => {
  it("single-flights auth, bounds failures across clients and never automatically retries", async () => {
    const open = vi.fn(async () => {
      throw new DesktopError("auth_failed");
    });
    const f = fixture({ open });
    f.command(auth);
    expect(await f.send(auth, "b")).toMatchObject({ code: "busy" });
    expect(await f.send(auth, "b")).toMatchObject({ code: "rate_limited" });
    await vi.advanceTimersByTimeAsync(600);
    expect(await f.send(auth)).toMatchObject({ code: "rate_limited" });
    expect(await f.send(auth, "b")).toMatchObject({ code: "auth_failed" });
    await vi.advanceTimersByTimeAsync(100000);
    expect(open).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(f.sent)).not.toContain("sample");
  });
  it("requires the original binding and disallows a second viewer without non-disruptive verification", async () => {
    const f = fixture({ resumable: false, verifyViewer: undefined });
    const { leaseId } = await f.login();
    expect(await f.send(auth, "b")).toMatchObject({ code: "busy" });
    expect(await f.send({ kind: "claim", leaseId }, "b")).toMatchObject({ code: "expired" });
    expect(f.attach(leaseId, "b").data.close).toHaveBeenCalledOnce();
    expect(f.capture.close).not.toHaveBeenCalled();
    expect(await f.send({ kind: "pause", leaseId })).toMatchObject({ code: "expired" });
    expect(f.capture.close).toHaveBeenCalledOnce();
    expect(await f.send({ kind: "resume", leaseId })).toMatchObject({ code: "expired" });
  });
  it("expires a half-open login instead of renewing it indefinitely from control pings", async () => {
    const f = fixture();
    const { leaseId } = await f.login();
    for (let i = 0; i < 4; i++) {
      await vi.advanceTimersByTimeAsync(10000);
      expect(await f.send({ kind: "ping", leaseId })).toMatchObject({ kind: "ok" });
    }
    await vi.advanceTimersByTimeAsync(5000);
    expect(f.capture.close).toHaveBeenCalledOnce();
    expect(await f.send({ kind: "ping", leaseId })).toMatchObject({ code: "expired" });
  });
  it("releases pressed keys when the last visible leg drops even with a view-only observer", async () => {
    const f = fixture(),
      a = await f.login(),
      b = await f.login("b");
    const path = f.attach(a.leaseId);
    f.attach(b.leaseId, "b");
    await f.send({
      kind: "input",
      leaseId: a.leaseId,
      inputSeq: 1,
      grantEpoch: a.grantEpoch,
      input: { kind: "key", keysym: 0xffe7, down: true },
    });
    path.lifetime.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.capture.input.mock.calls.map(([e]) => e.kind)).toEqual(["key", "release"]);
    expect(f.capture.pause).not.toHaveBeenCalled();
  });
  it("retires authentication that finishes under an old main socket", async () => {
    let resolve!: (capture: DesktopCapture) => void;
    const f = fixture({
      open: () =>
        new Promise((ok) => {
          resolve = ok;
        }),
    });
    f.command(auth);
    f.manager.register("two");
    resolve(f.capture);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.capture.close).toHaveBeenCalledOnce();
    expect(f.sent).toEqual([]);
  });
  it("holds per viewer, stops only the last capture, ignores keepalive while paused and expires absolutely", async () => {
    const f = fixture(),
      a = await f.login(),
      b = await f.login("b");
    f.attach(a.leaseId);
    f.attach(b.leaseId, "b");
    await vi.advanceTimersByTimeAsync(0);
    expect(f.capture.capture).toHaveBeenCalledWith(true);
    const delayed = f.attach(a.leaseId, "a", false, false);
    await f.send({ kind: "pause", leaseId: a.leaseId });
    delayed.events.emit("open");
    expect(delayed.done).toHaveBeenCalledOnce();
    expect(f.capture.pause).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    await f.send({ kind: "pause", leaseId: b.leaseId }, "b");
    expect(f.capture.pause).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(await f.send({ kind: "ping", leaseId: a.leaseId })).toMatchObject({ code: "expired" });
    await f.send({ kind: "pause", leaseId: a.leaseId });
    await vi.advanceTimersByTimeAsync(5 * 60_000 - 1000);
    expect(await f.send({ kind: "resume", leaseId: a.leaseId })).toMatchObject({ code: "expired" });
    expect(await f.send({ kind: "resume", leaseId: b.leaseId }, "b")).toMatchObject({
      controller: true,
    });
    await vi.advanceTimersByTimeAsync(45000);
    expect(f.capture.close).toHaveBeenCalledOnce();
  });
  it("requires per-viewer verification, cancels queued inputs and waits for all-up before handing over", async () => {
    const f = fixture(),
      a = await f.login(),
      b = await f.login("b");
    expect(f.adapter.verifyViewer).toHaveBeenCalledOnce();
    expect(b.controller).toBe(false);
    f.attach(a.leaseId);
    f.attach(b.leaseId, "b");
    const key = { kind: "key", keysym: 97, down: true } as const;
    const sendKey = (v: typeof a, inputSeq: number) =>
      ({
        kind: "input",
        input: key,
        inputSeq,
        grantEpoch: v.grantEpoch,
        leaseId: v.leaseId,
      }) as const;
    expect(await f.send(sendKey(b, 1), "b")).toMatchObject({ code: "forbidden" });
    let released!: (ok: boolean) => void;
    f.capture.input.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          released = resolve;
        }),
    );
    const current = f.command(sendKey(a, 1));
    const queued = f.command(sendKey(a, 2));
    await Promise.resolve();
    const takeover = f.command({ kind: "claim", leaseId: b.leaseId }, "b");
    await vi.advanceTimersByTimeAsync(0);
    expect(takeover()).toBeUndefined();
    expect(await f.send(sendKey(a, 3))).toMatchObject({ code: "forbidden" });
    released(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(current()).toMatchObject({ result: { kind: "ok" } });
    expect(queued()).toMatchObject({ result: { code: "forbidden" } });
    expect(f.capture.input.mock.calls.map(([input]) => input.kind)).toEqual(["key", "release"]);
    expect(takeover()).toMatchObject({ result: { controller: true } });
    expect(await f.send(sendKey(b, 2), "b")).toMatchObject({ code: "forbidden" });
    const again = await f.send({ kind: "claim", leaseId: a.leaseId });
    expect(again).toMatchObject({ controller: true });
    expect(await f.send(sendKey(a, 4))).toMatchObject({ code: "forbidden" });
  });
  it("deduplicates across direct input and Relay, rejects unnegotiated Unicode and revokes immediately on lock", async () => {
    const f = fixture(),
      { leaseId, grantEpoch } = await f.login();
    const media = f.attach(leaseId);
    const input = f.attach(leaseId, "a", true);
    const event = {
      inputSeq: 1,
      grantEpoch,
      input: { kind: "shortcut", keys: [0xffe7, 119] },
    } as const;
    input.events.emit("message", JSON.stringify(event));
    expect(
      await f.send({
        kind: "input",
        leaseId,
        ...event,
        input: { kind: "shortcut", keys: [0xffe7, 119] },
      }),
    ).toEqual({ kind: "ok" });
    expect(input.data.sendMessage).toHaveBeenCalledOnce();
    expect(f.capture.input).toHaveBeenCalledOnce();
    expect(
      await f.send({
        kind: "input",
        leaseId,
        grantEpoch,
        inputSeq: 2,
        input: { kind: "text", clipboard: true, text: "中文" },
      }),
    ).toMatchObject({ code: "text_unsupported" });
    f.hooks().event({ kind: "closed", code: "locked" });
    expect(media.done).toHaveBeenCalledOnce();
    expect(input.done).toHaveBeenCalledOnce();
    expect(await f.send({ kind: "ping", leaseId })).toMatchObject({ code: "expired" });
    expect(f.sent).toContainEqual(
      expect.objectContaining({ event: { kind: "closed", code: "locked" } }),
    );
  });
  it("limits unsent media, drops a broken GOP and asks for one fresh IDR on credit recovery", async () => {
    const f = fixture(),
      { leaseId } = await f.login();
    const { events, data } = f.attach(leaseId);
    await vi.advanceTimersByTimeAsync(0);
    const config = {
      configuration: true,
      keyframe: false,
      durationMs: 0,
      annexB: Buffer.from([0, 0, 1, 103, 66]),
    };
    const key = {
      configuration: false,
      keyframe: true,
      durationMs: 16,
      annexB: Buffer.concat([Buffer.from([0, 0, 1, 101]), Buffer.alloc(300_000)]),
    };
    const p = { ...key, keyframe: false, annexB: Buffer.from([0, 0, 1, 65, 1]) };
    f.hooks().packet(config);
    f.hooks().packet(key);
    const sent = () =>
      data.sendMessageBinary.mock.calls.reduce((n, [bytes]) => n + bytes.length, 0);
    expect(sent()).toBe(256 * 1024);
    for (let i = 0; i < 50; i++) f.hooks().packet(p);
    events.emit("message", "rx:262144");
    expect(sent()).toBeGreaterThan(300000);
    const after = sent();
    f.hooks().packet(p);
    expect(sent()).toBe(after);
    await vi.advanceTimersByTimeAsync(500);
    expect(f.capture.resync).toHaveBeenCalledOnce();
    events.emit("message", "ping");
    expect(data.sendMessage).toHaveBeenCalledWith("pong");
    f.manager.dispose();
    expect(data.close).toHaveBeenCalledOnce();
  });
});
