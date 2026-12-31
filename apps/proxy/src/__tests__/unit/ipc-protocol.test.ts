import { describe, it, expect, vi } from "vitest";
import { PassThrough } from "node:stream";
import { TERMINAL_IPC_PROTOCOL_VERSION } from "#src/ipc/ipc-protocol.js";

function throwProtocolError(error: Error): never {
  throw error;
}

describe("IPC Protocol", () => {
  async function importIpc() {
    return await import("#src/ipc/ipc-protocol.js");
  }

  describe("serializeIpc", () => {
    it("produces valid JSON terminated with newline", async () => {
      const { serializeIpc } = await importIpc();
      const msg = {
        type: "pty_title_change" as const,
        sessionId: "s1",
        title: "Session one",
      };
      const result = serializeIpc(msg);

      expect(result.endsWith("\n")).toBe(true);
      expect(() => JSON.parse(result.trim())).not.toThrow();
    });

    it("round-trips through JSON.parse", async () => {
      const { serializeIpc } = await importIpc();
      const msg = {
        type: "session_create_request" as const,
        name: "test-session",
        mode: "pty" as const,
        provider: "claude" as const,
        cwd: "/tmp/test",
        pid: 12345,
        kind: "agent" as const,
        protocolVersion: TERMINAL_IPC_PROTOCOL_VERSION,
      };
      const serialized = serializeIpc(msg);
      const parsed = JSON.parse(serialized.trim());

      expect(parsed).toEqual(msg);
    });

    it("accepts session create response with hook context", async () => {
      const { IpcMessageSchema, TERMINAL_IPC_PROTOCOL_VERSION } = await importIpc();
      const result = IpcMessageSchema.safeParse({
        type: "session_create_response",
        success: true,
        sessionId: "s1",
        protocolVersion: TERMINAL_IPC_PROTOCOL_VERSION,
        hook: {
          provider: "claude",
          sessionId: "s1",
          hookUrl: "http://127.0.0.1:17654/hook",
          marker: "marker-1",
          token: "token-1",
        },
      });

      expect(result.success).toBe(true);
    });

    it.each([
      [
        "request",
        {
          type: "session_create_request",
          kind: "agent",
          mode: "pty",
          provider: "claude",
          cwd: "/tmp",
          pid: 123,
        },
      ],
      ["response", { type: "session_create_response", success: true, sessionId: "s1" }],
    ])("rejects a terminal session create %s without protocolVersion", async (_label, message) => {
      const { IpcMessageSchema } = await importIpc();
      expect(IpcMessageSchema.safeParse(message).success).toBe(false);
    });

    it.each([
      [
        "request",
        {
          type: "session_create_request",
          protocolVersion: TERMINAL_IPC_PROTOCOL_VERSION - 1,
          kind: "agent",
          mode: "pty",
          provider: "claude",
          cwd: "/tmp",
          pid: 123,
        },
      ],
      [
        "response",
        {
          type: "session_create_response",
          success: true,
          protocolVersion: TERMINAL_IPC_PROTOCOL_VERSION - 1,
          sessionId: "s1",
        },
      ],
    ])(
      "rejects a terminal session create %s from another protocol generation",
      async (_label, message) => {
        const { IpcMessageSchema } = await importIpc();
        expect(IpcMessageSchema.safeParse(message).success).toBe(false);
      },
    );

    it("accepts a Codex PTY session create request", async () => {
      const { IpcMessageSchema } = await importIpc();
      const result = IpcMessageSchema.safeParse({
        type: "session_create_request",
        mode: "pty",
        provider: "codex",
        cwd: "/tmp/test",
        pid: 12345,
        kind: "agent",
        protocolVersion: TERMINAL_IPC_PROTOCOL_VERSION,
      });

      expect(result.success).toBe(true);
    });

    it("accepts a Kimi PTY session create request", async () => {
      const { IpcMessageSchema } = await importIpc();
      const result = IpcMessageSchema.safeParse({
        type: "session_create_request",
        mode: "pty",
        provider: "kimi",
        cwd: "/tmp/test",
        pid: 12345,
        kind: "agent",
        protocolVersion: TERMINAL_IPC_PROTOCOL_VERSION,
      });

      expect(result.success).toBe(true);
    });

    it.each([
      {
        type: "session_create_request",
        mode: "json",
        provider: "claude",
        cwd: "/tmp/test",
        pid: 12345,
        kind: "agent",
        protocolVersion: TERMINAL_IPC_PROTOCOL_VERSION,
      },
      {
        type: "session_create_request",
        mode: "pty",
        provider: "kimi",
        cwd: "/tmp/test",
        pid: 12345,
        kind: "terminal",
        protocolVersion: TERMINAL_IPC_PROTOCOL_VERSION,
      },
    ])("rejects impossible terminal create request combinations", async (message) => {
      const { IpcMessageSchema } = await importIpc();
      expect(IpcMessageSchema.safeParse(message).success).toBe(false);
    });

    it("requires explicit and internally complete terminal create responses", async () => {
      const { IpcMessageSchema, TERMINAL_IPC_PROTOCOL_VERSION } = await importIpc();

      expect(
        IpcMessageSchema.safeParse({
          type: "session_create_response",
          success: true,
          protocolVersion: TERMINAL_IPC_PROTOCOL_VERSION,
          sessionId: "session-1",
        }).success,
      ).toBe(true);
      expect(
        IpcMessageSchema.safeParse({
          type: "session_create_response",
          success: false,
          protocolVersion: TERMINAL_IPC_PROTOCOL_VERSION,
          error: "identity mismatch",
        }).success,
      ).toBe(true);
      expect(
        IpcMessageSchema.safeParse({
          type: "session_create_response",
          success: true,
          protocolVersion: TERMINAL_IPC_PROTOCOL_VERSION,
          error: "ambiguous",
        }).success,
      ).toBe(false);
      expect(
        IpcMessageSchema.safeParse({
          type: "session_create_response",
          success: false,
          protocolVersion: TERMINAL_IPC_PROTOCOL_VERSION,
          sessionId: "ambiguous",
        }).success,
      ).toBe(false);
    });

    it.each([
      { success: true, sessionId: "s1", error: "contradictory failure" },
      { success: false, error: "registration rejected", sessionId: "s1" },
      {
        success: false,
        error: "registration rejected",
        hook: {
          provider: "claude",
          sessionId: "s1",
          hookUrl: "http://127.0.0.1:17654/hook",
          marker: "marker-1",
          token: "token-1",
        },
      },
    ])("rejects conflicting known fields in an otherwise complete response: %j", async (fields) => {
      const { IpcMessageSchema } = await importIpc();
      expect(
        IpcMessageSchema.safeParse({
          type: "session_create_response",
          protocolVersion: TERMINAL_IPC_PROTOCOL_VERSION,
          ...fields,
          futureDescription: "Future response metadata",
        }).success,
      ).toBe(false);
    });

    it.each(["agent", "terminal"])(
      "still rejects unknown fields in %s session create requests",
      async (kind) => {
        const { IpcMessageSchema } = await importIpc();
        expect(
          IpcMessageSchema.safeParse({
            type: "session_create_request",
            protocolVersion: TERMINAL_IPC_PROTOCOL_VERSION,
            kind,
            mode: "pty",
            provider: "claude",
            cwd: "/tmp/test",
            pid: 12345,
            futureLaunchOption: true,
          }).success,
        ).toBe(false);
      },
    );

    it("requires PTY subscribe and snapshot requestId round-trip fields", async () => {
      const { IpcMessageSchema } = await importIpc();

      expect(
        IpcMessageSchema.safeParse({
          type: "pty_subscribe",
          sessionId: "sess-1",
          requestId: "pty-snapshot-1",
        }).success,
      ).toBe(true);
      expect(
        IpcMessageSchema.safeParse({
          type: "pty_snapshot",
          sessionId: "sess-1",
          cols: 80,
          rows: 24,
          data: "snapshot",
          outputSeq: 1,
          requestId: "pty-snapshot-1",
        }).success,
      ).toBe(true);
      expect(
        IpcMessageSchema.safeParse({
          type: "pty_subscribe",
          sessionId: "sess-1",
        }).success,
      ).toBe(false);
      expect(
        IpcMessageSchema.safeParse({
          type: "pty_snapshot",
          sessionId: "sess-1",
          cols: 80,
          rows: 24,
          data: "snapshot",
          outputSeq: 1,
        }).success,
      ).toBe(false);
    });

    it("requires the shared render-event sequence on PTY resize messages", async () => {
      const { IpcMessageSchema } = await importIpc();

      expect(
        IpcMessageSchema.parse({
          type: "pty_resize",
          sessionId: "sess-1",
          cols: 100,
          rows: 30,
          outputSeq: 8,
        }),
      ).toMatchObject({ type: "pty_resize", outputSeq: 8 });
      expect(
        IpcMessageSchema.safeParse({
          type: "pty_resize",
          sessionId: "sess-1",
          cols: 100,
          rows: 30,
        }).success,
      ).toBe(false);
    });

    it("accepts PTY detach messages", async () => {
      const { IpcMessageSchema } = await importIpc();

      expect(
        IpcMessageSchema.safeParse({
          type: "pty_detach",
          sessionId: "sess-1",
        }).success,
      ).toBe(true);
    });

    it("accepts PTY current-directory changes", async () => {
      const { IpcMessageSchema } = await importIpc();

      expect(
        IpcMessageSchema.safeParse({
          type: "pty_cwd_change",
          sessionId: "sess-1",
          cwd: "/Users/dev/My Project",
        }).success,
      ).toBe(true);
    });

    it("preserves optional PTY completion sources on protocol v2 and rejects unknown sources", async () => {
      const { IpcMessageSchema, TERMINAL_IPC_PROTOCOL_VERSION } = await importIpc();
      expect(TERMINAL_IPC_PROTOCOL_VERSION).toBe(2);
      const legacy = { type: "pty_semantic_event", sessionId: "s", state: "turn_complete", seq: 1 };
      expect(IpcMessageSchema.parse(legacy)).toEqual(legacy);
      for (const source of ["authoritative", "idle_timeout"]) {
        const message = { ...legacy, source };
        expect(IpcMessageSchema.parse(message)).toEqual(message);
      }
      expect(IpcMessageSchema.safeParse({ ...legacy, source: "unknown" }).success).toBe(false);
    });

    it("requires a PTY semantic event sequence number", async () => {
      const { IpcMessageSchema } = await importIpc();

      expect(
        IpcMessageSchema.safeParse({
          type: "pty_semantic_event",
          sessionId: "sess-1",
          state: "approval_wait",
          seq: 1,
          tool: "Bash",
        }).success,
      ).toBe(true);
      expect(
        IpcMessageSchema.safeParse({
          type: "pty_semantic_event",
          sessionId: "sess-1",
          state: "approval_wait",
          tool: "Bash",
        }).success,
      ).toBe(false);
    });

    it("accepts a structured provider startup error", async () => {
      const { WorkerMessageSchema } = await importIpc();
      expect(
        WorkerMessageSchema.safeParse({
          type: "worker_startup_error",
          provider: "codex",
          message: "thread already has an active writer",
          errorCode: "SESSION_ALREADY_ACTIVE",
          nativeSessionId: "019fa141-cdaf-78a2-a6c1-9cca04fb9f9a",
        }).success,
      ).toBe(true);
    });

    it("preserves bounded diagnostics on nonzero PTY and JSON exits", async () => {
      const { IpcMessageSchema, WorkerMessageSchema } = await importIpc();
      expect(
        IpcMessageSchema.parse({
          type: "pty_deregister",
          sessionId: "pty-1",
          exitCode: 1,
          errorTail: "Error: resume failed",
        }),
      ).toMatchObject({ exitCode: 1, errorTail: "Error: resume failed" });
      expect(
        WorkerMessageSchema.parse({
          type: "worker_exit",
          code: 1,
          errorTail: "Error: app-server exited",
        }),
      ).toMatchObject({ code: 1, errorTail: "Error: app-server exited" });
    });
  });

  describe("createIpcReader", () => {
    it.each([
      { success: true, sessionId: "s1" },
      { success: false, error: "registration rejected" },
    ])("reads an extended response and continues with notifications: %j", async (fields) => {
      const { createIpcReader } = await importIpc();
      const stream = new PassThrough();
      const messages: unknown[] = [];
      const protocolError = vi.fn();
      const response = {
        type: "session_create_response",
        protocolVersion: TERMINAL_IPC_PROTOCOL_VERSION,
        ...fields,
      };
      const notification = { type: "bridge_status", connected: true };
      const dispose = createIpcReader(
        stream,
        (msg) => messages.push(msg),
        undefined,
        protocolError,
      );
      try {
        stream.end(
          JSON.stringify({
            ...response,
            futureDescription: { label: "Future daemon metadata" },
          }) +
            "\n" +
            JSON.stringify(notification) +
            "\n",
        );

        await vi.waitFor(() => expect(messages).toEqual([response, notification]));
        expect(protocolError).not.toHaveBeenCalled();
      } finally {
        dispose();
        stream.destroy();
      }
    });

    it.each([
      { success: true, sessionId: "s1" },
      { success: false, error: "registration rejected" },
    ])("still rejects invalid known response fields with extensions: %j", async (fields) => {
      const { createIpcReader } = await importIpc();
      const stream = new PassThrough();
      const messages: unknown[] = [];
      const protocolError = vi.fn();
      const response = {
        type: "session_create_response",
        protocolVersion: TERMINAL_IPC_PROTOCOL_VERSION,
        ...fields,
        futureDescription: "Future daemon metadata",
      };
      const requiredField = fields.success ? "sessionId" : "error";
      const notification = { type: "bridge_status", connected: true };
      const dispose = createIpcReader(
        stream,
        (msg) => messages.push(msg),
        undefined,
        protocolError,
      );
      try {
        const invalid = [
          { ...response, protocolVersion: undefined },
          { ...response, protocolVersion: TERMINAL_IPC_PROTOCOL_VERSION + 1 },
          { ...response, [requiredField]: undefined },
          { ...response, [requiredField]: 123 },
        ];
        stream.end([...invalid, notification].map((item) => JSON.stringify(item) + "\n").join(""));

        await vi.waitFor(() => expect(messages).toEqual([notification]));
        expect(protocolError).toHaveBeenCalledTimes(invalid.length);
        for (const [error] of protocolError.mock.calls) {
          expect(error.message).toMatch(/IPC message validation failed/);
        }
      } finally {
        dispose();
        stream.destroy();
      }
    });

    it("parses complete NDJSON messages from a stream", async () => {
      const { createIpcReader, serializeIpc } = await importIpc();
      const stream = new PassThrough();
      const messages: unknown[] = [];

      createIpcReader(stream, (msg) => messages.push(msg), undefined, throwProtocolError);

      stream.write(
        serializeIpc({ type: "pty_title_change", sessionId: "s1", title: "Session one" }),
      );
      stream.write(
        serializeIpc({
          type: "session_create_request",
          name: "test",
          mode: "pty",
          provider: "claude",
          cwd: "/tmp/test",
          pid: 12345,
          kind: "agent",
          protocolVersion: TERMINAL_IPC_PROTOCOL_VERSION,
        }),
      );
      stream.end();

      await vi.waitFor(() => expect(messages).toHaveLength(2));
      expect(messages).toHaveLength(2);
      expect(messages[0]).toEqual({
        type: "pty_title_change",
        sessionId: "s1",
        title: "Session one",
      });
      expect(messages[1]).toEqual({
        type: "session_create_request",
        name: "test",
        mode: "pty",
        provider: "claude",
        cwd: "/tmp/test",
        pid: 12345,
        kind: "agent",
        protocolVersion: TERMINAL_IPC_PROTOCOL_VERSION,
      });
    });

    it("handles messages split across data events", async () => {
      const { createIpcReader } = await importIpc();
      const stream = new PassThrough();
      const messages: unknown[] = [];

      createIpcReader(stream, (msg) => messages.push(msg), undefined, throwProtocolError);

      // Split a single message across two writes
      const fullMsg =
        JSON.stringify({ type: "pty_title_change", sessionId: "s1", title: "Session one" }) + "\n";
      const splitPoint = Math.floor(fullMsg.length / 2);
      stream.write(fullMsg.slice(0, splitPoint));
      stream.write(fullMsg.slice(splitPoint));
      stream.end();

      await vi.waitFor(() => expect(messages).toHaveLength(1));
      expect(messages).toHaveLength(1);
      expect(messages[0]).toEqual({
        type: "pty_title_change",
        sessionId: "s1",
        title: "Session one",
      });
    });

    it("skips empty lines", async () => {
      const { createIpcReader } = await importIpc();
      const stream = new PassThrough();
      const messages: unknown[] = [];

      createIpcReader(stream, (msg) => messages.push(msg), undefined, throwProtocolError);

      stream.write(
        JSON.stringify({ type: "pty_title_change", sessionId: "s1", title: "Session one" }) + "\n",
      );
      stream.write("\n");
      stream.write(
        JSON.stringify({
          type: "session_create_request",
          mode: "pty",
          provider: "claude",
          cwd: "/tmp/test",
          pid: 12345,
          kind: "agent",
          protocolVersion: TERMINAL_IPC_PROTOCOL_VERSION,
        }) + "\n",
      );
      stream.end();

      await vi.waitFor(() => expect(messages).toHaveLength(2));
      expect(messages).toHaveLength(2);
    });

    it("calls onProtocolError for invalid JSON, continues processing valid messages, does NOT emit stream error", async () => {
      const { createIpcReader } = await importIpc();
      const stream = new PassThrough();
      const messages: unknown[] = [];
      const protocolErrors: Array<{ msg: string; line: string }> = [];
      const streamErrors: Error[] = [];
      stream.on("error", (err) => streamErrors.push(err));

      createIpcReader(
        stream,
        (msg) => messages.push(msg),
        undefined,
        (err, line) => protocolErrors.push({ msg: err.message, line }),
      );

      stream.write("not-valid-json\n");
      stream.write(
        JSON.stringify({ type: "pty_title_change", sessionId: "s1", title: "Session one" }) + "\n",
      );
      stream.end();

      await vi.waitFor(() => expect(messages).toHaveLength(1));
      // 单条坏行不应升级为传输层错误（避免 socket.on("error") → onDisconnect 把整个 session 推 ERROR）。
      expect(messages).toHaveLength(1);
      expect(streamErrors).toHaveLength(0);
      expect(protocolErrors).toHaveLength(1);
      expect(protocolErrors[0]!.msg).toMatch(/IPC message parse error/);
      expect(protocolErrors[0]!.line).toBe("not-valid-json");
    });

    it("calls onProtocolError for schema-invalid messages without breaking the reader", async () => {
      const { createIpcReader } = await importIpc();
      const stream = new PassThrough();
      const messages: unknown[] = [];
      const protocolErrors: Error[] = [];
      const streamErrors: Error[] = [];
      stream.on("error", (err) => streamErrors.push(err));

      createIpcReader(
        stream,
        (msg) => messages.push(msg),
        undefined,
        (err) => protocolErrors.push(err),
      );

      stream.write(JSON.stringify({ type: "totally_unknown_future_message" }) + "\n");
      stream.write(
        JSON.stringify({ type: "pty_title_change", sessionId: "s1", title: "Session one" }) + "\n",
      );
      stream.end();

      await vi.waitFor(() => expect(messages).toHaveLength(1));
      expect(messages).toHaveLength(1);
      expect(streamErrors).toHaveLength(0);
      expect(protocolErrors).toHaveLength(1);
      expect(protocolErrors[0]!.message).toMatch(/IPC message validation failed/);
    });

    it("does not misclassify application callback failures as protocol parse errors", async () => {
      const { createIpcReader, serializeIpc } = await importIpc();
      const stream = new PassThrough();
      const protocolErrors: Error[] = [];

      createIpcReader(
        stream,
        () => {
          throw new Error("application failure");
        },
        undefined,
        (err) => protocolErrors.push(err),
      );

      expect(() =>
        stream.write(
          serializeIpc({ type: "pty_title_change", sessionId: "s1", title: "Session one" }),
        ),
      ).toThrow("application failure");
      expect(protocolErrors).toEqual([]);
      stream.destroy();
    });
  });

  describe("IpcMessageSchema", () => {
    it("rejects unknown message type", async () => {
      const { IpcMessageSchema } = await importIpc();
      const result = IpcMessageSchema.safeParse({ type: "unknown_type" });
      expect(result.success).toBe(false);
    });
  });

  describe("encodeBinaryIpcFrame", () => {
    it("produces correct binary frame format: [0x00][4B len LE][1B sessionId_len][sessionId][4B outputSeq][data]", async () => {
      const { encodeBinaryIpcFrame, IPC_BINARY_MARKER } = await importIpc();
      const sessionId = "abc123";
      const data = Buffer.from("hello PTY");
      const frame = encodeBinaryIpcFrame(sessionId, data, 42);

      // marker byte
      expect(frame[0]).toBe(IPC_BINARY_MARKER);
      expect(frame[0]).toBe(0x00);

      // payload length (uint32LE): 1 + 6 + 4 + 9 = 20
      const payloadLen = frame.readUInt32LE(1);
      expect(payloadLen).toBe(1 + sessionId.length + 4 + data.length);

      // sessionId length byte
      expect(frame[5]).toBe(sessionId.length);

      // sessionId bytes
      const extractedSessionId = frame.subarray(6, 6 + sessionId.length).toString("utf-8");
      expect(extractedSessionId).toBe(sessionId);

      // output sequence
      const extractedOutputSeq = frame.readUInt32LE(6 + sessionId.length);
      expect(extractedOutputSeq).toBe(42);

      // PTY data
      const extractedData = frame.subarray(6 + sessionId.length + 4);
      expect(Buffer.compare(extractedData, data)).toBe(0);

      // total frame length
      expect(frame.length).toBe(1 + 4 + 1 + sessionId.length + 4 + data.length);
    });

    it("handles empty data buffer", async () => {
      const { encodeBinaryIpcFrame } = await importIpc();
      const frame = encodeBinaryIpcFrame("s1", Buffer.alloc(0), 1);
      const payloadLen = frame.readUInt32LE(1);
      expect(payloadLen).toBe(1 + 2 + 4); // 1B sid_len + 2B "s1" + 4B outputSeq
      expect(frame.length).toBe(1 + 4 + 1 + 2 + 4);
    });
  });

  describe("createIpcReader with binary frames", () => {
    it("parses binary frame via onBinaryFrame callback", async () => {
      const { createIpcReader, encodeBinaryIpcFrame } = await importIpc();
      const stream = new PassThrough();
      const jsonMsgs: unknown[] = [];
      const binaryFrames: Array<{ sessionId: string; data: Buffer; outputSeq: number }> = [];

      createIpcReader(
        stream,
        (msg) => jsonMsgs.push(msg),
        (sessionId, data, outputSeq) => binaryFrames.push({ sessionId, data, outputSeq }),
        throwProtocolError,
      );

      const ptyData = Buffer.from("terminal output");
      stream.write(encodeBinaryIpcFrame("sess-1", ptyData, 7));
      stream.end();

      await vi.waitFor(() => expect(binaryFrames).toHaveLength(1));
      expect(binaryFrames).toHaveLength(1);
      expect(binaryFrames[0].sessionId).toBe("sess-1");
      expect(Buffer.compare(binaryFrames[0].data, ptyData)).toBe(0);
      expect(binaryFrames[0].outputSeq).toBe(7);
      expect(jsonMsgs).toHaveLength(0);
    });

    it("handles mixed NDJSON and binary frames in same stream", async () => {
      const { createIpcReader, serializeIpc, encodeBinaryIpcFrame } = await importIpc();
      const stream = new PassThrough();
      const jsonMsgs: unknown[] = [];
      const binaryFrames: Array<{ sessionId: string; data: Buffer; outputSeq: number }> = [];

      createIpcReader(
        stream,
        (msg) => jsonMsgs.push(msg),
        (sessionId, data, outputSeq) => binaryFrames.push({ sessionId, data, outputSeq }),
        throwProtocolError,
      );

      // JSON message first
      stream.write(
        serializeIpc({ type: "pty_title_change", sessionId: "s1", title: "Session one" }),
      );
      // Binary frame
      stream.write(encodeBinaryIpcFrame("s1", Buffer.from("pty data 1"), 1));
      // Another JSON message
      stream.write(
        serializeIpc({ type: "pty_title_change", sessionId: "s2", title: "Session two" }),
      );
      // Another binary frame
      stream.write(encodeBinaryIpcFrame("s2", Buffer.from("pty data 2"), 2));
      stream.end();

      await vi.waitFor(() => {
        expect(jsonMsgs).toHaveLength(2);
        expect(binaryFrames).toHaveLength(2);
      });
      expect(jsonMsgs).toHaveLength(2);
      expect(binaryFrames).toHaveLength(2);
      expect(binaryFrames[0].sessionId).toBe("s1");
      expect(binaryFrames[0].outputSeq).toBe(1);
      expect(binaryFrames[1].sessionId).toBe("s2");
      expect(binaryFrames[1].outputSeq).toBe(2);
    });

    it("handles binary frame split across TCP chunks", async () => {
      const { createIpcReader, encodeBinaryIpcFrame } = await importIpc();
      const stream = new PassThrough();
      const binaryFrames: Array<{ sessionId: string; data: Buffer; outputSeq: number }> = [];

      createIpcReader(
        stream,
        () => {},
        (sessionId, data, outputSeq) => binaryFrames.push({ sessionId, data, outputSeq }),
        throwProtocolError,
      );

      const frame = encodeBinaryIpcFrame("sess-abc", Buffer.from("split me"), 3);
      // Split at various points across the frame header
      const split1 = 3; // middle of length field
      const split2 = 8; // middle of sessionId
      stream.write(frame.subarray(0, split1));
      stream.write(frame.subarray(split1, split2));
      stream.write(frame.subarray(split2));
      stream.end();

      await vi.waitFor(() => expect(binaryFrames).toHaveLength(1));
      expect(binaryFrames).toHaveLength(1);
      expect(binaryFrames[0].sessionId).toBe("sess-abc");
      expect(binaryFrames[0].data.toString()).toBe("split me");
      expect(binaryFrames[0].outputSeq).toBe(3);
    });

    it("handles NDJSON followed by binary frame in same chunk", async () => {
      const { createIpcReader, serializeIpc, encodeBinaryIpcFrame } = await importIpc();
      const stream = new PassThrough();
      const jsonMsgs: unknown[] = [];
      const binaryFrames: Array<{ sessionId: string; data: Buffer; outputSeq: number }> = [];

      createIpcReader(
        stream,
        (msg) => jsonMsgs.push(msg),
        (sessionId, data, outputSeq) => binaryFrames.push({ sessionId, data, outputSeq }),
        throwProtocolError,
      );

      // Concatenate JSON line and binary frame into a single write
      const jsonLine = serializeIpc({
        type: "pty_title_change",
        sessionId: "s1",
        title: "Session one",
      });
      const binaryFrame = encodeBinaryIpcFrame("s1", Buffer.from("combined"), 4);
      const combined = Buffer.concat([Buffer.from(jsonLine), binaryFrame]);
      stream.write(combined);
      stream.end();

      await vi.waitFor(() => {
        expect(jsonMsgs).toHaveLength(1);
        expect(binaryFrames).toHaveLength(1);
      });
      expect(jsonMsgs).toHaveLength(1);
      expect(binaryFrames).toHaveLength(1);
      expect(binaryFrames[0].data.toString()).toBe("combined");
      expect(binaryFrames[0].outputSeq).toBe(4);
    });

    it("skips binary frames when no binary callback is registered", async () => {
      const { createIpcReader, serializeIpc, encodeBinaryIpcFrame } = await importIpc();
      const stream = new PassThrough();
      const jsonMsgs: unknown[] = [];

      // No onBinaryFrame callback - binary frames should be silently skipped
      createIpcReader(stream, (msg) => jsonMsgs.push(msg), undefined, throwProtocolError);

      stream.write(encodeBinaryIpcFrame("s1", Buffer.from("ignored"), 1));
      stream.write(
        serializeIpc({ type: "pty_title_change", sessionId: "s1", title: "Session one" }),
      );
      stream.end();

      await vi.waitFor(() => expect(jsonMsgs).toHaveLength(1));
      expect(jsonMsgs).toHaveLength(1);
    });
  });
});

