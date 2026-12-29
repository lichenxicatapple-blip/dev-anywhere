import { EventEmitter } from "node:events";
import type { Request, Response } from "express";
import { WebSocket } from "ws";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DELEGATION_CHUNK_BYTES,
  DELEGATION_STREAM_PREFIX,
  decodeFileStreamFrame,
  encodeFileStreamFrame,
  type RelayControlMessage,
} from "@dev-anywhere/shared";
import { createLogger } from "@dev-anywhere/shared/logger";
import { DelegationFileRoutes } from "#src/delegation-file-routes.js";
import { RelayRegistry } from "#src/registry.js";
import { RemoteFileBridge } from "#src/remote-file-bridge.js";

class Socket extends EventEmitter {
  readonly ws = this as unknown as WebSocket;
  readyState: number = WebSocket.OPEN;
  bufferedAmount = 0;
  ping = vi.fn((_payload: string, _mask: boolean, cb: () => void) => cb());
  send = vi.fn((_data: string | Uint8Array, options?: unknown, cb?: (err?: Error) => void) => {
    if (typeof options === "function") options();
    else cb?.();
  });
  terminate = vi.fn(() => {
    this.readyState = WebSocket.CLOSED;
    this.emit("close", 1006);
  });
  frames<T extends RelayControlMessage["type"]>(type: T) {
    return this.send.mock.calls.flatMap(([data]) => {
      if (typeof data !== "string") return [];
      const value = JSON.parse(data);
      return value.type === type ? [value as Extract<RelayControlMessage, { type: T }>] : [];
    });
  }
  receive(msg: RelayControlMessage) {
    this.emit("message", Buffer.from(JSON.stringify(msg)), false);
  }
  headers(streamId: string) {
    this.receive({
      type: "remote_file_stream_response",
      streamId,
      sessionId: "s",
      success: true,
      statusCode: 200,
      mimeType: "video/mp4",
      fileName: "video.mp4",
      size: 3,
    });
  }
  pong() {
    this.emit("pong", Buffer.from(this.ping.mock.calls.at(-1)![0]));
  }
}

class HttpResponse extends EventEmitter {
  readonly response = this as unknown as Response;
  destroyed = false;
  headersSent = false;
  writableEnded = false;
  flushHeaders = vi.fn(() => {
    this.headersSent = true;
  });
  status = vi.fn((_status: number) => this);
  setHeader = vi.fn();
  end = vi.fn(() => {
    this.writableEnded = true;
  });
  json = vi.fn((_data: unknown) => {
    this.writableEnded = true;
  });
  destroy = vi.fn(() => {
    this.destroyed = true;
    this.emit("close");
  });
  write = vi.fn((_bytes: Buffer, callback: () => void) => {
    queueMicrotask(callback);
    return true;
  });
}

const version = { size: 800_000, mtimeMs: 125 };
const logger = createLogger({ name: "file-channel-recovery", silent: true });

