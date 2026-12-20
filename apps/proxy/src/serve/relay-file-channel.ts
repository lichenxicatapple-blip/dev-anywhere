import {
  DELEGATION_STREAM_PREFIX,
  decodeFileStreamFrame,
  FileSocketTransport,
  fileSocketErrorCode,
  RelayControlSchema,
  serializeControl,
} from "@dev-anywhere/shared";
import { WebSocket } from "ws";
import { serviceLogger } from "../common/logger.js";
import type { AgentDelegation } from "./agent-delegation.js";
import type { RelayConnection } from "./relay-connection.js";
import type { FileUploadReceiver } from "./file-upload-receiver.js";
import { RemoteFileStreamManager } from "./remote-file-stream.js";
import { RemoteFileUploadManager } from "./remote-file-upload.js";
import type { SessionManager } from "./session-manager.js";

const RETRY_MS = [1_000, 2_000, 5_000, 10_000, 30_000];
const TICKET_WAIT_MS = 5_000;
const HEARTBEAT_MS = 15_000;

interface Connection {
  generation: number;
  socket: WebSocket;
  transport: FileSocketTransport;
  streams: RemoteFileStreamManager;
  uploads: RemoteFileUploadManager;
  heartbeat?: NodeJS.Timeout;
}

/** Only the upload receipts and the control connection outlive a file socket. */
export class RelayFileChannel {
  private current?: Connection;
  private generation = 0;
  private enabled = false;
  private disposed = false;
  private retry?: NodeJS.Timeout;
  private attempts = 0;

  constructor(
    private readonly relayUrl: string,
    private readonly control: Pick<RelayConnection, "sendRawNow">,
    private readonly sessions: SessionManager,
    private readonly receiver: FileUploadReceiver,
    private readonly delegation?: Pick<AgentDelegation, "sender" | "receiver">,
    private readonly connect = (url: URL) =>
      new WebSocket(url, { perMessageDeflate: false, handshakeTimeout: TICKET_WAIT_MS }),
  ) {}

  // Called only after control admission. Never enqueue a ticket request across a reconnect.
  request(): void {
    if (this.disposed) return;
    this.enabled = true;
    this.requestTicket();
  }

  private requestTicket(): void {
    if (!this.enabled || this.current || this.retry) return;
    try {
      if (!this.control.sendRawNow(serializeControl({ type: "remote_file_channel_request" })))
        return this.close();
      this.schedule(true);
    } catch (error) {
      serviceLogger.warn(
        { code: fileSocketErrorCode(error) },
        "File channel ticket request failed",
      );
      this.schedule(false);
    }
  }

  private schedule(awaitingTicket: boolean): void {
    if (!this.enabled || this.current || this.retry) return;
    const base = RETRY_MS[Math.min(this.attempts, RETRY_MS.length - 1)];
    if (!awaitingTicket) this.attempts++;
    const delayMs = Math.max(
      awaitingTicket ? TICKET_WAIT_MS : 0,
      Math.round(base * (0.9 + Math.random() * 0.2)),
    );
    const timer = setTimeout(() => {
      if (this.retry !== timer) return;
      this.retry = undefined;
      if (awaitingTicket) this.attempts++;
      this.requestTicket();
    }, delayMs).unref();
    this.retry = timer;
  }

