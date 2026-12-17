import { describe, it, expect, vi, beforeEach } from "vitest";
import { parseMessage, routeProxyMessage, routeClientMessage } from "#src/router.js";
import { RelayRegistry } from "#src/registry.js";
import { WebSocket } from "ws";
import type { Logger } from "@dev-anywhere/shared/logger";
import { RELAY_CONTROL_PROTOCOL_VERSION } from "@dev-anywhere/shared";

function createMockWs(overrides: Record<string, unknown> = {}): WebSocket {
  return {
    readyState: WebSocket.OPEN,
    send: vi.fn(),
    close: vi.fn(),
    terminate: vi.fn(),
    ...overrides,
  } as unknown as WebSocket;
}

function createMockLogger(): Logger {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    child: vi.fn().mockReturnThis(),
  } as unknown as Logger;
}

// 有效的 MessageEnvelope 测试数据
const validEnvelope = {
  seq: 1,
  sessionId: "sess-1",
  timestamp: Date.now(),
  source: "proxy" as const,
  version: "1.0",
  type: "assistant_message" as const,
  payload: { turnId: "turn-1", revision: 1, text: "hello", status: "completed" },
};

describe("parseMessage", () => {
  it("parses relay control message", () => {
    const data = JSON.stringify({
      type: "proxy_register",
      protocolVersion: RELAY_CONTROL_PROTOCOL_VERSION,
      proxyId: "p1",
      proxyVersion: "0.9.0",
    });
    const result = parseMessage(data);
    expect(result.kind).toBe("control");
    if (result.kind === "control") {
      expect(result.message.type).toBe("proxy_register");
    }
  });

  it("parses MessageEnvelope", () => {
    const data = JSON.stringify(validEnvelope);
    const result = parseMessage(data);
    expect(result.kind).toBe("envelope");
    if (result.kind === "envelope") {
      expect(result.message.type).toBe("assistant_message");
      expect(result.raw).toBe(data);
    }
  });

  it("parses a session_list envelope", () => {
    const data = JSON.stringify({
      seq: 1,
      timestamp: 1,
      source: "proxy",
      version: "1.0",
      type: "session_list",
      payload: {
        sessions: [
          {
            sessionId: "session-1",
            kind: "agent",
            mode: "pty",
            provider: "kimi",
            ptyOwner: "proxy-hosted",
            state: "idle",
            cwd: "/tmp/project",
            lastActive: 1,
          },
        ],
      },
    });

    expect(parseMessage(data).kind).toBe("envelope");
  });

  it("rejects a session_list envelope without kind", () => {
    const data = JSON.stringify({
      seq: 1,
      timestamp: 1,
      source: "proxy",
      version: "1.0",
      type: "session_list",
      payload: {
        sessions: [
          {
            sessionId: "session-without-kind",
            mode: "pty",
            provider: "kimi",
            ptyOwner: "proxy-hosted",
            state: "idle",
            cwd: "/tmp/project",
            lastActive: 1,
          },
        ],
      },
    });

    expect(parseMessage(data).kind).toBe("invalid");
  });

  it("returns invalid for bad JSON", () => {
    const result = parseMessage("not json {{{");
    expect(result.kind).toBe("invalid");
  });

  it("returns invalid for unknown structure", () => {
    const result = parseMessage(JSON.stringify({ foo: "bar" }));
    expect(result.kind).toBe("invalid");
  });
});

