import { localApprover } from "#src/common/local-pairing.js";
import { requestProxyTicket } from "#src/common/device-auth.js";
import { pairDevice } from "#src/common/pair-device.js";
import { once, type EventEmitter } from "node:events";
import { TestBrowser, enrollBrowser, observeRelay } from "./e2ee-fixture.js";
import { ProxyE2ee } from "#src/serve/e2ee.js";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { WebSocket } from "ws";
import { describe, it, afterEach, beforeEach, vi, expect } from "vitest";
import { createRelayServer, type RelayServer } from "@dev-anywhere/relay/server";
import {
  RELAY_CONTROL_PROTOCOL_VERSION,
  DEVICE_PREVIEW_H264_HTTP_PACKET_HEADER_BYTES,
  decodeDevicePreviewH264HttpPacketHeader,
  type DesktopCipher,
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

function next<T extends RelayControlMessage["type"]>(ws: EventEmitter, type: T) {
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
const canary = {
  username: "DesktopUser-Z9h15",
  password: "CanaryPass!99",
  frame: "H264-canary-93bd5",
  copy: "Copy-canary-9fb7a",
  paste: "Paste-canary-bf149",
  text: "Input-canary-ca322",
  probe: "SuggestedUser-FC4be",
  display: "Display-ID-F876f",
  label: "Private display 8b579",
};
const auth = {
  kind: "auth",
  method: "system_password",
  username: canary.username,
  password: canary.password,
  quality: "auto",
} as const;
const config = {
  annexB: Buffer.from([0, 0, 0, 1, 103, 66, 0, 30]),
  configuration: true,
  keyframe: false,
  durationMs: 0,
};
const key = {
  annexB: Buffer.concat([Buffer.from([0, 0, 0, 1, 101, 20]), Buffer.from(canary.frame)]),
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
  let observed: ReturnType<typeof observeRelay>;
  let browser: Awaited<ReturnType<typeof enrollBrowser>>;
  const viewers = new Set<TestBrowser>();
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
    const rekeys = Array.from(viewers, (viewer) => next(viewer, "proxy_online"));
    ws.send(
      serializeControl({
        type: "proxy_register",
        protocolVersion: RELAY_CONTROL_PROTOCOL_VERSION,
        proxyId,
        proxyVersion: "0.20.9",
        remoteDesktopVersions: supported ? versions : undefined,
      }),
    );
    const { connectionId } = await registered;
    const bindings = new ProxyE2ee(
      device,
      (data) => ws.send(data),
      (message) => {
        const parsed = RelayControlSchema.safeParse(message);
        if (!parsed.success) return;
        const msg = parsed.data;
        if (msg.type === "remote_desktop_stream_start") ticket = msg.ticket;
        if (
          msg.type === "remote_desktop_command" ||
          msg.type === "remote_desktop_revoke" ||
          msg.type === "remote_desktop_stream_start"
        )
          local.handle(msg);
      },
    );
    manager = new RemoteDesktopManager(
      {
        sendRawNow: (raw) => {
          if (ws.readyState !== WebSocket.OPEN) return false;
          return bindings.raw(raw);
        },
        getProxyId: () => proxyId,
        desktopCipher: (scope, leaseId) => bindings.desktop(scope, leaseId),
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
          username: canary.probe,
        }),
        open: async (_, hooks) => {
          if (platform === "win32")
            expect(_).toEqual({ method: "access_password", username: "", password: "test-only" });
          else expect(_).toMatchObject({ username: canary.username, password: canary.password });
          events = hooks;
          return capture;
        },
        dispose: () => {},
      },
    );
    const local = manager;
    local.register(connectionId);
    ws.on("close", () => {
      local.disconnect();
      bindings.destroy();
    });
    ws.on("message", (bytes: Buffer, binary) => {
      if (binary) bindings.frame(bytes);
      else bindings.control(JSON.parse(bytes.toString()));
    });
    await Promise.all(rekeys);
  }
  async function client(id: string, secure = true, remoteDesktopVersions = [6]) {
    const session = secure ? browser : await enrollBrowser(url, "c");
    const socket = await connect("/client", secure, session.headers);
    const ws = await new TestBrowser(socket, session).init(id, proxyId, remoteDesktopVersions);
    viewers.add(ws);
    socket.on("close", () => viewers.delete(ws));
    expect(ws.received[0].remoteDesktopVersions).toEqual([6]);
    let n = 0;
    return {
      ws,
      get scope() {
        return ws.scope;
      },
      cipher: (leaseId: string) => ws.secure.desktop(ws.scope, leaseId),
      async request(action: RemoteDesktopAction) {
        const { scope } = ws;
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
    observed = observeRelay(dir);
    relay = createRelayServer({
      port: 0,
      logger: observed.logger,
      dataDir: dir,
      webAssetDir: false,
      clientToken: "c",
    });
    await new Promise<void>((resolve) => relay.httpServer.listen(0, "127.0.0.1", resolve));
    const address = relay.httpServer.address();
    if (!address || typeof address === "string") throw new Error("no port");
    url = `ws://127.0.0.1:${address.port}`;
    browser = await enrollBrowser(url, "c", true);
    const approver = await localApprover(url, "c");
    device = await pairDevice({
      relayUrl: url,
      deviceName: "desktop",
      osName: "macOS",
      requestedProxyId: proxyId,
      timeoutMs: 5000,
      onPending: approver.approve,
    });
    await register(true);
  });
  afterEach(async () => {
    viewers.clear();
    manager?.dispose();
    for (const ws of sockets.splice(0)) ws.terminate();
    await relay.close();
    observed.restore();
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
          { id: canary.display, label: canary.label, width: 1920, height: 1080, primary: false },
        ],
      };
      capture.layout = layout;
      capture.preciseScroll = precise;
      capture.selectDisplay.mockImplementationOnce(async (activeDisplayId) => {
        events.event({ kind: "displays", layout: { ...layout, activeDisplayId } });
        return true;
      });
      const viewer = await client("monitors");
      expect(await viewer.request({ kind: "probe" })).toMatchObject({ username: canary.probe });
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
        while (received.length < expected.length + 32) {
          const { value, done } = await reader.read();
          if (done) break;
          received = Buffer.concat([received, value]);
        }
        expect(
          await decryptRecords(
            received,
            viewer.cipher(leaseId),
            "relay",
            offer.streamId,
            displayGeneration,
          ),
        ).toEqual(expected);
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
          displayId: canary.display,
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
      expect(capture.selectDisplay).toHaveBeenCalledWith(canary.display);
      expect(observed.http().length).toBeGreaterThan(0);
      observed.assertBlind(Object.values(canary));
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
      await vi.waitFor(() => expect(received).toBe(expected.length + 32), { timeout: 3000 });
      const cipher = viewer.cipher(leaseId);
      expect(expected.includes(canary.frame)).toBe(true);
      expect(Buffer.concat(parts).includes(canary.frame)).toBe(false);
      expect(
        (await decryptRecords(Buffer.concat(parts), cipher, "p2p", peer.peerId)).equals(expected),
      ).toBe(true);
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
      events.event({ kind: "clipboard_text", text: canary.copy, syncId: 1 });
      expect((await change).event).toMatchObject({
        kind: "clipboard_text",
        text: canary.copy,
        syncId: 7,
      });
      media.sendMessage("ack:2");
      const input = receiver.createDataChannel(REMOTE_DESKTOP_INPUT_PREFIX + channelId);
      let reply: unknown;
      input.onMessage((msg) => {
        if (typeof msg === "string")
          void cipher.openInput(msg).then((value) => {
            reply = value;
          });
      });
      await vi.waitFor(() => expect(input.isOpen()).toBe(true));
      const inputEvent = {
        displayGeneration: 1,
        inputSeq: 1,
        grantEpoch,
        input: { kind: "scroll" as const, x: 1, y: 0, buttons: 0, dx: -97, dy: 2 },
      };
      input.sendMessage(await cipher.sealInput(inputEvent));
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
      const pair = await readPair(
        reader,
        start.length + encodeDevicePreviewH264HttpPacket({ ...key, packetSequence: 5 }).length,
      );
      expect(observed.http().includes(pair)).toBe(true);
      const restored = await decryptRecords(pair, cipher, "relay", access.streamId);
      expect(restored.subarray(0, start.length)).toEqual(Buffer.from(start));
      expect(restored.includes(canary.frame)).toBe(true);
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
        input: { kind: "text" as const, text: "中文🙂" + canary.text, clipboard: false },
      };
      expect(await viewer.request({ kind: "input", leaseId, ...edit })).toEqual({ kind: "ok" });
      expect(await viewer.request({ kind: "input", leaseId, ...edit })).toEqual({ kind: "ok" });
      expect(capture.typeUnicode).toHaveBeenCalledExactlyOnceWith(
        "中文🙂" + canary.text,
        expect.any(Function),
      );
      const paste = {
        ...edit,
        inputSeq: 4,
        input: { kind: "text" as const, text: "跨机" + canary.paste, clipboard: true, syncId: 8 },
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
      upgradedInput.sendMessage(await cipher.sealInput({ ...paste, inputSeq: 5 }));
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
      observed.assertBlind(Object.values(canary));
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
    const got = await readPair(reader, expected.length);
    expect(await decryptRecords(got, viewer.cipher(leaseId), "relay", access.streamId)).toEqual(
      expected,
    );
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

async function readPair(reader: ReadableStreamDefaultReader<Uint8Array>, plainBytes: number) {
  let received = Buffer.alloc(0);
  while (received.length < plainBytes + 32) {
    const { value, done } = await reader.read();
    if (done) throw new Error("Missing encrypted IDR");
    received = Buffer.concat([received, value]);
  }
  return received;
}
async function decryptRecords(
  bytes: Buffer,
  cipher: DesktopCipher,
  path: "relay" | "p2p",
  streamId: string,
  generation = 1,
) {
  const records: Uint8Array[] = [];
  let offset = 0;
  while (offset < bytes.length) {
    const header = decodeDevicePreviewH264HttpPacketHeader(bytes.subarray(offset), true);
    if (!header) throw new Error("Not a sealed desktop packet");
    offset += DEVICE_PREVIEW_H264_HTTP_PACKET_HEADER_BYTES;
    const annexB = bytes.subarray(offset, offset + header.annexBLength);
    offset += header.annexBLength;
    const packet = await cipher.packet(path, generation, streamId, { ...header, annexB });
    records.push(encodeDevicePreviewH264HttpPacket(packet));
  }
  return Buffer.concat(records);
}
