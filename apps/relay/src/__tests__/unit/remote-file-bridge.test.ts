import { EventEmitter } from "node:events";
import type { Request, Response } from "express";
import { WebSocket } from "ws";
import { describe, expect, it, vi } from "vitest";
import { createLogger } from "@dev-anywhere/shared/logger";
import type { ControlMessage } from "@dev-anywhere/shared";
import { RelayRegistry } from "#src/registry.js";
import { RemoteFileBridge } from "#src/remote-file-bridge.js";

const version = { size: 28, mtimeMs: 123.5 };
const logger = createLogger({ name: "remote-file-bridge-test", silent: true });

function socket() {
  return Object.assign(new EventEmitter(), {
    readyState: WebSocket.OPEN,
    send: vi.fn<(msg: string) => void>(),
  });
}

async function issue(
  path: string,
  metadata: Partial<ControlMessage<"remote_file_metadata_response">>,
  fallback = false,
) {
  const registry = new RelayRegistry();
  const bridge = new RemoteFileBridge({ registry, logger });
  const control = socket();
  const file = socket();
  const ws = control as unknown as WebSocket;
  registry.registerProxy("p", ws, "test");
  bridge.registerFileChannel("p", ws);
  bridge.requestFileChannel("p", ws);
  const admission = bridge.takeFileChannelTicket(JSON.parse(control.send.mock.calls[0][0]).ticket)!;
  bridge.openFileChannel("p", ws, file as unknown as WebSocket, admission.generation);
  control.send.mockClear();
  const pending = bridge.createUrl({
    clientId: "c",
    proxyId: "p",
    sessionId: "s",
    path,
    disposition: "inline",
    version: fallback ? version : undefined,
  });
  const { requestId } = JSON.parse(control.send.mock.calls[0][0]);
  bridge.handleUrlMetadataResponse("p", {
    type: "remote_file_metadata_response",
    requestId,
    path,
    sessionId: "s",
    success: true,
    ...version,
    ...metadata,
  });
  return { bridge, file, ticket: await pending };
}

async function read(path: string, metadataMime: string, streamMime: string, responsePath = path) {
  const { bridge, file, ticket } = await issue(path, { mimeType: metadataMime });
  if (!ticket.success) throw new Error(ticket.error);
  const res = Object.assign(new EventEmitter(), {
    setHeader: vi.fn(),
    status: vi.fn().mockReturnThis(),
    end: vi.fn(),
    flushHeaders: vi.fn(),
    json: vi.fn(),
  });
  const req = {
    params: { token: ticket.url.split("/").at(-1) },
    method: "HEAD",
    headers: {},
    originalUrl: ticket.url,
  };
  await bridge.handleHttpRequest(req as unknown as Request, res as unknown as Response);
  const sent = JSON.parse(file.send.mock.calls[0][0]);
  file.emit(
    "message",
    Buffer.from(
      JSON.stringify({
        type: "remote_file_stream_response",
        sessionId: "s",
        streamId: sent.streamId,
        path: responsePath,
        statusCode: 200,
        success: true,
        fileName: responsePath.split("/").at(-1),
        mimeType: streamMime,
        size: version.size,
      }),
    ),
    false,
  );
  return { sent, res };
}

describe("HTML download isolation", () => {
  it.each([
    ["/chart.HtM", "application/octet-stream", "application/octet-stream"],
    ["/chart.html", "text/html", "text/html; charset=utf-8"],
    ["/chart.bin", "TEXT/HTML; charset=utf-8", "application/octet-stream"],
    ["/chart.txt", "application/xhtml+xml", "text/plain"],
  ])("locks metadata and hardens %s even if the MIME changes", async (path, meta, mime) => {
    const { sent, res } = await read(path, meta, mime);
    expect(sent).toMatchObject({
      type: "remote_file_stream_request",
      disposition: "download",
      version,
      head: true,
    });
    expect(res.setHeader).toHaveBeenCalledWith(
      "Content-Disposition",
      expect.stringMatching(/^attachment;/),
    );
    expect(res.setHeader).toHaveBeenCalledWith(
      "Content-Security-Policy",
      expect.stringContaining("sandbox; default-src 'none'"),
    );
    expect(res.setHeader).toHaveBeenCalledWith("X-Content-Type-Options", "nosniff");
    expect(res.end).toHaveBeenCalledOnce();
  });

  it("also blocks an HTML MIME that only appeared at stream time", async () => {
    const { res } = await read("/chart.bin", "application/octet-stream", "text/html");
    expect(res.setHeader).toHaveBeenCalledWith(
      "Content-Disposition",
      expect.stringMatching(/^attachment;/),
    );
    expect(res.setHeader).toHaveBeenCalledWith("Content-Security-Policy", expect.any(String));
  });

  it("rejects missing versions, wrong sessions and stale P2P fallbacks", async () => {
    for (const meta of [{ mtimeMs: undefined }, { size: undefined }, { sessionId: "other" }]) {
      expect((await issue("/test.html", meta)).ticket.success).toBe(false);
    }
    for (const meta of [{ mtimeMs: 888 }, { path: "/other.html" }]) {
      expect((await issue("/test.html", meta, true)).ticket).toMatchObject({
        success: false,
        errorCode: "OPERATION_CONFLICT",
      });
    }
    const { res } = await read("/test.html", "text/html", "text/html", "/other.html");
    expect(res.status).toHaveBeenCalledWith(502);
    expect(res.flushHeaders).not.toHaveBeenCalled();
  });

  it("keeps media inline and does not change ordinary stream version semantics", async () => {
    const { sent, res } = await read("/video.mp4", "video/mp4", "video/mp4");
    expect(sent.disposition).toBe("inline");
    expect(sent.version).toBeUndefined();
    expect(res.setHeader).toHaveBeenCalledWith(
      "Content-Disposition",
      expect.stringMatching(/^inline;/),
    );
    expect(res.setHeader).not.toHaveBeenCalledWith("Content-Security-Policy", expect.any(String));
  });
});
