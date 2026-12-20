import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { get, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { createRelayServer, type RelayServer } from "@dev-anywhere/relay/server";
import { createLogger } from "@dev-anywhere/shared/logger";
import {
  decodeFileStreamFrame,
  encodeFileStreamFrame,
  RELAY_CONTROL_PROTOCOL_VERSION,
  RelayControlSchema,
  serializeControl,
  type RelayControlMessage,
} from "@dev-anywhere/shared";
import { readRemoteFileMetadata, RemoteFileStreamManager } from "#src/serve/remote-file-stream.js";
import type { SessionManager } from "#src/serve/session-manager.js";
import { createSessionManagerFake } from "../unit/test-fakes.js";

function waitForControl(ws: WebSocket, type: RelayControlMessage["type"], timeoutMs = 3000) {
  return new Promise<RelayControlMessage>((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off("message", onMessage);
      reject(new Error(`Timed out waiting for ${type}`));
    }, timeoutMs);
    function onMessage(data: { toString(): string }, binary: boolean) {
      if (binary) return;
      const parsed = RelayControlSchema.safeParse(JSON.parse(data.toString()));
      if (!parsed.success || parsed.data.type !== type) return;
      clearTimeout(timer);
      ws.off("message", onMessage);
      resolve(parsed.data);
    }
    ws.on("message", onMessage);
  });
}

