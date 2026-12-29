import { EventEmitter } from "node:events";
import type { DataChannel } from "node-datachannel";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  RelayControlSchema,
  type RemoteDesktopAction,
  type RemoteDesktopResult,
  type RemoteDesktopInput,
  type RemoteDesktopUnicodeInput,
  type RelayControlMessage,
} from "@dev-anywhere/shared";
import { RemoteDesktopManager } from "#src/serve/remote-desktop/manager.js";
import {
  DesktopError,
  type DesktopCapture,
  type DesktopLayout,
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
const auth = {
  kind: "auth",
  method: "system_password",
  quality: "auto",
  username: "user",
  password: "sample",
} as const;
const grants: RemoteDesktopManager[] = [];
function fixture(options: Partial<RemoteDesktopAdapter> = {}) {
  let hooks: DesktopCallbacks;
  const capture = {
    preciseScroll: false,
    capture: vi.fn(),
    layout: undefined as DesktopLayout | undefined,
    selectDisplay: vi.fn(async (_id: string) => true),
    tune: vi.fn(),
    clipboardSync: vi.fn(async (_id: number | null) => true),
    unicodeInput: "ready" as RemoteDesktopUnicodeInput,
    requestUnicodeAccess: vi.fn(async () => true),
    typeUnicode: vi.fn(async (_text: string, _valid: () => boolean) => true),
    pause: vi.fn(),
    resync: vi.fn(),
    close: vi.fn(),
    input: vi.fn(async (_input: RemoteDesktopInput) => true),
  };
  const adapter: RemoteDesktopAdapter = {
    platform: "darwin",
    resumable: true,
    verifyViewer: vi.fn(async () => true),
    open: vi.fn(async (_credentials, callbacks) => {
      hooks = callbacks;
      return capture;
    }),
    probe: async () => ({
      kind: "probe",
      platform: "darwin",
      authMethods: ["system_password"],
      username: "user",
      state: "ready",
    }),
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
      // Exercise the async media queue without wall-clock crypto operations
      // under fake timers. The paired integration suite uses real AEAD.
      desktopCipher: () => ({
        packet: async (_path, _display, _stream, p) => ({
          ...p,
          annexB: Buffer.concat([p.annexB, Buffer.alloc(16)]),
        }),
        sealInput: async (value) => JSON.stringify(value),
        openInput: async (frame) => JSON.parse(frame),
      }),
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
      desktopVersion: 6,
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
  it("passes only the selected authentication method and pins the native platform", async () => {
    const mac = fixture();
    const access = { ...auth, method: "access_password" as const, username: undefined };
    expect(await mac.send(access)).toMatchObject({ code: "unsupported" });
    expect(mac.adapter.open).not.toHaveBeenCalled();
    const win = fixture({ platform: "win32" });
    expect(await win.send(access)).toMatchObject({
      kind: "authorized",
      platform: "win32",
      desktopVersion: 6,
    });
    expect(win.adapter.open).toHaveBeenCalledOnce();
    expect(win.adapter.open).toHaveBeenCalledWith(
      { method: "access_password", username: "", password: "" },
      expect.anything(),
      expect.anything(),
    );
  });
  it("does not try a second credential method or erase system backoff on access login", async () => {
    const win = fixture({ platform: "win32" });
    vi.mocked(win.adapter.open).mockRejectedValueOnce(new DesktopError("auth_failed"));
    expect(await win.send(auth)).toMatchObject({ code: "auth_failed" });
    expect(win.adapter.open).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1600);
    const next = await win.send({ ...auth, method: "access_password" });
    if (next.kind !== "authorized") throw new Error("expected access login");
    await win.send({ kind: "disconnect", leaseId: next.leaseId });
    expect(await win.send(auth)).toMatchObject({ code: "rate_limited" });
    expect(win.adapter.open).toHaveBeenCalledTimes(2);
  });
  const keyframe = async (f: ReturnType<typeof fixture>) => {
    f.hooks().packet({
      configuration: true,
      keyframe: false,
      durationMs: 0,
      annexB: Buffer.from([0, 0, 1, 103, 66]),
    });
    f.hooks().packet({
      configuration: false,
      keyframe: true,
      durationMs: 16,
      annexB: Buffer.from([0, 0, 1, 101, 1]),
    });
    await vi.advanceTimersByTimeAsync(0);
  };

  async function liveDesktop(layout?: DesktopLayout, adapter?: Partial<RemoteDesktopAdapter>) {
    const f = fixture(adapter);
    f.capture.layout = layout;
    const grant = await f.login();
    expect(grant.desktopVersion).toBe(6);
    const { leaseId } = grant;
    const connection = f.attach(leaseId + ".1");
    await vi.advanceTimersByTimeAsync(0);
    await keyframe(f);
    const receipt = {
      kind: "display_ack",
      source: "p2p",
      displayGeneration: 1,
      sequence: 2,
      leaseId,
    } as const;
    expect(await f.send(receipt)).toEqual({ kind: "ok" });
    const continuity = {
      source: "p2p",
      displayGeneration: 1,
      locked: false,
      first: 2,
      sequence: 2,
    } as const;
    return { ...f, ...grant, connection, continuity };
  }
  it.each([undefined, 1, 2, 3, 4, 5, 7])(
    "rejects version %s before touching the adapter",
    async (desktopVersion) => {
      const f = fixture();
      f.manager.handle({
        type: "remote_desktop_command",
        requestId: "old",
        ...identity(),
        action: { ...auth },
        desktopVersion: desktopVersion as 6,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(f.sent.at(-1)).toMatchObject({ result: { kind: "error", code: "unsupported" } });
      expect(f.adapter.open).not.toHaveBeenCalled();
    },
  );
  const layout = {
    displays: [
      { id: "main", label: "显示器 1", width: 1920, height: 1080, primary: true },
      { id: "other", label: "显示器 2", width: 1920, height: 1080, primary: false },
    ],
    activeDisplayId: "main",
    sourceWidth: 1920,
    sourceHeight: 1080,
  };
  it("requires a new paint after a Windows surface change even with identical monitor metadata", async () => {
    const f = await liveDesktop(layout, { platform: "win32" });
    const { leaseId, grantEpoch } = f;
    const input = {
      kind: "input",
      leaseId,
      grantEpoch,
      displayGeneration: 1,
      inputSeq: 1,
      input: { kind: "pointer", x: 0.5, y: 0.5, buttons: 1 },
    } as const;
    expect(await f.send(input)).toEqual({ kind: "ok" });
    expect(
      await f.send({
        kind: "clipboard_sync",
        leaseId,
        grantEpoch,
        displayGeneration: 1,
        syncId: 1,
        enabled: true,
      }),
    ).toEqual({ kind: "ok" });
    f.hooks().event({ kind: "displays", layout: { ...layout } });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.connection.done).toHaveBeenCalledOnce();
    expect(f.capture.input).toHaveBeenLastCalledWith({ kind: "release" });
    expect(f.capture.clipboardSync).toHaveBeenLastCalledWith(null);
    expect(f.sent.at(-1)).toMatchObject({
      event: { kind: "displays", activeDisplayId: "main", displayGeneration: 2 },
    });
    expect(await f.send({ ...input, inputSeq: 2 })).toMatchObject({ code: "forbidden" });
    f.attach(leaseId + ".2");
    await vi.advanceTimersByTimeAsync(0);
    await keyframe(f);
    const next = { ...input, displayGeneration: 2, inputSeq: 3 };
    expect(await f.send(next)).toMatchObject({ code: "busy" });
    expect(
      await f.send({
        kind: "display_ack",
        leaseId,
        source: "p2p",
        displayGeneration: 2,
        sequence: 4,
      }),
    ).toEqual({ kind: "ok" });
    expect(await f.send({ ...next, inputSeq: 4 })).toEqual({ kind: "ok" });
  });
  it("switches same-sized monitors through a release, fresh routes, and a painted-generation barrier", async () => {
    const f = await liveDesktop(layout);
    const { leaseId, grantEpoch } = f;
    expect(f.display).toMatchObject({ displays: layout.displays, activeDisplayId: "main" });
    const action = {
      kind: "select_display",
      leaseId,
      grantEpoch,
      displayGeneration: 1,
      displayId: "other",
    } as const;
    const key = {
      kind: "input",
      leaseId,
      grantEpoch,
      displayGeneration: 1,
      inputSeq: 1,
      input: { kind: "pointer", x: 1, y: 0, buttons: 1 },
    } as const;
    expect(await f.send(key)).toEqual({ kind: "ok" });
    for (const patch of [{ displayId: "bogus" }, { grantEpoch: 99 }, { displayGeneration: 3 }]) {
      expect(await f.send({ ...action, ...patch })).toMatchObject({ code: "forbidden" });
    }
    expect(f.capture.selectDisplay).not.toHaveBeenCalled();
    f.capture.selectDisplay.mockImplementationOnce(async (activeDisplayId) => {
      expect(f.capture.input).toHaveBeenLastCalledWith({ kind: "release" });
      f.hooks().event({ kind: "displays", layout: { ...layout, activeDisplayId } });
      return true;
    });
    expect(await f.send(action)).toEqual({ kind: "ok" });
    expect(f.capture.selectDisplay).toHaveBeenCalledOnce();
    expect(f.connection.done).toHaveBeenCalledOnce();
    expect(f.sent).toContainEqual(
      expect.objectContaining({
        event: expect.objectContaining({ kind: "display", displayGeneration: 2, locked: false }),
      }),
    );
    expect(f.sent).toContainEqual(
      expect.objectContaining({
        event: {
          kind: "displays",
          displayGeneration: 2,
          displays: layout.displays,
          activeDisplayId: "other",
        },
      }),
    );
    expect(await f.send({ ...key, inputSeq: 2 })).toMatchObject({ code: "forbidden" });
    f.attach(leaseId + ".2");
    await vi.advanceTimersByTimeAsync(0);
    f.hooks().event({
      kind: "size",
      width: 1920,
      height: 1080,
      sourceWidth: 1920,
      sourceHeight: 1080,
    });
    expect(f.sent.at(-1)).toMatchObject({
      event: { kind: "size", displayGeneration: 2, activeDisplayId: "other" },
    });
    await keyframe(f);
    expect(await f.send({ ...key, displayGeneration: 2, inputSeq: 2 })).toMatchObject({
      code: "busy",
    });
    expect(
      await f.send({
        kind: "display_ack",
        leaseId,
        displayGeneration: 2,
        source: "p2p",
        sequence: 4,
      }),
    ).toEqual({ kind: "ok" });
    expect(await f.send({ ...key, displayGeneration: 2, inputSeq: 3 })).toEqual({ kind: "ok" });
    f.hooks().event({
      kind: "displays",
      layout: { activeDisplayId: "all", displays: [], sourceWidth: 1280, sourceHeight: 720 },
    });
    expect(f.sent.at(-1)).toMatchObject({
      event: { kind: "displays", displayGeneration: 3, activeDisplayId: "all", displays: [] },
    });
  });
  it("does not switch for a viewer, during a background hold or after a lock races the release barrier", async () => {
    const f = await liveDesktop(layout);
    const { leaseId, grantEpoch } = f;
    const action = {
      kind: "select_display",
      leaseId,
      grantEpoch,
      displayGeneration: 1,
      displayId: "all",
    } as const;
    const b = await f.login("b");
    expect(
      await f.send({ ...action, leaseId: b.leaseId, grantEpoch: b.grantEpoch }, "b"),
    ).toMatchObject({ code: "forbidden" });
    let complete!: () => void;
    f.capture.input.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          complete = () => resolve(true);
        }),
    );
    const pending = f.command(action);
    await vi.advanceTimersByTimeAsync(0);
    expect(await f.send(action)).toMatchObject({ code: "busy" });
    f.hooks().event({ kind: "lock", locked: true });
    complete();
    await vi.advanceTimersByTimeAsync(0);
    expect(pending()).toMatchObject({ result: { code: "expired" } });
    expect(await f.send({ ...action, displayGeneration: 2 })).toMatchObject({ code: "forbidden" });
    expect(f.capture.selectDisplay).not.toHaveBeenCalled();
    const warm = await liveDesktop(layout);
    await warm.send({ kind: "background", leaseId: warm.leaseId, revision: 1 });
    expect(
      await warm.send({ ...action, leaseId: warm.leaseId, grantEpoch: warm.grantEpoch }),
    ).toMatchObject({ code: "forbidden" });
    expect(warm.capture.selectDisplay).not.toHaveBeenCalled();
  });
  it("keeps one encoder through a same-source size report and a verified hot return", async () => {
    const f = await liveDesktop();
    const { leaseId, grantEpoch, continuity } = f;
    expect(f.capture.capture).toHaveBeenCalledWith(
      expect.objectContaining({ maxHeight: 1440, bitrate: 10_000_000 }),
    );
    f.hooks().event({
      kind: "size",
      sourceWidth: 1920,
      sourceHeight: 1080,
      width: 1920,
      height: 1080,
    });
    expect(
      await f.send({
        kind: "clipboard_sync",
        leaseId,
        grantEpoch,
        displayGeneration: 1,
        enabled: true,
        syncId: 1,
      }),
    ).toEqual({ kind: "ok" });
    expect(await f.send({ kind: "background", leaseId, revision: 1 })).toEqual({ kind: "ok" });
    expect(f.capture.input).toHaveBeenLastCalledWith({ kind: "release" });
    expect(f.capture.clipboardSync).toHaveBeenLastCalledWith(null);
    expect(
      await f.send({
        kind: "input",
        leaseId,
        grantEpoch,
        displayGeneration: 1,
        inputSeq: 2,
        input: { kind: "key", keysym: 65, down: true },
      }),
    ).toMatchObject({ code: "forbidden" });
    await vi.advanceTimersByTimeAsync(119_999);
    const reply = await f.send({ kind: "foreground", leaseId, revision: 2, continuity });
    expect(reply).toMatchObject({
      desktopVersion: 6,
      controller: true,
      display: { displayGeneration: 1 },
    });
    expect(reply).not.toMatchObject({ grantEpoch });
    expect(await f.send({ kind: "background", leaseId, revision: 1 })).toMatchObject({
      code: "expired",
    });
    expect(f.capture.pause).not.toHaveBeenCalled();
    expect(f.capture.capture).toHaveBeenCalledOnce();
    expect(await f.send({ kind: "quality", leaseId, quality: "balanced" })).toEqual({ kind: "ok" });
    expect(f.capture.capture).toHaveBeenCalledOnce();
    expect(f.capture.tune).toHaveBeenLastCalledWith(
      expect.objectContaining({ bitrate: 8_000_000 }),
    );
    f.hooks().event({
      kind: "size",
      sourceWidth: 3840,
      sourceHeight: 2160,
      width: 2560,
      height: 1440,
    });
    expect(f.capture.capture).toHaveBeenLastCalledWith(
      expect.objectContaining({ maxHeight: 1080 }),
    );
    f.hooks().event({
      kind: "size",
      sourceWidth: 3840,
      sourceHeight: 2160,
      width: 1920,
      height: 1080,
    });
    expect(f.capture.capture).toHaveBeenCalledTimes(2);
  });
  it("holds at exactly 120s and expires at 17 minutes even with repeated background and ping", async () => {
    const f = await liveDesktop();
    const { leaseId } = f;
    await f.send({ kind: "background", leaseId, revision: 1 });
    await vi.advanceTimersByTimeAsync(119_999);
    await f.send({ kind: "ping", leaseId });
    await f.send({ kind: "background", leaseId, revision: 2 });
    expect(f.capture.pause).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.capture.pause).toHaveBeenCalledOnce();
    expect(f.sent).toContainEqual(
      expect.objectContaining({ leaseId, event: { kind: "held", revision: 2 } }),
    );
    await vi.advanceTimersByTimeAsync(899_999);
    expect(f.capture.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.capture.close).toHaveBeenCalledOnce();
    expect(await f.send({ kind: "foreground", leaseId, revision: 3 })).toMatchObject({
      code: "expired",
    });
  });
  it.each(["freeze", "lock", "deadline", "pagehide"] as const)(
    "fences the prior pixels on %s",
    async (reason) => {
      const f = await liveDesktop();
      const { leaseId, continuity } = f;
      await f.send({
        kind: "background",
        leaseId,
        revision: 1,
        ...(reason === "pagehide" ? { immediate: true as const } : {}),
      });
      if (reason === "deadline") vi.setSystemTime(Date.now() + 120_001);
      if (reason === "lock") f.hooks().event({ kind: "lock", locked: true });
      const result = await f.send({
        kind: "foreground",
        leaseId,
        revision: 2,
        continuity: reason === "freeze" ? undefined : continuity,
      });
      expect(result).toMatchObject({
        kind: "authorized",
        display: { displayGeneration: reason === "lock" ? 3 : 2, locked: reason === "lock" },
      });
      expect(f.connection.done).toHaveBeenCalledOnce();
      if (result.kind !== "authorized") throw new Error("resume failed");
      expect(
        await f.send({
          kind: "input",
          leaseId,
          grantEpoch: result.grantEpoch,
          inputSeq: 1,
          displayGeneration: result.display.displayGeneration,
          input: { kind: "key", keysym: 1, down: true },
        }),
      ).toMatchObject({ code: "busy" });
    },
  );
  it("does not take control back from a second viewer on hot return", async () => {
    const f = await liveDesktop();
    const { leaseId, continuity } = f;
    const b = await f.login("b");
    await f.send({ kind: "background", leaseId, revision: 1 });
    await f.send({ kind: "claim", leaseId: b.leaseId }, "b");
    expect(await f.send({ kind: "foreground", leaseId, revision: 2, continuity })).toMatchObject({
      controller: false,
      display: { displayGeneration: 1 },
    });
  });
  it("restarts capture only when the active size limit changes, including balanced to HD", async () => {
    const f = fixture();
    const { leaseId } = await f.login();
    f.attach(leaseId + ".1");
    await vi.advanceTimersByTimeAsync(0);
    for (const quality of ["balanced", "hd", "hd", "smooth", "auto"] as const) {
      expect(await f.send({ kind: "quality", leaseId, quality })).toEqual({ kind: "ok" });
    }
    expect(f.capture.capture.mock.calls).toEqual([
      [{ maxHeight: 1440, bitrate: 10_000_000, refineBitrate: 16_000_000, fps: 60 }],
      [{ maxHeight: 1080, bitrate: 8_000_000, refineBitrate: 12_000_000, fps: 60 }],
      [{ maxHeight: 1440, bitrate: 12_000_000, refineBitrate: 16_000_000, fps: 60 }],
      [{ maxHeight: 720, bitrate: 3_500_000, refineBitrate: 4_500_000, fps: 60 }],
      [{ maxHeight: 1440, bitrate: 10_000_000, refineBitrate: 16_000_000, fps: 60 }],
    ]);
    expect(f.capture.tune).not.toHaveBeenCalled();
  });
  it("requires the painted display and a live, opted-in controller for any clipboard event", async () => {
    const f = fixture();
    const { leaseId, grantEpoch, display } = await f.login();
    expect(display).toEqual({
      displayGeneration: 1,
      locked: false,
      unicodeInput: "ready",
      displays: [],
      activeDisplayId: "all",
    });
    expect(f.attach(leaseId).data.close).toHaveBeenCalledOnce();
    f.attach(leaseId + ".1");
    await vi.advanceTimersByTimeAsync(0);
    expect(f.capture.capture).toHaveBeenCalledWith({
      maxHeight: 1440,
      bitrate: 10_000_000,
      refineBitrate: 16_000_000,
      fps: 60,
    });
    const receipt = {
      kind: "display_ack",
      source: "p2p",
      leaseId,
      sequence: 2,
      displayGeneration: 1,
    } as const;
    const input = {
      kind: "input",
      leaseId,
      grantEpoch,
      inputSeq: 2,
      displayGeneration: 1,
      input: { kind: "key", keysym: 97, down: true },
    } as const;
    const sync = {
      kind: "clipboard_sync",
      leaseId,
      grantEpoch,
      displayGeneration: 1,
      enabled: true,
      syncId: 4,
    } as const;
    expect(await f.send(receipt)).toMatchObject({ code: "forbidden" });
    await keyframe(f);
    expect(await f.send(input)).toMatchObject({ code: "busy" });
    expect(await f.send(sync)).toMatchObject({ code: "forbidden" });
    expect(await f.send({ ...input, inputSeq: 1, input: { kind: "release" } })).toEqual({
      kind: "ok",
    });
    expect(await f.send({ ...receipt, source: "relay" })).toMatchObject({ code: "forbidden" });
    expect(await f.send(receipt)).toEqual({ kind: "ok" });
    expect(await f.send(input)).toEqual({ kind: "ok" });
    expect(await f.send(sync)).toEqual({ kind: "ok" });
    expect(f.capture.clipboardSync).toHaveBeenCalledWith(1);
    const clip = { kind: "clipboard_text", text: "synthetic新", syncId: 1 } as const;
    f.hooks().event({ ...clip, syncId: 2 });
    f.hooks().event(clip);
    const copies = () =>
      f.sent.filter((m) => m.type === "remote_desktop_event" && m.event.kind === "clipboard_text");
    expect(copies()).toMatchObject([
      { leaseId, event: { syncId: 4, text: clip.text, displayGeneration: 1, grantEpoch } },
    ]);
    expect(await f.send({ ...sync, syncId: 5, enabled: false })).toEqual({ kind: "ok" });
    expect(await f.send(sync)).toMatchObject({ code: "forbidden" });
    expect(await f.send({ ...sync, syncId: 6 })).toEqual({ kind: "ok" });
    f.hooks().event(clip);
    f.hooks().event({ kind: "lock", locked: true });
    f.hooks().event({ ...clip, syncId: 2 });
    expect(copies()).toHaveLength(1);
    expect(f.capture.clipboardSync).toHaveBeenLastCalledWith(null);
    expect(f.capture.close).not.toHaveBeenCalled();
    expect(f.capture.pause).toHaveBeenCalledOnce();
    expect(f.sent).toContainEqual(
      expect.objectContaining({
        leaseId,
        event: { kind: "display", locked: true, displayGeneration: 2, unicodeInput: "unavailable" },
      }),
    );
    expect(await f.send(receipt)).toMatchObject({ code: "forbidden" });
    expect(f.attach(leaseId + ".1").data.close).toHaveBeenCalledOnce();
    f.attach(leaseId + ".2");
    await vi.advanceTimersByTimeAsync(0);
    await keyframe(f);
    expect(await f.send({ ...receipt, displayGeneration: 2 })).toMatchObject({ code: "forbidden" });
    expect(await f.send({ ...receipt, displayGeneration: 2, sequence: 4 })).toEqual({ kind: "ok" });
    expect(await f.send({ ...sync, displayGeneration: 2, syncId: 7 })).toMatchObject({
      code: "forbidden",
    });
    expect(
      await f.send({
        ...input,
        displayGeneration: 2,
        inputSeq: 3,
        input: { kind: "text", text: "x", clipboard: true },
      }),
    ).toMatchObject({ code: "text_unsupported" });
    expect(await f.send({ ...input, displayGeneration: 2, inputSeq: 4 })).toEqual({ kind: "ok" });
    f.hooks().event({ kind: "lock", locked: false });
    expect(await f.send({ ...input, displayGeneration: 2, inputSeq: 5 })).toMatchObject({
      code: "forbidden",
    });
  });
  async function controlling() {
    const f = fixture();
    const { leaseId, grantEpoch } = await f.login();
    const ids = { leaseId, grantEpoch, displayGeneration: 1 };
    const paint = async () => {
      f.attach(leaseId + ".1");
      await vi.advanceTimersByTimeAsync(0);
      await keyframe(f);
      expect(
        await f.send({
          kind: "display_ack",
          leaseId,
          source: "p2p",
          sequence: 2,
          displayGeneration: 1,
        }),
      ).toEqual({ kind: "ok" });
    };
    return { f, ids, paint };
  }
  it("requires an explicit live, painted grant for the permission request and throttles repeated clicks", async () => {
    const { f, ids, paint } = await controlling();
    const access = { kind: "request_unicode_access", ...ids } as const;
    f.capture.unicodeInput = "permission_required";
    expect(await f.send(access)).toMatchObject({ code: "forbidden" });
    await paint();
    expect(await f.send({ ...access, grantEpoch: 43 })).toMatchObject({ code: "forbidden" });
    const other = await f.login("b");
    expect(
      await f.send({ ...access, leaseId: other.leaseId, grantEpoch: other.grantEpoch }, "b"),
    ).toMatchObject({ code: "forbidden" });
    const edit = {
      kind: "input",
      ...ids,
      inputSeq: 1,
      input: { kind: "text", text: "新", clipboard: false },
    } as const;
    expect(await f.send(edit)).toMatchObject({ code: "permission_required" });
    expect(f.capture.requestUnicodeAccess).not.toHaveBeenCalled();
    expect(f.capture.typeUnicode).not.toHaveBeenCalled();
    expect(f.capture.clipboardSync).not.toHaveBeenCalled();
    expect(await f.send(access)).toEqual({ kind: "ok" });
    expect(await f.send(access)).toMatchObject({ code: "rate_limited" });
    expect(f.capture.requestUnicodeAccess).toHaveBeenCalledOnce();
    f.capture.unicodeInput = "ready";
    f.hooks().event({ kind: "unicode_input", unicodeInput: "ready" });
    expect(f.sent.at(-1)).toMatchObject({
      event: { kind: "unicode_input", displayGeneration: 1, unicodeInput: "ready" },
    });
    // Failed text is not replayed by an authorization change or duplicate sequence.
    expect(await f.send(edit)).toMatchObject({ code: "permission_required" });
    expect(f.capture.typeUnicode).not.toHaveBeenCalled();
    f.hooks().event({ kind: "lock", locked: true });
    expect(await f.send({ ...access, displayGeneration: 2 })).toMatchObject({ code: "forbidden" });
    expect(f.capture.requestUnicodeAccess).toHaveBeenCalledOnce();
  });

  it("keeps Unicode in the same input queue ahead of Return without touching either clipboard", async () => {
    const { f, ids, paint } = await controlling();
    await paint();
    let finish!: (ok: boolean) => void;
    f.capture.typeUnicode.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const edit = {
      kind: "input",
      ...ids,
      inputSeq: 1,
      input: { kind: "text", text: "文字🙂", clipboard: false },
    } as const;
    const typed = f.command(edit);
    const duplicate = f.command(edit);
    const key = { kind: "key", keysym: 0xff0d, down: true } as const;
    const enter = f.command({ ...edit, inputSeq: 2, input: key });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.capture.typeUnicode).toHaveBeenCalledOnce();
    expect(f.capture.typeUnicode).toHaveBeenCalledWith("文字🙂", expect.any(Function));
    expect(f.capture.input).not.toHaveBeenCalled();
    expect(enter()).toBeUndefined();
    finish(true);
    await vi.advanceTimersByTimeAsync(0);
    for (const response of [typed, duplicate, enter])
      expect(response()).toMatchObject({ result: { kind: "ok" } });
    expect(f.capture.input.mock.calls).toEqual([[key]]);
    expect(f.capture.clipboardSync).not.toHaveBeenCalled();
    f.capture.typeUnicode.mockRejectedValueOnce(new DesktopError("permission_required"));
    expect(await f.send({ ...edit, inputSeq: 3 })).toMatchObject({ code: "permission_required" });
    expect(
      await f.send({ ...edit, inputSeq: 4, input: { ...edit.input, text: "bad\n" } }),
    ).toMatchObject({ code: "text_unsupported" });
    expect(f.capture.input.mock.calls).toEqual([[key]]);
  });

  it("requires a confirmed sync at entry and again after prior input drains, mapping the wire id to a unique native id", async () => {
    const { f, ids, paint } = await controlling();
    await paint();
    const sync = { ...ids, kind: "clipboard_sync", enabled: true, syncId: 9 } as const;
    const paste = {
      ...ids,
      kind: "input",
      inputSeq: 1,
      input: { kind: "text", text: "a\n中", clipboard: true, syncId: 9 },
    } as const;
    expect(await f.send(paste)).toMatchObject({ code: "forbidden" });
    let enable!: (ok: boolean) => void;
    f.capture.clipboardSync.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          enable = resolve;
        }),
    );
    const pending = f.command(sync);
    expect(await f.send(paste)).toMatchObject({ code: "forbidden" });
    f.hooks().event({ kind: "clipboard_text", syncId: 1, text: "not authorized" });
    expect(
      f.sent.some((m) => m.type === "remote_desktop_event" && m.event.kind === "clipboard_text"),
    ).toBe(false);
    enable(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(pending()).toMatchObject({ result: { kind: "ok" } });
    expect(await f.send(paste)).toEqual({ kind: "ok" });
    expect(f.capture.input).toHaveBeenCalledWith({ ...paste.input, syncId: 1 });
    let release!: (ok: boolean) => void;
    f.capture.input.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    f.command({ ...paste, inputSeq: 2, input: { kind: "key", keysym: 97, down: false } });
    const blocked = f.command({ ...paste, inputSeq: 3 });
    expect(await f.send({ ...sync, enabled: false, syncId: 10 })).toEqual({ kind: "ok" });
    expect(await f.send({ ...sync, syncId: 11 })).toEqual({ kind: "ok" });
    release(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(blocked()).toMatchObject({ result: { code: "forbidden" } });
    expect(await f.send({ ...paste, inputSeq: 4 })).toMatchObject({ code: "forbidden" });
    expect(f.capture.input).toHaveBeenCalledTimes(2);
    expect(await f.send({ ...paste, inputSeq: 5, input: { ...paste.input, syncId: 11 } })).toEqual({
      kind: "ok",
    });
    expect(f.capture.input).toHaveBeenLastCalledWith({ ...paste.input, syncId: 2 });
  });
  it("rejects forged delivery totals, rolls display generation on resume, and expires by wall clock", async () => {
    const f = fixture();
    const { leaseId } = await f.login();
    const path = f.attach(leaseId + ".1");
    await vi.advanceTimersByTimeAsync(0);
    await keyframe(f);
    const receipt = {
      kind: "display_ack",
      source: "p2p",
      leaseId,
      sequence: 2,
      displayGeneration: 1,
    } as const;
    expect(await f.send(receipt)).toEqual({ kind: "ok" });
    f.hooks().packet({
      configuration: false,
      keyframe: false,
      durationMs: 16,
      annexB: Buffer.from([0, 0, 1, 65, 1]),
    });
    await vi.advanceTimersByTimeAsync(0);
    const receivedBytes = path.data.sendMessageBinary.mock.calls.reduce(
      (n, [bytes]) => n + bytes.byteLength,
      0,
    );
    const report = {
      ...receipt,
      kind: "feedback",
      receivedBytes,
      sequence: 3,
      receivedFrames: 2,
      paintedFrames: 2,
      rttMs: 20,
      queuedFrames: 0,
    } as const;
    await vi.advanceTimersByTimeAsync(750);
    await f.send({ ...report, receivedBytes: receivedBytes + 1 });
    await f.send({ ...report, paintedFrames: 3 });
    await f.send({ ...report, sequence: 4 });
    expect(f.capture.tune).not.toHaveBeenCalled();
    await f.send(report);
    expect(f.capture.tune).toHaveBeenCalledWith(
      expect.objectContaining({ bitrate: 12_500_000, refineBitrate: 16_000_000 }),
    );
    await f.send({ kind: "background", immediate: true, leaseId, revision: 1 });
    const result = await f.send({ kind: "foreground", leaseId, revision: 2 });
    expect(result).toMatchObject({ kind: "authorized", display: { displayGeneration: 2 } });
    expect(await f.send(receipt)).toMatchObject({ code: "forbidden" });
    expect(f.attach(leaseId + ".1").data.close).toHaveBeenCalledOnce();
    await f.send({ kind: "background", immediate: true, leaseId, revision: 3 });
    vi.setSystemTime(Date.now() + 14 * 60_000);
    await f.send({ kind: "background", immediate: true, leaseId, revision: 4 });
    vi.setSystemTime(Date.now() + 60_001);
    expect(await f.send({ kind: "foreground", leaseId, revision: 5 })).toMatchObject({
      code: "expired",
    });
  });
  it("rejects queued keystrokes if the wall-clock lease expires during a preceding input", async () => {
    const f = fixture();
    const { leaseId, grantEpoch } = await f.login();
    f.attach(leaseId + ".1");
    await vi.advanceTimersByTimeAsync(0);
    await keyframe(f);
    expect(
      await f.send({
        kind: "display_ack",
        source: "p2p",
        sequence: 2,
        displayGeneration: 1,
        leaseId,
      }),
    ).toEqual({ kind: "ok" });
    const press = {
      kind: "input",
      leaseId,
      grantEpoch,
      displayGeneration: 1,
      input: { kind: "key", keysym: 100, down: true },
    } as const;
    let done!: (result: boolean) => void;
    f.capture.input.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          done = resolve;
        }),
    );
    f.command({ ...press, inputSeq: 1 });
    const second = f.command({ ...press, inputSeq: 2 });
    await vi.advanceTimersByTimeAsync(0);
    vi.setSystemTime(Date.now() + 45_001);
    done(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(second()).toMatchObject({ result: { code: "forbidden" } });
    expect(f.capture.input).toHaveBeenCalledOnce();
  });
  it("coalesces before encoding when all paths are blocked and resumes without forcing a fresh GOP", async () => {
    const f = fixture();
    const { leaseId } = await f.login();
    const route = f.attach(leaseId + ".1");
    await vi.advanceTimersByTimeAsync(0);
    f.hooks().packet({
      configuration: true,
      keyframe: false,
      durationMs: 0,
      annexB: Buffer.from([0, 0, 1, 103, 66]),
    });
    f.hooks().packet({
      configuration: false,
      keyframe: true,
      durationMs: 16,
      annexB: Buffer.concat([Buffer.from([0, 0, 1, 101]), Buffer.alloc(300000)]),
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.capture.tune).toHaveBeenLastCalledWith(expect.objectContaining({ blocked: true }));
    route.events.emit("message", "rx:262144");
    expect(f.capture.tune).toHaveBeenLastCalledWith({
      bitrate: 10_000_000,
      refineBitrate: 16_000_000,
      fps: 60,
    });
    await vi.advanceTimersByTimeAsync(600);
    expect(f.capture.resync).not.toHaveBeenCalled();
  });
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
    expect(await f.send({ kind: "background", leaseId, revision: 1 })).toMatchObject({
      code: "expired",
    });
    expect(await f.send({ kind: "disconnect", leaseId })).toMatchObject({ kind: "ok" });
    expect(f.capture.close).toHaveBeenCalledOnce();
    expect(await f.send({ kind: "foreground", leaseId, revision: 2 })).toMatchObject({
      code: "expired",
    });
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
    const path = f.attach(a.leaseId + ".1");
    f.attach(b.leaseId + ".1", "b");
    await vi.advanceTimersByTimeAsync(0);
    await keyframe(f);
    await f.send({
      kind: "display_ack",
      source: "p2p",
      leaseId: a.leaseId,
      sequence: 2,
      displayGeneration: 1,
    });
    await f.send({
      displayGeneration: 1,
      kind: "input",
      leaseId: a.leaseId,
      inputSeq: 1,
      grantEpoch: a.grantEpoch,
      input: { kind: "key", keysym: 0xffeb, down: true },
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
    f.attach(a.leaseId + ".1");
    f.attach(b.leaseId + ".1", "b");
    await vi.advanceTimersByTimeAsync(0);
    expect(f.capture.capture).toHaveBeenCalledWith(expect.objectContaining({ maxHeight: 1440 }));
    const delayed = f.attach(a.leaseId + ".1", "a", false, false);
    await f.send({ kind: "background", immediate: true, leaseId: a.leaseId, revision: 1 });
    delayed.events.emit("open");
    expect(delayed.done).toHaveBeenCalledOnce();
    expect(f.capture.pause).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    await f.send({ kind: "background", immediate: true, leaseId: b.leaseId, revision: 1 }, "b");
    expect(f.capture.pause).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(await f.send({ kind: "ping", leaseId: a.leaseId })).toMatchObject({ code: "expired" });
    await f.send({ kind: "background", immediate: true, leaseId: a.leaseId, revision: 2 });
    await vi.advanceTimersByTimeAsync(5 * 60_000 - 1000);
    expect(await f.send({ kind: "foreground", leaseId: a.leaseId, revision: 3 })).toMatchObject({
      code: "expired",
    });
    expect(
      await f.send({ kind: "foreground", leaseId: b.leaseId, revision: 2 }, "b"),
    ).toMatchObject({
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
    f.attach(a.leaseId + ".1");
    f.attach(b.leaseId + ".1", "b");
    await vi.advanceTimersByTimeAsync(0);
    await keyframe(f);
    for (const [clientId, leaseId] of [
      ["a", a.leaseId],
      ["b", b.leaseId],
    ] as const)
      await f.send(
        { kind: "display_ack", source: "p2p", leaseId, sequence: 2, displayGeneration: 1 },
        clientId,
      );
    const key = { kind: "key", keysym: 97, down: true } as const;
    const sendKey = (v: typeof a, inputSeq: number) =>
      ({
        kind: "input",
        input: key,
        inputSeq,
        grantEpoch: v.grantEpoch,
        displayGeneration: 1,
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
  it("deduplicates across direct input and Relay, rejects unapproved pastes and revokes on close", async () => {
    const f = await liveDesktop();
    const { leaseId, grantEpoch, connection: media } = f;
    const input = f.attach(leaseId + ".1", "a", true);
    const event = {
      displayGeneration: 1,
      inputSeq: 1,
      grantEpoch,
      input: { kind: "shortcut", keys: [0xffeb, 119] },
    } as const;
    input.events.emit("message", JSON.stringify(event));
    expect(
      await f.send({
        kind: "input",
        leaseId,
        ...event,
        input: { kind: "shortcut", keys: [0xffeb, 119] },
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
        displayGeneration: 1,
        input: { kind: "text", clipboard: true, syncId: 1, text: "中文" },
      }),
    ).toMatchObject({ code: "forbidden" });
    f.hooks().event({ kind: "closed", code: "locked" });
    expect(media.done).toHaveBeenCalledOnce();
    expect(input.done).toHaveBeenCalledOnce();
    expect(await f.send({ kind: "ping", leaseId })).toMatchObject({ code: "expired" });
    expect(f.sent).toContainEqual(
      expect.objectContaining({ event: { kind: "closed", code: "locked" } }),
    );
  });
  it("keeps a gap marked when a previously queued IDR finishes encryption after overflow", async () => {
    const f = fixture();
    const { leaseId } = await f.login();
    const { data } = f.attach(leaseId + ".1");
    await vi.advanceTimersByTimeAsync(0);
    const delta = {
      configuration: false,
      keyframe: false,
      durationMs: 16,
      annexB: Buffer.from([0, 0, 1, 65, 1]),
    };
    // One synchronous burst, before any encrypted records can be written.
    const first = keyframe(f);
    for (let i = 0; i < 7; i++) f.hooks().packet(delta);
    await first;
    const calls = data.sendMessageBinary.mock.calls.length;
    expect(calls).toBeGreaterThan(0);
    f.hooks().packet(delta);
    await vi.advanceTimersByTimeAsync(500);
    expect(data.sendMessageBinary).toHaveBeenCalledTimes(calls);
    expect(f.capture.resync).toHaveBeenCalled();
    await keyframe(f);
    f.hooks().packet(delta);
    await vi.advanceTimersByTimeAsync(0);
    expect(data.sendMessageBinary).toHaveBeenCalledTimes(calls + 2);
  });
  it("limits unsent media, drops a broken GOP and asks for one fresh IDR on credit recovery", async () => {
    const f = fixture(),
      { leaseId } = await f.login();
    const { events, data } = f.attach(leaseId + ".1");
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
    await vi.advanceTimersByTimeAsync(0);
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
  it.each([false, true])(
    "checks native precision on both relay and direct input (native %s)",
    async (native) => {
      const f = fixture();
      f.capture.preciseScroll = native;
      const g = await f.login();
      if (native) expect(g.preciseScroll).toBe(true);
      else expect(g).not.toHaveProperty("preciseScroll");
      const channel = g.leaseId + ".1";
      f.attach(channel);
      await vi.advanceTimersByTimeAsync(0);
      await keyframe(f);
      expect(
        await f.send({
          kind: "display_ack",
          source: "p2p",
          leaseId: g.leaseId,
          displayGeneration: 1,
          sequence: 2,
        }),
      ).toEqual({ kind: "ok" });
      const input = { kind: "scroll", x: 0.4, y: 0.7, buttons: 0, dx: -3, dy: 480 } as const;
      const event = { grantEpoch: g.grantEpoch, displayGeneration: 1, inputSeq: 1, input };
      const direct = f.attach(channel, "a", true);
      direct.events.emit("message", JSON.stringify(event));
      await vi.advanceTimersByTimeAsync(0);
      expect(JSON.parse(direct.data.sendMessage.mock.calls.at(-1)![0])).toMatchObject(
        native ? { success: true } : { success: false, code: "protocol" },
      );
      // A direct ACK can be lost. The same sequence on Relay must not scroll twice.
      expect(await f.send({ kind: "input", leaseId: g.leaseId, ...event })).toEqual(
        native ? { kind: "ok" } : { kind: "error", code: "protocol" },
      );
      expect(f.capture.input.mock.calls.filter(([e]) => e.kind === "scroll")).toEqual(
        native ? [[input]] : [],
      );
      if (!native)
        expect(
          await f.send({
            kind: "input",
            leaseId: g.leaseId,
            ...event,
            inputSeq: 2,
            input: { kind: "pointer", x: 0, y: 0, buttons: 0, wheel: -24 },
          }),
        ).toEqual({ kind: "ok" });
    },
  );
  it("accepts batch wheel and omits bogus control-lost on close", async () => {
    const f = await liveDesktop();
    const scroll = { kind: "pointer", x: 0.5, y: 0.5, buttons: 0, wheel: 8, wheelX: -3 } as const;
    expect(
      await f.send({
        kind: "input",
        leaseId: f.leaseId,
        displayGeneration: 1,
        grantEpoch: f.grantEpoch,
        inputSeq: 1,
        input: scroll,
      }),
    ).toEqual({ kind: "ok" });
    expect(f.capture.input).toHaveBeenLastCalledWith(scroll);
    const sentBeforeClose = f.sent.length;
    f.hooks().event({ kind: "closed", code: "timeout" });
    const closedEvents = f.sent
      .slice(sentBeforeClose)
      .filter((m) => m.type === "remote_desktop_event");
    expect(closedEvents).toEqual([
      expect.objectContaining({
        event: { kind: "closed", code: "timeout" },
      }),
    ]);
  });
});
