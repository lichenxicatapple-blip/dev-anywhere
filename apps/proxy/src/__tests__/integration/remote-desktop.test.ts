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
import type { DesktopCallbacks } from "#src/serve/remote-desktop/adapter.js";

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
    capture: vi.fn(),
    resync: vi.fn(),
    pause: vi.fn(),
    input: vi.fn(async () => true),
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
  async function register(supported: boolean) {
    const ws = await connect("/proxy?token=p");
    const registered = next(ws, "proxy_register_response");
    ws.send(
      serializeControl({
        type: "proxy_register",
        protocolVersion: 5,
        proxyId,
        proxyVersion: "0.19.5",
        remoteDesktopVersions: supported ? [1] : undefined,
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
        resumable: false,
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
  async function client(id: string, secure = true) {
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
    expect((await registration).remoteDesktopVersions).toEqual([1]);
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
        ws.send(serializeControl({ type: "remote_desktop_request", scope, requestId, action }));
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
  it("streams a large IDR and ordered input on native DataChannels, then reopens Relay from a fresh IDR", async () => {
    const viewer = await client("native");
    const grant = await viewer.request(auth);
    if (grant.kind !== "authorized") throw new Error("missing grant");
    const { leaseId, grantEpoch } = grant;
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
          leaseId,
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
      const media = receiver.createDataChannel(REMOTE_DESKTOP_MEDIA_PREFIX + leaseId);
      const parts: Buffer[] = [];
      let received = 0;
      media.onMessage((data) => {
        if (typeof data === "string") return;
        const bytes = Buffer.from(data as ArrayBuffer);
        parts.push(bytes);
        received += bytes.length;
        media.sendMessage(`rx:${received}`);
      });
      await vi.waitFor(() => expect(capture.capture).toHaveBeenCalledWith(true), { timeout: 4500 });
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
      media.sendMessage("ack:2");
      const input = receiver.createDataChannel(REMOTE_DESKTOP_INPUT_PREFIX + leaseId);
      let reply: unknown;
      input.onMessage((msg) => {
        if (typeof msg === "string") reply = JSON.parse(msg);
      });
      await vi.waitFor(() => expect(input.isOpen()).toBe(true));
      const inputEvent = {
        inputSeq: 1,
        grantEpoch,
        input: { kind: "key" as const, keysym: 0xff09, down: true },
      };
      input.sendMessage(JSON.stringify(inputEvent));
      await vi.waitFor(() =>
        expect(reply).toMatchObject({ leaseId, grantEpoch, success: true, inputSeq: 1 }),
      );
      expect(await viewer.request({ kind: "input", leaseId, ...inputEvent })).toEqual({
        kind: "ok",
      });
      expect(capture.input).toHaveBeenCalledOnce();
      const access = await viewer.request({ kind: "relay", leaseId, failedPeerId: "direct" });
      if (access.kind !== "relay") throw new Error("missing ticket");
      const http = fetch(
        url.replace("ws:", "http:") + "/api/remote-desktop-streams/" + access.streamId,
        {
          headers: { Authorization: "Bearer c", "x-desktop-ticket": access.ticket },
          signal: AbortSignal.timeout(4000),
        },
      );
      await vi.waitFor(() => expect(capture.capture).toHaveBeenLastCalledWith(false));
      events.packet({ ...key, keyframe: false });
      events.packet(config);
      events.packet(key);
      const response = await http;
      const reader = response.body!.getReader();
      const start = encodeDevicePreviewH264HttpPacket({ ...config, packetSequence: 4 });
      expect((await reader.read()).value!.subarray(0, start.length)).toEqual(start);
      await reader.cancel();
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
      input: { kind: "shortcut", keys: [0xffe7, 0xff09] },
    } as const;
    for (let i = 0; i < 2; i++)
      expect(
        await viewer.request({ ...input, input: { ...input.input, keys: [...input.input.keys] } }),
      ).toEqual({ kind: "ok" });
    expect(capture.input).toHaveBeenCalledTimes(1);
    viewer.ws.close();
    await vi.waitFor(() => expect(capture.close).toHaveBeenCalledOnce());
    await expect(reader.read()).rejects.toThrow();
  });
});
