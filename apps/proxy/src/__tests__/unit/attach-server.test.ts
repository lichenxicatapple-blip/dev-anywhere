import type { Socket } from "node:net";
import { Duplex, PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AttachHub } from "#src/serve/attach-server.js";
import {
  attachLine,
  AttachResponseSchema,
  readAttachMessages,
  type AttachResponse,
} from "#src/ipc/attach-protocol.js";
import type { IpcMessage } from "#src/ipc/ipc-protocol.js";
import type { SessionInfo } from "#src/serve/session-manager.js";

function fixture(owner: "proxy-hosted" | "local-terminal" = "proxy-hosted") {
  const common = {
    kind: "agent",
    provider: "codex",
    state: "idle",
    createdAt: 1,
    cwd: "/repo",
    pid: 77,
  } as const;
  const sessions: SessionInfo[] = [
    { ...common, id: "pty", mode: "pty", ptyOwner: owner, updatedAt: 3 },
    { ...common, id: "disconnected", mode: "pty", ptyOwner: owner, updatedAt: 2 },
    { ...common, id: "json", mode: "json", historySessionId: "native", updatedAt: 8 },
  ];
  const sent: IpcMessage[] = [];
  const terminal = new Duplex({
    read() {},
    write(data, _encoding, callback) {
      sent.push(JSON.parse(data.toString()));
      callback();
    },
  }) as unknown as Socket;
  const sendPtyInput = vi.fn(() => true);
  const hub = new AttachHub(
    { listSessions: () => [...sessions], getSession: (id) => sessions.find((s) => s.id === id) },
    new Map([["pty", terminal]]),
    { sendPtyInput },
  );
  const client = () => {
    const messages: AttachResponse[] = [];
    const data: Buffer[] = [];
    const receiver = new PassThrough() as unknown as Socket;
    readAttachMessages(
      receiver,
      AttachResponseSchema,
      (message) => messages.push(message),
      () => {
        throw new Error("Bad response");
      },
      (part) => data.push(part),
    );
    const socket = new Duplex({
      read() {},
      write(data, _encoding, callback) {
        receiver.write(data);
        callback();
      },
    }) as unknown as Socket;
    hub.accept(socket);
    const send = (text: string) => socket.emit("data", Buffer.from(text));
    const open = (sessionId = "pty") => {
      send(attachLine({ type: "open", sessionId, cols: 100, rows: 30 }));
      const msg = sent.at(-1);
      return msg?.type === "pty_subscribe" ? msg.requestId : "";
    };
    return { socket, messages, data: () => Buffer.concat(data), send, open };
  };
  const snapshot = (requestId: string, outputSeq = 5, sessionId = "pty", data = "快照\n") =>
    hub.consumeSnapshot({
      type: "pty_snapshot",
      requestId,
      sessionId,
      outputSeq,
      cols: 100,
      rows: 30,
      data,
    });
  return { hub, sent, terminal, sendPtyInput, client, snapshot };
}

afterEach(() => vi.useRealTimers());

