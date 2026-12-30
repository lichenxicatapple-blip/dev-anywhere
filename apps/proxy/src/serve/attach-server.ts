import { randomUUID } from "node:crypto";
import { createServer, type Socket } from "node:net";
import { setLocalIpcEndpointPermissions } from "../common/local-ipc-endpoint.js";
import {
  attachLine,
  AttachRequestSchema,
  AttachSessionSchema,
  readAttachMessages,
  type AttachResponse,
} from "../ipc/attach-protocol.js";
import { serializeIpc, type IpcMessage } from "../ipc/ipc-protocol.js";
import type { RelayInputHandlers } from "./relay-input-handlers.js";
import type { SessionInfo, SessionManager } from "./session-manager.js";

const MAX_PENDING_BYTES = 4 * 1024 * 1024;
const TIMEOUT_MS = 5_000;

interface Subscription {
  sessionId: string;
  requestId: string;
  resize: (cols: number, rows: number) => void;
  watermark: number | null;
  pending: { data: Buffer; seq: number }[];
  buffered: number;
}

interface Client {
  socket: Socket;
  timer: NodeJS.Timeout;
  subscription?: Subscription;
}

function writable(socket?: Socket): socket is Socket & { writable: true } {
  return !!socket?.writable && !socket.destroyed && !socket.writableEnded;
}

export class AttachHub {
  private readonly clients = new Set<Client>();
  // Recognize late snapshots after detach/timeout without keeping expired requests in memory.
  private readonly prefix = `local-attach:${randomUUID()}:`;
  private nextId = 0;

  constructor(
    private readonly sessions: Pick<SessionManager, "listSessions" | "getSession">,
    private readonly terminals: ReadonlyMap<string, Socket>,
    private readonly inputHandlers: Pick<RelayInputHandlers, "sendPtyInput">,
  ) {}

  private describe(session: SessionInfo) {
    return AttachSessionSchema.parse({
      ...session,
      attachable: session.mode === "pty" && writable(this.terminals.get(session.id)),
    });
  }

  accept(socket: Socket): void {
    const client: Client = { socket, timer: setTimeout(() => socket.destroy(), TIMEOUT_MS) };
    this.clients.add(client);
    socket.on("error", () => socket.destroy());
    socket.once("end", () => {
      if (!this.clients.has(client)) return; // A final reply may still be flushing.
      this.remove(client);
      socket.destroy();
    });
    socket.once("close", () => this.remove(client));
    const invalid = () => this.finish(client, { type: "error", code: "invalid_request" });
    readAttachMessages(
      socket,
      AttachRequestSchema,
      (message) => {
        const sub = client.subscription;
        if (!sub) {
          if (message.type === "list") {
            const sessions = this.sessions.listSessions().sort((a, b) => b.updatedAt - a.updatedAt);
            this.finish(client, {
              type: "list",
              sessions: sessions.map((session) => this.describe(session)),
              ptyPids: Object.fromEntries(
                sessions.filter((s) => s.mode === "pty").map((s) => [s.id, s.pid]),
              ),
            });
          } else if (message.type === "open") {
            this.open(client, message.sessionId, message.cols, message.rows);
          } else invalid();
          return;
        }
        if (message.type === "input") {
          const terminal = this.terminals.get(sub.sessionId);
          if (
            terminal &&
            terminal.writableLength + Buffer.byteLength(message.data) > MAX_PENDING_BYTES
          ) {
            return this.finish(client, { type: "error", code: "buffer_overflow" });
          }
          if (
            !writable(terminal) ||
            !this.inputHandlers.sendPtyInput(sub.sessionId, message.data)
          ) {
            this.finish(client, { type: "closed", reason: "terminal_disconnected" });
          }
        } else if (message.type === "resize") {
          sub.resize(message.cols, message.rows);
        } else invalid();
      },
      invalid,
    );
  }

