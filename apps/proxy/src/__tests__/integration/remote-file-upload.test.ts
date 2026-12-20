import { once } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { createRelayServer, type RelayServer } from "@dev-anywhere/relay/server";
import { createLogger } from "@dev-anywhere/shared/logger";
import {
  MAX_RELAY_UPLOAD_CHUNK_BYTES,
  RELAY_CONTROL_PROTOCOL_VERSION,
  RelayControlSchema,
  serializeControl,
  type RelayControlMessage,
} from "@dev-anywhere/shared";
import { FileUploadReceiver } from "#src/serve/file-upload-receiver.js";
import { RelayFileChannel } from "#src/serve/relay-file-channel.js";
import { createSessionManagerFake } from "../unit/test-fakes.js";

async function exchange(
  ws: WebSocket,
  message: RelayControlMessage,
  response: RelayControlMessage["type"],
) {
  ws.send(serializeControl(message));
  for (;;) {
    const [raw] = await once(ws, "message");
    const msg = RelayControlSchema.parse(JSON.parse(raw.toString()));
    if (msg.type === response) return msg;
  }
}

describe("resumable HTTP uploads over the dedicated Relay file socket", () => {
  let root: string;
  let dir: string;
  let origin: string;
  let relay: RelayServer;
  let proxy: WebSocket;
  let client: WebSocket;
  let channel: RelayFileChannel;
  let url: string;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "da-relay-chunks-"));
    dir = join(root, "uploads");
    vi.stubEnv("DEV_ANYWHERE_RELAY_FILE_BITS_PER_SECOND", undefined);
    relay = createRelayServer({
      heartbeatInterval: 60_000,
      logger: createLogger({ name: "upload-test", silent: true }),
      dataDir: join(root, "data"),
    });
    // The default timeout scan runs every 30s. Shorten it before listen for the 408 test.
    Object.assign(relay.httpServer, { connectionsCheckingInterval: 20 });
    relay.httpServer.listen(0, "127.0.0.1");
    await once(relay.httpServer, "listening");
    const address = relay.httpServer.address();
    if (!address || typeof address === "string") throw new Error("Missing test server address");
    origin = "http://127.0.0.1:" + address.port;
    const wsUrl = origin.replace("http:", "ws:");
    proxy = new WebSocket(wsUrl + "/proxy");
    await once(proxy, "open");
    await exchange(
      proxy,
      {
        type: "proxy_register",
        proxyId: "upload-proxy",
        proxyVersion: "0.18.2",
        protocolVersion: RELAY_CONTROL_PROTOCOL_VERSION,
      },
      "proxy_register_response",
    );
    const sessions = createSessionManagerFake([
      {
        id: "s1",
        kind: "agent",
        mode: "json",
        provider: "claude",
        state: "idle",
        createdAt: 1,
        updatedAt: 1,
        cwd: root,
        pid: 1,
      },
    ]);
    channel = new RelayFileChannel(
      wsUrl,
      {
        sendRawNow: (raw) => {
          proxy.send(raw);
          return true;
        },
      },
      sessions,
      new FileUploadReceiver(dir),
    );
    proxy.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === "remote_file_channel_response") channel.open(msg.ticket);
    });
    channel.request();
    client = new WebSocket(wsUrl + "/client");
    await once(client, "open");
    await exchange(
      client,
      {
        type: "client_register",
        clientId: "upload-client",
        browserName: "Chrome",
        osName: "macOS",
        deviceKind: "desktop",
        protocolVersion: RELAY_CONTROL_PROTOCOL_VERSION,
      },
      "client_register_response",
    );
    await exchange(
      client,
      { type: "proxy_select", proxyId: "upload-proxy" },
      "proxy_select_response",
    );
    url = "";
  });

  afterEach(async () => {
    if (url)
      await fetch(url, { method: "DELETE", signal: AbortSignal.timeout(1500) }).catch(() => {});
    channel?.close();
    proxy?.terminate();
    client?.terminate();
    await relay?.close();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  async function begin(size: number) {
    const response = await exchange(
      client,
      {
        type: "remote_file_upload_url_request",
        uploadId: crypto.randomUUID(),
        requestId: "start",
        sessionId: "s1",
        kind: "file",
        fileName: "report.bin",
        mimeType: "application/octet-stream",
        size,
      },
      "remote_file_upload_url_response",
    );
    if (response.type !== "remote_file_upload_url_response" || !response.uploadUrl)
      throw new Error("Missing upload token");
    url = origin + response.uploadUrl;
  }

  const append = (offset: number, bytes: Buffer) =>
    fetch(url, {
      method: "PUT",
      headers: { "Upload-Offset": String(offset) },
      body: Uint8Array.from(bytes),
    });
  const status = async () =>
    (await fetch(url)).json() as Promise<{ offset: number; path?: string }>;
  const finish = () => fetch(url + "/finish", { method: "POST" });
  function partialRequest(offset: number, length: number) {
    const req = request(url, {
      method: "PUT",
      headers: { "Upload-Offset": String(offset), "Content-Length": String(length) },
    });
    req.on("error", () => {}); // An intentionally truncated body may reset the socket.
    return req;
  }

  it("resumes within a broken chunk after a socket replacement, then retries the same finish", async () => {
    const payload = Buffer.alloc(700_000);
    for (let i = 0; i < payload.length; i++) payload[i] = i % 251;
    await begin(payload.length);
    expect(await status()).toMatchObject({ offset: 0 });
    expect((await append(0, payload.subarray(0, 256_000))).status).toBe(200);
    const req = partialRequest(256_000, payload.length - 256_000);
    req.write(payload.subarray(256_000, 415_123));
    await vi.waitFor(async () => expect((await status()).offset).toBe(415_123));
    expect((await append(415_123, payload.subarray(415_123))).status).toBe(409);
    req.destroy();
    channel.close();
    channel.request();
    expect(await status()).toMatchObject({ offset: 415_123 });
    expect((await append(256_000, payload.subarray(256_000))).status).toBe(409);
    expect((await finish()).status).toBe(409);
    const receipt = await append(415_123, payload.subarray(415_123));
    expect(await receipt.json()).toMatchObject({ offset: payload.length, success: true });
    expect(readdirSync(dir)).toEqual([expect.stringMatching(/\.part$/u)]);
    const saved = await (await finish()).json();
    expect(saved).toMatchObject({
      success: true,
      offset: payload.length,
      path: expect.any(String),
    });
    expect(basename(saved.path)).toBe("report.bin");
    expect(basename(dirname(saved.path))).toMatch(/^up-[\w-]{24}$/u);
    expect(await (await finish()).json()).toEqual(saved);
    expect(await status()).toEqual(saved);
    expect((await append(0, payload)).status).toBe(409);
    expect(readdirSync(dir)).toHaveLength(1);
    expect(readFileSync(saved.path).equals(payload)).toBe(true);
  });

  it("keeps a partial file on disconnect and immediately removes it on explicit DELETE", async () => {
    await begin(4096);
    const req = partialRequest(0, 4096);
    req.write(Buffer.alloc(123));
    await vi.waitFor(async () => expect(await status()).toMatchObject({ offset: 123 }));
    req.destroy();
    expect(readdirSync(dir)).toEqual([expect.stringMatching(/\.part$/u)]);
    expect((await fetch(url, { method: "DELETE" })).status).toBe(200);
    expect(readdirSync(dir)).toEqual([]);
    expect((await append(0, Buffer.alloc(4096))).status).toBe(404);
  });

  it("revokes an in-flight PUT before replying to DELETE", async () => {
    await begin(4096);
    const req = partialRequest(0, 4096);
    const interrupted = once(req, "response");
    try {
      req.write(Buffer.alloc(456));
      await vi.waitFor(async () => expect((await status()).offset).toBe(456));
      expect((await fetch(url, { method: "DELETE" })).status).toBe(200);
      expect(readdirSync(dir)).toEqual([]);
      const [res] = await interrupted;
      expect(res.statusCode).toBe(409);
      res.resume();
      expect((await finish()).status).toBe(404);
    } finally {
      req.destroy();
    }
  });

  it("rejects whole-file or out-of-bounds PUTs and never creates a part", async () => {
    await begin(MAX_RELAY_UPLOAD_CHUNK_BYTES + 1);
    expect((await fetch(url, { method: "PUT", body: "x" })).status).toBe(400);
    expect((await append(-1, Buffer.alloc(1))).status).toBe(400);
    expect((await append(MAX_RELAY_UPLOAD_CHUNK_BYTES, Buffer.alloc(2))).status).toBe(400);
    expect((await append(0, Buffer.alloc(MAX_RELAY_UPLOAD_CHUNK_BYTES + 1))).status).toBe(413);
    expect((await status()).offset).toBe(0);
  });

  it("publishes an empty file without a PUT and keeps it on late cancellation", async () => {
    await begin(0);
    const [one, two] = await Promise.all([finish(), finish()]);
    expect(one.status).toBe(200);
    expect(two.status).toBe(200);
    const saved = await one.json();
    expect(await two.json()).toEqual(saved);
    expect(await status()).toEqual(saved);
    await fetch(url, { method: "DELETE" });
    expect(readFileSync(saved.path)).toHaveLength(0);
    expect(readdirSync(dir)).toHaveLength(1);
  });

  it("enforces a real 250ms request timeout while a longer multi-request upload succeeds", async () => {
    const size = 256 * 1024;
    await begin(6 * size);
    // Node bounds the two HTTP deadlines together. Leave headersTimeout below requestTimeout.
    relay.httpServer.headersTimeout = 200;
    relay.httpServer.requestTimeout = 250;
    const stalled = partialRequest(0, size);
    try {
      const timeout = once(stalled, "response", { signal: AbortSignal.timeout(2_000) });
      stalled.flushHeaders();
      const [res] = await timeout;
      expect(res.statusCode).toBe(408);
      res.resume();
    } finally {
      stalled.destroy();
    }

    const started = performance.now();
    for (let i = 0; i < 6; i++) {
      const req = partialRequest(i * size, size);
      const reply = once(req, "response");
      req.write(Buffer.alloc(size / 2, i));
      await new Promise((resolve) => setTimeout(resolve, 75));
      req.end(Buffer.alloc(size / 2, i));
      const [response] = await reply;
      expect(response.statusCode).toBe(200);
      response.resume();
      await once(response, "end");
    }
    expect(performance.now() - started).toBeGreaterThan(relay.httpServer.requestTimeout);
    const saved = await (await finish()).json();
    expect(saved.offset).toBe(6 * size);
    expect(
      readFileSync(saved.path).equals(
        Buffer.concat(Array.from({ length: 6 }, (_, i) => Buffer.alloc(size, i))),
      ),
    ).toBe(true);
  });
});