describe("Worker Protocol", () => {
  async function importIpc() {
    return await import("#src/ipc/ipc-protocol.js");
  }

  describe("serializeWorkerMsg", () => {
    it("round-trips through JSON.parse", async () => {
      const { serializeWorkerMsg } = await importIpc();
      const msg = {
        type: "worker_input" as const,
        content: "hello world",
      };
      const serialized = serializeWorkerMsg(msg);
      const parsed = JSON.parse(serialized.trim());

      expect(parsed).toEqual(msg);
    });
  });

  describe("createWorkerReader", () => {
    it.each(["worker_protocol_hello", "serve_protocol_hello"])(
      "reads extended %s and continues with the next message",
      async (type) => {
        const { createWorkerReader, WORKER_IPC_PROTOCOL_VERSION } = await importIpc();
        const stream = new PassThrough();
        const messages: unknown[] = [];
        const protocolError = vi.fn();
        const hello = {
          type,
          protocolVersion: WORKER_IPC_PROTOCOL_VERSION,
          sessionId: "s1",
          pid: 12345,
          ...(type === "worker_protocol_hello" ? { provider: "claude" } : {}),
        };
        const next =
          type === "worker_protocol_hello"
            ? { type: "worker_ready", pid: 12345 }
            : { type: "worker_input", content: "continue" };
        createWorkerReader(stream, (msg) => messages.push(msg), protocolError);
        try {
          const raw = JSON.stringify({
            ...hello,
            futureDescription: { label: "Future peer metadata" },
          });
          const splitPoint = Math.floor(raw.length / 2);
          stream.write(raw.slice(0, splitPoint));
          stream.end(raw.slice(splitPoint) + "\n" + JSON.stringify(next) + "\n");

          await vi.waitFor(() => expect(messages).toEqual([hello, next]));
          expect(protocolError).not.toHaveBeenCalled();
        } finally {
          stream.destroy();
        }
      },
    );

    it.each(["worker_protocol_hello", "serve_protocol_hello"])(
      "still rejects invalid known %s fields with extensions",
      async (type) => {
        const { createWorkerReader, WORKER_IPC_PROTOCOL_VERSION } = await importIpc();
        const stream = new PassThrough();
        const messages: unknown[] = [];
        const protocolError = vi.fn();
        const hello = {
          type,
          protocolVersion: WORKER_IPC_PROTOCOL_VERSION,
          sessionId: "s1",
          pid: 12345,
          ...(type === "worker_protocol_hello" ? { provider: "claude" } : {}),
          futureDescription: "Future peer metadata",
        };
        createWorkerReader(stream, (msg) => messages.push(msg), protocolError);
        try {
          const invalid = [
            { ...hello, protocolVersion: undefined },
            { ...hello, protocolVersion: WORKER_IPC_PROTOCOL_VERSION + 1 },
            { ...hello, sessionId: undefined },
            { ...hello, pid: "12345" },
            ...(type === "worker_protocol_hello" ? [{ ...hello, provider: undefined }] : []),
          ];
          const next = { type: "worker_stop" };
          stream.end([...invalid, next].map((item) => JSON.stringify(item) + "\n").join(""));

          await vi.waitFor(() => expect(messages).toEqual([next]));
          expect(protocolError).toHaveBeenCalledTimes(invalid.length);
          for (const [error] of protocolError.mock.calls) {
            expect(error.message).toMatch(/Worker message validation failed/);
          }
        } finally {
          stream.destroy();
        }
      },
    );

    it("parses complete worker messages from a stream", async () => {
      const { WORKER_IPC_PROTOCOL_VERSION, createWorkerReader, serializeWorkerMsg } =
        await importIpc();
      const stream = new PassThrough();
      const messages: unknown[] = [];

      createWorkerReader(stream, (msg) => messages.push(msg), throwProtocolError);

      stream.write(
        serializeWorkerMsg({
          type: "worker_protocol_hello",
          sessionId: "s1",
          provider: "claude",
          pid: 54321,
          protocolVersion: WORKER_IPC_PROTOCOL_VERSION,
        }),
      );
      stream.write(
        serializeWorkerMsg({
          type: "worker_ready",
          pid: 12345,
        }),
      );
      stream.write(
        serializeWorkerMsg({
          type: "worker_event",
          seq: 1,
          event: { kind: "text", content: "hello" },
        }),
      );
      stream.write(
        serializeWorkerMsg({
          type: "worker_approval_request",
          requestId: "r1",
          toolName: "bash",
          input: { cmd: "ls" },
        }),
      );
      stream.write(serializeWorkerMsg({ type: "worker_exit", code: 0 }));
      stream.end();

      await vi.waitFor(() => expect(messages).toHaveLength(5));
      expect(messages).toHaveLength(5);
      expect(messages[0]).toEqual({
        type: "worker_protocol_hello",
        sessionId: "s1",
        provider: "claude",
        pid: 54321,
        protocolVersion: WORKER_IPC_PROTOCOL_VERSION,
      });
      expect(messages[1]).toEqual({
        type: "worker_ready",
        pid: 12345,
      });
      expect(messages[2]).toEqual({
        type: "worker_event",
        seq: 1,
        event: { kind: "text", content: "hello" },
      });
      expect(messages[3]).toEqual({
        type: "worker_approval_request",
        requestId: "r1",
        toolName: "bash",
        input: { cmd: "ls" },
      });
      expect(messages[4]).toEqual({ type: "worker_exit", code: 0 });
    });

    it("handles messages split across data events", async () => {
      const { createWorkerReader, serializeWorkerMsg } = await importIpc();
      const stream = new PassThrough();
      const messages: unknown[] = [];

      createWorkerReader(stream, (msg) => messages.push(msg), throwProtocolError);

      const fullMsg = serializeWorkerMsg({ type: "worker_stop" });
      const splitPoint = Math.floor(fullMsg.length / 2);
      stream.write(fullMsg.slice(0, splitPoint));
      stream.write(fullMsg.slice(splitPoint));
      stream.end();

      await vi.waitFor(() => expect(messages).toHaveLength(1));
      expect(messages).toHaveLength(1);
      expect(messages[0]).toEqual({ type: "worker_stop" });
    });

    it("calls onProtocolError for invalid JSON, continues processing valid messages, does NOT emit stream error", async () => {
      const { createWorkerReader, serializeWorkerMsg } = await importIpc();
      const stream = new PassThrough();
      const messages: unknown[] = [];
      const protocolErrors: Array<{ msg: string; line: string }> = [];
      const streamErrors: Error[] = [];
      stream.on("error", (err) => streamErrors.push(err));

      createWorkerReader(
        stream,
        (msg) => messages.push(msg),
        (err, line) => protocolErrors.push({ msg: err.message, line }),
      );

      stream.write("garbage-not-json\n");
      stream.write(serializeWorkerMsg({ type: "worker_stop" }));
      stream.end();

      await vi.waitFor(() => expect(messages).toHaveLength(1));
      expect(messages).toHaveLength(1);
      expect(messages[0]).toEqual({ type: "worker_stop" });
      expect(streamErrors).toHaveLength(0);
      expect(protocolErrors).toHaveLength(1);
      expect(protocolErrors[0]!.msg).toMatch(/Worker message parse error/);
    });

    it("calls onProtocolError for schema-invalid worker messages without breaking the reader", async () => {
      const { createWorkerReader, serializeWorkerMsg } = await importIpc();
      const stream = new PassThrough();
      const messages: unknown[] = [];
      const protocolErrors: Error[] = [];
      const streamErrors: Error[] = [];
      stream.on("error", (err) => streamErrors.push(err));

      createWorkerReader(
        stream,
        (msg) => messages.push(msg),
        (err) => protocolErrors.push(err),
      );

      // 模拟尚未纳入当前 schema 的未来事件类型。
      stream.write(JSON.stringify({ type: "worker_telemetry_v2" }) + "\n");
      stream.write(serializeWorkerMsg({ type: "worker_stop" }));
      stream.end();

      await vi.waitFor(() => expect(messages).toHaveLength(1));
      expect(messages).toHaveLength(1);
      expect(messages[0]).toEqual({ type: "worker_stop" });
      expect(streamErrors).toHaveLength(0);
      expect(protocolErrors).toHaveLength(1);
      expect(protocolErrors[0]!.message).toMatch(/Worker message validation failed/);
    });
  });

  describe("WorkerMessageSchema contract", () => {
    const WORKER_MESSAGE_SAMPLES: Array<{ type: string; payload: Record<string, unknown> }> = [
      { type: "worker_input", payload: { type: "worker_input", content: "test" } },
      { type: "worker_stop", payload: { type: "worker_stop" } },
      { type: "worker_turn_started", payload: { type: "worker_turn_started" } },
      {
        type: "worker_approval_response",
        payload: {
          type: "worker_approval_response",
          requestId: "r1",
          behavior: "allow",
          remember: true,
          optionId: "choice-a",
        },
      },
      {
        type: "worker_event",
        payload: { type: "worker_event", seq: 1, event: { kind: "text", data: { nested: true } } },
      },
      {
        type: "worker_exit",
        payload: { type: "worker_exit", code: 1, errorTail: "Error: provider failed" },
      },
      {
        type: "worker_approval_request",
        payload: {
          type: "worker_approval_request",
          requestId: "r2",
          toolName: "bash",
          input: { cmd: "ls", args: ["-la"] },
          options: [
            { optionId: "choice-a", name: "A", kind: "allow_once" },
            { optionId: "skip", name: "Skip", kind: "reject_once" },
          ],
        },
      },
      {
        type: "worker_protocol_hello",
        payload: {
          type: "worker_protocol_hello",
          protocolVersion: 1,
          sessionId: "session-1",
          provider: "claude",
          pid: 998,
        },
      },
      {
        type: "serve_protocol_hello",
        payload: {
          type: "serve_protocol_hello",
          protocolVersion: 1,
          sessionId: "session-1",
          pid: 997,
        },
      },
      {
        type: "worker_ready",
        payload: { type: "worker_ready", pid: 999 },
      },
      {
        type: "worker_ready_with_native_session",
        payload: {
          type: "worker_ready",
          pid: 999,
          nativeSession: { provider: "codex", sessionId: "cx-ready-123" },
        },
      },
      {
        type: "worker_ready_with_kimi_session",
        payload: {
          type: "worker_ready",
          pid: 1000,
          nativeSession: { provider: "kimi", sessionId: "kimi-ready-123" },
        },
      },
      {
        type: "worker_native_session_id",
        payload: { type: "worker_native_session_id", provider: "codex", sessionId: "cx-123" },
      },
      { type: "worker_whitelist_add", payload: { type: "worker_whitelist_add", toolName: "read" } },
    ];

    it("accepts all valid worker message samples", async () => {
      const { WorkerMessageSchema } = await importIpc();
      for (const { type, payload } of WORKER_MESSAGE_SAMPLES) {
        const result = WorkerMessageSchema.safeParse(payload);
        expect(result.success, type).toBe(true);
      }
    });

    it("rejects unknown worker message type", async () => {
      const { WorkerMessageSchema } = await importIpc();
      const result = WorkerMessageSchema.safeParse({ type: "worker_unknown" });
      expect(result.success).toBe(false);
    });

    it("requires the current version and complete identity on worker protocol hello", async () => {
      const { WorkerMessageSchema } = await importIpc();

      expect(
        WorkerMessageSchema.safeParse({
          type: "worker_protocol_hello",
          sessionId: "session-1",
          provider: "claude",
          pid: 999,
        }).success,
      ).toBe(false);
      expect(
        WorkerMessageSchema.safeParse({
          type: "worker_protocol_hello",
          protocolVersion: 0,
          sessionId: "session-1",
          provider: "claude",
          pid: 999,
        }).success,
      ).toBe(false);
      expect(
        WorkerMessageSchema.safeParse({
          type: "worker_protocol_hello",
          protocolVersion: 1,
          provider: "claude",
          pid: 999,
        }).success,
      ).toBe(false);
      expect(
        WorkerMessageSchema.safeParse({
          type: "worker_protocol_hello",
          protocolVersion: 1,
          sessionId: "session-1",
          pid: 999,
        }).success,
      ).toBe(false);
    });

    it("requires the current version and complete identity on serve protocol hello", async () => {
      const { WorkerMessageSchema } = await importIpc();

      expect(
        WorkerMessageSchema.safeParse({
          type: "serve_protocol_hello",
          sessionId: "session-1",
          pid: 999,
        }).success,
      ).toBe(false);
      expect(
        WorkerMessageSchema.safeParse({
          type: "serve_protocol_hello",
          protocolVersion: 0,
          sessionId: "session-1",
          pid: 999,
        }).success,
      ).toBe(false);
      expect(
        WorkerMessageSchema.safeParse({
          type: "serve_protocol_hello",
          protocolVersion: 1,
          pid: 999,
        }).success,
      ).toBe(false);
    });
  });
});
