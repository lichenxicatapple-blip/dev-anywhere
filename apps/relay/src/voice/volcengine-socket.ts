import { randomUUID } from "node:crypto";
import { WebSocket, type ClientOptions } from "ws";
import { VoiceError } from "./voice-error.js";
import {
  MAX_FRAME_BYTES,
  unpackServerFrame,
  type VolcengineServerFrame,
} from "./volcengine-protocol.js";
import type { StoredVoiceConfig } from "./config-store.js";

export type VoiceSocketFactory = (url: string, options: ClientOptions) => WebSocket;
type Frame = Exclude<VolcengineServerFrame, { kind: "error" }>;

interface SocketOptions {
  url: string;
  config: StoredVoiceConfig;
  resource: string;
  includeAppId?: boolean;
  socketFactory?: VoiceSocketFactory;
  firstPacket: Buffer;
  onFrame(frame: Frame): void;
  onError(error: VoiceError): void;
}

const AUTH_ERROR =
  /unauthori[sz]ed|forbidden|access denied|authentication|not granted|鉴权|认证失败/i;

// Both services use V3 framing, but only TTS negotiates connection/session events.
export class VolcengineSocket {
  private ws?: WebSocket;
  private timer?: NodeJS.Timeout;
  private confirmed = false;
  private retried = false;

  constructor(private readonly options: SocketOptions) {
    this.connect();
  }

  private connect() {
    const { config, resource, url, includeAppId, socketFactory } = this.options;
    if (!config.appId || !config.accessToken) throw new VoiceError("not_configured");
    const settings: ClientOptions = {
      headers: {
        "X-Api-App-Key": config.appId,
        ...(includeAppId ? { "X-Api-App-Id": config.appId } : {}),
        "X-Api-Access-Key": config.accessToken,
        "X-Api-Resource-Id": resource,
        "X-Api-Connect-Id": randomUUID(),
      },
      handshakeTimeout: 3500,
      perMessageDeflate: false,
      maxPayload: MAX_FRAME_BYTES,
    };
    const ws = (this.ws = socketFactory
      ? socketFactory(url, settings)
      : new WebSocket(url, settings));
    const lost = (reason: string) =>
      this.fail(ws, new VoiceError("connection_lost", undefined, reason), true);
    this.timer = setTimeout(() => lost("handshake_timeout"), 4500);
    this.timer.unref();
    ws.on("open", () => {
      if (this.ws === ws) this.send(this.options.firstPacket);
    });
    ws.on("unexpected-response", (request, response) => {
      const code = response.statusCode;
      this.fail(
        ws,
        new VoiceError(
          code === 401 || code === 403 ? "auth_failed" : "upstream_error",
          undefined,
          "http_" + code,
        ),
      );
      response.resume();
      request.destroy();
    });
    ws.on("error", () => lost("socket_error"));
    ws.on("close", (code, reason) => {
      const detail = "ws_close_" + code;
      if (
        [1008, 4001, 4003, 4401, 4403].includes(code) ||
        AUTH_ERROR.test(reason?.toString() ?? "")
      )
        this.fail(ws, new VoiceError("auth_failed", undefined, detail));
      else lost(detail);
    });
    ws.on("message", (data) => {
      if (this.ws !== ws) return;
      const bytes = Array.isArray(data)
        ? Buffer.concat(data)
        : Buffer.isBuffer(data)
          ? data
          : Buffer.from(data);
      const frame = unpackServerFrame(bytes);
      if (!frame)
        return this.fail(ws, new VoiceError("upstream_error", undefined, "invalid_frame"));
      if (frame.kind === "error") {
        const auth = [401, 403].includes(frame.errorCode) || AUTH_ERROR.test(frame.message);
        return this.fail(
          ws,
          new VoiceError(
            auth ? "auth_failed" : "upstream_error",
            undefined,
            "provider_" + frame.errorCode,
          ),
        );
      }
      this.confirmed = true;
      clearTimeout(this.timer);
      try {
        this.options.onFrame(frame);
      } catch (error) {
        this.fail(ws, error instanceof VoiceError ? error : new VoiceError("upstream_error"));
      }
    });
  }

  send(packet: Buffer) {
    const ws = this.ws;
    if (!ws) return;
    const failed = () =>
      this.fail(ws, new VoiceError("connection_lost", undefined, "socket_error"), true);
    if (ws.readyState !== WebSocket.OPEN) return failed();
    try {
      ws.send(packet, (error) => {
        if (error) failed();
      });
    } catch {
      failed();
    }
  }

  private fail(ws: WebSocket, error: VoiceError, retryable = false) {
    // Detach first: a delayed error, send callback or close belongs to its own attempt.
    if (this.ws !== ws) return;
    this.ws = undefined;
    clearTimeout(this.timer);
    if (ws.readyState !== WebSocket.CLOSED) ws.terminate();
    if (retryable && !this.confirmed && !this.retried) {
      this.retried = true;
      try {
        this.connect();
        return;
      } catch {
        // Report the transport failure without exposing the gateway configuration.
      }
    }
    this.options.onError(error);
  }

  close(finalPacket?: Buffer) {
    const ws = this.ws;
    if (!ws) return;
    this.ws = undefined;
    clearTimeout(this.timer);
    if (ws.readyState === WebSocket.OPEN) {
      if (finalPacket) ws.send(finalPacket);
      ws.close();
    } else if (ws.readyState === WebSocket.CONNECTING) ws.terminate();
  }
}
