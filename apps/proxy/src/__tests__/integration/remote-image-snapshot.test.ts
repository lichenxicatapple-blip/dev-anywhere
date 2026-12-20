import { once } from "node:events";
import { mkdtempSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import sharp from "sharp";
import { createRelayServer, type RelayServer } from "@dev-anywhere/relay/server";
import { createLogger } from "@dev-anywhere/shared/logger";
import {
  RELAY_CONTROL_PROTOCOL_VERSION,
  RelayControlSchema,
  serializeControl,
  type RelayControlMessage,
} from "@dev-anywhere/shared";
import * as encoder from "#src/serve/image-preview-encoder.js";
import { FileUploadReceiver } from "#src/serve/file-upload-receiver.js";
import { RelayFileChannel } from "#src/serve/relay-file-channel.js";
import { readRemoteFileMetadata, RemoteFileStreamManager } from "#src/serve/remote-file-stream.js";
import { createSessionManagerFake } from "../unit/test-fakes.js";

function request<T extends RelayControlMessage["type"]>(
  socket: WebSocket,
  message: RelayControlMessage,
  expected: T,
): Promise<Extract<RelayControlMessage, { type: T }>> {
  return new Promise((resolve) => {
    function onMessage(data: Buffer) {
      const result = RelayControlSchema.safeParse(JSON.parse(data.toString()));
      if (result.success && result.data.type === expected) {
        socket.off("message", onMessage);
        resolve(result.data as Extract<RelayControlMessage, { type: T }>);
      }
    }
    socket.on("message", onMessage);
    socket.send(serializeControl(message));
  });
}

describe("versioned inline image grants", () => {
  let dir: string, origin: string, path: string, png: Buffer;
  let relay: RelayServer, proxy: WebSocket, client: WebSocket, files: RelayFileChannel;
  const select = () =>
    request(client, { type: "proxy_select", proxyId: "art" }, "proxy_select_response");
  function issue(disposition: "download" | "inline" = "inline", snapshot = true) {
    return request(
      client,
      {
        type: "remote_file_url_request",
        requestId: crypto.randomUUID(),
        sessionId: "s1",
        path: "art.png",
        disposition,
        imageSnapshot: snapshot ? true : undefined,
      },
      "remote_file_url_response",
    );
  }
  beforeEach(async () => {
    vi.stubEnv("DEV_ANYWHERE_RELAY_FILE_BITS_PER_SECOND", undefined);
    dir = realpathSync(mkdtempSync(join(tmpdir(), "da-snapshot-")));
    path = join(dir, "art.png");
    png = await sharp({
      create: {
        width: 400,
        height: 300,
        channels: 4,
        background: { r: 50, g: 70, b: 170, alpha: 0.5 },
      },
    })
      .withIccProfile("p3")
      .png({ compressionLevel: 0 })
      .toBuffer();
    writeFileSync(path, png);
    const sessions = createSessionManagerFake([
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
    relay = createRelayServer({
      port: 0,
      heartbeatInterval: 60_000,
      dataDir: dir,
      logger: createLogger({ name: "image-test", silent: true }),
    });
    relay.httpServer.listen(0, "127.0.0.1");
    await once(relay.httpServer, "listening");
    const address = relay.httpServer.address();
    if (!address || typeof address === "string") throw new Error("No port");
    origin = `http://127.0.0.1:${address.port}`;
    const ws = origin.replace("http:", "ws:");
    proxy = new WebSocket(ws + "/proxy");
    client = new WebSocket(ws + "/client");
    await Promise.all([once(proxy, "open"), once(client, "open")]);
    const protocolVersion = RELAY_CONTROL_PROTOCOL_VERSION;
    await request(
      proxy,
      { type: "proxy_register", protocolVersion, proxyId: "art", proxyVersion: "0.18.6" },
      "proxy_register_response",
    );
    await request(
      client,
      {
        type: "client_register",
        protocolVersion,
        clientId: "reviewer",
        browserName: "Chrome",
        osName: "macOS",
        deviceKind: "desktop",
      },
      "client_register_response",
    );
    await select();
    files = new RelayFileChannel(
      ws,
      {
        sendRawNow: (data) => {
          proxy.send(data);
          return true;
        },
      },
      sessions,
      new FileUploadReceiver(dir),
    );
    const ticket = once(proxy, "message");
    files.request();
    const [raw] = await ticket;
    const grant = RelayControlSchema.parse(JSON.parse(raw.toString()));
    if (grant.type !== "remote_file_channel_response") throw new Error("Missing file ticket");
    files.open(grant.ticket);
    proxy.on("message", (data) => {
      const result = RelayControlSchema.safeParse(JSON.parse(data.toString()));
      if (result.success && result.data.type === "remote_file_metadata_request")
        proxy.send(serializeControl(readRemoteFileMetadata(sessions, result.data)));
    });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    files?.close();
    proxy?.terminate();
    client?.terminate();
    await relay?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("shares one ticket across independent full-size P3, alpha and original requests", async () => {
    const meta = await issue();
    expect(meta).toMatchObject({
      success: true,
      path,
      size: png.length,
      mtimeMs: statSync(path).mtimeMs,
      mimeType: "image/png",
    });
    expect(meta.previewUrl).toBe(meta.url + "?variant=art");
    const [preview, original] = await Promise.all([
      fetch(origin + meta.previewUrl),
      fetch(origin + meta.url),
    ]);
    expect(preview.headers.get("x-file-representation")).toBe("webp95");
    expect(preview.headers.get("accept-ranges")).toBe("none");
    expect(preview.headers.get("content-type")).toBe("image/webp");
    const webp = Buffer.from(await preview.arrayBuffer());
    expect(webp.length).toBeLessThan(png.length * 0.8);
    expect(webp.length).toBe(Number(preview.headers.get("content-length")));
    const metadata = await sharp(webp).metadata();
    expect(metadata).toMatchObject({ width: 400, height: 300, hasAlpha: true });
    expect(metadata.icc?.equals((await sharp(png).metadata()).icc!)).toBe(true);
    expect((await sharp(webp).extractChannel("alpha").raw().toBuffer())[0]).toBe(128);
    expect(original.headers.get("x-file-representation")).toBe("original");
    expect(Buffer.from(await original.arrayBuffer()).equals(png)).toBe(true);
    const range = await fetch(origin + meta.url, { headers: { Range: "bytes=300000-" } });
    expect(range.status).toBe(206);
    expect(Buffer.from(await range.arrayBuffer()).equals(png.subarray(300000))).toBe(true);
  });

  it("refuses unauthorized transformations and fails both old representations on version drift", async () => {
    const meta = await issue();
    for (const query of [
      "?width=42",
      "?variant=raw",
      "?variant=art&variant=art",
      "?variant=art&quality=5",
    ])
      expect((await fetch(origin + meta.url + query)).status).toBe(400);
    for (const init of [{ method: "HEAD" }, { headers: { Range: "bytes=0-1" } }])
      expect((await fetch(origin + meta.previewUrl, init)).status).toBe(400);
    expect((await issue("download")).success).toBe(false);
    for (const disposition of ["download", "inline"] as const) {
      const regular = await issue(disposition, false);
      expect((await fetch(origin + regular.url + "?variant=art")).status).toBe(400);
    }
    writeFileSync(path, "new");
    for (const url of [meta.url, meta.previewUrl]) {
      const response = await fetch(origin + url);
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ errorCode: "OPERATION_CONFLICT" });
    }
    expect((await issue()).previewUrl).toBeUndefined();
  });

  it("marks a bypass as the original in the very same GET", async () => {
    const data = Buffer.alloc(410_000, 42);
    writeFileSync(path, data);
    const meta = await issue();
    const response = await fetch(origin + meta.previewUrl);
    expect(response.headers.get("x-file-representation")).toBe("original");
    expect(Buffer.from(await response.arrayBuffer()).equals(data)).toBe(true);
  });

  it("rejects an overwrite during encoding before sending any WebP headers", async () => {
    const meta = await issue();
    const encode = encoder.encodeImagePreview;
    vi.spyOn(encoder, "encodeImagePreview").mockImplementationOnce(async (...args) => {
      const preview = await encode(...args);
      utimesSync(path, 2, 2);
      return preview;
    });
    const result = await fetch(origin + meta.previewUrl);
    expect(result.status).toBe(409);
    expect(await result.json()).toMatchObject({ errorCode: "OPERATION_CONFLICT" });
  });

  it("truncates an already-started HTTP response before mixed bytes can be accepted", async () => {
    const meta = await issue();
    const blocked = vi
      .spyOn(RemoteFileStreamManager.prototype, "acknowledge")
      .mockReturnValue(false);
    const response = await fetch(origin + meta.url);
    expect(response.status).toBe(200);
    expect(Number(response.headers.get("content-length"))).toBe(png.length);
    await vi.waitFor(() => expect(blocked).toHaveBeenCalledTimes(4));
    const receiver = blocked.mock.contexts[3] as RemoteFileStreamManager;
    const credit = blocked.mock.calls[3]![0];
    blocked.mockRestore();
    writeFileSync(path, Buffer.alloc(png.length, 21));
    utimesSync(path, 1, 1);
    receiver.acknowledge(credit);
    await expect(response.arrayBuffer()).rejects.toThrow();
  });

  it("cancels the actual Proxy stream when a viewer aborts with a full credit window", async () => {
    const meta = await issue();
    const ack = vi.spyOn(RemoteFileStreamManager.prototype, "acknowledge").mockReturnValue(false);
    const cancel = vi.spyOn(RemoteFileStreamManager.prototype, "cancel");
    const controller = new AbortController();
    const response = await fetch(origin + meta.url, { signal: controller.signal });
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    expect((await reader.read()).done).toBe(false);
    await vi.waitFor(() => expect(ack).toHaveBeenCalledTimes(4));
    controller.abort();
    await vi.waitFor(() =>
      expect(cancel).toHaveBeenCalledWith({
        type: "remote_file_stream_cancel",
        streamId: ack.mock.calls[0]![0].streamId,
      }),
    );
    expect(ack).toHaveBeenCalledTimes(4);
  });

  it("rejects an outstanding metadata grant on rebind and ignores the late response", async () => {
    proxy.removeAllListeners("message");
    const pending = once(proxy, "message");
    const failure = request(
      client,
      {
        type: "remote_file_url_request",
        requestId: "old",
        sessionId: "s1",
        path: "art.png",
        disposition: "inline",
        imageSnapshot: true,
      },
      "relay_error",
    );
    const [data] = await pending;
    const { requestId } = JSON.parse(data.toString());
    await select();
    expect(await failure).toMatchObject({ requestId: "old", code: "STALE_BINDING" });
    const received: unknown[] = [];
    client.on("message", (raw) => received.push(JSON.parse(raw.toString())));
    proxy.send(
      serializeControl({
        type: "remote_file_metadata_response",
        requestId,
        sessionId: "s1",
        path,
        success: true,
        size: png.length,
        mtimeMs: statSync(path).mtimeMs,
        mimeType: "image/png",
      }),
    );
    await select();
    expect(received).not.toContainEqual(
      expect.objectContaining({ type: "remote_file_url_response" }),
    );
  });

  it("revokes an image waiting for the file socket without waiting for its reconnect timeout", async () => {
    const meta = await issue();
    // Let the first file channel open, then leave its replacement ticket unused.
    const head = await fetch(origin + meta.url, { method: "HEAD" });
    expect(head.status).toBe(200);
    const replacement = once(proxy, "message");
    files.close();
    await replacement;
    const waiting = once(relay.httpServer, "request");
    const pending = fetch(origin + meta.url);
    await waiting;
    await select();
    expect((await pending).status).toBe(410);
  });

  it("bounds issued image tokens within a binding without evicting downloads", async () => {
    const download = await issue("download", false);
    const first = await issue();
    for (let i = 0; i < 127; i++) await issue();
    const latest = await issue();
    expect((await fetch(origin + first.url, { method: "HEAD" })).status).toBe(404);
    expect((await fetch(origin + latest.url, { method: "HEAD" })).status).toBe(200);
    expect((await fetch(origin + download.url, { method: "HEAD" })).status).toBe(200);
  });

  it("revokes active and issued tickets on reselecting even the same machine", async () => {
    const meta = await issue();
    const start = vi.spyOn(RemoteFileStreamManager.prototype, "start").mockImplementation(() => {});
    const cancel = vi.spyOn(RemoteFileStreamManager.prototype, "cancel");
    const transfer = fetch(origin + meta.previewUrl);
    await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
    await select();
    expect((await transfer).status).toBe(410);
    await vi.waitFor(() =>
      expect(cancel).toHaveBeenCalledWith(
        expect.objectContaining({ streamId: start.mock.calls[0]![0].streamId }),
      ),
    );
    expect((await fetch(origin + meta.url)).status).toBe(404);
    expect((await fetch(origin + meta.previewUrl)).status).toBe(404);
  });
});
