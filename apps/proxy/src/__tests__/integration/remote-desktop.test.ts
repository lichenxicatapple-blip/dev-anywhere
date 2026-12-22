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
const auth = { kind: "auth", username: "fixture", password: "sample", quality: "auto" } as const;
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
      origin: secure ? url.replace("ws:", "https:") : undefined,
    });
    sockets.push(ws);
    await once(ws, "open");
    return ws;
  }
  async function register(supported: boolean, versions = [1, 2, 3, 4, 5]) {
    const ws = await connect("/proxy?token=p");
    const registered = next(ws, "proxy_register_response");
    ws.send(
      serializeControl({
        type: "proxy_register",
        protocolVersion: 5,
        proxyId,
        proxyVersion: "0.19.5",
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
        resumable: true,
        legacyResumable: false,
        probe: async () => ({ kind: "probe", state: "ready", username: "fixture" }),
        open: async (_, hooks) => {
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
  async function client(id: string, secure = true, version = 1) {
    const ws = await connect("/client?token=c", secure);
    const registration = next(ws, "client_register_response");
    ws.send(
      serializeControl({
        type: "client_register",
        protocolVersion: 5,
        clientId: id,
        browserName: "Safari",
        osName: "macOS",
        deviceKind: "desktop",
      }),
    );
    expect((await registration).remoteDesktopVersions).toEqual([1, 2, 3, 4, 5]);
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
            ...(version > 1 ? { remoteDesktopVersions: [1, 2, 3, 4, 5].slice(0, version) } : {}),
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
      proxyToken: "p",
    });
    await new Promise<void>((resolve) => relay.httpServer.listen(0, "127.0.0.1", resolve));
    const address = relay.httpServer.address();
    if (!address || typeof address === "string") throw new Error("no port");
    url = `ws://127.0.0.1:${address.port}`;
    await register(true);
  });
  afterEach(async () => {
    manager?.dispose();
    for (const ws of sockets.splice(0)) ws.terminate();
    await relay.close();
    rmSync(dir, { recursive: true, force: true });
  });
  it("does not carry capabilities over to a new main socket or accept insecure viewers", async () => {
    const first = await client("first");
    expect(await first.request({ kind: "probe" })).toMatchObject({ state: "ready" });
    const other = await client("other", false);
    expect(await other.request({ kind: "probe" })).toMatchObject({ code: "insecure" });
    await register(false);
    expect(await first.request({ kind: "probe" })).toEqual({ kind: "error", code: "unsupported" });
  });
  it("negotiates v2 for a v3 browser on a v2 developer machine", async () => {
    await register(true, [1, 2]);
    const viewer = await client("legacy", true, 3);
    const grant = await viewer.request(auth);
    if (grant.kind !== "authorized") throw new Error("missing grant");
    expect(grant.desktopVersion).toBeUndefined();
    expect(grant.display).toBeDefined();
    const { leaseId } = grant;
    expect(await viewer.request({ kind: "quality", leaseId, quality: "balanced" })).toMatchObject({
      code: "protocol",
    });
    expect(await viewer.request({ kind: "pause", leaseId })).toEqual({ kind: "ok" });
  });
  it.each([3, 5])("fences input on a v%i Relay display switch", async (version) => {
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
    capture.preciseScroll = true;
    capture.selectDisplay.mockImplementationOnce(async (activeDisplayId) => {
      events.event({ kind: "displays", layout: { ...layout, activeDisplayId } });
      return true;
    });
    const viewer = await client("monitors", true, version);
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
          headers: { Authorization: "Bearer c", "x-desktop-ticket": offer.ticket },
          signal: AbortSignal.timeout(5000),
        },
      );
      await vi.waitFor(() => expect(capture.capture).toHaveBeenCalled());
      events.packet(config);
      events.packet(key);
      const reader = (await http).body!.getReader();
      const expected = Buffer.concat([
        encodeDevicePreviewH264HttpPacket({ ...config, packetSequence: displayGeneration * 2 - 1 }),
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
    const intent =
      version === 5
        ? { kind: "scroll" as const, ...point, dx: -2, dy: 160 }
        : { kind: "pointer" as const, ...point };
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
  });
  it.each([1, 2, 3, 4, 5])(
    "streams a large IDR and ordered input on native DataChannels, then reopens Relay from a fresh IDR (v%s)",
    async (protocol) => {
      const v2 = protocol >= 2,
        v3 = protocol >= 3;
      capture.preciseScroll = true;
      const viewer = await client("native", true, protocol);
      const grant = await viewer.request(auth);
      if (grant.kind !== "authorized") throw new Error("missing grant");
      const { leaseId, grantEpoch } = grant;
      if (protocol === 5) expect(grant.preciseScroll).toBe(true);
      else expect(grant).not.toHaveProperty("preciseScroll");
      if (v2)
        expect(grant.display).toEqual({
          displayGeneration: 1,
          unicodeInput: "ready",
          locked: false,
        });
      else expect(grant.display).toBeUndefined();
      const channelId = v2 ? leaseId + ".1" : leaseId;
      const version = v2 ? { displayGeneration: 1 } : {};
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
              true,
              ...(v2
                ? [
                    expect.objectContaining({
                      maxHeight: v3 ? 1440 : 1080,
                      bitrate: v3 ? 10_000_000 : 8_000_000,
                    }),
                  ]
                : []),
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
        if (v2) {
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
        }
        media.sendMessage("ack:2");
        const input = receiver.createDataChannel(REMOTE_DESKTOP_INPUT_PREFIX + channelId);
        let reply: unknown;
        input.onMessage((msg) => {
          if (typeof msg === "string") reply = JSON.parse(msg);
        });
        await vi.waitFor(() => expect(input.isOpen()).toBe(true));
        const inputEvent = {
          ...version,
          inputSeq: 1,
          grantEpoch,
          input:
            protocol === 5
              ? { kind: "scroll" as const, x: 1, y: 0, buttons: 0, dx: -97, dy: 2 }
              : { kind: "key" as const, keysym: 0xff09, down: true },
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
          ...version,
        });
        if (access.kind !== "relay") throw new Error("missing ticket");
        const relayClosed = new Promise<void>((resolve) => {
          relay.httpServer.once("upgrade", (_req, socket) => socket.once("close", () => resolve()));
        });
        const http = fetch(
          url.replace("ws:", "http:") + "/api/remote-desktop-streams/" + access.streamId,
          {
            headers: { Authorization: "Bearer c", "x-desktop-ticket": access.ticket },
            signal: AbortSignal.timeout(4000),
          },
        );
        await vi.waitFor(() => {
          if (v2)
            expect(capture.capture).toHaveBeenLastCalledWith(
              true,
              expect.objectContaining({
                maxHeight: v3 ? 1440 : 1080,
                bitrate: v3 ? 6_000_000 : 4_500_000,
                refineBitrate: v3 ? 10_800_000 : 10_000_000,
              }),
            );
          else expect(capture.capture).toHaveBeenLastCalledWith(false);
        });
        events.packet({ ...key, keyframe: false });
        events.packet(config);
        events.packet(key);
        const response = await http;
        const reader = response.body!.getReader();
        const start = encodeDevicePreviewH264HttpPacket({ ...config, packetSequence: 4 });
        expect((await reader.read()).value!.subarray(0, start.length)).toEqual(start);
        if (v2) {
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
          expect(capture.typeUnicode).toHaveBeenCalledExactlyOnceWith(
            "中文🙂",
            expect.any(Function),
          );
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
          expect(
            await viewer.request({ kind: "input", leaseId, ...paste, inputSeq: 5 }),
          ).toMatchObject({ kind: "error" });
          const upgradedInput = receiver.createDataChannel(REMOTE_DESKTOP_INPUT_PREFIX + channelId);
          await vi.waitFor(() => expect(upgradedInput.isOpen()).toBe(true));
          upgradedInput.sendMessage(JSON.stringify({ ...paste, inputSeq: 5 }));
          await vi.waitFor(() => expect(upgradedInput.isOpen()).toBe(false));
          expect(capture.input.mock.calls.filter(([i]) => i.kind === "text")).toHaveLength(1);
          if (v3) {
            expect(grant.desktopVersion).toBe(protocol);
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
              desktopVersion: protocol,
              controller: true,
              display: { displayGeneration: 1 },
            });
            expect(capture.capture).toHaveBeenCalledTimes(starts);
            expect(await viewer.request({ kind: "quality", leaseId, quality: "balanced" })).toEqual(
              { kind: "ok" },
            );
            expect(capture.capture).toHaveBeenLastCalledWith(
              true,
              expect.objectContaining({ maxHeight: 1080 }),
            );
          }
          expect(
            await viewer.request(
              v3
                ? { kind: "background", leaseId, revision: 3, immediate: true }
                : { kind: "pause", leaseId },
            ),
          ).toEqual({ kind: "ok" });
          expect(
            await viewer.request(
              v3 ? { kind: "foreground", leaseId, revision: 4 } : { kind: "resume", leaseId },
            ),
          ).toMatchObject({
            kind: "authorized",
            controller: true,
            display: { displayGeneration: 2 },
          });
          expect(
            await viewer.request({ kind: "relay", leaseId, displayGeneration: 1 }),
          ).toMatchObject({ code: "expired" });
          expect(
            await viewer.request({ kind: "relay", leaseId, displayGeneration: 2 }),
          ).toMatchObject({ kind: "relay" });
        }
        if (!v2) await reader.cancel().catch(() => {});
      } finally {
        life.abort();
        sender.close();
        receiver.close();
      }
    },
    15000,
  );
  it("delivers a framed picture through both one-time tickets and revokes on unbind", async () => {
    const viewer = await client("a");
    const other = await client("b");
    const observed: string[] = [];
    other.ws.on("message", (raw) => observed.push(raw.toString()));
    const grant = await viewer.request(auth);
    if (grant.kind !== "authorized") throw new Error("not authorized");
    const { leaseId, grantEpoch } = grant;
    const access = await viewer.request({ kind: "relay", leaseId });
    if (access.kind !== "relay") throw new Error("no ticket");
    const path = url.replace("ws:", "http:") + "/api/remote-desktop-streams/" + access.streamId;
    const headers = { Authorization: "Bearer c", "x-desktop-ticket": access.ticket };
    expect((await fetch(path)).status).toBe(401);
    expect((await fetch(path, { headers: { Authorization: "Bearer c" } })).status).toBe(404);
    const http = fetch(path, { headers, signal: AbortSignal.timeout(5000) });
    await vi.waitFor(() => expect(capture.capture).toHaveBeenCalledWith(false));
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
    const input = {
      kind: "input",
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
