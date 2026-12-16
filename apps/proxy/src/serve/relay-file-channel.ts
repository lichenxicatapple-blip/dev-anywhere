import { RelayControlSchema, serializeControl } from "@dev-anywhere/shared";
import { WebSocket } from "ws";
import type { RelayConnection } from "./relay-connection.js";
import type { FileUploadReceiver } from "./file-upload-receiver.js";
import { RemoteFileStreamManager } from "./remote-file-stream.js";
import { RemoteFileUploadManager } from "./remote-file-upload.js";
import type { SessionManager } from "./session-manager.js";

/** A secondary socket dedicated to relayed file bytes and their flow-control messages. */
export class RelayFileChannel {
  private socket: WebSocket | undefined;
  private readonly streams: RemoteFileStreamManager;
  private readonly uploads: RemoteFileUploadManager;

  constructor(
    private readonly relayUrl: string,
    private readonly control: Pick<RelayConnection, "sendRaw">,
    sessions: SessionManager,
    receiver: FileUploadReceiver,
  ) {
    const sender = {
      sendRaw: (data: string) => {
        if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(data);
      },
      sendBinary: (data: Uint8Array) => {
        if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(data, { binary: true });
      },
    };
    this.streams = new RemoteFileStreamManager({
      relayConnection: sender,
      sessionManager: sessions,
    });
    this.uploads = new RemoteFileUploadManager({
      receiver,
      relayConnection: sender,
      sessionManager: sessions,
    });
  }

  request(): void {
    this.control.sendRaw(serializeControl({ type: "remote_file_channel_request" }));
  }

  open(ticket: string): void {
    this.close();
    const url = new URL(this.relayUrl.replace(/\/$/u, "") + "/proxy-files");
    url.searchParams.set("ticket", ticket);
    const socket = new WebSocket(url, { perMessageDeflate: false, handshakeTimeout: 5_000 });
    this.socket = socket;
    socket.on("error", () => socket.terminate());
    socket.on("close", () => {
      if (this.socket === socket) this.close();
    });
    socket.on("message", (data, binary) => {
      if (this.socket !== socket) return;
      if (binary) {
        if (Buffer.isBuffer(data)) this.uploads.handleBinary(data);
        return;
      }
      try {
        const parsed = RelayControlSchema.safeParse(JSON.parse(data.toString()));
        if (!parsed.success) return;
        switch (parsed.data.type) {
          case "remote_file_stream_request":
            this.streams.start(parsed.data);
            break;
          case "remote_file_stream_cancel":
            this.streams.cancel(parsed.data);
            break;
          case "remote_file_stream_ack":
            this.streams.acknowledge(parsed.data);
            break;
          case "remote_file_upload_stream_request":
            void this.uploads.start(parsed.data);
            break;
          case "remote_file_upload_stream_complete":
            this.uploads.complete(parsed.data);
            break;
          case "remote_file_upload_stream_cancel":
            this.uploads.cancel(parsed.data.requestId);
            break;
        }
      } catch {
        this.close();
      }
    });
  }

  close(): void {
    const socket = this.socket;
    this.socket = undefined;
    socket?.terminate();
    this.streams.cancelAll();
    this.uploads.cancelAll();
  }
}