  private open(client: Client, sessionId: string, cols: number, rows: number): void {
    const session = this.sessions.getSession(sessionId);
    if (!session) return this.finish(client, { type: "error", code: "session_missing" });
    if (session.mode !== "pty") {
      return this.finish(client, {
        type: "error",
        code: "json_session",
        session: this.describe(session),
      });
    }
    const terminal = this.terminals.get(sessionId);
    if (!writable(terminal)) {
      return this.finish(client, { type: "error", code: "terminal_unavailable" });
    }
    const requestId = this.prefix + ++this.nextId;
    const resize = (cols: number, rows: number) => {
      if (session.ptyOwner === "proxy-hosted" && cols > 0 && rows > 0 && writable(terminal)) {
        terminal.write(serializeIpc({ type: "pty_resize_request", sessionId, cols, rows }));
      }
    };
    clearTimeout(client.timer);
    client.timer = setTimeout(
      () => this.finish(client, { type: "error", code: "snapshot_timeout" }),
      TIMEOUT_MS,
    );
    client.subscription = {
      sessionId,
      requestId,
      resize,
      watermark: null,
      pending: [],
      buffered: 0,
    };
    resize(cols, rows);
    terminal.write(serializeIpc({ type: "pty_subscribe", sessionId, requestId }));
  }

  consumeSnapshot(message: Extract<IpcMessage, { type: "pty_snapshot" }>): boolean {
    if (!message.requestId.startsWith(this.prefix)) return false;
    for (const client of this.clients) {
      const sub = client.subscription;
      if (
        !sub ||
        sub.requestId !== message.requestId ||
        sub.sessionId !== message.sessionId ||
        sub.watermark !== null
      )
        continue;
      clearTimeout(client.timer);
      sub.watermark = message.outputSeq;
      this.write(client, "snapshot", message.data);
      for (const frame of sub.pending.sort((a, b) => a.seq - b.seq)) {
        if (!client.subscription) break;
        if (frame.seq <= sub.watermark) continue;
        sub.watermark = frame.seq;
        this.write(client, "output", frame.data);
      }
      sub.pending.length = 0;
      break;
    }
    return true;
  }

  onPtyOutput(sessionId: string, data: Buffer, outputSeq: number): void {
    if (!data.length) return;
    for (const client of this.clients) {
      const sub = client.subscription;
      if (!sub || sub.sessionId !== sessionId) continue;
      if (sub.watermark === null) {
        // Count per-frame overhead too so tiny frames cannot exhaust memory.
        sub.buffered += data.length + 64;
        if (sub.buffered > MAX_PENDING_BYTES) {
          this.finish(client, { type: "error", code: "buffer_overflow" });
          continue;
        }
        sub.pending.push({ data, seq: outputSeq });
      } else if (outputSeq > sub.watermark) {
        sub.watermark = outputSeq;
        this.write(client, "output", data);
      }
    }
  }

  private write(client: Client, type: "snapshot" | "output", data: Buffer | string): void {
    const { socket } = client;
    if (!writable(socket)) return;
    // A stalled reader must never pause the worker, Web or another attached terminal.
    const bytes = Buffer.byteLength(data);
    if (socket.writableLength + bytes > MAX_PENDING_BYTES) {
      return this.finish(client, { type: "error", code: "buffer_overflow" });
    }
    socket.cork();
    socket.write(attachLine({ type, bytes }));
    socket.write(data);
    socket.uncork();
  }

  closeSession(
    sessionId: string,
    reason: "session_exited" | "terminal_disconnected",
    exitCode?: number,
  ): void {
    for (const client of this.clients) {
      if (client.subscription?.sessionId === sessionId) {
        this.finish(client, { type: "closed", reason, exitCode });
      }
    }
  }

  close(): void {
    for (const client of this.clients) {
      if (client.subscription) this.finish(client, { type: "closed", reason: "service_stopping" });
      else client.socket.destroy();
    }
  }

  private finish(client: Client, message: AttachResponse): void {
    this.remove(client);
    const { socket } = client;
    if (!writable(socket)) {
      socket.destroy();
      return;
    }
    client.timer = setTimeout(() => socket.destroy(), TIMEOUT_MS);
    socket.end(attachLine(message), () => socket.destroy());
  }

  private remove(client: Client): void {
    clearTimeout(client.timer);
    this.clients.delete(client);
    client.subscription = undefined;
  }
}

export async function startAttachServer(path: string, hub: AttachHub) {
  const server = createServer((socket) => hub.accept(socket));
  server.maxConnections = 32;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => {
      server.off("error", reject);
      try {
        setLocalIpcEndpointPermissions(path);
        resolve();
      } catch (error) {
        server.close();
        reject(error);
      }
    });
  });
  return {
    close() {
      server.close();
      hub.close();
    },
  };
}