function setup() {
  const registry = new RelayRegistry();
  const routes = new DelegationFileRoutes();
  const disconnected = vi.spyOn(routes, "disconnected");
  const bridge = new RemoteFileBridge({ registry, logger, delegationFiles: routes });
  const control = new Socket();
  registry.registerProxy("p", control.ws, "test");
  const bindingId = registry.bindClientById("c", "p", new Socket().ws)!;
  bridge.registerFileChannel("p", control.ws);
  const ask = () => bridge.requestFileChannel("p", control.ws);
  const tickets = () => control.frames("remote_file_channel_response");
  const open = () => {
    const socket = new Socket();
    const { ticket } = tickets().at(-1)!;
    const grant = bridge.takeFileChannelTicket(ticket)!;
    expect(bridge.takeFileChannelTicket(ticket)).toBeUndefined();
    bridge.openFileChannel("p", control.ws, socket.ws, grant.generation);
    return socket;
  };
  ask();
  const file = open();

  async function url(variant: "normal" | "image" | "versioned" = "normal") {
    const image = variant === "image";
    const path = image ? "/art.png" : "/video.mp4";
    const pending = bridge.createUrl({
      proxyId: "p",
      clientId: "c",
      sessionId: "s",
      path,
      disposition: image ? "inline" : "download",
      imageBindingId: image ? bindingId : undefined,
      version: variant === "versioned" ? version : undefined,
    });
    const { requestId } = control.frames("remote_file_metadata_request").at(-1)!;
    bridge.handleUrlMetadataResponse("p", {
      type: "remote_file_metadata_response",
      requestId,
      sessionId: "s",
      path,
      success: true,
      ...version,
      mimeType: image ? "image/png" : "video/mp4",
    });
    const result = await pending;
    if (!result.success) throw new Error(result.error);
    return result;
  }

  async function read(url: string, method = "GET", range?: string) {
    const res = new HttpResponse();
    await bridge.handleHttpRequest(
      {
        params: { token: url.split("?")[0].split("/").at(-1) },
        originalUrl: url,
        method,
        headers: { range },
      } as unknown as Request,
      res.response,
    );
    return res;
  }

  async function upload(method: string, size = 512 * 1024) {
    const { uploadUrl } = bridge.createUploadUrl({
      proxyId: "p",
      clientId: "c",
      sessionId: "s",
      bindingId,
      kind: "file",
      uploadId: "34a7fbd1-b792-4c0a-a950-21f9dd05a3c5",
      mimeType: "text/plain",
      size,
    });
    const res = new HttpResponse();
    const req = Object.assign(new EventEmitter(), {
      params: { token: uploadUrl.split("/").at(-1) },
      method,
      complete: false,
      get: (key: string) =>
        key === "Upload-Offset" ? "0" : key === "Content-Length" ? String(size) : undefined,
      pause: vi.fn(),
      resume: vi.fn(),
    });
    await bridge.handleUploadHttpRequest(req as unknown as Request, res.response);
    return { req, res };
  }

  return {
    bridge,
    file,
    control,
    disconnected,
    tickets,
    ask,
    open,
    registry,
    url,
    read,
    upload,
    routes,
  };
}

function pairedChannels() {
  const lane = setup();
  const { bridge, file, control, registry, routes } = lane;
  const target = new Socket();
  const destination = new Socket();
  registry.registerProxy("target", target.ws, "test");
  bridge.registerFileChannel("target", target.ws);
  bridge.requestFileChannel("target", target.ws);
  const { ticket } = target.frames("remote_file_channel_response")[0];
  const grant = bridge.takeFileChannelTicket(ticket)!;
  bridge.openFileChannel("target", target.ws, destination.ws, grant.generation);

  function start() {
    const deliveryId = crypto.randomUUID();
    const streamId = DELEGATION_STREAM_PREFIX + crypto.randomUUID();
    const progress = vi.fn();
    const size = 8 * DELEGATION_CHUNK_BYTES;
    routes.authorize(deliveryId, {
      source: control.ws,
      destination: target.ws,
      current: () => true,
      progress,
      files: [{ size }],
    });
    file.receive({ type: "agent_delegate_file_open", deliveryId, streamId, index: 0 });
    const ack = (offset: number) =>
      destination.receive({ type: "agent_delegate_file_ack", streamId, offset });
    ack(0);
    const write = (seq: number) =>
      file.emit(
        "message",
        Buffer.from(encodeFileStreamFrame(streamId, seq, Buffer.alloc(DELEGATION_CHUNK_BYTES))),
        true,
      );
    return { deliveryId, streamId, ack, write, progress };
  }
  const binary = (socket: Socket) =>
    socket.send.mock.calls.flatMap(([raw]) =>
      typeof raw === "string" ? [] : [decodeFileStreamFrame(raw)!],
    );
  return { ...lane, target, destination, start, binary };
}