describe("local attach IPC", () => {
  it("lists a fresh sorted projection and distinguishes missing, JSON and unbound terminals", () => {
    const { client, sent } = fixture();
    const list = client();
    list.send(attachLine({ type: "list" }));
    expect(list.messages[0]).toMatchObject({
      type: "list",
      sessions: [
        { id: "json", attachable: false, historySessionId: "native" },
        { id: "pty", attachable: true, ptyOwner: "proxy-hosted" },
        { id: "disconnected", attachable: false },
      ],
    });
    for (const [id, code] of [
      ["absent", "session_missing"],
      ["json", "json_session"],
      ["disconnected", "terminal_unavailable"],
    ]) {
      const conn = client();
      conn.open(id);
      expect(conn.messages).toEqual([expect.objectContaining({ type: "error", code })]);
      if (id === "json")
        expect(conn.messages[0]).toMatchObject({
          session: { historySessionId: "native", cwd: "/repo" },
        });
    }
    expect(sent).toEqual([]);
  });

  it("isolates concurrent snapshots, orders queued bytes and never replays a covered frame", () => {
    const { hub, client, snapshot } = fixture();
    const a = client();
    const b = client();
    const first = a.open();
    const second = b.open();
    expect(first).not.toBe(second);
    expect(snapshot("web-request")).toBe(false);
    expect(snapshot(first, 1, "other")).toBe(true);
    hub.onPtyOutput("pty", Buffer.from("included"), 5);
    hub.onPtyOutput("pty", Buffer.from("seven"), 7);
    hub.onPtyOutput("pty", Buffer.from("six"), 6);
    hub.onPtyOutput("pty", Buffer.from("duplicate"), 6);
    hub.onPtyOutput("other", Buffer.from("unrelated"), 8);
    expect(a.messages).toEqual([]);
    expect(snapshot(first)).toBe(true);
    expect(a.data().toString()).toBe("快照\nsixseven");
    expect(b.data()).toHaveLength(0);
    expect(snapshot(second, 7)).toBe(true);
    expect(snapshot(second, 8)).toBe(true);
    hub.onPtyOutput("pty", Buffer.from("late"), 7);
    const binary = Buffer.from([0, 0xff, 10, 0x1b]);
    hub.onPtyOutput("pty", binary, 9);
    expect(a.data()).toEqual(Buffer.concat([Buffer.from("快照\nsixseven"), binary]));
    expect(b.data()).toEqual(Buffer.concat([Buffer.from("快照\n"), binary]));
    hub.closeSession("pty", "session_exited", 13);
    for (const conn of [a, b]) {
      expect(conn.messages.at(-1)).toEqual({
        type: "closed",
        reason: "session_exited",
        exitCode: 13,
      });
    }
    expect(snapshot(first)).toBe(true);
  });

  it.each(["proxy-hosted", "local-terminal"] as const)(
    "only resizes hosted PTYs and records input via the shared handler (%s)",
    (owner) => {
      const { client, hub, sent, sendPtyInput } = fixture(owner);
      const conn = client();
      const requestId = conn.open();
      conn.send(
        attachLine({ type: "resize", cols: 0, rows: 22 }) +
          attachLine({ type: "resize", cols: 90, rows: 24 }),
      );
      const subscribe = { type: "pty_subscribe", sessionId: "pty", requestId };
      expect(sent).toEqual(
        owner === "proxy-hosted"
          ? [
              { type: "pty_resize_request", sessionId: "pty", cols: 100, rows: 30 },
              subscribe,
              { type: "pty_resize_request", sessionId: "pty", cols: 90, rows: 24 },
            ]
          : [subscribe],
      );
      const input = Buffer.from(attachLine({ type: "input", data: "中\x1b[A\x03" }));
      for (const byte of input) conn.socket.emit("data", Buffer.from([byte]));
      expect(sendPtyInput).toHaveBeenCalledWith("pty", "中\x1b[A\x03");
      hub.close();
      expect(conn.messages).toEqual([{ type: "closed", reason: "service_stopping" }]);
    },
  );

  it("rejects invalid order, overlong requests and abandoned or over-budget snapshots", () => {
    vi.useFakeTimers();
    const { hub, client, sendPtyInput, snapshot } = fixture();
    const idle = client();
    const invalid = client();
    invalid.send(attachLine({ type: "input", data: "no session" }));
    expect(sendPtyInput).not.toHaveBeenCalled();
    const long = client();
    long.send("a".repeat(256 * 1024));
    long.send("b");
    for (const conn of [invalid, long]) {
      expect(conn.messages).toEqual([{ type: "error", code: "invalid_request" }]);
    }
    const slow = client();
    const request = slow.open();
    vi.advanceTimersByTime(5_001);
    expect(idle.socket.destroyed).toBe(true);
    expect(slow.messages).toEqual([{ type: "error", code: "snapshot_timeout" }]);
    expect(snapshot(request)).toBe(true);
    const flooded = client();
    flooded.open();
    hub.onPtyOutput("pty", Buffer.alloc(4 * 1024 * 1024 + 1), 1);
    expect(flooded.messages).toEqual([{ type: "error", code: "buffer_overflow" }]);
    const lost = client();
    lost.open();
    sendPtyInput.mockReturnValue(false);
    lost.send(attachLine({ type: "input", data: "x" }));
    expect(lost.messages).toEqual([{ type: "closed", reason: "terminal_disconnected" }]);
  });

  it("counts the next UTF-8 input against the terminal backlog and closes only its sender", () => {
    const { hub, terminal, client, sendPtyInput, snapshot } = fixture();
    const a = client();
    const b = client();
    snapshot(a.open());
    snapshot(b.open());
    Object.defineProperty(terminal, "writableLength", { value: 4 * 1024 * 1024 - 2 });
    a.send(attachLine({ type: "input", data: "中" }));
    expect(a.messages.at(-1)).toEqual({ type: "error", code: "buffer_overflow" });
    expect(sendPtyInput).not.toHaveBeenCalled();
    b.send(attachLine({ type: "input", data: "ok" }));
    expect(sendPtyInput).toHaveBeenCalledExactlyOnceWith("pty", "ok");
    expect(terminal.destroyed).toBe(false);
    hub.close();
    expect(b.messages.at(-1)).toMatchObject({ reason: "service_stopping" });
  });

  it("bounds individual snapshots and queued output including the current frame", () => {
    const { hub, client, snapshot } = fixture();
    const oversized = client();
    snapshot(oversized.open(), 5, "pty", "🟢".repeat(1024 * 1024 + 1));
    expect(oversized.data()).toHaveLength(0);
    const slow = client();
    const fast = client();
    const colored = "\x1b[38;2;120;160;200m中".repeat(80_000);
    snapshot(fast.open(), 5, "pty", colored);
    snapshot(slow.open());
    Object.defineProperty(slow.socket, "writableLength", { value: 4 * 1024 * 1024 - 2 });
    hub.onPtyOutput("pty", Buffer.from("中"), 6);
    for (const conn of [oversized, slow]) {
      expect(conn.messages.at(-1)).toEqual({ type: "error", code: "buffer_overflow" });
    }
    expect(fast.data().toString()).toBe(colored + "中");
    expect(slow.data().toString()).toBe("快照\n");
    hub.close();
  });

  it("reclaims either half-close without waiting for the snapshot or the next output", () => {
    const { hub, client, snapshot } = fixture();
    const idle = client();
    const readingEnded = client();
    const writingEnded = client();
    const id = readingEnded.open();
    writingEnded.open();
    idle.socket.emit("end");
    readingEnded.socket.emit("end");
    writingEnded.socket.end();
    hub.closeSession("pty", "terminal_disconnected");
    expect(snapshot(id)).toBe(true);
    for (const conn of [idle, readingEnded, writingEnded]) {
      expect(conn.socket.destroyed).toBe(true);
      expect(conn.messages).toEqual([]);
    }
  });

  it("reads coalesced headers and raw payloads split at arbitrary byte boundaries", () => {
    const socket = new PassThrough() as unknown as Socket;
    const data: Buffer[] = [];
    const messages: AttachResponse[] = [];
    const invalid = vi.fn();
    readAttachMessages(
      socket,
      AttachResponseSchema,
      (m) => messages.push(m),
      invalid,
      (b) => data.push(b),
    );
    const payload = Buffer.from("中文\x1b[m\n{}\x00");
    const wire = Buffer.concat([
      Buffer.from(attachLine({ type: "snapshot", bytes: payload.length })),
      payload,
      Buffer.from(attachLine({ type: "output", bytes: 2 })),
      Buffer.of(0, 10),
      Buffer.from(attachLine({ type: "closed", reason: "terminal_disconnected" })),
    ]);
    for (let i = 0; i < wire.length; i += 7) socket.write(wire.subarray(i, i + 7));
    expect(invalid).not.toHaveBeenCalled();
    expect(messages.map((m) => m.type)).toEqual(["snapshot", "output", "closed"]);
    expect(Buffer.concat(data)).toEqual(Buffer.concat([payload, Buffer.of(0, 10)]));
  });

  it("discards a disconnected reader's late snapshot without affecting a fresh subscription", async () => {
    const { client, hub, snapshot } = fixture();
    const gone = client();
    const stale = gone.open();
    const closed = new Promise<void>((resolve) => gone.socket.once("close", resolve));
    gone.socket.destroy();
    await closed;
    const next = client();
    const current = next.open();
    expect(snapshot(stale)).toBe(true);
    expect(gone.messages).toHaveLength(0);
    expect(next.messages).toHaveLength(0);
    expect(snapshot(current)).toBe(true);
    expect(next.data().toString()).toBe("快照\n");
    hub.close();
  });
});
