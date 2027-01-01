import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import type { networkInterfaces, NetworkInterfaceInfo } from "node:os";
import {
  encodeFileStreamFrame,
  ProxyProtocolAdmissionDirection,
  RELAY_CONTROL_PROTOCOL_VERSION,
  RelayCloseCode,
} from "@dev-anywhere/shared";

// RelayConnectionState 需要从 relay-connection.ts 导出
import { RelayConnection, RelayConnectionState, proxyOsName } from "#src/serve/relay-connection.js";
import { networkFingerprint } from "#src/common/network-address.js";
import { serviceLogger } from "#src/common/logger.js";

vi.mock("#src/common/logger.js", () => ({
  serviceLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

// mock ws 模块：用 EventEmitter 派生类，每次 new 把实例挂到 static lastInstance 供测试访问
vi.mock("ws", async () => {
  const { EventEmitter } = await import("node:events");
  class MockWebSocket extends EventEmitter {
    send = vi.fn();
    ping = vi.fn((_payload: string, _mask: boolean, cb?: (err?: Error) => void) => {
      cb?.();
    });
    close = vi.fn(() => {
      this.readyState = MockWebSocket.CLOSED;
      this.emit("close", 1000, Buffer.alloc(0));
    });
    terminate = vi.fn(() => {
      this.readyState = MockWebSocket.CLOSED;
      this.emit("close", 1006, Buffer.alloc(0));
    });
    readyState = 0;
    static OPEN = 1;
    static CONNECTING = 0;
    static CLOSING = 2;
    static CLOSED = 3;
    static lastInstance: MockWebSocket | null = null;
    static instances: MockWebSocket[] = [];
    constructor(_url: string) {
      super();
      MockWebSocket.lastInstance = this;
      MockWebSocket.instances.push(this);
    }
  }
  return { default: MockWebSocket };
});

type MockWebSocketInstance = EventEmitter & {
  readyState: number;
  send: ReturnType<typeof vi.fn>;
  ping: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  terminate: ReturnType<typeof vi.fn>;
};
type MockWsModule = {
  default: {
    lastInstance: MockWebSocketInstance | null;
    instances: MockWebSocketInstance[];
    OPEN: number;
  };
};

// mock nanoid
vi.mock("nanoid", () => ({
  nanoid: () => "test-proxy-id-12345",
}));

// mock fs 操作，避免文件系统依赖
vi.mock("node:fs", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs")>();
  return {
    ...original,
    existsSync: vi.fn((path: string) => {
      if (typeof path === "string" && path.includes("proxy-id")) return false;
      return original.existsSync(path);
    }),
    readFileSync: original.readFileSync,
    writeFileSync: vi.fn(),
    mkdirSync: vi.fn(),
    // atomicWriteFileSync 写 tmp 后 rename, 测试里 writeFileSync 已 stub 成 no-op,
    // rename 找不到源文件会抛 ENOENT, 这里也 stub 成 no-op。
    renameSync: vi.fn(),
  };
});

describe("RelayConnection state machine", () => {
  let conn: RelayConnection;

  beforeEach(() => {
    conn = new RelayConnection("ws://test:1234", { proxyIdPath: "/tmp/test-proxy-id" });
  });

  afterEach(() => {
    conn.close();
    vi.restoreAllMocks();
  });

  it("starts in DISCONNECTED state", () => {
    const status = conn.getStatus();
    expect(status.connectionState).toBe(RelayConnectionState.DISCONNECTED);
  });

  it("getStatus includes connectionState field", () => {
    const status = conn.getStatus();
    expect(status).toHaveProperty("connectionState");
    expect(status).toHaveProperty("connected");
    expect(status).toHaveProperty("proxyId");
    expect(status).toHaveProperty("reconnectAttempt");
    expect(status).toHaveProperty("queueDepth");
  });

  it("close() sets CLOSED state", () => {
    conn.close();
    const status = conn.getStatus();
    expect(status.connectionState).toBe(RelayConnectionState.CLOSED);
  });

  it("sendRaw queues messages when not SYNCED", () => {
    // 初始 DISCONNECTED 状态，消息应入队
    conn.sendRaw('{"type":"test"}');
    conn.sendRaw('{"type":"test2"}');
    const status = conn.getStatus();
    expect(status.queueDepth).toBe(2);
  });

  it("sendRaw discards messages when CLOSED", () => {
    conn.close();
    conn.sendRaw('{"type":"test"}');
    const status = conn.getStatus();
    expect(status.queueDepth).toBe(0);
  });

  it("queue overflow drops oldest messages", () => {
    // 测试队列上限：连续发超过上限的消息，队列深度不超过上限
    const MAX_QUEUE = 10000;
    for (let i = 0; i < MAX_QUEUE + 100; i++) {
      conn.sendRaw(`{"seq":${i}}`);
    }
    const status = conn.getStatus();
    expect(status.queueDepth).toBe(MAX_QUEUE);
  });
});

it.each([
  ["darwin", "macOS"],
  ["win32", "Windows"],
  ["linux", "Linux"],
  ["freebsd", undefined],
] as const)("reports OS metadata from platform %s without guessing", (platform, expected) => {
  expect(proxyOsName(platform)).toBe(expected);
});

// 复现 ws 异步回调 vs. 同步 close() 的竞态：open/message 事件到达时 FSM 已 CLOSED，
// 当前 transitionTo 非法转换 throw 会冒到 unhandledException
describe("RelayConnection: async ws events arriving after close()", () => {
  async function connectAndGrabWs(): Promise<{
    conn: RelayConnection;
    fakeWs: MockWebSocketInstance;
  }> {
    const conn = new RelayConnection("ws://test:1234", { proxyIdPath: "/tmp/test-proxy-id" });
    conn.connect();
    const mod = (await import("ws")) as unknown as MockWsModule;
    const fakeWs = mod.default.lastInstance;
    if (!fakeWs) throw new Error("mock WebSocket did not capture instance");
    return { conn, fakeWs };
  }

  it("baseline: fakeWs mock takes effect, open → REGISTERING", async () => {
    const { conn, fakeWs } = await connectAndGrabWs();
    fakeWs.readyState = 1;
    fakeWs.emit("open");
    expect(conn.getStatus().connectionState).toBe(RelayConnectionState.REGISTERING);
    expect(JSON.parse(String(fakeWs.send.mock.calls[0]?.[0]))).toMatchObject({
      type: "proxy_register",
      protocolVersion: RELAY_CONTROL_PROTOCOL_VERSION,
      ...(proxyOsName() ? { osName: proxyOsName() } : {}),
    });
    conn.close();
  });

  it("never queues or transports source control RPCs on an unpaired plaintext connection", async () => {
    const { conn, fakeWs } = await connectAndGrabWs();
    const message = vi.fn();
    conn.on("message", message);
    const response = JSON.stringify({
      type: "source_control_status_response",
      requestId: "e2-test",
      sessionId: "s1",
      available: false,
      staged: [],
      unstaged: [],
      commits: [],
      totalChangedCount: 0,
    });
    conn.sendRaw(response);
    expect(conn.getStatus().queueDepth).toBe(0);
    fakeWs.readyState = 1;
    fakeWs.emit("open");
    fakeWs.emit(
      "message",
      Buffer.from(
        JSON.stringify({
          type: "proxy_register_response",
          protocolVersion: RELAY_CONTROL_PROTOCOL_VERSION,
          status: "new",
          relayVersion: "0.9.0",
          connectionId: "unpaired",
        }),
      ),
    );
    expect(conn.getStatus().connected).toBe(true);
    fakeWs.emit(
      "message",
      Buffer.from(
        JSON.stringify({
          type: "source_control_status_request",
          requestId: "e2-test",
          sessionId: "s1",
        }),
      ),
    );
    expect(message).not.toHaveBeenCalled();
    expect(conn.sendRawNow(response)).toBe(false);
    expect(fakeWs.send).toHaveBeenCalledTimes(1);
    conn.close();
  });

  it("does not emit queued business traffic or proxy_disconnect before admission", async () => {
    const { conn, fakeWs } = await connectAndGrabWs();
    fakeWs.readyState = 1;
    fakeWs.emit("open");
    conn.sendRaw(JSON.stringify({ type: "session_list", sessions: [] }));

    expect(fakeWs.send.mock.calls.map(([raw]) => JSON.parse(String(raw)).type)).toEqual([
      "proxy_register",
    ]);
    conn.close();
    expect(fakeWs.send.mock.calls.map(([raw]) => JSON.parse(String(raw)).type)).toEqual([
      "proxy_register",
    ]);
  });

  it("retires a transport stuck in CONNECTING and schedules one backoff reconnect", async () => {
    vi.useFakeTimers();
    const random = vi.spyOn(Math, "random").mockReturnValue(0.5);
    const mod = (await import("ws")) as unknown as MockWsModule;
    const initialSocketCount = mod.default.instances.length;
    const conn = new RelayConnection("ws://test:1234", {
      proxyIdPath: "/tmp/test-proxy-id",
      readyTimeoutMs: 20,
    });
    const disconnected = vi.fn();
    conn.on("disconnected", disconnected);

    try {
      conn.connect();
      const firstSocket = mod.default.lastInstance;
      if (!firstSocket) throw new Error("mock WebSocket did not capture instance");

      await vi.advanceTimersByTimeAsync(20);
      expect(firstSocket.terminate).toHaveBeenCalledTimes(1);
      expect(conn.getStatus().connectionState).toBe(RelayConnectionState.WAITING_RECONNECT);
      expect(disconnected).toHaveBeenCalledTimes(1);

      // A late duplicate close from the retired socket must not create another timer.
      firstSocket.emit("close", 1006, Buffer.alloc(0));
      await vi.advanceTimersByTimeAsync(499);
      expect(mod.default.instances).toHaveLength(initialSocketCount + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(mod.default.instances).toHaveLength(initialSocketCount + 2);
      expect(conn.getStatus()).toMatchObject({
        connectionState: RelayConnectionState.CONNECTING,
        reconnectAttempt: 1,
      });
    } finally {
      conn.close();
      random.mockRestore();
      vi.useRealTimers();
    }
  });

  it("retries an OPEN transport which never receives a registration response", async () => {
    vi.useFakeTimers();
    const random = vi.spyOn(Math, "random").mockReturnValue(0.5);
    const conn = new RelayConnection("ws://test:1234", {
      proxyIdPath: "/tmp/test-proxy-id",
      readyTimeoutMs: 20,
    });

    try {
      conn.connect();
      const mod = (await import("ws")) as unknown as MockWsModule;
      const firstSocket = mod.default.lastInstance;
      if (!firstSocket) throw new Error("mock WebSocket did not capture instance");
      firstSocket.readyState = mod.default.OPEN;
      firstSocket.emit("open");
      expect(conn.getStatus().connectionState).toBe(RelayConnectionState.REGISTERING);

      await vi.advanceTimersByTimeAsync(20);
      expect(firstSocket.terminate).toHaveBeenCalledTimes(1);
      expect(conn.getStatus().connectionState).toBe(RelayConnectionState.WAITING_RECONNECT);

      await vi.advanceTimersByTimeAsync(500);
      const secondSocket = mod.default.lastInstance;
      if (!secondSocket || secondSocket === firstSocket) {
        throw new Error("backoff did not create a replacement WebSocket");
      }
      secondSocket.readyState = mod.default.OPEN;
      secondSocket.emit("open");
      expect(conn.getStatus()).toMatchObject({
        connectionState: RelayConnectionState.REGISTERING,
        reconnectAttempt: 1,
      });
    } finally {
      conn.close();
      random.mockRestore();
      vi.useRealTimers();
    }
  });

  it("clears the ready deadline and retry budget only after a valid registration response", async () => {
    vi.useFakeTimers();
    const conn = new RelayConnection("ws://test:1234", {
      proxyIdPath: "/tmp/test-proxy-id",
      readyTimeoutMs: 20,
    });

    try {
      conn.connect();
      const mod = (await import("ws")) as unknown as MockWsModule;
      const socket = mod.default.lastInstance;
      if (!socket) throw new Error("mock WebSocket did not capture instance");
      socket.readyState = mod.default.OPEN;
      socket.emit("open");
      socket.emit(
        "message",
        Buffer.from(
          JSON.stringify({
            type: "proxy_register_response",
            protocolVersion: RELAY_CONTROL_PROTOCOL_VERSION,
            status: "new",
            relayVersion: "0.9.0",
            connectionId: "connection-ready",
          }),
        ),
      );

      expect(conn.getStatus()).toMatchObject({
        connectionState: RelayConnectionState.SYNCED,
        reconnectAttempt: 0,
      });
      await vi.advanceTimersByTimeAsync(100);
      expect(socket.terminate).not.toHaveBeenCalled();
      expect(conn.getStatus().connectionState).toBe(RelayConnectionState.SYNCED);
    } finally {
      conn.close();
      vi.useRealTimers();
    }
  });

  it.each(["new", "reconnected"])(
    "accepts future registration response fields for %s connections without retrying",
    async (status) => {
      vi.useFakeTimers();
      const mod = (await import("ws")) as unknown as MockWsModule;
      const initialSocketCount = mod.default.instances.length;
      const conn = new RelayConnection("ws://test:1234", {
        proxyIdPath: "/tmp/test-proxy-id",
        readyTimeoutMs: 20,
        heartbeatIntervalMs: 0,
      });
      const connected = vi.fn();
      const disconnected = vi.fn();
      const relayVersion = vi.fn();
      const streamConnection = vi.fn();
      const message = vi.fn();
      conn.on("connected", connected);
      conn.on("disconnected", disconnected);
      conn.on("relay_version", relayVersion);
      conn.on("stream_connection", streamConnection);
      conn.on("message", message);
      const queued = { type: "session_list", sessions: [] };
      conn.sendRaw(JSON.stringify(queued));

      try {
        conn.connect();
        const socket = mod.default.lastInstance;
        if (!socket) throw new Error("mock WebSocket did not capture instance");
        socket.readyState = mod.default.OPEN;
        socket.emit("open");
        socket.emit(
          "message",
          Buffer.from(
            JSON.stringify({
              type: "proxy_register_response",
              protocolVersion: RELAY_CONTROL_PROTOCOL_VERSION,
              status,
              relayVersion: "0.9.0",
              connectionId: "connection-with-extensions",
              futureDescription: { label: "Future relay metadata" },
              futureCapabilities: ["optional-feature"],
            }),
          ),
        );

        expect(conn.getStatus()).toMatchObject({
          connectionState: RelayConnectionState.SYNCED,
          connected: true,
          reconnectAttempt: 0,
          queueDepth: 0,
          protocolAdmissionDirection: ProxyProtocolAdmissionDirection.COMPATIBLE,
        });
        expect(connected).toHaveBeenCalledTimes(1);
        expect(relayVersion).toHaveBeenCalledExactlyOnceWith("0.9.0");
        expect(streamConnection).toHaveBeenCalledExactlyOnceWith("connection-with-extensions");
        expect(socket.send.mock.calls.map(([raw]) => JSON.parse(String(raw)))).toEqual([
          expect.objectContaining({ type: "proxy_register" }),
          queued,
        ]);
        expect(message).not.toHaveBeenCalled();

        const forwarded = { type: "session_list_request", requestId: "after-admission" };
        socket.emit("message", Buffer.from(JSON.stringify(forwarded)));
        expect(message).toHaveBeenCalledExactlyOnceWith(forwarded);

        await vi.advanceTimersByTimeAsync(2_000);
        expect(socket.close).not.toHaveBeenCalled();
        expect(socket.terminate).not.toHaveBeenCalled();
        expect(disconnected).not.toHaveBeenCalled();
        expect(mod.default.instances).toHaveLength(initialSocketCount + 1);
        expect(conn.getStatus().connectionState).toBe(RelayConnectionState.SYNCED);
      } finally {
        conn.close();
        vi.useRealTimers();
      }
    },
  );

  it.each([
    { field: "status", value: "unsupported" },
    { field: "relayVersion", value: 9 },
    { field: "connectionId", value: null },
  ])(
    "still rejects invalid $field alongside future registration fields",
    async ({ field, value }) => {
      const { conn, fakeWs } = await connectAndGrabWs();
      const connected = vi.fn();
      conn.on("connected", connected);
      try {
        fakeWs.readyState = 1;
        fakeWs.emit("open");
        fakeWs.emit(
          "message",
          Buffer.from(
            JSON.stringify({
              type: "proxy_register_response",
              protocolVersion: RELAY_CONTROL_PROTOCOL_VERSION,
              status: "new",
              relayVersion: "0.9.0",
              connectionId: "connection-1",
              futureDescription: { label: "Future relay metadata" },
              [field]: value,
            }),
          ),
        );

        expect(fakeWs.close).toHaveBeenCalledWith(
          RelayCloseCode.PROXY_PROTOCOL_REJECTED,
          ProxyProtocolAdmissionDirection.PROTOCOL_MISMATCH,
        );
        expect(conn.getStatus().connectionState).toBe(RelayConnectionState.CLOSED);
        expect(connected).not.toHaveBeenCalled();
      } finally {
        conn.close();
      }
    },
  );

  it("emits the dedicated stream connection nonce from a successful registration", async () => {
    const { conn, fakeWs } = await connectAndGrabWs();
    const nonces: string[] = [];
    conn.on("stream_connection", (connectionId: string) => nonces.push(connectionId));
    fakeWs.readyState = 1;
    fakeWs.emit("open");
    fakeWs.emit(
      "message",
      Buffer.from(
        JSON.stringify({
          type: "proxy_register_response",
          protocolVersion: RELAY_CONTROL_PROTOCOL_VERSION,
          status: "new",
          relayVersion: "0.9.0",
          connectionId: "connection-1",
        }),
      ),
    );

    expect(nonces).toEqual(["connection-1"]);
    conn.close();
  });

  it.each([
    ["missing", undefined],
    ["mismatched", 0],
  ])("rejects a Relay registration response with a %s protocol", async (_label, version) => {
    const { conn, fakeWs } = await connectAndGrabWs();
    const connected = vi.fn();
    conn.on("connected", connected);
    fakeWs.readyState = 1;
    fakeWs.emit("open");
    const response: Record<string, unknown> = {
      type: "proxy_register_response",
      protocolVersion: version,
      status: "new",
      relayVersion: "0.9.0",
      connectionId: "connection-1",
    };
    if (version === undefined) delete response.protocolVersion;

    fakeWs.emit("message", Buffer.from(JSON.stringify(response)));

    expect(fakeWs.close).toHaveBeenCalledWith(
      RelayCloseCode.PROXY_PROTOCOL_REJECTED,
      ProxyProtocolAdmissionDirection.PROTOCOL_MISMATCH,
    );
    expect(conn.getStatus().connectionState).toBe(RelayConnectionState.CLOSED);
    expect(connected).not.toHaveBeenCalled();
  });

  it("rejects without syncing when registration response omits connectionId", async () => {
    const { conn, fakeWs } = await connectAndGrabWs();
    const connected = vi.fn();
    const streamConnection = vi.fn();
    conn.on("connected", connected);
    conn.on("stream_connection", streamConnection);
    fakeWs.readyState = 1;
    fakeWs.emit("open");

    fakeWs.emit(
      "message",
      Buffer.from(
        JSON.stringify({
          type: "proxy_register_response",
          protocolVersion: RELAY_CONTROL_PROTOCOL_VERSION,
          status: "new",
          relayVersion: "0.9.0",
        }),
      ),
    );

    expect(fakeWs.close).toHaveBeenCalledWith(
      RelayCloseCode.PROXY_PROTOCOL_REJECTED,
      ProxyProtocolAdmissionDirection.PROTOCOL_MISMATCH,
    );
    expect(conn.getStatus().connectionState).toBe(RelayConnectionState.CLOSED);
    expect(connected).not.toHaveBeenCalled();
    expect(streamConnection).not.toHaveBeenCalled();
  });

  it("does not throw when ws 'open' fires after close() (race A)", async () => {
    const { conn, fakeWs } = await connectAndGrabWs();
    conn.close();
    // 模拟 TCP 握手先于 close() 已完成，open 事件在 event loop 后到
    fakeWs.readyState = 1;
    expect(() => fakeWs.emit("open")).not.toThrow();
    expect(conn.getStatus().connectionState).toBe(RelayConnectionState.CLOSED);
  });

  it("ignores register_response received after close() (CLOSED state)", async () => {
    const { conn, fakeWs } = await connectAndGrabWs();
    fakeWs.readyState = 1;
    fakeWs.emit("open"); // 先 open 进 REGISTERING
    conn.close(); // 然后外部 close
    const leaked: unknown[] = [];
    conn.on("message", (msg: unknown) => leaked.push(msg));
    const resp = JSON.stringify({
      type: "proxy_register_response",
      protocolVersion: RELAY_CONTROL_PROTOCOL_VERSION,
      status: "new",
      relayVersion: "0.9.0",
      connectionId: "connection-1",
    });
    // register_response 在 CLOSED 态应被忽略：不改状态、不泄露为 message
    fakeWs.emit("message", Buffer.from(resp));
    expect(conn.getStatus().connectionState).toBe(RelayConnectionState.CLOSED);
    expect(leaked).toEqual([]);
  });

  it("emits exactly one disconnect when a synced socket violates registration protocol", async () => {
    const { conn, fakeWs } = await connectAndGrabWs();
    const disconnected = vi.fn();
    conn.on("disconnected", disconnected);
    fakeWs.readyState = 1;
    fakeWs.emit("open");
    const response = Buffer.from(
      JSON.stringify({
        type: "proxy_register_response",
        protocolVersion: RELAY_CONTROL_PROTOCOL_VERSION,
        status: "new",
        relayVersion: "0.9.0",
        connectionId: "connection-1",
      }),
    );
    fakeWs.emit("message", response);
    expect(conn.getStatus().connectionState).toBe(RelayConnectionState.SYNCED);

    // Real WebSocket close handshakes complete asynchronously and normally echo our 4405 code.
    // Do not let the default synchronous mock hide a duplicate-disconnect race.
    fakeWs.close.mockImplementationOnce(() => {
      fakeWs.readyState = 2;
    });
    fakeWs.emit("message", response);
    expect(conn.getStatus().connectionState).toBe(RelayConnectionState.CLOSED);
    expect(fakeWs.close).toHaveBeenCalledWith(
      RelayCloseCode.PROXY_PROTOCOL_REJECTED,
      ProxyProtocolAdmissionDirection.PROTOCOL_MISMATCH,
    );
    expect(disconnected).toHaveBeenCalledTimes(1);

    // Complete the asynchronous close handshake with the same permanent code we sent.
    fakeWs.emit("close", RelayCloseCode.PROXY_PROTOCOL_REJECTED, Buffer.alloc(0));
    expect(disconnected).toHaveBeenCalledTimes(1);
  });

  it("blocks without WebSocket retries when Relay reports that it is outdated", async () => {
    vi.useFakeTimers();
    const mod = (await import("ws")) as unknown as MockWsModule;
    const initialSocketCount = mod.default.instances.length;
    const { conn, fakeWs } = await connectAndGrabWs();
    const disconnected = vi.fn();
    conn.on("disconnected", disconnected);
    fakeWs.readyState = mod.default.OPEN;
    fakeWs.emit("open");

    fakeWs.emit(
      "close",
      RelayCloseCode.PROXY_PROTOCOL_REJECTED,
      Buffer.from(ProxyProtocolAdmissionDirection.RELAY_OUTDATED),
    );
    expect(conn.getStatus()).toMatchObject({
      connectionState: RelayConnectionState.BLOCKED_REMOTE,
      protocolAdmissionDirection: ProxyProtocolAdmissionDirection.RELAY_OUTDATED,
    });
    expect(disconnected).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(mod.default.instances).toHaveLength(initialSocketCount + 1);

    conn.applyProtocolAdmission(ProxyProtocolAdmissionDirection.RELAY_OUTDATED);
    expect(disconnected).toHaveBeenCalledTimes(1);
    conn.applyProtocolAdmission(ProxyProtocolAdmissionDirection.COMPATIBLE);
    expect(conn.getStatus().connectionState).toBe(RelayConnectionState.CONNECTING);
    expect(mod.default.instances).toHaveLength(initialSocketCount + 2);
    conn.close();
    vi.useRealTimers();
  });

  it.each([
    [
      ProxyProtocolAdmissionDirection.PROXY_OUTDATED,
      ProxyProtocolAdmissionDirection.PROXY_OUTDATED,
    ],
    ["unknown_reason", ProxyProtocolAdmissionDirection.PROTOCOL_MISMATCH],
  ])("fails closed without retries for permanent admission reason %s", async (reason, expected) => {
    vi.useFakeTimers();
    const mod = (await import("ws")) as unknown as MockWsModule;
    const initialSocketCount = mod.default.instances.length;
    const { conn, fakeWs } = await connectAndGrabWs();
    const disconnected = vi.fn();
    conn.on("disconnected", disconnected);
    fakeWs.readyState = mod.default.OPEN;
    fakeWs.emit("open");
    fakeWs.emit("close", RelayCloseCode.PROXY_PROTOCOL_REJECTED, Buffer.from(reason));

    expect(conn.getStatus()).toMatchObject({
      connectionState: RelayConnectionState.CLOSED,
      protocolAdmissionDirection: expected,
    });
    expect(disconnected).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mod.default.instances).toHaveLength(initialSocketCount + 1);
    vi.useRealTimers();
  });

  it("lets HTTP admission win a WebSocket race without duplicate disconnect or reconnect", async () => {
    const mod = (await import("ws")) as unknown as MockWsModule;
    const initialSocketCount = mod.default.instances.length;
    const { conn, fakeWs } = await connectAndGrabWs();
    const disconnected = vi.fn();
    conn.on("disconnected", disconnected);
    fakeWs.readyState = mod.default.OPEN;
    fakeWs.emit("open");

    // HTTP discovers the older Relay while this WebSocket is still awaiting registration.
    conn.applyProtocolAdmission(ProxyProtocolAdmissionDirection.RELAY_OUTDATED);
    expect(fakeWs.terminate).toHaveBeenCalledTimes(1);
    expect(conn.getStatus().connectionState).toBe(RelayConnectionState.BLOCKED_REMOTE);
    expect(disconnected).toHaveBeenCalledTimes(1);

    // The retired socket's asynchronous close and a repeated HTTP observation are stale/idempotent.
    fakeWs.emit(
      "close",
      RelayCloseCode.PROXY_PROTOCOL_REJECTED,
      Buffer.from(ProxyProtocolAdmissionDirection.RELAY_OUTDATED),
    );
    conn.applyProtocolAdmission(ProxyProtocolAdmissionDirection.RELAY_OUTDATED);
    expect(disconnected).toHaveBeenCalledTimes(1);
    expect(mod.default.instances).toHaveLength(initialSocketCount + 1);

    conn.applyProtocolAdmission(ProxyProtocolAdmissionDirection.COMPATIBLE);
    expect(mod.default.instances).toHaveLength(initialSocketCount + 2);
    expect(conn.getStatus().connectionState).toBe(RelayConnectionState.CONNECTING);
    conn.close();
  });

  it("terminates a half-open synced socket when heartbeat pong is missing", async () => {
    vi.useFakeTimers();
    const random = vi.spyOn(Math, "random").mockReturnValue(0.5);
    const conn = new RelayConnection("ws://test:1234", {
      proxyIdPath: "/tmp/test-proxy-id",
      heartbeatIntervalMs: 5,
      heartbeatTimeoutMs: 5,
    });
    try {
      conn.connect();
      const mod = (await import("ws")) as unknown as MockWsModule;
      const fakeWs = mod.default.lastInstance;
      if (!fakeWs) throw new Error("mock WebSocket did not capture instance");

      fakeWs.readyState = mod.default.OPEN;
      fakeWs.emit("open");
      fakeWs.emit(
        "message",
        Buffer.from(
          JSON.stringify({
            type: "proxy_register_response",
            protocolVersion: RELAY_CONTROL_PROTOCOL_VERSION,
            status: "new",
            relayVersion: "0.9.0",
            connectionId: "connection-1",
          }),
        ),
      );
      expect(conn.getStatus().connectionState).toBe(RelayConnectionState.SYNCED);

      await vi.advanceTimersByTimeAsync(5);
      expect(fakeWs.ping).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(5);
      expect(fakeWs.terminate).toHaveBeenCalledTimes(1);
      expect(conn.getStatus().connectionState).toBe(RelayConnectionState.WAITING_RECONNECT);
    } finally {
      conn.close();
      random.mockRestore();
      vi.useRealTimers();
    }
  });

  it("treats inbound upload data as connection liveness while awaiting pong", async () => {
    vi.useFakeTimers();
    const conn = new RelayConnection("ws://test:1234", {
      proxyIdPath: "/tmp/test-proxy-id",
      heartbeatIntervalMs: 100,
      heartbeatTimeoutMs: 50,
    });
    try {
      conn.connect();
      const mod = (await import("ws")) as unknown as MockWsModule;
      const fakeWs = mod.default.lastInstance;
      if (!fakeWs) throw new Error("mock WebSocket did not capture instance");

      fakeWs.readyState = mod.default.OPEN;
      fakeWs.emit("open");
      fakeWs.emit(
        "message",
        Buffer.from(
          JSON.stringify({
            type: "proxy_register_response",
            protocolVersion: RELAY_CONTROL_PROTOCOL_VERSION,
            status: "new",
            relayVersion: "0.9.0",
            connectionId: "connection-1",
          }),
        ),
      );

      await vi.advanceTimersByTimeAsync(100);
      expect(fakeWs.ping).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(40);
      fakeWs.emit(
        "message",
        Buffer.from(encodeFileStreamFrame("upload-1", 0, Buffer.from("upload data"))),
        true,
      );
      await vi.advanceTimersByTimeAsync(20);

      expect(fakeWs.terminate).not.toHaveBeenCalled();
      expect(conn.getStatus().connectionState).toBe(RelayConnectionState.SYNCED);
    } finally {
      conn.close();
      vi.useRealTimers();
    }
  });
});

function snapshot(...addresses: string[]): ReturnType<typeof networkInterfaces> {
  const entries = addresses.map((address): NetworkInterfaceInfo => {
    const base = { address, internal: false, mac: "", netmask: "", cidr: null };
    return address.includes(":")
      ? { ...base, family: "IPv6", scopeid: 0 }
      : { ...base, family: "IPv4" };
  });
  return { en0: entries, utun1: undefined };
}

it("takes a stable fingerprint without internal, loopback, unspecified or link-local addresses", () => {
  const ignored = snapshot(
    "127.1.2.3",
    "169.254.20.1",
    "0.0.0.0",
    "::",
    "::1",
    "fe80::a",
    "febf::123",
    "::ffff:127.0.0.1",
  );
  ignored.lo0 = snapshot("10.0.1.1").en0?.map((nic) => ({ ...nic, internal: true }));
  expect(networkFingerprint(() => ignored)).toBe("");
  expect(
    networkFingerprint(() => ({
      ...ignored,
      utun1: snapshot("10.0.0.1", "fd00::1").en0,
      en1: snapshot("fd00::1", "2409::a", "192.168.1.2").en0,
    })),
  ).toBe("10.0.0.1,192.168.1.2,2409::a,fd00::1");
});

describe("RelayConnection recovery after sleep or a network change", () => {
  let sockets: MockWsModule["default"];
  let conn: RelayConnection;
  let slept: number;
  const interfaces = vi.fn<typeof networkInterfaces>();
  const disconnected = vi.fn();
  const socket = () => sockets.lastInstance!;

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    sockets = ((await import("ws")) as unknown as MockWsModule).default;
    sockets.instances.length = 0;
    slept = 0;
    interfaces.mockReset().mockReturnValue(snapshot("192.168.0.2", "fd00::1"));
    disconnected.mockClear();
  });

  afterEach(() => {
    conn?.close();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function start(heartbeatIntervalMs = 15_000) {
    conn = new RelayConnection("ws://test:1234", {
      proxyIdPath: "/tmp/test-proxy-id",
      // Freeze timers while advancing the injected wall clock independently.
      now: () => Date.now() + slept,
      networkInterfaces: interfaces,
      heartbeatIntervalMs,
    });
    conn.on("disconnected", disconnected);
    conn.connect();
    return socket();
  }

  function admit(ws: MockWebSocketInstance) {
    ws.readyState = sockets.OPEN;
    ws.emit("open");
    ws.emit(
      "message",
      Buffer.from(
        JSON.stringify({
          type: "proxy_register_response",
          protocolVersion: RELAY_CONTROL_PROTOCOL_VERSION,
          status: "new",
          relayVersion: "0.19.2",
          connectionId: "recovery",
        }),
      ),
    );
  }

  function fail(code?: string) {
    if (code) socket().emit("error", Object.assign(new Error(code), { code }));
    socket().emit("close", 1006, Buffer.alloc(0));
  }

  it("warns only once per unpaired socket when ignoring Source Control requests", () => {
    const warn = vi.mocked(serviceLogger.warn);
    const request = Buffer.from(
      '{"type":"source_control_status_request","requestId":"private","sessionId":"s1"}',
    );
    const checkSocket = (ws: MockWebSocketInstance) => {
      admit(ws);
      warn.mockClear();
      ws.emit("message", request);
      ws.emit("message", request);
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        "Ignoring Source Control requests on an unpaired Relay connection (E2EE required)",
      );
    };
    checkSocket(start());
    fail();
    vi.advanceTimersByTime(500);
    checkSocket(socket());
  });

  // After 15.5 seconds, the next observer tick is in 500 ms and the next dial in 18.7 s.
  function longBackoff() {
    start();
    for (const delay of [500, 1_000, 2_000, 4_000, 8_000]) {
      fail();
      vi.advanceTimersByTime(delay);
    }
    vi.mocked(Math.random).mockReturnValue(18_700 / 30_000);
    fail();
    expect(conn.getStatus()).toMatchObject({
      connectionState: "waiting_reconnect",
      reconnectAttempt: 5,
    });
    expect(sockets.instances).toHaveLength(6);
  }

  it("advances an 18.7s backoff once when addresses appear, debounces DNS and ignores flapping", () => {
    interfaces.mockReturnValue(snapshot());
    longBackoff();
    interfaces.mockReturnValue(snapshot("10.10.1.2"));
    vi.advanceTimersByTime(899);
    expect(conn.getStatus().reconnectAttempt).toBe(5);
    vi.advanceTimersByTime(1);
    expect(sockets.instances).toHaveLength(7);
    const old = socket();
    fail();
    for (const addr of ["10.10.1.3", "10.10.1.2", "10.10.1.4"]) {
      interfaces.mockReturnValue(snapshot(addr));
      old.emit("close", 1006, Buffer.alloc(0));
      vi.advanceTimersByTime(1_000);
    }
    expect(sockets.instances).toHaveLength(7);
    expect(disconnected).toHaveBeenCalledTimes(1);
  });

  it("does not postpone a sooner normal dial when network changes or reads fail", () => {
    longBackoff();
    interfaces.mockImplementationOnce(() => {
      throw new Error("transient lookup failure");
    });
    interfaces.mockReturnValue(snapshot("fd00::1", "192.168.0.2", "fd00::1"));
    vi.advanceTimersByTime(18_000);
    interfaces.mockReturnValue(snapshot("10.1.1.1"));
    vi.advanceTimersByTime(699);
    expect(sockets.instances).toHaveLength(6);
    vi.advanceTimersByTime(1);
    expect(sockets.instances).toHaveLength(7);
  });

  it("honors expired deadlines even if the laptop still has no usable interface", () => {
    interfaces.mockReturnValue(snapshot());
    longBackoff();
    slept += 12 * 60_000;
    vi.advanceTimersByTime(500);
    expect(sockets.instances).toHaveLength(7);
    expect(conn.getStatus().reconnectAttempt).toBe(6);
  });

  it.each([8_000, 60_000])(
    "preserves a wake across an unknown address sample without duplicating a dial (%i ms gap)",
    (gap) => {
      longBackoff();
      slept += gap;
      interfaces.mockImplementationOnce(() => {
        throw new Error("interface table unavailable");
      });
      vi.advanceTimersByTime(500);
      if (gap < 18_700) {
        expect(sockets.instances).toHaveLength(6);
        vi.advanceTimersByTime(1_000); // successful same-IP sample
      }
      expect(sockets.instances).toHaveLength(7);
      fail("ENOTFOUND");
      vi.advanceTimersByTime(999);
      expect(sockets.instances).toHaveLength(7);
      vi.advanceTimersByTime(1);
      expect(sockets.instances).toHaveLength(8);
    },
  );

  it("uses two short DNS retries after a same-IP wake, then resumes the original backoff", () => {
    longBackoff();
    slept += 8_000;
    vi.advanceTimersByTime(500);
    expect(sockets.instances).toHaveLength(7);
    for (const [code, delay] of [
      ["ENOTFOUND", 1_000],
      ["EAI_AGAIN", 3_000],
      ["ENETUNREACH", 18_700],
    ] as const) {
      const before = sockets.instances.length;
      fail(code);
      vi.advanceTimersByTime(delay - 1);
      expect(sockets.instances).toHaveLength(before);
      vi.advanceTimersByTime(1);
      expect(sockets.instances).toHaveLength(before + 1);
    }
    expect(conn.getStatus().reconnectAttempt).toBe(9);
    admit(socket());
    expect(conn.getStatus().reconnectAttempt).toBe(0);
  });

  it("honors a real interface change during wake recovery without duplicating the next dial", () => {
    longBackoff();
    slept += 8_000;
    vi.advanceTimersByTime(500);
    fail("EHOSTUNREACH");
    vi.advanceTimersByTime(1_000);
    fail("EADDRNOTAVAIL");
    interfaces.mockReturnValue(snapshot("192.168.0.2", "fd00::1", "10.1.0.1"));
    vi.advanceTimersByTime(1_400);
    expect(sockets.instances).toHaveLength(9);
    const reads = interfaces.mock.calls.length;
    vi.advanceTimersByTime(3_000);
    expect(sockets.instances).toHaveLength(9);
    expect(interfaces).toHaveBeenCalledTimes(reads);
  });

  it("does not replenish the same recovery window on a second clock gap", () => {
    longBackoff();
    slept += 8_000;
    vi.advanceTimersByTime(500);
    fail("ENOTFOUND");
    vi.advanceTimersByTime(1_000);
    fail("ENOTFOUND");
    vi.advanceTimersByTime(3_000);
    fail("ENOTFOUND");
    expect(sockets.instances).toHaveLength(9);
    slept += 6_000;
    vi.advanceTimersByTime(1_000);
    expect(sockets.instances).toHaveLength(10); // wake dial, 11s into the same window
    fail("ENOTFOUND");
    vi.advanceTimersByTime(4_000);
    expect(sockets.instances).toHaveLength(10);
  });

  it("does not accelerate unrelated failures or grant short retries after the window expires", () => {
    longBackoff();
    slept += 8_000;
    vi.advanceTimersByTime(500);
    fail("ECONNREFUSED");
    vi.advanceTimersByTime(18_699);
    expect(sockets.instances).toHaveLength(7);
    vi.advanceTimersByTime(1);
    fail("ENOTFOUND");
    vi.advanceTimersByTime(4_000);
    expect(sockets.instances).toHaveLength(8);
  });

  it("lets only compatible admission resume after a block, and cancels every timer on close", () => {
    longBackoff();
    interfaces.mockReturnValue(snapshot("10.1.0.1"));
    vi.advanceTimersByTime(500);
    conn.applyProtocolAdmission(ProxyProtocolAdmissionDirection.RELAY_OUTDATED);
    conn.connect();
    expect(vi.getTimerCount()).toBe(0);
    const reads = interfaces.mock.calls.length;
    slept += 60_000;
    vi.advanceTimersByTime(60_000);
    expect(interfaces).toHaveBeenCalledTimes(reads);
    expect(sockets.instances).toHaveLength(6);
    conn.applyProtocolAdmission(ProxyProtocolAdmissionDirection.COMPATIBLE);
    expect(sockets.instances).toHaveLength(7);
    fail("ENOTFOUND");
    conn.close();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(60_000);
    expect(sockets.instances).toHaveLength(7);
  });

  it("replaces a pending ping when its timeout runs first, ignores its late pong and retires without waiting for close", () => {
    const ws = start(12_250);
    admit(ws);
    ws.terminate.mockImplementationOnce(() => {
      ws.readyState = 2;
    });
    vi.advanceTimersByTime(22_050);
    const [oldPing, , oldCallback] = ws.ping.mock.calls[0];
    slept += 12 * 60_000;
    vi.advanceTimersByTime(200); // 22.25s, before the 23s observer tick
    expect(ws.ping).toHaveBeenCalledTimes(2);
    expect(ws.ping.mock.calls[1][0]).not.toEqual(oldPing);
    oldCallback(new Error("stale ping write"));
    ws.emit("pong", Buffer.from(oldPing));
    vi.advanceTimersByTime(1_799);
    expect(ws.terminate).not.toHaveBeenCalled();
    expect(interfaces).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(ws.terminate).toHaveBeenCalledTimes(1);
    expect(disconnected).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(500);
    expect(sockets.instances).toHaveLength(2);
    admit(socket());
    ws.emit("close", 1006, Buffer.alloc(0));
    ws.emit("error", new Error("late"));
    vi.advanceTimersByTime(2_000);
    expect(conn.getStatus().connected).toBe(true);
    expect(disconnected).toHaveBeenCalledTimes(1);
    expect(sockets.instances).toHaveLength(2);
  });

  it("uses one fresh probe when a regular heartbeat runs first and rebases its cadence", () => {
    const ws = start(10_250);
    admit(ws);
    vi.advanceTimersByTime(10_050);
    slept += 30_000;
    vi.advanceTimersByTime(200);
    expect(ws.ping).toHaveBeenCalledTimes(1);
    const [payload, mask] = ws.ping.mock.calls[0];
    expect(mask).toBe(true);
    ws.emit("pong", Buffer.from(payload));
    vi.advanceTimersByTime(10_249);
    expect(ws.ping).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(ws.ping).toHaveBeenCalledTimes(2);
    expect(interfaces).not.toHaveBeenCalled();
    expect(disconnected).not.toHaveBeenCalled();
  });

  it("probes a quiet synced socket on the first tick and ignores malformed input and unrelated pongs", () => {
    const ws = start();
    admit(ws);
    slept += 60_000;
    vi.advanceTimersByTime(1_000);
    expect(ws.ping).toHaveBeenCalledTimes(1);
    ws.emit("pong", Buffer.alloc(0));
    ws.emit("message", Buffer.from("null"));
    ws.emit("message", Buffer.from("{"));
    vi.advanceTimersByTime(1_800);
    expect(ws.terminate).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(500);
    expect(sockets.instances).toHaveLength(2);
  });

  it("stops both a wake probe and the clock synchronously on protocol rejection", () => {
    const ws = start();
    admit(ws);
    slept += 60_000;
    vi.advanceTimersByTime(1_000);
    const [payload, , callback] = ws.ping.mock.calls[0];
    conn.applyProtocolAdmission(ProxyProtocolAdmissionDirection.RELAY_OUTDATED);
    ws.emit("pong", Buffer.from(payload));
    callback(new Error("late"));
    expect(vi.getTimerCount()).toBe(0);
    expect(ws.terminate).toHaveBeenCalledTimes(1);
    expect(sockets.instances).toHaveLength(1);
    expect(disconnected).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])(
    "accepts resumed traffic before and after the wake tick (binary %s)",
    (binary) => {
      const ws = start();
      admit(ws);
      vi.advanceTimersByTime(15_000);
      const message = () =>
        ws.emit("message", Buffer.from('{"type":"session_list_request"}'), binary);
      slept += 30_000;
      message();
      vi.advanceTimersByTime(12_000);
      expect(ws.ping).toHaveBeenCalledTimes(1);
      slept += 30_000;
      vi.advanceTimersByTime(1_000);
      expect(ws.ping).toHaveBeenCalledTimes(2);
      message();
      vi.advanceTimersByTime(14_999);
      expect(ws.ping).toHaveBeenCalledTimes(2);
      expect(conn.getStatus().connected).toBe(true);
      expect(interfaces).not.toHaveBeenCalled();
      expect(disconnected).not.toHaveBeenCalled();
    },
  );

  it("does not add normal packets or probe disabled heartbeats after a gap", () => {
    const ws = start(0);
    admit(ws);
    slept += 60_000;
    vi.advanceTimersByTime(60_000);
    expect(interfaces).not.toHaveBeenCalled();
    expect(ws.ping).not.toHaveBeenCalled();
    expect(socket().send).toHaveBeenCalledTimes(1);
  });

  it.each(["connecting", "registering"])(
    "retires an expired %s attempt once on resume",
    (state) => {
      const ws = start();
      if (state === "registering") {
        ws.readyState = sockets.OPEN;
        ws.emit("open");
      }
      vi.advanceTimersByTime(500);
      slept += 40_000;
      vi.advanceTimersByTime(500);
      expect(ws.terminate).toHaveBeenCalledTimes(1);
      expect(disconnected).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(1);
      expect(sockets.instances).toHaveLength(2);
      admit(ws); // stale open and registration
      ws.emit("close", 1006, Buffer.alloc(0));
      vi.advanceTimersByTime(1_000);
      expect(conn.getStatus()).toMatchObject({
        connectionState: "connecting",
        reconnectAttempt: 1,
      });
      expect(sockets.instances).toHaveLength(2);
    },
  );

  it("checks the original handshake deadline even when open arrives before the wake tick", () => {
    const ws = start();
    slept += 40_000;
    ws.readyState = sockets.OPEN;
    ws.emit("open");
    expect(ws.send).not.toHaveBeenCalled();
    expect(ws.terminate).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(sockets.instances).toHaveLength(2);
  });

  it("allows an unexpired registration to complete after a short gap", () => {
    const ws = start();
    slept += 6_000;
    vi.advanceTimersByTime(1_000);
    admit(ws);
    vi.advanceTimersByTime(10_000);
    expect(ws.terminate).not.toHaveBeenCalled();
    expect(ws.ping).not.toHaveBeenCalled();
    expect(conn.getStatus().connected).toBe(true);
  });
});