describe("file lane admission, liveness and HTTP recovery", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubEnv("DEV_ANYWHERE_RELAY_FILE_BITS_PER_SECOND", undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("shares one challenge, one replacement and one retry across two stalled reads", async () => {
    const { file, ask, open, tickets, url, read, disconnected } = setup();
    const { url: path } = await url();
    const download = await read(path);
    const head = await read(path, "HEAD");
    const first = file.frames("remote_file_stream_request");
    vi.advanceTimersByTime(4_999);
    expect(file.ping).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    ask();
    expect(file.ping).toHaveBeenCalledOnce();
    file.emit("pong", Buffer.alloc(0));
    vi.advanceTimersByTime(3_000);
    expect(file.terminate).toHaveBeenCalledOnce();
    expect(disconnected).toHaveBeenCalledOnce();
    expect(download.status).not.toHaveBeenCalled();
    ask();
    ask();
    expect(tickets()).toHaveLength(2);
    const next = open();
    const second = next.frames("remote_file_stream_request");
    expect(second).toHaveLength(2);
    for (const [i, request] of second.entries()) {
      expect(request).toEqual({ ...first[i], streamId: request.streamId });
      expect(request.streamId).not.toEqual(first[i].streamId);
    }
    file.emit("close", 1006);
    file.headers(second[0].streamId);
    next.headers(first[0].streamId);
    expect(download.flushHeaders).not.toHaveBeenCalled();
    next.headers(second[1].streamId);
    expect(head.end).toHaveBeenCalledOnce();
    const { streamId } = second[0];
    next.headers(streamId);
    file.emit("message", Buffer.from(encodeFileStreamFrame(streamId, 0, Buffer.from("bad"))), true);
    next.emit("message", Buffer.from(encodeFileStreamFrame(streamId, 0, Buffer.from("new"))), true);
    next.receive({ type: "remote_file_stream_complete", streamId, success: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(download.write).toHaveBeenCalledOnce();
    expect(Buffer.from(download.write.mock.calls[0][0]).toString()).toBe("new");
    expect(download.end).toHaveBeenCalledOnce();
    expect(disconnected).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("lets only the active control probe an OPEN socket, ignoring duplicates and superseded handshakes", () => {
    const { file, control, ask, bridge, tickets } = setup();
    bridge.requestFileChannel("p", new Socket().ws);
    expect(file.ping).not.toHaveBeenCalled();
    ask();
    ask();
    file.pong();
    vi.advanceTimersByTime(10_000);
    expect(file.ping).toHaveBeenCalledOnce();
    expect(tickets()).toHaveLength(1);
    ask();
    vi.advanceTimersByTime(3_000);
    expect(file.terminate).toHaveBeenCalledOnce();
    const old = bridge.takeFileChannelTicket(tickets()[1].ticket)!;
    ask();
    expect(tickets()).toHaveLength(2);
    vi.advanceTimersByTime(5_000);
    expect(tickets()).toHaveLength(3);
    const stale = new Socket();
    bridge.openFileChannel("p", control.ws, stale.ws, old.generation);
    expect(stale.terminate).toHaveBeenCalledOnce();
    bridge.disconnectProxy("p");
    expect(bridge.takeFileChannelTicket(tickets()[2].ticket)).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rechecks a slow but responsive connection without extending the original header budget", async () => {
    const { file, url, read, open } = setup();
    const res = await read((await url()).url);
    for (let i = 0; i < 4; i++) {
      vi.advanceTimersByTime(5_000);
      file.pong();
    }
    expect(file.terminate).not.toHaveBeenCalled();
    vi.advanceTimersByTime(6_000);
    file.terminate();
    const next = open();
    expect(next.frames("remote_file_stream_request")).toHaveLength(1);
    vi.advanceTimersByTime(4_000);
    expect(res.status).toHaveBeenCalledWith(504);
    expect(res.json).toHaveBeenCalledWith({ error: "等待开发机响应文件流超时" });
    expect(next.frames("remote_file_stream_cancel")[0].streamId).toBe(
      next.frames("remote_file_stream_request")[0].streamId,
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps the metadata timeout distinct on the control lane", async () => {
    const { bridge, file } = setup();
    const result = bridge.createUrl({
      proxyId: "p",
      clientId: "c",
      sessionId: "s",
      path: "/file",
      disposition: "download",
    });
    vi.advanceTimersByTime(30_000);
    expect(await result).toMatchObject({ success: false, error: "读取文件元数据超时" });
    expect(file.ping).not.toHaveBeenCalled();
  });

  it("preserves a locked Range and the art variant, never replays a live Range or a third attempt", async () => {
    const { file, open, url, read } = setup();
    const ordinary = await read((await url()).url, "GET", "bytes=11-");
    const locked = await read((await url("versioned")).url, "GET", "bytes=13-");
    const image = await read((await url("image")).previewUrl!);
    vi.advanceTimersByTime(8_000);
    expect(file.terminate).toHaveBeenCalledOnce();
    expect(ordinary.status).toHaveBeenCalledWith(502);
    const next = open();
    const retried = next.frames("remote_file_stream_request");
    expect(retried).toHaveLength(2);
    expect(retried[0]).toMatchObject({ path: "/video.mp4", version, range: "bytes=13-" });
    expect(retried[1]).toMatchObject({ path: "/art.png", version, representation: "webp95" });
    next.terminate();
    expect(locked.status).toHaveBeenCalledWith(502);
    expect(image.status).toHaveBeenCalledWith(502);
    vi.advanceTimersByTime(1_000);
    expect(open().send).not.toHaveBeenCalled();
  });

  it.each(["close", "revoke", "offline", "timeout", "expired"] as const)(
    "releases the reservation while waiting for a new socket (%s)",
    async (action) => {
      const { file, open, bridge, registry, url, read } = setup();
      const image = await url("image");
      const res = await read(image.url);
      vi.advanceTimersByTime(8_000);
      expect(file.terminate).toHaveBeenCalledOnce();
      if (action === "close") res.destroy();
      if (action === "revoke") registry.unbindClientById("c");
      if (action === "offline") bridge.disconnectProxy("p");
      if (action === "timeout") vi.advanceTimersByTime(8_000);
      if (action === "expired") vi.setSystemTime(image.expiresAt + 1);
      if (action !== "offline" && action !== "expired") expect(open().send).not.toHaveBeenCalled();
      if (action === "expired") {
        // The old handshake also expired. The next handshake cannot resurrect an expired URL.
        vi.advanceTimersByTime(5_000);
        expect(open().send).not.toHaveBeenCalled();
      }
      if (action === "close") expect(res.status).not.toHaveBeenCalled();
      else
        expect(res.status).toHaveBeenCalledWith(
          action === "offline" ? 502 : action === "timeout" ? 503 : 410,
        );
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("does not probe a paused downstream player or replay an already started HTTP body", async () => {
    const { file, open, url, read } = setup();
    const res = await read((await url()).url);
    const { streamId } = file.frames("remote_file_stream_request")[0];
    res.write.mockImplementationOnce((_chunk, callback) => {
      callback();
      return false;
    });
    file.headers(streamId);
    file.emit("message", Buffer.from(encodeFileStreamFrame(streamId, 0, Buffer.from("x"))), true);
    await vi.advanceTimersByTimeAsync(45_000);
    expect(file.ping).not.toHaveBeenCalled();
    expect(file.frames("remote_file_stream_ack")).toHaveLength(0);
    res.emit("drain");
    await vi.advanceTimersByTimeAsync(8_000);
    expect(file.frames("remote_file_stream_ack")).toHaveLength(1);
    expect(res.destroy).toHaveBeenCalledOnce();
    expect(open().send).not.toHaveBeenCalled();
  });

  it("waits for a complete ACK interval, then revokes the interrupted writer without replay", async () => {
    const { file, open, upload } = setup();
    const { req, res } = await upload("PUT");
    req.emit("data", Buffer.alloc(200_000));
    await vi.advanceTimersByTimeAsync(8_000);
    expect(file.ping).not.toHaveBeenCalled();
    req.emit("data", Buffer.alloc(256 * 1024 - 200_000));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(file.ping).toHaveBeenCalledOnce();
    const { requestId } = file.frames("remote_file_upload_stream_request")[0];
    file.receive({ type: "remote_file_upload_stream_ack", requestId, offset: 256 * 1024 });
    file.pong();
    await vi.advanceTimersByTimeAsync(7_000);
    expect(file.ping).toHaveBeenCalledOnce();
    req.emit("data", Buffer.alloc(256 * 1024));
    await vi.advanceTimersByTimeAsync(8_000);
    expect(res.status).toHaveBeenCalledWith(502);
    expect(open().send).not.toHaveBeenCalled();
  });

  it("does not infer a broken socket from a slow upload discard", async () => {
    const { file, upload } = setup();
    const { res } = await upload("DELETE");
    vi.advanceTimersByTime(30_000);
    expect(res.status).toHaveBeenCalledWith(504);
    expect(file.ping).not.toHaveBeenCalled();
    expect(file.terminate).not.toHaveBeenCalled();
  });

  it.each(["GET", "POST", "PUT"])(
    "protects stalled %s upload receipts, including short tails",
    async (method) => {
      const { file, upload } = setup();
      const { req, res } = await upload(method, 3);
      if (method === "PUT") {
        req.emit("data", Buffer.from("abc"));
        req.emit("end");
      }
      await vi.advanceTimersByTimeAsync(8_000);
      expect(file.terminate).toHaveBeenCalledOnce();
      expect(res.status).toHaveBeenCalledWith(502);
    },
  );

  it("shares sixteen slots with delegated streams in both directions and releases a revoked reservation", async () => {
    const { routes, destination, start, url, read, upload, file } = pairedChannels();
    const { url: path } = await url();
    const web = await Promise.all(Array.from({ length: 15 }, () => read(path)));
    const first = start();
    expect(routes.active).toBe(1);
    expect((await read(path)).status).toHaveBeenCalledWith(503);
    expect((await upload("PUT")).res.status).toHaveBeenCalledWith(503);
    const refused = start();
    expect(file.frames("agent_delegate_file_reset").at(-1)).toMatchObject({
      streamId: refused.streamId,
      retryable: true,
    });
    expect(destination.frames("agent_delegate_file_open")).toHaveLength(1);
    routes.revoke(first.deliveryId);
    const last = await read(path);
    expect(last.status).not.toHaveBeenCalled();
    start();
    expect(routes.active).toBe(0);
    web[0].destroy();
    start();
    expect(routes.active).toBe(1);
    destination.terminate();
    expect(routes.active).toBe(0);
  });

  it("limits delegated writers on one shared Proxy socket and recovers the slot immediately", () => {
    const { routes, destination, start, file } = pairedChannels();
    const first = start();
    for (let i = 1; i < 4; i++) start();
    const denied = start();
    expect(routes.active).toBe(4);
    expect(file.frames("agent_delegate_file_reset")).toEqual([
      { type: "agent_delegate_file_reset", streamId: denied.streamId, retryable: true },
    ]);
    routes.revoke(first.deliveryId);
    start();
    expect(routes.active).toBe(4);
    expect(destination.frames("agent_delegate_file_open")).toHaveLength(5);
    file.terminate();
    expect(routes.active).toBe(0);
  });

  it("debits each chunk once across delegate, upload and download while ACKs bypass the queue", async () => {
    vi.stubEnv("DEV_ANYWHERE_RELAY_FILE_BITS_PER_SECOND", String(8 * DELEGATION_CHUNK_BYTES));
    const { start, destination, file, upload, url, read, binary } = pairedChannels();
    const first = start();
    first.write(0);
    expect(binary(destination)).toHaveLength(1);
    const web = await upload("PUT", DELEGATION_CHUNK_BYTES);
    web.req.emit("data", Buffer.alloc(DELEGATION_CHUNK_BYTES));
    const download = await read((await url()).url);
    const { streamId } = file.frames("remote_file_stream_request")[0];
    file.headers(streamId);
    file.emit(
      "message",
      Buffer.from(encodeFileStreamFrame(streamId, 0, Buffer.alloc(DELEGATION_CHUNK_BYTES))),
      true,
    );
    await vi.advanceTimersByTimeAsync(0);
    first.write(1);
    first.ack(DELEGATION_CHUNK_BYTES);
    expect(file.frames("agent_delegate_file_ack").at(-1)?.offset).toBe(DELEGATION_CHUNK_BYTES);
    await vi.advanceTimersByTimeAsync(999);
    expect(binary(file)).toHaveLength(0);
    expect(binary(destination)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(binary(file)).toHaveLength(1);
    expect(download.write).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(download.write).toHaveBeenCalledOnce();
    expect(file.frames("remote_file_stream_ack")).toHaveLength(1);
    expect(binary(destination)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(binary(destination).map((frame) => frame.chunkSeq)).toEqual([0, 1]);
  });

  it("rejects credit for queued bytes and cancels a stale grant without charging the next writer", async () => {
    vi.stubEnv("DEV_ANYWHERE_RELAY_FILE_BITS_PER_SECOND", String(8 * DELEGATION_CHUNK_BYTES));
    const { start, destination, binary, file } = pairedChannels();
    const first = start();
    first.write(0);
    first.write(1);
    await vi.advanceTimersByTimeAsync(1);
    first.ack(2 * DELEGATION_CHUNK_BYTES);
    expect(file.frames("agent_delegate_file_reset").at(-1)).toMatchObject({
      streamId: first.streamId,
      retryable: false,
    });
    const second = start();
    second.write(0);
    await vi.advanceTimersByTimeAsync(999);
    expect(binary(destination).map((frame) => frame.streamId)).toEqual([
      first.streamId,
      second.streamId,
    ]);
    await vi.advanceTimersByTimeAsync(2000);
    expect(binary(destination)).toHaveLength(2);
  });

  it("renews only during real rate waits and never probes a Proxy for a queued frame", async () => {
    vi.stubEnv("DEV_ANYWHERE_RELAY_FILE_BITS_PER_SECOND", "8192");
    const { file, control, destination, target, start, binary } = pairedChannels();
    const first = start();
    first.write(0);
    first.write(1);
    await vi.advanceTimersByTimeAsync(63_999);
    expect(binary(destination)).toHaveLength(1);
    const waits = control.frames("agent_delegate_pacing");
    expect(waits.map((msg) => msg.waitedMs)).toEqual([10000, 20000, 30000, 40000, 50000, 60000]);
    expect(target.frames("agent_delegate_pacing")).toEqual(waits);
    await vi.advanceTimersByTimeAsync(1);
    expect(binary(destination)).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(first.progress).toHaveBeenCalledTimes(6);
    expect(file.ping).not.toHaveBeenCalled();
    expect(destination.ping).not.toHaveBeenCalled();
  });

  it("does not mistake a stalled destination write for a bandwidth wait", async () => {
    vi.stubEnv("DEV_ANYWHERE_RELAY_FILE_BITS_PER_SECOND", "8192");
    const { destination, start, binary, control } = pairedChannels();
    const first = start();
    destination.send.mockImplementationOnce(() => {});
    first.write(0);
    first.write(1);
    await vi.advanceTimersByTimeAsync(64_000);
    expect(binary(destination)).toHaveLength(1);
    expect(control.frames("agent_delegate_pacing")).toHaveLength(0);
    expect(first.progress).not.toHaveBeenCalled();
  });

  it("reserves all sixteen original slots until those reads complete or cancel", async () => {
    const { file, url, read, open } = setup();
    const { url: path } = await url();
    const pending = await Promise.all(Array.from({ length: 16 }, () => read(path)));
    vi.advanceTimersByTime(8_000);
    expect(file.ping).toHaveBeenCalledOnce();
    const next = open();
    expect(next.frames("remote_file_stream_request")).toHaveLength(16);
    expect((await read(path)).status).toHaveBeenCalledWith(503);
    pending[0].destroy();
    expect((await read(path)).status).not.toHaveBeenCalled();
    expect(next.frames("remote_file_stream_request")).toHaveLength(17);
    expect(next.frames("remote_file_stream_cancel")).toHaveLength(1);
  });
});