describe("routeProxyMessage", () => {
  let registry: RelayRegistry;
  let logger: Logger;

  beforeEach(() => {
    registry = new RelayRegistry();
    logger = createMockLogger();
  });

  it("forwards valid MessageEnvelope to all bound clients", () => {
    const proxyWs = createMockWs();
    const client1 = createMockWs();
    const client2 = createMockWs();

    registry.registerProxy("p1", proxyWs, "0.9.0");
    registry.bindClientById("c1", "p1", client1);
    registry.bindClientById("c2", "p1", client2);

    const raw = JSON.stringify(validEnvelope);
    routeProxyMessage(raw, "p1", registry, logger);

    expect(client1.send).toHaveBeenCalledWith(raw);
    expect(client2.send).toHaveBeenCalledWith(raw);
  });

  it("drops delayed session layouts after a rebind even on the same client socket", () => {
    const client = createMockWs();
    registry.registerProxy("p1", createMockWs(), "0.18.5");
    registry.bindClientById("c1", "p1", client);
    const raw = JSON.stringify({
      type: "session_list",
      version: validEnvelope.version,
      seq: 10,
      timestamp: Date.now(),
      source: "proxy",
      payload: { sessions: [], layout: { pinnedSessionIds: [], groups: [], order: [] } },
    });
    let current: (() => boolean) | undefined;
    const deliver = () =>
      routeProxyMessage(raw, "p1", registry, logger, {
        send: (_ws, _raw, meta) => {
          current = meta.guard;
        },
      });
    deliver();
    expect(current?.()).toBe(true);
    registry.bindClientById("c1", "p1", client);
    expect(current?.()).toBe(false);
    deliver();
    expect(current?.()).toBe(true);
    registry.registerProxy("p1", createMockWs(), "0.18.5");
    expect(current?.()).toBe(false);
  });

  it("logs warning for invalid JSON and does not forward", () => {
    const proxyWs = createMockWs();
    const client1 = createMockWs();

    registry.registerProxy("p1", proxyWs, "0.9.0");
    registry.bindClientById("c1", "p1", client1);

    routeProxyMessage("invalid json", "p1", registry, logger);

    expect(client1.send).not.toHaveBeenCalled();
    // warn 必须带可定位的 proxyId + 解析错误，避免日志只剩 "warn 被调过"
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ proxyId: "p1", error: expect.any(String) }),
      "Invalid message from proxy",
    );
  });

  it("no clients bound: silently drops without logging warn (not an error)", () => {
    const proxyWs = createMockWs();
    registry.registerProxy("p1", proxyWs, "0.9.0");

    const raw = JSON.stringify(validEnvelope);
    routeProxyMessage(raw, "p1", registry, logger);

    // 没有 client 监听时直接丢弃是正常路径，不应触发 warn 日志
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("skips clients with non-OPEN readyState", () => {
    const proxyWs = createMockWs();
    const closedClient = createMockWs({ readyState: WebSocket.CLOSED });
    const openClient = createMockWs();

    registry.registerProxy("p1", proxyWs, "0.9.0");
    registry.bindClientById("c-closed", "p1", closedClient);
    registry.bindClientById("c-open", "p1", openClient);

    const raw = JSON.stringify(validEnvelope);
    routeProxyMessage(raw, "p1", registry, logger);

    expect(closedClient.send).not.toHaveBeenCalled();
    expect(openClient.send).toHaveBeenCalledWith(raw);
  });
});

describe("routeClientMessage", () => {
  let registry: RelayRegistry;
  let logger: Logger;

  beforeEach(() => {
    registry = new RelayRegistry();
    logger = createMockLogger();
  });

  it("forwards valid MessageEnvelope to bound proxy", () => {
    const proxyWs = createMockWs();
    const clientWs = createMockWs();

    registry.registerProxy("p1", proxyWs, "0.9.0");

    const clientEnvelope = { ...validEnvelope, source: "client" as const };
    const raw = JSON.stringify(clientEnvelope);
    routeClientMessage(raw, "p1", clientWs, registry, logger);

    expect(proxyWs.send).toHaveBeenCalledWith(raw);
  });

  it("sends relay_error when bound proxy is offline", () => {
    const proxyWs = createMockWs({ readyState: WebSocket.CLOSED });
    const clientWs = createMockWs();

    registry.registerProxy("p1", proxyWs, "0.9.0");

    const raw = JSON.stringify({ ...validEnvelope, source: "client" as const });
    routeClientMessage(raw, "p1", clientWs, registry, logger);

    expect(clientWs.send).toHaveBeenCalled();
    const sentData = JSON.parse((clientWs.send as ReturnType<typeof vi.fn>).mock.calls[0][0]);
    expect(sentData.type).toBe("relay_error");
    expect(sentData.code).toBe("PROXY_OFFLINE");
  });

  it("logs warning for invalid data and sends relay_error back to client", () => {
    const clientWs = createMockWs();
    routeClientMessage("bad data {{", "p1", clientWs, registry, logger);

    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ error: expect.any(String) }),
      "Invalid message from client",
    );
    // 之前是静默丢弃, client 只能等到 timeout 才知道。现在 relay 回 relay_error,
    // client waitForMessage 立即拒掉 pending Promise。
    expect(clientWs.send).toHaveBeenCalledTimes(1);
    const sent = JSON.parse((clientWs.send as ReturnType<typeof vi.fn>).mock.calls[0][0]);
    expect(sent.type).toBe("relay_error");
    expect(sent.code).toBe("INVALID_MESSAGE");
    expect(typeof sent.message).toBe("string");
  });

  it("propagates requestId from invalid payload back via relay_error", () => {
    const clientWs = createMockWs();
    // schema 不认的 type, 但 raw 上有 requestId 字段, 应被透传回 client
    const raw = JSON.stringify({ type: "no_such_type", requestId: "req-xyz-1" });
    routeClientMessage(raw, "p1", clientWs, registry, logger);

    expect(clientWs.send).toHaveBeenCalledTimes(1);
    const sent = JSON.parse((clientWs.send as ReturnType<typeof vi.fn>).mock.calls[0][0]);
    expect(sent.type).toBe("relay_error");
    expect(sent.requestId).toBe("req-xyz-1");
  });

  it("omits requestId when invalid payload has no requestId field", () => {
    const clientWs = createMockWs();
    routeClientMessage("not json", "p1", clientWs, registry, logger);

    const sent = JSON.parse((clientWs.send as ReturnType<typeof vi.fn>).mock.calls[0][0]);
    expect(sent.type).toBe("relay_error");
    expect(sent).not.toHaveProperty("requestId");
  });
});
