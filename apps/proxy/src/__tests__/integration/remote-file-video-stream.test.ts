import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { get } from "node:http";
import { readFile, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { createRelayServer, type RelayServer } from "@dev-anywhere/relay/server";
import { createLogger } from "@dev-anywhere/shared/logger";
import {
  decodeFileStreamFrame,
  FILE_TUNNEL_HEALTH_PATH,
  FILE_TUNNEL_HEALTH_HEADER,
  RELAY_CONTROL_PROTOCOL_VERSION,
  RelayControlSchema,
  serializeControl,
  type RelayControlMessage,
} from "@dev-anywhere/shared";
import { RemoteFileStreamManager } from "#src/serve/remote-file-stream.js";
import type { RelayConnection } from "#src/serve/relay-connection.js";
import type { SessionManager } from "#src/serve/session-manager.js";
import { CloudflareFileTunnel } from "#src/serve/cloudflare-file-tunnel.js";
import { FileUploadReceiver } from "#src/serve/file-upload-receiver.js";
import { CloudflaredLocator } from "#src/serve/preview/cloudflared-locator.js";
import { createChildProcessFake, createSessionManagerFake } from "../unit/test-fakes.js";

function waitForControl(ws: WebSocket, type: RelayControlMessage["type"]) {
  return new Promise<RelayControlMessage>((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off("message", onMessage);
      reject(new Error(`Timed out waiting for ${type}`));
    }, 3000);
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
  let legacyProxy: boolean;
  let holdStreams: boolean;
  let bytesRead: number;
  let proxyControls: RelayControlMessage[];
  const contents = Buffer.from("0123456789abcdefghijklmnopqrstuvwxyz");

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "dev-anywhere-video-stream-"));
    writeFileSync(join(dir, "video.mp4"), contents);
    legacyProxy = false;
    holdStreams = false;
    bytesRead = 0;
    proxyControls = [];
    vi.stubEnv("DEV_ANYWHERE_RELAY_FILE_BITS_PER_SECOND", undefined);
    relay = createRelayServer({
      port: 0,
      heartbeatInterval: 60_000,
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
    manager = new RemoteFileStreamManager({
      relayConnection: {
        sendRaw(raw: string) {
          if (legacyProxy) {
            const msg = JSON.parse(raw) as Record<string, unknown>;
            delete msg.statusCode;
            delete msg.contentRange;
            delete msg.flowControl;
            raw = JSON.stringify(msg);
          }
          proxy.send(raw);
        },
        sendBinary(data: Uint8Array) {
          bytesRead += decodeFileStreamFrame(data)?.data.byteLength ?? 0;
          proxy.send(data);
        },
      } as unknown as RelayConnection,
      sessionManager,
    });
    proxy.on("message", (data, binary) => {
      if (binary) return;
      const parsed = RelayControlSchema.safeParse(JSON.parse(data.toString()));
      if (!parsed.success) return;
      const msg = parsed.data;
      proxyControls.push(msg);
      if (msg.type === "remote_file_metadata_request") manager.metadata(msg);
      if (msg.type === "remote_file_stream_request" && !holdStreams) {
        const request = { ...msg };
        if (legacyProxy) {
          delete request.range;
          delete request.head;
          delete request.flowControl;
        }
        manager.start(request);
      }
      if (msg.type === "remote_file_stream_cancel") manager.cancel(msg);
      if (msg.type === "remote_file_stream_ack") manager.acknowledge(msg);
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
    vi.unstubAllEnvs();
    manager?.cancelAll();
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

  it("reports an unavailable file tunnel when the development machine lacks cloudflared", async () => {
    const locator = new CloudflaredLocator({ findCandidates: () => [] });
    const sendRaw = vi.fn();
    const startTunnel = vi.fn();
    const tunnel = new CloudflareFileTunnel(
      sessionManager,
      { sendRaw },
      new FileUploadReceiver(),
      locator,
      startTunnel,
    );
    try {
      await tunnel.issue({
        type: "remote_file_tunnel_request",
        requestId: "missing-bin",
        sessionId: "s1",
        transfer: { direction: "download", path: "video.mp4" },
      });
      expect(startTunnel).not.toHaveBeenCalled();
      expect(JSON.parse(sendRaw.mock.calls[0]![0])).toMatchObject({
        type: "remote_file_tunnel_response",
        error: expect.any(String),
      });
    } finally {
      await tunnel.close();
    }
  });

  it("negotiates file-scoped tunnel grants and transfers bytes without the Relay file socket", async () => {
    let localOrigin = "";
    let starts = 0;
    const publicUrl = "https://test-files.trycloudflare.com";
    const locator = new CloudflaredLocator();
    vi.spyOn(locator, "inspect").mockResolvedValue({
      capability: { available: true, command: "cloudflared" },
      command: "cloudflared",
      env: {},
    });
    const tunnel = new CloudflareFileTunnel(
      sessionManager,
      { sendRaw: (raw) => proxy.send(raw) },
      new FileUploadReceiver(),
      locator,
      (options) => {
        starts++;
        localOrigin = options.originUrl;
        return {
          child: createChildProcessFake(),
          stop: async () => {},
          getOutput: () => "",
          publicUrl: Promise.resolve(publicUrl),
          publicReady: Promise.resolve(publicUrl),
          connectionReady: Promise.resolve(),
        };
      },
    );
    proxy.on("message", (data) => {
      const message = RelayControlSchema.parse(JSON.parse(data.toString()));
      if (message.type === "remote_file_tunnel_warm") tunnel.setWarm(message.enabled);
      if (message.type === "remote_file_tunnel_request") void tunnel.issue(message);
    });
    const negotiate = (url: string) =>
      fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ transport: "cloudflare" }),
      });
    let path: string | undefined;
    try {
      const scope = {
        proxyId: "video-proxy",
        bindingId: relay.registry.getClientBinding("video-client")!.bindingId,
      };
      const advertised = waitForControl(client, "remote_file_tunnel_endpoint");
      client.send(
        serializeControl({ type: "remote_file_tunnel_preference", scope, enabled: true }),
      );
      expect(await advertised).toMatchObject({ origin: publicUrl, scope });
      expect(starts).toBe(1);
      const health = await fetch(localOrigin + FILE_TUNNEL_HEALTH_PATH, { method: "HEAD" });
      expect(health.status).toBe(204);
      expect(health.headers.get(FILE_TUNNEL_HEALTH_HEADER)).toBe("1");
      const preview = await negotiate(await issueUrl());
      expect(preview.status).toBe(200);
      const previewUrl = (await preview.json()).url.replace(publicUrl, localOrigin);
      const previewRange = await fetch(previewUrl, { headers: { range: "bytes=2-5" } });
      expect(previewRange.status).toBe(206);
      expect(previewRange.headers.get("content-type")).toBe("video/mp4");
      expect(previewRange.headers.get("content-disposition")).toMatch(/^inline;/);
      expect(Buffer.from(await previewRange.arrayBuffer())).toEqual(contents.subarray(2, 6));
      expect((await negotiate(origin + "/api/remote-files/unknown")).status).toBe(404);
      const download = await negotiate(await issueUrl("video.mp4", "download"));
      expect(download.status).toBe(200);
      const downloadUrl = (await download.json()).url.replace(publicUrl, localOrigin);
      expect((await fetch(localOrigin + "/files/invalid")).status).toBe(404);
      expect(
        (await fetch(downloadUrl, { method: "HEAD" })).headers.get("content-disposition"),
      ).toMatch(/^attachment;/);
      expect(Buffer.from(await (await fetch(downloadUrl)).arrayBuffer())).toEqual(contents);
      const range = await fetch(downloadUrl, { headers: { range: "bytes=2-5" } });
      expect(range.status).toBe(206);
      expect(await range.text()).toBe(contents.subarray(2, 6).toString());
      const issued = waitForControl(client, "remote_file_upload_url_response");
      client.send(
        serializeControl({
          type: "remote_file_upload_url_request",
          requestId: "upload-url",
          sessionId: "s1",
          kind: "file",
          fileName: "data.bin",
          mimeType: "application/octet-stream",
          size: contents.length,
        }),
      );
      const msg = await issued;
      if (msg.type !== "remote_file_upload_url_response" || !msg.uploadUrl)
        throw new Error("Missing upload URL");
      const upload = await negotiate(origin + msg.uploadUrl);
      expect(upload.status).toBe(200);
      const uploadUrl = (await upload.json()).url.replace(publicUrl, localOrigin);
      expect((await fetch(uploadUrl)).status).toBe(405);
      expect((await fetch(uploadUrl, { method: "HEAD" })).headers.get("x-file-upload")).toBe(
        "ready",
      );
      const write = (offset: number, body: Buffer) =>
        fetch(uploadUrl + "?offset=" + offset, { method: "POST", body: Uint8Array.from(body) });
      expect((await write(1, contents)).status).toBe(409);
      expect((await (await write(0, contents.subarray(0, 3))).json()).bytes).toBe(3);
      expect((await (await write(3, contents.subarray(3))).json()).bytes).toBe(contents.length);
      const finish = () => fetch(uploadUrl + "?finish", { method: "POST" }).then((r) => r.json());
      const receipt = await finish();
      path = receipt.path;
      expect(await finish()).toEqual(receipt);
      expect(await readFile(path!)).toEqual(contents);
      const cancelled = await negotiate(origin + msg.uploadUrl);
      const cancelUrl = (await cancelled.json()).url.replace(publicUrl, localOrigin);
      await fetch(cancelUrl + "?offset=0", { method: "POST", body: "abc" });
      expect((await fetch(cancelUrl, { method: "DELETE" })).status).toBe(204);
      expect((await fetch(cancelUrl + "?finish", { method: "POST" })).status).toBe(404);
      expect(starts).toBe(1);
      expect(bytesRead).toBe(0);
      expect(proxyControls.some((msg) => msg.type === "remote_file_upload_stream_request")).toBe(
        false,
      );
    } finally {
      await tunnel.close();
      if (path) await unlink(path);
    }
  });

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
    expect(res.headers.get("content-range")).toBe(`bytes */${contents.length}`);
    expect(res.headers.get("content-length")).toBe("0");
    expect(await res.text()).toBe("");
    expect(bytesRead).toBe(0);
  });

  it("answers HEAD without opening a file stream and ignores Range on HEAD", async () => {
    const res = await fetch(await issueUrl(), { method: "HEAD", headers: { Range: "bytes=0-1" } });
    expect(res.status).toBe(200);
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

  it("keeps a legacy proxy's ignored Range as 200 and sends no chunk credits", async () => {
    legacyProxy = true;
    const res = await fetch(await issueUrl(), { headers: { Range: "bytes=1-3" } });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-range")).toBeNull();
    expect(res.headers.get("accept-ranges")).toBeNull();
    expect(Buffer.from(await res.arrayBuffer())).toEqual(contents);
    expect(proxyControls.some((msg) => msg.type === "remote_file_stream_ack")).toBe(false);
  });

  it("cancels a legacy proxy after HEAD headers instead of waiting for its full file", async () => {
    legacyProxy = true;
    truncateSync(join(dir, "video.mp4"), 64 * 1024 * 1024);
    const res = await fetch(await issueUrl(), {
      method: "HEAD",
      signal: AbortSignal.timeout(3000),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-length")).toBe(String(64 * 1024 * 1024));
    expect(await res.text()).toBe("");
    await vi.waitFor(() =>
      expect(proxyControls.some((msg) => msg.type === "remote_file_stream_cancel")).toBe(true),
    );
    expect(bytesRead).toBeLessThan(64 * 1024 * 1024);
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
      const requested = waitForControl(proxy, "remote_file_stream_request");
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
    const requested = waitForControl(proxy, "remote_file_stream_request");
    const response = fetch(url, { signal: AbortSignal.timeout(3000) });
    const request = await requested;
    if (request.type !== "remote_file_stream_request") throw new Error("Missing stream request");
    proxy.send(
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