describe("remote video HTTP streaming through the relay and proxy", () => {
  let dir: string;
  let origin: string;
  let relay: RelayServer;
  let proxy: WebSocket;
  let client: WebSocket;
  let manager: RemoteFileStreamManager;
  let sessionManager: SessionManager;
  let fileSocket: WebSocket;
  let holdStreams: boolean;
  let bytesRead: number;
  let proxyControls: RelayControlMessage[];
  const idleMs = 300;
  const contents = Buffer.from("0123456789abcdefghijklmnopqrstuvwxyz");

  function onFileMessage(data: WebSocket.RawData, binary: boolean) {
    if (binary) return;
    const msg = RelayControlSchema.parse(JSON.parse(data.toString()));
    proxyControls.push(msg);
    if (msg.type === "remote_file_stream_request" && !holdStreams) manager.start(msg);
    if (msg.type === "remote_file_stream_cancel") manager.cancel(msg);
    if (msg.type === "remote_file_stream_ack") manager.acknowledge(msg);
  }

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "dev-anywhere-video-stream-"));
    writeFileSync(join(dir, "video.mp4"), contents);
    holdStreams = false;
    bytesRead = 0;
    proxyControls = [];
    vi.stubEnv("DEV_ANYWHERE_RELAY_FILE_BITS_PER_SECOND", undefined);
    relay = createRelayServer({
      port: 0,
      heartbeatInterval: 60_000,
      fileStreamIdleTimeoutMs: idleMs,
      logger: createLogger({ name: "video-stream-test", silent: true }),
      dataDir: join(dir, "data"),
    });
    await new Promise<void>((resolve) => relay.httpServer.listen(0, "127.0.0.1", resolve));
    const address = relay.httpServer.address();
    if (!address || typeof address === "string") throw new Error("Missing relay port");
    origin = `http://127.0.0.1:${address.port}`;
    proxy = new WebSocket(`ws://127.0.0.1:${address.port}/proxy`);
    await once(proxy, "open");
    sessionManager = createSessionManagerFake([
      {
        id: "s1",
        kind: "agent",
        mode: "json",
        provider: "claude",
        state: "idle",
        createdAt: 1,
        updatedAt: 1,
        cwd: dir,
        pid: 1,
      },
    ]);
    proxy.on("message", (data, binary) => {
      if (binary) return;
      const parsed = RelayControlSchema.safeParse(JSON.parse(data.toString()));
      if (parsed.success && parsed.data.type === "remote_file_metadata_request") {
        proxy.send(serializeControl(readRemoteFileMetadata(sessionManager, parsed.data)));
      }
    });
    let response = waitForControl(proxy, "proxy_register_response");
    proxy.send(
      serializeControl({
        type: "proxy_register",
        protocolVersion: RELAY_CONTROL_PROTOCOL_VERSION,
        proxyId: "video-proxy",
        proxyVersion: "0.9.17",
      }),
    );
    await response;
    const ticket = waitForControl(proxy, "remote_file_channel_response");
    proxy.send(serializeControl({ type: "remote_file_channel_request" }));
    const grant = await ticket;
    if (grant.type !== "remote_file_channel_response") throw new Error("Missing file ticket");
    fileSocket = new WebSocket(`ws://127.0.0.1:${address.port}/proxy-files?ticket=${grant.ticket}`);
    await once(fileSocket, "open");
    manager = new RemoteFileStreamManager({
      relayConnection: {
        sendRaw: (raw) => fileSocket.send(raw),
        sendBinary(data) {
          bytesRead += decodeFileStreamFrame(data)?.data.byteLength ?? 0;
          fileSocket.send(data);
        },
      },
      sessionManager,
    });
    fileSocket.on("message", onFileMessage);
    proxy.send(
      JSON.stringify({
        type: "session_sync",
        sessions: [
          { id: "s1", kind: "agent", mode: "json", provider: "claude", cwd: dir, state: "idle" },
        ],
      }),
    );
    await vi.waitFor(() => expect(relay.registry.getProxyForSession("s1")).toBe("video-proxy"));
    client = new WebSocket(`ws://127.0.0.1:${address.port}/client`);
    await once(client, "open");
    response = waitForControl(client, "client_register_response");
    client.send(
      serializeControl({
        type: "client_register",
        protocolVersion: RELAY_CONTROL_PROTOCOL_VERSION,
        clientId: "video-client",
        browserName: "Chrome",
        osName: "macOS",
        deviceKind: "desktop",
      }),
    );
    await response;
    response = waitForControl(client, "proxy_select_response");
    client.send(serializeControl({ type: "proxy_select", proxyId: "video-proxy" }));
    await response;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    manager?.cancelAll();
    fileSocket?.terminate();
    client?.terminate();
    proxy?.terminate();
    await relay?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function issueUrl(path = "video.mp4", disposition: "inline" | "download" = "inline") {
    const response = waitForControl(client, "remote_file_url_response");
    client.send(
      serializeControl({
        type: "remote_file_url_request",
        requestId: "video-url",
        sessionId: "s1",
        path,
        disposition,
      }),
    );
    const msg = await response;
    if (msg.type !== "remote_file_url_response" || !msg.success || !msg.url) {
      throw new Error(`Failed to issue URL: ${JSON.stringify(msg)}`);
    }
    return `${origin}${msg.url}`;
  }

  it("repairs a one-way file socket inside the first HTTP download", async () => {
    const bytes = Buffer.alloc(590 * 1024, 0x5a);
    writeFileSync(join(dir, "video.mp4"), bytes);
    const url = await issueUrl("video.mp4", "download");
    holdStreams = true;
    // Receive control messages but suppress the entire return path, including auto-pong.
    const lostPong = vi.spyOn(fileSocket, "pong").mockImplementation(() => {});
    const replace = waitForControl(proxy, "remote_file_channel_response", 12_000).then(
      async (grant) => {
        if (grant.type !== "remote_file_channel_response") throw new Error("Missing file ticket");
        expect(lostPong).toHaveBeenCalledOnce();
        holdStreams = false;
        fileSocket = new WebSocket(
          origin.replace("http:", "ws:") + "/proxy-files?ticket=" + grant.ticket,
        );
        fileSocket.on("message", onFileMessage);
        await once(fileSocket, "open");
      },
    );
    const [res] = await Promise.all([fetch(url, { signal: AbortSignal.timeout(14_000) }), replace]);
    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer()).equals(bytes)).toBe(true);
    const attempts = proxyControls.filter((msg) => msg.type === "remote_file_stream_request");
    expect(attempts).toHaveLength(2);
    expect(attempts[1].streamId).not.toBe(attempts[0].streamId);
    expect(bytesRead).toBe(bytes.length);
    expect(proxy.readyState).toBe(WebSocket.OPEN);
  }, 15_000);

  it("reuses one inline URL for initial playback, forward and backward seeks", async () => {
    const url = await issueUrl();
    for (const [range, start, end] of [
      ["bytes=0-1", 0, 1],
      ["bytes=24-", 24, 35],
      ["bytes=4-10", 4, 10],
      ["bytes=-4", 32, 35],
    ] as const) {
      const res = await fetch(url, {
        headers: { Range: range },
        signal: AbortSignal.timeout(3000),
      });
      expect(res.status).toBe(206);
      expect(res.headers.get("x-accel-buffering")).toBe("no");
      expect(res.headers.get("content-type")).toBe("video/mp4");
      expect(res.headers.get("content-disposition")).toMatch(/^inline;/);
      expect(res.headers.get("accept-ranges")).toBe("bytes");
      expect(res.headers.get("content-range")).toBe(`bytes ${start}-${end}/${contents.length}`);
      expect(res.headers.get("content-length")).toBe(String(end - start + 1));
      expect(Buffer.from(await res.arrayBuffer())).toEqual(contents.subarray(start, end + 1));
    }
    expect(bytesRead).toBe(25);
  });

  it("uses the current file size when a previously issued URL is opened", async () => {
    const url = await issueUrl();
    writeFileSync(join(dir, "video.mp4"), "changed");
    const res = await fetch(url, { headers: { Range: "bytes=3-999" } });
    expect(res.status).toBe(206);
    expect(res.headers.get("content-range")).toBe("bytes 3-6/7");
    expect(await res.text()).toBe("nged");
  });

  it("keeps a relative file URL bound to its original file after the session changes cwd", async () => {
    const url = await issueUrl();
    const anotherDir = join(dir, "another");
    mkdirSync(anotherDir);
    writeFileSync(join(anotherDir, "video.mp4"), "wrong file");
    sessionManager.getSession("s1")!.cwd = anotherDir;
    const res = await fetch(url, { headers: { Range: "bytes=24-" } });
    expect(res.status).toBe(206);
    expect(res.headers.get("content-range")).toBe("bytes 24-35/36");
    expect(Buffer.from(await res.arrayBuffer())).toEqual(contents.subarray(24));
  });

  it.each([
    "bytes=36-",
    "bytes=5-3",
    "bytes=-0",
    "bytes=1-2,4-5",
    "bytes=NaN-",
    "bytes=0-9007199254740992",
    "bytes=-",
    "items=1-2",
  ])("rejects invalid or unsatisfiable Range %s without reading data", async (range) => {
    const res = await fetch(await issueUrl(), { headers: { Range: range } });
    expect(res.status).toBe(416);
    expect(res.headers.get("x-accel-buffering")).toBe("no");
    expect(res.headers.get("content-range")).toBe(`bytes */${contents.length}`);
    expect(res.headers.get("content-length")).toBe("0");
    expect(await res.text()).toBe("");
    expect(bytesRead).toBe(0);
  });

  it("answers HEAD without opening a file stream and ignores Range on HEAD", async () => {
    const res = await fetch(await issueUrl(), { method: "HEAD", headers: { Range: "bytes=0-1" } });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-accel-buffering")).toBe("no");
    expect(res.headers.get("content-length")).toBe(String(contents.length));
    expect(res.headers.get("accept-ranges")).toBe("bytes");
    expect(res.headers.get("content-range")).toBeNull();
    expect(await res.text()).toBe("");
    expect(bytesRead).toBe(0);
    expect(proxyControls.find((msg) => msg.type === "remote_file_stream_request")).toMatchObject({
      head: true,
    });
  });

  it.each([
    ["webm", "video/webm"],
    ["m4v", "video/mp4"],
    ["mov", "video/quicktime"],
    ["ogv", "video/ogg"],
  ])("returns the correct MIME for %s files", async (extension, mimeType) => {
    writeFileSync(join(dir, `video.${extension}`), contents);
    const res = await fetch(await issueUrl(`video.${extension}`));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe(mimeType);
    expect(Buffer.from(await res.arrayBuffer())).toEqual(contents);
  });

  it("keeps downloads as attachments and streams beyond the credit window", async () => {
    const largeContents = Buffer.alloc(3 * 1024 * 1024 + 17, 42);
    writeFileSync(join(dir, "video.mp4"), largeContents);
    const res = await fetch(await issueUrl("video.mp4", "download"), {
      signal: AbortSignal.timeout(3000),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toMatch(/^attachment;/);
    expect(Buffer.from(await res.arrayBuffer()).equals(largeContents)).toBe(true);
    expect(proxyControls.some((msg) => msg.type === "remote_file_stream_ack")).toBe(true);
  });

  it("returns an empty file and rejects ranges on it without waiting for a chunk", async () => {
    writeFileSync(join(dir, "empty.mp4"), "");
    const url = await issueUrl("empty.mp4");
    const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-length")).toBe("0");
    expect(await res.text()).toBe("");
    const ranged = await fetch(url, { headers: { Range: "bytes=0-" } });
    expect(ranged.status).toBe(416);
    expect(ranged.headers.get("content-range")).toBe("bytes */0");
    expect(await ranged.text()).toBe("");
    expect(bytesRead).toBe(0);
  });

  it.each([0, 3])("cancels only the stalled upstream after headers and %i bytes", async (bytes) => {
    const url = await issueUrl();
    holdStreams = true;
    const requested = waitForControl(fileSocket, "remote_file_stream_request");
    const response = fetch(url, { signal: AbortSignal.timeout(3000) });
    const request = await requested;
    if (request.type !== "remote_file_stream_request") throw new Error("Missing stream request");
    const { streamId } = request;
    const cancelled = waitForControl(fileSocket, "remote_file_stream_cancel");
    fileSocket.send(
      serializeControl({
        type: "remote_file_stream_response",
        streamId,
        sessionId: "s1",
        success: true,
        statusCode: 200,
        mimeType: "video/mp4",
        size: contents.length,
      }),
    );
    if (bytes) fileSocket.send(encodeFileStreamFrame(streamId, 0, contents.subarray(0, bytes)));
    const res = await response;
    expect(res.status).toBe(200);
    expect(res.headers.get("x-accel-buffering")).toBe("no");
    await expect(res.text()).rejects.toMatchObject({ name: "TypeError" });
    expect(await cancelled).toMatchObject({ streamId });
    holdStreams = false;
    expect(await (await fetch(url)).text()).toBe(contents.toString());
  });

  it("does not time out a paused player waiting for downstream drain", async () => {
    const size = 32 * 1024 * 1024;
    truncateSync(join(dir, "video.mp4"), size);
    const url = await issueUrl();
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      get(url, (res) => {
        res.pause();
        resolve(res);
      }).on("error", reject);
    });
    try {
      await vi.waitFor(() => expect(bytesRead).toBeGreaterThan(0));
      await new Promise((resolve) => setTimeout(resolve, idleMs * 2 + 100));
      expect(bytesRead).toBeLessThan(size);
      expect(proxyControls.some((msg) => msg.type === "remote_file_stream_cancel")).toBe(false);
      let received = 0;
      for await (const chunk of response) received += chunk.length;
      expect(received).toBe(size);
    } finally {
      response.destroy();
    }
  });

  it("cancels disk reads when the HTTP consumer disconnects", async () => {
    truncateSync(join(dir, "video.mp4"), 64 * 1024 * 1024);
    const url = await issueUrl();
    await new Promise<void>((resolve, reject) => {
      const request = get(url, (res) => {
        res.pause();
        res.destroy();
        resolve();
      });
      request.on("error", reject);
    });
    await vi.waitFor(() =>
      expect(proxyControls.some((msg) => msg.type === "remote_file_stream_cancel")).toBe(true),
    );
    expect(bytesRead).toBeLessThan(64 * 1024 * 1024);
  });

  it.each([false, true])(
    "ends pending HTTP reads when the proxy disconnects (graceful=%s)",
    async (graceful) => {
      const url = await issueUrl();
      holdStreams = true;
      const requested = waitForControl(fileSocket, "remote_file_stream_request");
      const response = fetch(url, { signal: AbortSignal.timeout(3000) });
      await requested;
      if (graceful)
        proxy.send(serializeControl({ type: "proxy_disconnect", proxyId: "video-proxy" }));
      else proxy.terminate();
      const res = await response;
      expect(res.status).toBe(502);
      expect(await res.json()).toMatchObject({ error: "开发机连接已断开" });
    },
  );

  it("ends an existing HTTP body when a new connection replaces the same proxy", async () => {
    const url = await issueUrl();
    holdStreams = true;
    const requested = waitForControl(fileSocket, "remote_file_stream_request");
    const response = fetch(url, { signal: AbortSignal.timeout(3000) });
    const request = await requested;
    if (request.type !== "remote_file_stream_request") throw new Error("Missing stream request");
    fileSocket.send(
      serializeControl({
        type: "remote_file_stream_response",
        streamId: request.streamId,
        sessionId: "s1",
        success: true,
        statusCode: 200,
        mimeType: "video/mp4",
        size: contents.length,
      }),
    );
    const res = await response;
    expect(res.status).toBe(200);
    const bodyFailure = expect(res.text()).rejects.toMatchObject({ name: "TypeError" });
    const replacement = new WebSocket(`${origin.replace("http:", "ws:")}/proxy`);
    try {
      await once(replacement, "open");
      const registered = waitForControl(replacement, "proxy_register_response");
      replacement.send(
        serializeControl({
          type: "proxy_register",
          protocolVersion: RELAY_CONTROL_PROTOCOL_VERSION,
          proxyId: "video-proxy",
          proxyVersion: "0.9.17",
        }),
      );
      expect(await registered).toMatchObject({ status: "reconnected" });
      await bodyFailure;
    } finally {
      replacement.terminate();
    }
  });
});
