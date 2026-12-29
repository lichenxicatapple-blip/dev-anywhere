import { localApprover } from "#src/common/local-pairing.js";
import { requestProxyTicket } from "#src/common/device-auth.js";
import { pairDevice } from "#src/common/pair-device.js";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { WebSocket } from "ws";
import { describe, it, afterEach, beforeEach, vi, expect } from "vitest";
import { createRelayServer, type RelayServer } from "@dev-anywhere/relay/server";
import { createLogger } from "@dev-anywhere/shared/logger";
import {
  REMOTE_DESKTOP_INPUT_PREFIX,
  REMOTE_DESKTOP_MEDIA_PREFIX,
  RelayControlSchema,
  serializeControl,
  encodeDevicePreviewH264HttpPacket,
  type ControlMessage,
  type RelayControlMessage,
  type RemoteDesktopAction,
} from "@dev-anywhere/shared";
import { loadFileRtc } from "#src/serve/native-file-channel.js";
import { RemoteDesktopManager } from "#src/serve/remote-desktop/manager.js";
import type { DesktopCallbacks, DesktopLayout } from "#src/serve/remote-desktop/adapter.js";

function next<T extends RelayControlMessage["type"]>(ws: WebSocket, type: T) {
  return new Promise<ControlMessage<T>>((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off("message", read);
      reject(new Error("missing " + type));
    }, 3000);
    function read(bytes: Buffer) {
      const msg = RelayControlSchema.safeParse(JSON.parse(bytes.toString()));
      if (!msg.success || msg.data.type !== type) return;
      clearTimeout(timer);
      ws.off("message", read);
      resolve(msg.data as ControlMessage<T>);
    }
    ws.on("message", read);
  });
}
const proxyId = "desktop-test";
const auth = {
  kind: "auth",
  method: "system_password",
  username: "fixture",
  password: "sample",
  quality: "auto",
} as const;
const config = {
  annexB: Buffer.from([0, 0, 0, 1, 103, 66, 0, 30]),
  configuration: true,
  keyframe: false,
  durationMs: 0,
};
const key = {
  annexB: Buffer.from([0, 0, 0, 1, 101, 20]),
  configuration: false,
  keyframe: true,
  durationMs: 16,
};