  open(ticket: string): void {
    if (!this.enabled) return;
    clearTimeout(this.retry);
    this.retry = undefined;
    // The Relay can proactively replace a socket before the local TCP close arrives.
    if (this.current) this.retire(this.current, "replaced");
    const generation = ++this.generation;
    let socket: WebSocket;
    try {
      const url = new URL(this.relayUrl.replace(/\/$/u, "") + "/proxy-files");
      url.searchParams.set("ticket", ticket);
      socket = this.connect(url);
    } catch (error) {
      serviceLogger.warn(
        { generation, code: fileSocketErrorCode(error) },
        "File channel creation failed",
      );
      this.schedule(false);
      return;
    }

    const transport = new FileSocketTransport(socket, {
      side: "proxy",
      failed: (reason, code) => this.retire(connection, reason, code),
      answered: (rttMs) => {
        if (Date.now() - openedAt >= 30_000) this.attempts = 0;
        serviceLogger.debug(
          { generation, rttMs, bufferedAmount: socket.bufferedAmount },
          "File channel pong",
        );
      },
      dropped: (kind, count) =>
        serviceLogger.warn({ generation, kind, count }, "Invalid file channel frames dropped"),
    });
    const sender = {
      sendRaw: (data: string, written?: (ok: boolean) => void) => transport.send(data, written),
      sendBinary: (data: Uint8Array, written?: (ok: boolean) => void) =>
        transport.send(data, written),
    };
    let openedAt = 0;
    const connection: Connection = {
      generation,
      socket,
      transport,
      streams: new RemoteFileStreamManager({
        relayConnection: sender,
        sessionManager: this.sessions,
        generation,
      }),
      uploads: new RemoteFileUploadManager({
        receiver: this.receiver,
        relayConnection: sender,
        sessionManager: this.sessions,
      }),
    };
    this.current = connection;
    socket.on("error", (error) => this.retire(connection, "error", fileSocketErrorCode(error)));
    socket.on("close", (code) => this.retire(connection, "close", code));
    socket.on("open", () => {
      if (this.current !== connection) return;
      openedAt = Date.now();
      serviceLogger.info({ generation }, "Relay file connection opened");
      this.delegation?.sender.connected(socket);
      connection.heartbeat = setInterval(() => transport.probe(), HEARTBEAT_MS).unref();
      transport.probe();
    });
    socket.on("message", (data, binary) => {
      if (this.current !== connection) return;
      const { streams, uploads } = connection;
      if (binary) {
        const frame = Buffer.isBuffer(data) ? decodeFileStreamFrame(data) : null;
        if (!frame) return transport.drop("binary");
        if (frame.streamId.startsWith(DELEGATION_STREAM_PREFIX))
          this.delegation?.receiver.binary(frame);
        else uploads.handleFrame(frame);
        return;
      }
      let raw: unknown;
      try {
        raw = JSON.parse(data.toString());
      } catch {
        return transport.drop("control");
      }
      const parsed = RelayControlSchema.safeParse(raw);
      if (!parsed.success) return transport.drop("control");
      try {
        switch (parsed.data.type) {
          case "agent_delegate_file_open":
            this.delegation?.receiver.open(socket, parsed.data);
            break;
          case "agent_delegate_file_finish":
            this.delegation?.receiver.finish(parsed.data.streamId);
            break;
          case "agent_delegate_file_ack":
          case "agent_delegate_file_saved":
            transport.progress();
            this.delegation?.sender.handle(parsed.data);
            break;
          case "agent_delegate_file_reset":
            this.delegation?.receiver.reset(parsed.data.streamId);
            this.delegation?.sender.handle(parsed.data);
            break;
          case "remote_file_stream_request":
            streams.start(parsed.data);
            break;
          case "remote_file_stream_cancel":
            streams.cancel(parsed.data);
            break;
          case "remote_file_stream_ack":
            if (streams.acknowledge(parsed.data)) transport.progress();
            break;
          case "remote_file_upload_stream_request":
            void uploads.start(parsed.data);
            break;
          case "remote_file_upload_stream_complete":
            uploads.complete(parsed.data);
            break;
          case "remote_file_upload_stream_cancel":
            uploads.cancel(parsed.data.requestId);
            break;
          default:
            transport.drop("control");
        }
      } catch (error) {
        this.retire(connection, "handler", fileSocketErrorCode(error));
      }
    });
  }

  private retire(connection: Connection, reason: string, code?: number | string): void {
    if (this.current !== connection) return;
    this.current = undefined;
    const { socket, streams, uploads, generation, transport } = connection;
    clearInterval(connection.heartbeat);
    transport.dispose();
    streams.cancelAll();
    uploads.cancelAll();
    this.delegation?.sender.disconnect();
    this.delegation?.receiver.disconnect();
    const details = { generation, reason, code, ...transport.diagnostics() };
    if (reason === "replaced" || !this.enabled)
      serviceLogger.info(details, "Relay file connection closed");
    else serviceLogger.warn(details, "Relay file connection interrupted");
    if (socket.readyState !== WebSocket.CLOSED) socket.terminate();
    if (reason !== "replaced") this.schedule(false);
  }

  close(): void {
    this.enabled = false;
    clearTimeout(this.retry);
    this.retry = undefined;
    this.attempts = 0;
    if (this.current) this.retire(this.current, "control-offline");
  }

  dispose(): void {
    this.disposed = true;
    this.close();
  }
}