describe("desktop control and dedicated media via isolated Relay", () => {
  let dir: string,
    url: string,
    relay: RelayServer,
    manager: RemoteDesktopManager,
    events: DesktopCallbacks;
  const sockets: WebSocket[] = [];
  let browser: Awaited<ReturnType<typeof localApprover>>;
  let device: Awaited<ReturnType<typeof pairDevice>>;
  let ticket: string | undefined;
  const capture = {
    preciseScroll: false,
    layout: undefined as DesktopLayout | undefined,
    selectDisplay: vi.fn(async (_id: string) => false),
    capture: vi.fn(),
    resync: vi.fn(),
    pause: vi.fn(),
    unicodeInput: "ready" as const,
    typeUnicode: vi.fn(async (_text: string, valid: () => boolean) => valid()),
    clipboardSync: vi.fn(async () => true),
    input: vi.fn(async (_input: { kind: string }) => true),
    close: vi.fn(),
  };
  async function connect(path: string, secure = true, headers = {}) {
    const ws = new WebSocket(url + path, {
      headers,
      origin: url.replace("ws:", secure ? "https:" : "http:"),
    });
    sockets.push(ws);
    await once(ws, "open");
    return ws;
  }
  async function register(
    supported: boolean,
    versions = [6],
    platform: "darwin" | "win32" = "darwin",
  ) {
    const ws = await connect("/proxy", true, {
      "x-proxy-ticket": await requestProxyTicket(device),
    });
    const registered = next(ws, "proxy_register_response");
    ws.send(
      serializeControl({
        type: "proxy_register",
        protocolVersion: 5,
        proxyId,
        proxyVersion: "0.20.9",
        remoteDesktopVersions: supported ? versions : undefined,
      }),
    );
    const { connectionId } = await registered;
    manager = new RemoteDesktopManager(
      {
        sendRawNow: (raw) => {
          if (ws.readyState !== WebSocket.OPEN) return false;
          ws.send(raw);
          return true;
        },
        getProxyId: () => proxyId,
      },
      url,
      {
        platform,
        resumable: true,
        probe: async () => ({
          kind: "probe",
          platform,
          authMethods:
            platform === "win32" ? ["access_password", "system_password"] : ["system_password"],
          state: "ready",
          username: "fixture",
        }),
        open: async (_, hooks) => {
          if (platform === "win32")
            expect(_).toEqual({ method: "access_password", username: "", password: "test-only" });
          events = hooks;
          return capture;
        },
        dispose: () => {},
      },
    );
    const local = manager;
    local.register(connectionId);
    ws.on("close", () => local.disconnect());
    ws.on("message", (bytes) => {
      const parsed = RelayControlSchema.safeParse(JSON.parse(bytes.toString()));
      if (!parsed.success) return;
      const msg = parsed.data;
      if (msg.type === "remote_desktop_stream_start") ticket = msg.ticket;
      if (
        msg.type === "remote_desktop_command" ||
        msg.type === "remote_desktop_revoke" ||
        msg.type === "remote_desktop_stream_start"
      )
        local.handle(msg);
    });
  }
  async function client(id: string, secure = true, remoteDesktopVersions = [6]) {
    const session = secure ? browser : await localApprover(url, "c");
    const ws = await connect("/client", secure, session.headers);
    const registration = next(ws, "client_register_response");
    ws.send(
      serializeControl({
        type: "client_register",
        protocolVersion: 5,
        remoteDesktopVersions,
        clientId: id,
        browserName: "Safari",
        osName: "macOS",
        deviceKind: "desktop",
      }),
    );
    expect((await registration).remoteDesktopVersions).toEqual([6]);
    const select = next(ws, "proxy_select_response");
    ws.send(serializeControl({ type: "proxy_select", proxyId }));
    const response = await select;
    if (!response.success) throw new Error("failed binding");
    const scope = { bindingId: response.bindingId, proxyId };
    let n = 0;
    return {
      ws,
      scope,
      async request(action: RemoteDesktopAction) {
        const answer = next(ws, "remote_desktop_response");
        const requestId = String(++n);
        ws.send(
          serializeControl({
            type: "remote_desktop_request",
            scope,
            requestId,
            action,
            remoteDesktopVersions,
          }),
        );
        const reply = await answer;
        expect(reply.scope).toEqual(scope);
        expect(reply.requestId).toBe(requestId);
        return reply.result;
      },
    };
  }
  beforeEach(async () => {
    vi.clearAllMocks();
    ticket = undefined;
    capture.preciseScroll = false;
    capture.layout = undefined;
    dir = mkdtempSync(join(tmpdir(), "da-desktop-"));
    relay = createRelayServer({
      port: 0,
      logger: createLogger({ name: "desktop", silent: true }),
      dataDir: dir,
      webAssetDir: false,
      clientToken: "c",
    });
    await new Promise<void>((resolve) => relay.httpServer.listen(0, "127.0.0.1", resolve));
    const address = relay.httpServer.address();
    if (!address || typeof address === "string") throw new Error("no port");
    url = `ws://127.0.0.1:${address.port}`;
    browser = await localApprover(url, "c", true);
    device = await pairDevice({
      relayUrl: url,
      deviceName: "desktop",
      osName: "macOS",
      requestedProxyId: proxyId,
      timeoutMs: 5000,
      onPending: browser.approve,
    });
    await register(true);
  });
  afterEach(async () => {
    manager?.dispose();
    for (const ws of sockets.splice(0)) ws.terminate();
    await relay.close();
    rmSync(dir, { recursive: true, force: true });
  });
  it("routes a name-free Windows access password and reissues the same OS on foreground", async () => {
    await register(true, [6], "win32");
    const viewer = await client("windows");
    expect(await viewer.request({ kind: "probe" })).toMatchObject({
      platform: "win32",
      authMethods: ["access_password", "system_password"],
    });
    const session = await viewer.request({
      kind: "auth",
      method: "access_password",
      password: "test-only",
      quality: "hd",
    });
    if (session.kind !== "authorized") throw new Error("missing Windows grant");
    const leaseId = session.leaseId;
    expect(session).toMatchObject({ platform: "win32", desktopVersion: 6 });
    expect(await viewer.request({ kind: "background", leaseId, revision: 1 })).toEqual({
      kind: "ok",
    });
    expect(await viewer.request({ kind: "foreground", leaseId, revision: 2 })).toMatchObject({
      kind: "authorized",
      platform: "win32",
      leaseId,
      desktopVersion: 6,
    });
    events.event({ kind: "closed", code: "locked" });
    expect(await viewer.request({ kind: "resync", leaseId })).toMatchObject({
      kind: "error",
      code: "expired",
    });
  });
  it("does not carry capabilities over to a new main socket or accept insecure viewers", async () => {
    const first = await client("first");
    expect(await first.request({ kind: "probe" })).toMatchObject({ state: "ready" });
    const other = await client("other", false);
    expect(await other.request({ kind: "probe" })).toMatchObject({ code: "insecure" });
    await register(false);
    expect(await first.request({ kind: "probe" })).toEqual({ kind: "error", code: "unsupported" });
  });
  it("keeps registration available during upgrades and requires desktop 6 on each side", async () => {
    const oldVersions = [1, 2, 3, 4, 5];
    const viewer = await client("current");
    const oldWeb = await client("old", true, oldVersions);
    expect(await oldWeb.request({ kind: "probe" })).toMatchObject({ code: "unsupported" });
    await register(true, oldVersions);
    expect(await viewer.request(auth)).toMatchObject({ code: "unsupported" });
    await register(true, [...oldVersions, 6]);
    expect(await viewer.request(auth)).toMatchObject({
      kind: "authorized",
      platform: "darwin",
      desktopVersion: 6,
      display: { displayGeneration: 1, displays: [], activeDisplayId: "all" },
    });
  });
  it.each([true, false])(
    "fences input across Relay display switches (precise scroll %s)",
    async (precise) => {
      const layout = {
        activeDisplayId: "first",
        sourceWidth: 1920,
        sourceHeight: 1080,
        displays: [
          { id: "first", label: "显示器 1", width: 1920, height: 1080, primary: true },
          { id: "second", label: "显示器 2", width: 1920, height: 1080, primary: false },
        ],
      };
      capture.layout = layout;
      capture.preciseScroll = precise;
      capture.selectDisplay.mockImplementationOnce(async (activeDisplayId) => {
        events.event({ kind: "displays", layout: { ...layout, activeDisplayId } });
        return true;
      });
      const viewer = await client("monitors");
      const grant = await viewer.request(auth);
      if (grant.kind !== "authorized") throw new Error("missing grant");
      const { leaseId, grantEpoch } = grant;
      expect(grant.display).toMatchObject({ activeDisplayId: "first", displays: layout.displays });

      const openStream = async (displayGeneration: number) => {
        const offer = await viewer.request({ kind: "relay", leaseId, displayGeneration });
        if (offer.kind !== "relay") throw new Error("missing ticket");
        capture.capture.mockClear();
        const http = fetch(
          url.replace("ws:", "http:") + "/api/remote-desktop-streams/" + offer.streamId,
          {
            headers: { ...browser.headers, "x-desktop-ticket": offer.ticket },
            signal: AbortSignal.timeout(5000),
          },
        );
        await vi.waitFor(() => expect(capture.capture).toHaveBeenCalled());
        events.packet(config);
        events.packet(key);
        const reader = (await http).body!.getReader();
        const expected = Buffer.concat([
          encodeDevicePreviewH264HttpPacket({
            ...config,
            packetSequence: displayGeneration * 2 - 1,
          }),
          encodeDevicePreviewH264HttpPacket({ ...key, packetSequence: displayGeneration * 2 }),
        ]);
        let received = Buffer.alloc(0);
        while (received.length < expected.length) {
          const { value, done } = await reader.read();
          if (done) break;
          received = Buffer.concat([received, value]);
        }
        expect(received).toEqual(expected);
        return reader;
      };
      const ack = (displayGeneration: number) =>
        viewer.request({
          kind: "display_ack",
          leaseId,
          source: "relay",
          sequence: displayGeneration * 2,
          displayGeneration,
        });
      const point = { x: 1, y: 0, buttons: 1 };
      const intent = precise
        ? { kind: "scroll" as const, ...point, dx: -2, dy: 160 }
        : { kind: "pointer" as const, ...point, wheel: 6 };
      const input = (displayGeneration: number, inputSeq: number) =>
        viewer.request({
          kind: "input",
          leaseId,
          grantEpoch,
          displayGeneration,
          inputSeq,
          input: intent,
        });
      const first = await openStream(1);
      expect(await ack(1)).toEqual({ kind: "ok" });
      expect(await input(1, 1)).toEqual({ kind: "ok" });
      const edge = next(viewer.ws, "remote_desktop_event");
      expect(
        await viewer.request({
          kind: "select_display",
          displayId: "second",
          leaseId,
          grantEpoch,
          displayGeneration: 1,
        }),
      ).toEqual({ kind: "ok" });
      expect((await edge).event).toMatchObject({ kind: "display", displayGeneration: 2 });
      expect(capture.input).toHaveBeenLastCalledWith({ kind: "release" });
      await first.cancel().catch(() => {});
      expect(await ack(1)).toMatchObject({ code: "expired" });
      expect(await input(1, 2)).toMatchObject({ code: "expired" });
      const second = await openStream(2);
      expect(await input(2, 3)).toMatchObject({ code: "busy" });
      expect(capture.input).toHaveBeenLastCalledWith({ kind: "release" });
      expect(await ack(2)).toEqual({ kind: "ok" });
      expect(await input(2, 4)).toEqual({ kind: "ok" });
      expect(capture.input).toHaveBeenLastCalledWith(intent);
      await second.cancel();
    },
  );
  it("streams a large IDR and ordered input on native DataChannels, then reopens Relay from a fresh IDR", async () => {
    capture.preciseScroll = true;
    const viewer = await client("native");
    const grant = await viewer.request(auth);
    if (grant.kind !== "authorized") throw new Error("missing grant");
    const { leaseId, grantEpoch } = grant;
    expect(grant.preciseScroll).toBe(true);
    expect(grant.display).toEqual({
      displayGeneration: 1,
      unicodeInput: "ready",
      locked: false,
      displays: [],
      activeDisplayId: "all",
    });
    const channelId = leaseId + ".1";
    const { PeerConnection } = await loadFileRtc();
    const options = { iceServers: [], maxMessageSize: 65536 };
    const sender = new PeerConnection("desktop-producer", options);
    const receiver = new PeerConnection("desktop-viewer", options);
    const life = new AbortController();
    try {
      const peer = {
        scope: viewer.scope,
        clientId: "native",
        valid: () => !life.signal.aborted,
        peerId: "direct",
      };
      sender.onDataChannel((dc) => {
        manager.attach(
          peer,
          channelId,
          dc.getLabel().startsWith(REMOTE_DESKTOP_INPUT_PREFIX),
          dc,
          life.signal,
          () => {},
        );
      });
      for (const [local, other] of [
        [sender, receiver],
        [receiver, sender],
      ] as const) {
        local.onGatheringStateChange((state) => {
          if (state !== "complete" || life.signal.aborted) return;
          const description = local.localDescription()!;
          other.setRemoteDescription(description.sdp, description.type);
        });
      }
      const media = receiver.createDataChannel(REMOTE_DESKTOP_MEDIA_PREFIX + channelId);
      const parts: Buffer[] = [];
      let received = 0;
      media.onMessage((data) => {
        if (typeof data === "string") return;
        const bytes = Buffer.from(data as ArrayBuffer);
        parts.push(bytes);
        received += bytes.length;
        media.sendMessage(`rx:${received}`);
      });
      await vi.waitFor(
        () =>
          expect(capture.capture).toHaveBeenCalledWith(
            expect.objectContaining({ maxHeight: 1440, bitrate: 10_000_000 }),
          ),
        { timeout: 4500 },
      );
      const large = { ...key, annexB: Buffer.concat([key.annexB, Buffer.alloc(333_333, 23)]) };
      const expected = Buffer.concat([
        encodeDevicePreviewH264HttpPacket({ ...config, packetSequence: 1 }),
        encodeDevicePreviewH264HttpPacket({ ...large, packetSequence: 2 }),
      ]);
      events.packet(config);
      events.packet(large);
      await vi.waitFor(() => expect(received).toBe(expected.length), { timeout: 3000 });
      expect(Buffer.concat(parts).equals(expected)).toBe(true);
      expect(ticket).toBeUndefined();
      expect(
        await viewer.request({
          kind: "display_ack",
          leaseId,
          source: "p2p",
          sequence: 2,
          displayGeneration: 1,
        }),
      ).toEqual({ kind: "ok" });
      const change = next(viewer.ws, "remote_desktop_event");
      expect(
        await viewer.request({
          kind: "clipboard_sync",
          enabled: true,
          leaseId,
          displayGeneration: 1,
          grantEpoch,
          syncId: 7,
        }),
      ).toEqual({ kind: "ok" });
      events.event({ kind: "clipboard_text", text: "模拟复制", syncId: 1 });
      expect((await change).event).toMatchObject({
        kind: "clipboard_text",
        text: "模拟复制",
        syncId: 7,
      });
      media.sendMessage("ack:2");
      const input = receiver.createDataChannel(REMOTE_DESKTOP_INPUT_PREFIX + channelId);
      let reply: unknown;
      input.onMessage((msg) => {
        if (typeof msg === "string") reply = JSON.parse(msg);
      });
      await vi.waitFor(() => expect(input.isOpen()).toBe(true));
      const inputEvent = {
        displayGeneration: 1,
        inputSeq: 1,
        grantEpoch,
        input: { kind: "scroll" as const, x: 1, y: 0, buttons: 0, dx: -97, dy: 2 },
      };
      input.sendMessage(JSON.stringify(inputEvent));
      await vi.waitFor(() =>
        expect(reply).toMatchObject({ leaseId, grantEpoch, success: true, inputSeq: 1 }),
      );
      expect(await viewer.request({ kind: "input", leaseId, ...inputEvent })).toEqual({
        kind: "ok",
      });
      expect(capture.input).toHaveBeenCalledOnce();
      expect(capture.input).toHaveBeenCalledWith(inputEvent.input);
      const access = await viewer.request({
        kind: "relay",
        leaseId,
        failedPeerId: "direct",
        displayGeneration: 1,
      });
      if (access.kind !== "relay") throw new Error("missing ticket");
      const relayClosed = new Promise<void>((resolve) => {
        relay.httpServer.once("upgrade", (_req, socket) => socket.once("close", () => resolve()));
      });
      const http = fetch(
        url.replace("ws:", "http:") + "/api/remote-desktop-streams/" + access.streamId,
        {
          headers: { ...browser.headers, "x-desktop-ticket": access.ticket },
          signal: AbortSignal.timeout(4000),
        },
      );
      await vi.waitFor(() => {
        expect(capture.capture).toHaveBeenLastCalledWith(
          expect.objectContaining({
            maxHeight: 1440,
            bitrate: 6_000_000,
            refineBitrate: 10_800_000,
          }),
        );
      });
      events.packet({ ...key, keyframe: false });
      events.packet(config);
      events.packet(key);
      const response = await http;
      const reader = response.body!.getReader();
      const start = encodeDevicePreviewH264HttpPacket({ ...config, packetSequence: 4 });
      expect((await reader.read()).value!.subarray(0, start.length)).toEqual(start);
      expect(
        await viewer.request({
          kind: "display_ack",
          leaseId,
          source: "relay",
          sequence: 5,
          displayGeneration: 1,
        }),
      ).toEqual({ kind: "ok" });
      // A healthy upgrade must transfer the displayed leg before HTTP
      // closes, without dropping the clipboard grant in between.
      expect(
        await viewer.request({
          kind: "clipboard_sync",
          enabled: true,
          leaseId,
          displayGeneration: 1,
          grantEpoch,
          syncId: 8,
        }),
      ).toEqual({ kind: "ok" });
      capture.resync.mockClear();
      const upgrade = receiver.createDataChannel(REMOTE_DESKTOP_MEDIA_PREFIX + channelId);
      const upgradeFrame = vi.fn();
      upgrade.onMessage(upgradeFrame);
      await vi.waitFor(() => expect(capture.resync).toHaveBeenCalled(), { timeout: 2000 });
      events.packet(config);
      events.packet(key);
      await vi.waitFor(() => expect(upgradeFrame).toHaveBeenCalled());
      expect(
        await viewer.request({
          kind: "display_ack",
          leaseId,
          source: "p2p",
          sequence: 7,
          displayGeneration: 1,
        }),
      ).toEqual({ kind: "ok" });
      upgrade.sendMessage("ack:7");
      await reader.cancel();
      await relayClosed;
      expect(
        await viewer.request({
          kind: "input",
          leaseId,
          ...inputEvent,
          inputSeq: 2,
          input: { kind: "key", keysym: 0xff09, down: false },
        }),
      ).toEqual({ kind: "ok" });
      expect(capture.clipboardSync).toHaveBeenLastCalledWith(2);
      const copied = next(viewer.ws, "remote_desktop_event");
      events.event({ kind: "clipboard_text", text: "after handoff", syncId: 2 });
      expect((await copied).event).toMatchObject({ kind: "clipboard_text", syncId: 8 });
      // Text always takes the authenticated control route, even when the
      // picture is direct. A repeated sequence must execute only once.
      const edit = {
        ...inputEvent,
        inputSeq: 3,
        input: { kind: "text" as const, text: "中文🙂", clipboard: false },
      };
      expect(await viewer.request({ kind: "input", leaseId, ...edit })).toEqual({ kind: "ok" });
      expect(await viewer.request({ kind: "input", leaseId, ...edit })).toEqual({ kind: "ok" });
      expect(capture.typeUnicode).toHaveBeenCalledExactlyOnceWith("中文🙂", expect.any(Function));
      const paste = {
        ...edit,
        inputSeq: 4,
        input: { kind: "text" as const, text: "跨机", clipboard: true, syncId: 8 },
      };
      expect(await viewer.request({ kind: "input", leaseId, ...paste })).toEqual({
        kind: "ok",
      });
      expect(capture.input).toHaveBeenLastCalledWith({ ...paste.input, syncId: 2 });
      expect(
        await viewer.request({
          kind: "clipboard_sync",
          leaseId,
          grantEpoch,
          displayGeneration: 1,
          syncId: 9,
          enabled: false,
        }),
      ).toEqual({ kind: "ok" });
      expect(await viewer.request({ kind: "input", leaseId, ...paste, inputSeq: 5 })).toMatchObject(
        { kind: "error" },
      );
      const upgradedInput = receiver.createDataChannel(REMOTE_DESKTOP_INPUT_PREFIX + channelId);
      await vi.waitFor(() => expect(upgradedInput.isOpen()).toBe(true));
      upgradedInput.sendMessage(JSON.stringify({ ...paste, inputSeq: 5 }));
      await vi.waitFor(() => expect(upgradedInput.isOpen()).toBe(false));
      expect(capture.input.mock.calls.filter(([i]) => i.kind === "text")).toHaveLength(1);
      expect(grant.desktopVersion).toBe(6);
      const starts = capture.capture.mock.calls.length;
      expect(await viewer.request({ kind: "background", leaseId, revision: 1 })).toEqual({
        kind: "ok",
      });
      expect(
        await viewer.request({ kind: "input", leaseId, ...inputEvent, inputSeq: 6 }),
      ).toMatchObject({ code: "forbidden" });
      expect(
        await viewer.request({
          kind: "foreground",
          leaseId,
          revision: 2,
          continuity: {
            source: "p2p",
            locked: false,
            displayGeneration: 1,
            first: 7,
            sequence: 7,
          },
        }),
      ).toMatchObject({
        kind: "authorized",
        platform: "darwin",
        desktopVersion: 6,
        controller: true,
        display: { displayGeneration: 1 },
      });
      expect(capture.capture).toHaveBeenCalledTimes(starts);
      expect(await viewer.request({ kind: "quality", leaseId, quality: "balanced" })).toEqual({
        kind: "ok",
      });
      expect(capture.capture).toHaveBeenLastCalledWith(
        expect.objectContaining({ maxHeight: 1080 }),
      );
      expect(
        await viewer.request({ kind: "background", leaseId, revision: 3, immediate: true }),
      ).toEqual({ kind: "ok" });
      expect(await viewer.request({ kind: "foreground", leaseId, revision: 4 })).toMatchObject({
        kind: "authorized",
        platform: "darwin",
        controller: true,
        display: { displayGeneration: 2 },
      });
      expect(await viewer.request({ kind: "relay", leaseId, displayGeneration: 1 })).toMatchObject({
        code: "expired",
      });
      expect(await viewer.request({ kind: "relay", leaseId, displayGeneration: 2 })).toMatchObject({
        kind: "relay",
      });
    } finally {
      life.abort();
      sender.close();
      receiver.close();
    }
  }, 15000);
  it("delivers a framed picture through both one-time tickets and revokes on unbind", async () => {
    const viewer = await client("a");
    const other = await client("b");
    const observed: string[] = [];
    other.ws.on("message", (raw) => observed.push(raw.toString()));
    const grant = await viewer.request(auth);
    if (grant.kind !== "authorized") throw new Error("not authorized");
    const { leaseId, grantEpoch } = grant;
    const access = await viewer.request({ kind: "relay", leaseId, displayGeneration: 1 });
    if (access.kind !== "relay") throw new Error("no ticket");
    const path = url.replace("ws:", "http:") + "/api/remote-desktop-streams/" + access.streamId;
    const headers = { ...browser.headers, "x-desktop-ticket": access.ticket };
    expect((await fetch(path)).status).toBe(401);
    expect((await fetch(path, { headers: { ...browser.headers } })).status).toBe(404);
    const http = fetch(path, { headers, signal: AbortSignal.timeout(5000) });
    await vi.waitFor(() =>
      expect(capture.capture).toHaveBeenCalledWith(
        expect.objectContaining({ maxHeight: 1440, bitrate: 6_000_000 }),
      ),
    );
    events.packet(config);
    events.packet(key);
    const response = await http;
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-accel-buffering")).toBe("no");
    expect(response.headers.get("x-remote-desktop-format")).toBe("h264_annex_b");
    const reader = response.body!.getReader();
    const expected = Buffer.concat([
      encodeDevicePreviewH264HttpPacket({ ...config, packetSequence: 1 }),
      encodeDevicePreviewH264HttpPacket({ ...key, packetSequence: 2 }),
    ]);
    let got = Buffer.alloc(0);
    while (got.length < expected.length) got = Buffer.concat([got, (await reader.read()).value!]);
    expect(got).toEqual(expected);
    expect((await fetch(path, { headers })).status).toBe(404);
    expect(ticket).toBeTruthy();
    await expect(connect("/proxy-desktop", true, { "x-desktop-ticket": ticket })).rejects.toThrow(
      "401",
    );
    expect(observed.join("")).not.toContain(leaseId);
    expect(observed.join("")).not.toContain("sample");
    expect(await other.request({ kind: "claim", leaseId })).toMatchObject({ code: "expired" });
    expect(
      await viewer.request({
        kind: "display_ack",
        leaseId,
        source: "relay",
        displayGeneration: 1,
        sequence: 2,
      }),
    ).toEqual({ kind: "ok" });
    const input = {
      kind: "input",
      displayGeneration: 1,
      leaseId,
      grantEpoch,
      inputSeq: 1,
      input: { kind: "shortcut", keys: [0xffeb, 0xff09] },
    } as const;
    for (let i = 0; i < 2; i++)
      expect(
        await viewer.request({ ...input, input: { ...input.input, keys: [...input.input.keys] } }),
      ).toEqual({ kind: "ok" });
    expect(capture.input).toHaveBeenCalledTimes(1);
    expect(capture.input).toHaveBeenCalledWith(input.input);
    viewer.ws.close();
    await vi.waitFor(() => expect(capture.close).toHaveBeenCalledOnce());
    await expect(reader.read()).rejects.toThrow();
  });
});
