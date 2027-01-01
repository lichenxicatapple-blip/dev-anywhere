import { generateKeyPairSync, sign } from "node:crypto";
import { getOrCreateBrowserIdentity, registerBrowserIdentity } from "@/lib/browser-identity";
import { browserSession, installIdentityStorage } from "@/test/device-auth";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  acceptE2ee,
  E2eeVerifiedInitSchema,
  encodeBinaryFrame,
  RELAY_CONTROL_PROTOCOL_VERSION,
  RelayCloseCode,
  RelayProtocolRejectReason,
} from "@dev-anywhere/shared";
import { RelayClient } from "./relay-client";
import { WebSocketManager } from "./websocket";

class FakeWebSocket extends EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  binaryType: BinaryType = "arraybuffer";
  readyState = FakeWebSocket.CONNECTING;
  sent: string[] = [];
  encrypted: Uint8Array[] = [];

  constructor(readonly url: string) {
    super();
    sockets.push(this);
  }

  send(data: string | Uint8Array): void {
    if (typeof data === "string") this.sent.push(data);
    else this.encrypted.push(data);
  }

  close(): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.dispatchEvent(new Event("close"));
  }

  closeWithCode(code: number, reason = ""): void {
    this.readyState = FakeWebSocket.CLOSED;
    const event = new Event("close") as Event & { code: number; reason: string };
    Object.defineProperty(event, "code", { value: code });
    Object.defineProperty(event, "reason", { value: reason });
    this.dispatchEvent(event);
  }

  open(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.dispatchEvent(new Event("open"));
  }

  receive(data: string): void {
    this.dispatchEvent(new MessageEvent("message", { data }));
  }

  receiveBinary(data = new ArrayBuffer(0)): void {
    this.dispatchEvent(new MessageEvent("message", { data }));
  }
}

const sockets: FakeWebSocket[] = [];
const originalWebSocket = globalThis.WebSocket;

function openAndAdmit(manager: WebSocketManager, socket: FakeWebSocket): void {
  socket.open();
  manager.markProtocolReady();
}

async function pairedSocket(protocol = "https:", url = "wss://relay/client") {
  installIdentityStorage();
  vi.stubGlobal("location", { protocol, host: "relay" });
  globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
  const identity = await getOrCreateBrowserIdentity();
  const { deviceId, networkId } = browserSession;
  await registerBrowserIdentity(identity, deviceId, networkId);
  expect(identity.ed25519PrivateKey.extractable).toBe(false);
  const signing = generateKeyPairSync("ed25519");
  const agreement = generateKeyPairSync("x25519");
  const spki = { type: "spki", format: "der" } as const;
  const self = { networkId, deviceId: "proxy-device", proxyId: "workspace" };
  const selection = {
    type: "client_register_response",
    protocolVersion: RELAY_CONTROL_PROTOCOL_VERSION,
    status: "restored",
    proxyId: self.proxyId,
    bindingId: "bound",
    e2eeRequired: true,
    clientDeviceId: deviceId,
    networkId,
    peerDevice: {
      deviceId: self.deviceId,
      authEpoch: 1,
      ed25519PublicKey: signing.publicKey.export(spki).toString("base64url"),
      x25519PublicKey: agreement.publicKey.export(spki).toString("base64url"),
    },
  };
  const manager = new WebSocketManager({
    device: () => ({ ...browserSession, required: true }),
    probeConnectionAfterBackground: false,
  });
  const relay = new RelayClient(manager, "client");
  const status = vi.fn();
  manager.onStatusChange(status);
  manager.connect(url);
  const socket = sockets.at(-1)!;
  socket.open();
  relay.register();
  const respond = async (target = socket) => {
    const outgoing = () =>
      target.sent
        .map((raw) => JSON.parse(raw))
        .reverse()
        .find((msg) => msg.type === "e2ee_init");
    await vi.waitFor(() => expect(outgoing()).toBeDefined());
    const init = E2eeVerifiedInitSchema.parse({
      ...outgoing(),
      clientId: "client",
      e2eeRequired: true,
      peerDevice: {
        deviceId,
        authEpoch: 1,
        ed25519PublicKey: identity.ed25519PublicKey,
        x25519PublicKey: identity.x25519PublicKey,
      },
    });
    return acceptE2ee(init, self, (text) =>
      sign(null, Buffer.from(text), signing.privateKey).toString("base64url"),
    );
  };
  return { socket, manager, relay, status, selection, respond };
}

describe("WebSocketManager", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    sockets.length = 0;
    globalThis.WebSocket = originalWebSocket;
  });

  it("delegates both timed and foreground reconnects to device preflight before opening a socket", async () => {
    vi.useFakeTimers();
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    const onReconnect = vi.fn(() => true);
    const manager = new WebSocketManager({ onReconnect });
    try {
      manager.connect("ws://relay/client");
      openAndAdmit(manager, sockets[0]);
      sockets[0].closeWithCode(1006);
      await vi.advanceTimersByTimeAsync(1000);
      expect(onReconnect).toHaveBeenCalledTimes(1);
      expect(sockets).toHaveLength(1);
      manager.connect("ws://relay/client");
      openAndAdmit(manager, sockets[1]);
      window.dispatchEvent(new Event("online"));
      expect(onReconnect).toHaveBeenCalledTimes(2);
      expect(sockets).toHaveLength(2);
    } finally {
      manager.close();
    }
  });

  it.each(["auth_revoked", "logged_out", "kicked"])(
    "treats a 4401 %s as terminal and distinguishes revocation",
    async (reason) => {
      vi.useFakeTimers();
      globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
      const manager = new WebSocketManager();
      const status = vi.fn();
      manager.onStatusChange(status);
      manager.connect("ws://relay/client");
      sockets[0].closeWithCode(RelayCloseCode.CLIENT_KICKED, reason);
      expect(status.mock.calls.at(-1)?.[1].willReconnect).toBe(false);
      expect(status.mock.calls.at(-1)?.[1].sessionEnded).toBe(
        reason === "kicked" ? undefined : reason,
      );
      await vi.advanceTimersByTimeAsync(10_000);
      expect(sockets).toHaveLength(1);
      manager.close();
    },
  );

  it.each([
    ["https:", "wss://relay/client", true],
    ["https:", "ws://relay/client", false],
    ["https:", "wss://elsewhere/client", false],
    ["https:", "wss://relay:8443/client", false],
    ["http:", "wss://relay/client", false],
  ] as const)(
    "checks desktop security after admission from %s to %s",
    async (protocol, url, allowed) => {
      const { socket, manager, relay, selection, respond } = await pairedSocket(protocol, url);
      try {
        socket.receive(JSON.stringify(selection));
        const { ack } = await respond();
        expect(manager.e2eeActive).toBe(false);
        expect(relay.e2eeActive).toBe(false);
        expect(manager.secureDesktopTransport).toBe(false);
        socket.receive(JSON.stringify(ack));
        await vi.waitFor(() => expect(manager.isConnected()).toBe(true));
        expect(manager.e2eeActive).toBe(true);
        expect(relay.e2eeActive).toBe(true);
        expect(manager.secureDesktopTransport).toBe(allowed);
        socket.readyState = FakeWebSocket.CLOSING;
        expect(manager.secureDesktopTransport).toBe(false);
      } finally {
        manager.close();
        vi.unstubAllGlobals();
      }
      expect(relay.e2eeActive).toBe(false);
    },
  );
  it("sends a Git probe only after the paired channel is ready and reads its encrypted reply", async () => {
    const { socket, manager, relay, selection, respond } = await pairedSocket();
    try {
      socket.receive(JSON.stringify(selection));
      const { ack, channel } = await respond();
      await expect(relay.requestSourceControlStatus("git-session")).rejects.toThrow("端到端加密");
      socket.receive(JSON.stringify(ack));
      await vi.waitFor(() => expect(manager.isConnected()).toBe(true));
      const pending = relay.requestSourceControlStatus("git-session", {
        includeStats: false,
        commitLimit: 0,
      });
      await vi.waitFor(() => expect(socket.encrypted).toHaveLength(1));
      expect(socket.sent.join("")).not.toContain("source_control_");
      const { payload } = await channel.open(socket.encrypted[0]!);
      const request = JSON.parse(String(payload));
      expect(request).toMatchObject({
        type: "source_control_status_request",
        sessionId: "git-session",
        includeStats: false,
        commitLimit: 0,
      });
      const reply = {
        type: "source_control_status_response",
        sessionId: request.sessionId,
        requestId: request.requestId,
        available: true,
        staged: [],
        unstaged: [],
        commits: [],
        totalChangedCount: 2,
      };
      socket.receiveBinary((await channel.seal(JSON.stringify(reply))).buffer);
      await expect(pending).resolves.toEqual(reply);
      channel.destroy();
    } finally {
      manager.close();
    }
  });
  it("holds first-selection input before the response and rejects late input while switching machines", async () => {
    const { socket, manager, relay, selection, respond } = await pairedSocket();
    try {
      socket.receive(
        JSON.stringify({
          type: "client_register_response",
          protocolVersion: RELAY_CONTROL_PROTOCOL_VERSION,
          status: "new",
          e2eeRequired: true,
        }),
      );
      const selected = relay.selectProxy(selection.proxyId);
      const requestId = JSON.parse(socket.sent[1]!).requestId;
      const input = JSON.stringify({
        type: "remote_input_raw",
        sessionId: "tty",
        data: "echo PRIVATE_FIRST",
      });
      expect(manager.send(input)).toBe(true);
      socket.receive(
        JSON.stringify({ ...selection, type: "proxy_select_response", requestId, success: true }),
      );
      const { ack, channel } = await respond();
      expect(manager.send(input)).toBe(true);
      expect(socket.encrypted).toHaveLength(0);
      socket.receive(JSON.stringify(ack));
      await expect(selected).resolves.toMatchObject({ success: true, bindingId: "bound" });
      await vi.waitFor(() => expect(socket.encrypted).toHaveLength(2));
      for (const frame of socket.encrypted) expect((await channel.open(frame)).payload).toBe(input);
      const switching = relay.selectProxy("different");
      const select = JSON.parse(socket.sent.at(-1)!);
      expect(manager.send(input)).toBe(false);
      expect(manager.secureDesktopTransport).toBe(false);
      socket.receive(
        JSON.stringify({
          type: "proxy_select_response",
          requestId: select.requestId,
          success: false,
        }),
      );
      await expect(switching).resolves.toMatchObject({ success: false });
      expect(manager.secureDesktopTransport).toBe(true);
      expect(socket.sent.join("")).not.toContain("PRIVATE_FIRST");
    } finally {
      manager.close();
    }
  });
  it("holds restored PTY input until ACK verification, then decrypts binary output before dispatch", async () => {
    const { socket, manager, selection, respond } = await pairedSocket();
    try {
      const input = JSON.stringify({
        type: "remote_input_raw",
        sessionId: "tty",
        data: "echo PRIVATE_71193",
      });
      const output = vi.fn();
      manager.subscribeBinary("tty", output);
      socket.receive(JSON.stringify(selection));
      manager.send(input, { queueWhenDisconnected: true });
      const { ack, channel } = await respond();
      expect(manager.isConnected()).toBe(false);
      expect(socket.encrypted).toHaveLength(0);
      socket.receive(JSON.stringify(ack));
      const bytes = new Uint8Array([13, 24, 42]);
      socket.receiveBinary((await channel.seal(encodeBinaryFrame("tty", 7, bytes))).buffer);
      await vi.waitFor(() => expect(output).toHaveBeenCalledWith(bytes, 7));
      expect(socket.sent.join("")).not.toContain("PRIVATE_71193");
      expect((await channel.open(socket.encrypted[0]!)).payload).toBe(input);
    } finally {
      manager.close();
    }
  });

  it.each([false, true])(
    "pins retry-period input across a fresh Relay registration (device epoch changed %s)",
    async (rotated) => {
      const { manager, socket, relay, selection, respond } = await pairedSocket();
      try {
        socket.receive(JSON.stringify(selection));
        socket.receive(JSON.stringify((await respond()).ack));
        await vi.waitFor(() => expect(manager.isConnected()).toBe(true));
        socket.close();
        const input = JSON.stringify({
          type: "remote_input_raw",
          sessionId: "tty",
          data: "PRIVATE_RETRY",
        });
        manager.send(input, { queueWhenDisconnected: true });
        manager.connect(socket.url);
        const fresh = sockets.at(-1)!;
        fresh.open();
        relay.register();
        fresh.receive(
          JSON.stringify({
            type: "client_register_response",
            protocolVersion: RELAY_CONTROL_PROTOCOL_VERSION,
            status: "new",
            e2eeRequired: true,
          }),
        );
        const selected = relay.selectProxy(selection.proxyId);
        const { requestId } = JSON.parse(fresh.sent.at(-1)!);
        fresh.receive(
          JSON.stringify({
            ...selection,
            bindingId: "fresh",
            type: "proxy_select_response",
            requestId,
            success: true,
            peerDevice: { ...selection.peerDevice, authEpoch: rotated ? 2 : 1 },
          }),
        );
        const { ack, channel } = await respond(fresh);
        expect(fresh.encrypted).toHaveLength(0);
        fresh.receive(JSON.stringify(ack));
        await expect(selected).resolves.toMatchObject({ success: true, bindingId: "fresh" });
        const live = JSON.stringify({
          type: "remote_input_raw",
          sessionId: "tty",
          data: "PRIVATE_LIVE",
        });
        expect(manager.send(live)).toBe(true);
        await vi.waitFor(() => expect(fresh.encrypted).toHaveLength(rotated ? 1 : 2));
        if (!rotated) expect((await channel.open(fresh.encrypted[0]!)).payload).toBe(input);
        expect((await channel.open(fresh.encrypted.at(-1)!)).payload).toBe(live);
        expect(fresh.sent.join("")).not.toContain("PRIVATE");
      } finally {
        manager.close();
      }
    },
  );

  it("keeps Relay admission usable if the Proxy drops while restoring, and ignores its late ACK", async () => {
    const { manager, socket, selection, respond } = await pairedSocket();
    try {
      socket.receive(JSON.stringify(selection));
      const stale = await respond();
      socket.receive(JSON.stringify({ type: "proxy_offline", proxyId: selection.proxyId }));
      socket.receive(JSON.stringify(stale.ack));
      expect(manager.isConnected()).toBe(true);
      expect(manager.secureDesktopTransport).toBe(false);
      expect(manager.send(JSON.stringify({ type: "remote_input_raw", data: "PRIVATE" }))).toBe(
        false,
      );
      socket.receive(
        JSON.stringify({ ...selection, type: "proxy_online", bindingId: "replacement" }),
      );
      await vi.waitFor(() =>
        expect(socket.sent.filter((raw) => JSON.parse(raw).type === "e2ee_init")).toHaveLength(2),
      );
      socket.receive(JSON.stringify((await respond()).ack));
      await vi.waitFor(() => expect(manager.secureDesktopTransport).toBe(true));
      expect(socket.sent.join("")).not.toContain("PRIVATE");
    } finally {
      manager.close();
    }
  });

  it.each(["no negotiation", "wrong peer", "invalid signature", "timeout", "cleartext response"])(
    "closes without plaintext fallback on %s",
    async (fault) => {
      const { socket, manager, selection, status, respond } = await pairedSocket();
      vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        manager.send(
          JSON.stringify({ type: "remote_input_raw", sessionId: "tty", data: "PRIVATE" }),
          { queueWhenDisconnected: true },
        );
        if (fault === "no negotiation")
          socket.receive(JSON.stringify({ ...selection, e2eeRequired: false }));
        else if (fault === "wrong peer")
          socket.receive(JSON.stringify({ ...selection, clientDeviceId: "other" }));
        else if (fault === "timeout") {
          vi.useFakeTimers();
          socket.receive(JSON.stringify(selection));
          await vi.advanceTimersByTimeAsync(8100);
        } else {
          socket.receive(JSON.stringify(selection));
          const { ack } = await respond();
          if (fault === "invalid signature")
            socket.receive(JSON.stringify({ ...ack, signature: "A".repeat(86) }));
          else {
            socket.receive(JSON.stringify(ack));
            await vi.waitFor(() => expect(manager.isConnected()).toBe(true));
            socket.receive(
              JSON.stringify({
                type: "remote_desktop_response",
                scope: { bindingId: "bound", proxyId: "workspace" },
                requestId: "untrusted",
                result: { kind: "ok" },
              }),
            );
          }
        }
        await vi.waitFor(() => expect(socket.readyState).toBe(FakeWebSocket.CLOSED));
        expect(status.mock.calls.at(-1)?.[1]).toMatchObject({
          willReconnect: false,
          disconnectReason: "e2ee_failed",
        });
        expect(socket.sent.join("")).not.toContain("PRIVATE");
        expect(manager.isConnected()).toBe(false);
      } finally {
        manager.close();
      }
    },
  );

  it("keeps ordinary traffic behind admission and flushes it after registration", () => {
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    const manager = new WebSocketManager();
    manager.connect("ws://relay/client");

    expect(manager.send("request-that-must-not-queue")).toBe(false);
    expect(manager.send("queued-user-input", { queueWhenDisconnected: true })).toBe(false);
    manager.onStatusChange((_connected, status) => {
      if (status?.transportOpen && !status.protocolReady) {
        manager.sendAdmission("client-register");
      }
    });

    sockets[0]?.open();
    expect(manager.isConnected()).toBe(false);
    expect(sockets[0]?.sent).toEqual(["client-register"]);
    expect(manager.sendAdmission("duplicate-client-register")).toBe(false);
    expect(sockets[0]?.sent).toEqual(["client-register"]);

    manager.markProtocolReady();
    expect(manager.isConnected()).toBe(true);
    expect(sockets[0]?.sent).toEqual(["client-register", "queued-user-input"]);
    manager.close();
  });

  it("admits an extended registration response and keeps the same connection past the ready deadline", async () => {
    vi.useFakeTimers();
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    const manager = new WebSocketManager({ probeConnectionAfterBackground: false });
    const relay = new RelayClient(manager, "client-1");
    manager.onStatusChange((_connected, status) => {
      if (status?.transportOpen && !status.protocolReady) relay.register();
    });
    manager.connect("ws://relay/client");
    expect(manager.send("queued-user-input", { queueWhenDisconnected: true })).toBe(false);
    const ws = sockets[0]!;

    try {
      ws.open();
      expect(ws.sent).toHaveLength(1);
      expect(JSON.parse(ws.sent[0]!)).toMatchObject({ type: "client_register" });
      ws.receive(
        JSON.stringify({
          type: "client_register_response",
          protocolVersion: RELAY_CONTROL_PROTOCOL_VERSION,
          status: "new",
          relayDescription: { name: "Development Relay" },
        }),
      );

      expect(manager.isConnected()).toBe(true);
      expect(ws.sent).toHaveLength(2);
      expect(ws.sent[1]).toBe("queued-user-input");
      await vi.advanceTimersByTimeAsync(30_000);
      expect(sockets).toHaveLength(1);
      expect(ws.readyState).toBe(FakeWebSocket.OPEN);
      expect(manager.isConnected()).toBe(true);
    } finally {
      manager.close();
    }
  });

  it("stops without retrying when an extended registration response has invalid known fields", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    const manager = new WebSocketManager({ probeConnectionAfterBackground: false });
    const relay = new RelayClient(manager, "client-1");
    const statuses: Array<{ connected: boolean; disconnectReason?: string }> = [];
    manager.onStatusChange((connected, status) => {
      statuses.push({ connected, ...status });
      if (status?.transportOpen && !status.protocolReady) relay.register();
    });
    manager.connect("ws://relay/client");
    manager.send("queued-user-input", { queueWhenDisconnected: true });
    const ws = sockets[0]!;

    try {
      ws.open();
      ws.receive(
        JSON.stringify({
          type: "client_register_response",
          protocolVersion: RELAY_CONTROL_PROTOCOL_VERSION,
          status: "restored",
          proxyId: "proxy-a",
          relayDescription: { name: "Development Relay" },
        }),
      );

      expect(manager.isConnected()).toBe(false);
      expect(ws.readyState).toBe(FakeWebSocket.CLOSED);
      expect(ws.sent).toHaveLength(1);
      expect(statuses.at(-1)).toMatchObject({
        connected: false,
        willReconnect: false,
        disconnectReason: "protocol_mismatch",
      });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(sockets).toHaveLength(1);
    } finally {
      manager.close();
    }
  });

  it("times out a desktop connection which never becomes protocol-ready and uses backoff", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    const manager = new WebSocketManager({ probeConnectionAfterBackground: false });
    const statuses: Array<{ connected: boolean; willReconnect?: boolean }> = [];
    manager.onStatusChange((connected, details) => statuses.push({ connected, ...details }));
    manager.connect("ws://relay/client");
    const ws1 = sockets[0]!;
    ws1.open();
    expect(manager.sendAdmission("client-register")).toBe(true);

    await vi.advanceTimersByTimeAsync(9_999);
    expect(sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);

    expect(ws1.readyState).toBe(FakeWebSocket.CLOSED);
    expect(manager.isConnected()).toBe(false);
    expect(statuses.at(-1)).toMatchObject({ connected: false, willReconnect: true });
    await vi.advanceTimersByTimeAsync(499);
    expect(sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(sockets).toHaveLength(2);
    manager.close();
  });

  it("bounds a desktop socket which remains CONNECTING before admission", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    const manager = new WebSocketManager({ probeConnectionAfterBackground: false });
    manager.connect("ws://relay/client");
    const ws1 = sockets[0]!;

    await vi.advanceTimersByTimeAsync(10_000);
    expect(ws1.readyState).toBe(FakeWebSocket.CLOSED);
    await vi.advanceTimersByTimeAsync(500);
    expect(sockets).toHaveLength(2);
    manager.close();
  });

  it("keeps retry-period input queued while no physical socket exists", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    const manager = new WebSocketManager();
    manager.connect("ws://relay/client");
    openAndAdmit(manager, sockets[0]!);

    sockets[0]!.closeWithCode(1006);
    expect(manager.send("input-during-backoff", { queueWhenDisconnected: true })).toBe(false);
    await vi.advanceTimersByTimeAsync(500);
    const ws2 = sockets[1]!;
    ws2.open();
    expect(manager.sendAdmission("client-register-2")).toBe(true);
    expect(ws2.sent).toEqual(["client-register-2"]);

    manager.markProtocolReady();
    expect(ws2.sent).toEqual(["client-register-2", "input-during-backoff"]);
    manager.close();
  });

  it("does not queue new traffic or retain the ready timer after an explicit close", async () => {
    vi.useFakeTimers();
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    const manager = new WebSocketManager();
    manager.connect("ws://relay/client");
    manager.close();

    expect(manager.send("must-not-survive", { queueWhenDisconnected: true })).toBe(false);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(sockets).toHaveLength(1);
    manager.connect("ws://relay/client");
    openAndAdmit(manager, sockets[1]!);
    expect(sockets[1]!.sent).toEqual([]);
    manager.close();
  });

  it("clears queued traffic when admission fails permanently", () => {
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    const manager = new WebSocketManager();
    manager.connect("ws://relay/client");
    expect(manager.send("queued-before-rejection", { queueWhenDisconnected: true })).toBe(false);
    manager.failPermanently("protocol_mismatch");
    expect(manager.send("queued-after-rejection", { queueWhenDisconnected: true })).toBe(false);

    manager.connect("ws://relay/client");
    openAndAdmit(manager, sockets[1]!);
    expect(sockets[1]!.sent).toEqual([]);
    manager.close();
  });

  it("drops binary business frames until protocol admission succeeds", () => {
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    const manager = new WebSocketManager();
    const received: Array<{ data: number[]; outputSeq: number }> = [];
    manager.subscribeBinary("session-1", (data, outputSeq) => {
      received.push({ data: [...data], outputSeq });
    });
    manager.connect("ws://relay/client");
    const ws = sockets[0]!;
    ws.open();
    const frame = encodeBinaryFrame("session-1", 7, new Uint8Array([1, 2, 3]));
    const frameBuffer = frame.slice().buffer as ArrayBuffer;

    ws.receiveBinary(frameBuffer);
    expect(received).toEqual([]);
    manager.markProtocolReady();
    ws.receiveBinary(frameBuffer);
    expect(received).toEqual([{ data: [1, 2, 3], outputSeq: 7 }]);
    manager.close();
  });

  it("ignores open / close events from a stale ws that survived a replacing reconnect", () => {
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    const manager = new WebSocketManager();
    manager.connect("ws://relay/client");
    const ws1 = sockets[0]!;

    // FakeWebSocket.close() 默认同步 dispatch close event; 现实里 close 一个 CONNECTING
    // ws 后浏览器会异步 fire close event, 跟下一个 ws 创建有 race。延迟到 microtask
    // 模拟这个异步性, 才能复现"老 ws close 在新 ws 已经替换 this.ws 之后才 fire"。
    let firePendingClose: (() => void) | null = null;
    ws1.close = function () {
      this.readyState = FakeWebSocket.CLOSED;
      firePendingClose = () => this.dispatchEvent(new Event("close"));
    };

    // 第二次 connect 等价 wakeReconnect: close 老 ws + 立即 doConnect 新 ws
    manager.connect("ws://relay/client");
    const ws2 = sockets[1]!;
    expect(ws2).not.toBe(ws1);

    let statusObserved: { connected: boolean; protocolReady?: boolean } | null = null;
    manager.onStatusChange((connected, status) => {
      statusObserved = { connected, protocolReady: status?.protocolReady };
      if (status?.transportOpen && !status.protocolReady) manager.sendAdmission("register");
    });

    // 触发 ws1 的 stale close: 老的 close listener 闭包持有 ws1, 但 this.ws 现在是
    // ws2。修前: 老 listener 把 this.ws=null + scheduleReconnect → 又创建 ws3, ws2
    // 之后 open 时 this.ws 已被覆盖, register 写到错误 ws (CONNECTING) → 线上
    // InvalidStateError。修后: stale guard 直接 return, ws2 仍是 active。
    firePendingClose!();
    expect(sockets.length).toBe(2);

    ws2.open();
    expect(statusObserved).toEqual({ connected: false, protocolReady: false });
    expect(ws2.sent).toEqual(["register"]);

    manager.close();
  });

  it("does not abort a still-CONNECTING ws when wakeReconnect fires", () => {
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    const manager = new WebSocketManager();
    manager.connect("ws://relay/client");
    const ws1 = sockets[0]!;
    expect(ws1.readyState).toBe(FakeWebSocket.CONNECTING);

    // visibilitychange 在 ws1 还 CONNECTING 时触发 wakeReconnect: 旧实现会 close
    // 老 ws (浏览器输出 "closed before connection established") + 立即 doConnect。
    // 新实现检测 readyState=CONNECTING 时直接 return, 让 ws1 自己跑完。
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "visible",
    });
    document.dispatchEvent(new Event("visibilitychange"));

    // 仍然是 ws1, 没 close, 没创建 ws2。
    expect(sockets.length).toBe(1);
    expect(ws1.readyState).toBe(FakeWebSocket.CONNECTING);

    manager.close();
  });

  it("replaces a half-open OPEN socket immediately when the browser reports online", () => {
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    const manager = new WebSocketManager();
    const statuses: boolean[] = [];
    manager.onStatusChange((connected) => statuses.push(connected));
    manager.connect("ws://relay/client");
    const ws1 = sockets[0]!;
    openAndAdmit(manager, ws1);

    // The browser may keep a dead TCP path as readyState=OPEN throughout a signal outage.
    // `online` is the strongest available hint that the route changed, so keeping ws1 here
    // strands input on the old path even though the phone has network again.
    window.dispatchEvent(new Event("online"));

    expect(sockets).toHaveLength(2);
    expect(ws1.readyState).toBe(FakeWebSocket.CLOSED);
    expect(statuses).toEqual([false, true, false]);
    sockets[1]!.open();
    expect(statuses).toEqual([false, true, false, false]);

    manager.close();
  });

  it("replaces a permanently CONNECTING socket when the browser reports online", () => {
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    const manager = new WebSocketManager();
    manager.connect("ws://relay/client");
    const ws1 = sockets[0]!;
    expect(ws1.readyState).toBe(FakeWebSocket.CONNECTING);

    window.dispatchEvent(new Event("online"));

    expect(sockets).toHaveLength(2);
    expect(ws1.readyState).toBe(FakeWebSocket.CLOSED);
    expect(sockets[1]!.readyState).toBe(FakeWebSocket.CONNECTING);

    manager.close();
  });

  it("replaces a visible mobile OPEN socket when foreground ping receives no inbound data", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-20T00:00:00Z"));
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "visible",
    });

    const manager = new WebSocketManager({ probeConnectionAfterBackground: true });
    const statuses: boolean[] = [];
    manager.onStatusChange((connected) => statuses.push(connected));
    manager.connect("ws://relay/client");
    const ws1 = sockets[0]!;
    openAndAdmit(manager, ws1);

    await vi.advanceTimersByTimeAsync(15_000);
    expect(ws1.sent).toHaveLength(1);
    expect(JSON.parse(ws1.sent[0]!)).toMatchObject({ type: "latency_web_relay_ping" });

    await vi.advanceTimersByTimeAsync(2_001);
    expect(sockets).toHaveLength(2);
    expect(ws1.readyState).toBe(FakeWebSocket.CLOSED);
    expect(statuses).toEqual([false, true, false]);

    manager.close();
  });

  it("bounds a visible mobile socket that remains CONNECTING without open or close", async () => {
    vi.useFakeTimers();
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "visible",
    });

    const manager = new WebSocketManager({ probeConnectionAfterBackground: true });
    manager.connect("ws://relay/client");
    const ws1 = sockets[0]!;

    await vi.advanceTimersByTimeAsync(15_000);
    expect(sockets).toHaveLength(2);
    expect(ws1.readyState).toBe(FakeWebSocket.CLOSED);
    expect(sockets[1]!.readyState).toBe(FakeWebSocket.CONNECTING);

    manager.close();
  });

  it("keeps a visible healthy mobile socket across repeated foreground probes", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-20T00:00:00Z"));
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "visible",
    });

    const manager = new WebSocketManager({ probeConnectionAfterBackground: true });
    const statuses: boolean[] = [];
    manager.onStatusChange((connected) => statuses.push(connected));
    manager.connect("ws://relay/client");
    const ws1 = sockets[0]!;
    openAndAdmit(manager, ws1);

    await vi.advanceTimersByTimeAsync(15_000);
    for (let probeIndex = 0; probeIndex < 2; probeIndex += 1) {
      const ping = JSON.parse(ws1.sent[probeIndex]!) as { requestId: string; type: string };
      expect(ping.type).toBe("latency_web_relay_ping");
      ws1.receive(JSON.stringify({ type: "latency_web_relay_pong", requestId: ping.requestId }));
      await vi.advanceTimersByTimeAsync(2_001);
      expect(sockets).toHaveLength(1);
      if (probeIndex === 0) await vi.advanceTimersByTimeAsync(12_999);
    }

    expect(ws1.readyState).toBe(FakeWebSocket.OPEN);
    expect(statuses).toEqual([false, true]);
    manager.close();
  });

  it("uses ordinary inbound traffic as foreground liveness without sending an early ping", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-20T00:00:00Z"));
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "visible",
    });

    const manager = new WebSocketManager({ probeConnectionAfterBackground: true });
    const messages: string[] = [];
    manager.onMessage((message) => messages.push(message));
    manager.connect("ws://relay/client");
    const ws1 = sockets[0]!;
    openAndAdmit(manager, ws1);

    await vi.advanceTimersByTimeAsync(14_000);
    ws1.receive('{"type":"pty_state"}');
    await vi.advanceTimersByTimeAsync(14_999);

    expect(ws1.sent).toEqual([]);
    expect(messages).toEqual(['{"type":"pty_state"}']);
    await vi.advanceTimersByTimeAsync(1);
    expect(JSON.parse(ws1.sent[0]!)).toMatchObject({ type: "latency_web_relay_ping" });

    manager.close();
  });

  it("accepts an ordinary inbound frame instead of requiring the exact foreground pong", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-20T00:00:00Z"));
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "visible",
    });

    const manager = new WebSocketManager({ probeConnectionAfterBackground: true });
    manager.connect("ws://relay/client");
    const ws1 = sockets[0]!;
    openAndAdmit(manager, ws1);

    await vi.advanceTimersByTimeAsync(15_000);
    expect(ws1.sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    ws1.receive('{"type":"proxy_list_response"}');
    await vi.advanceTimersByTimeAsync(2_000);

    expect(sockets).toHaveLength(1);
    expect(ws1.readyState).toBe(FakeWebSocket.OPEN);
    manager.close();
  });

  it("uses binary PTY output as foreground liveness", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-20T00:00:00Z"));
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "visible",
    });

    const manager = new WebSocketManager({ probeConnectionAfterBackground: true });
    manager.connect("ws://relay/client");
    const ws1 = sockets[0]!;
    openAndAdmit(manager, ws1);

    await vi.advanceTimersByTimeAsync(14_000);
    ws1.receiveBinary();
    await vi.advanceTimersByTimeAsync(14_999);
    expect(ws1.sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(JSON.parse(ws1.sent[0]!)).toMatchObject({ type: "latency_web_relay_ping" });

    manager.close();
  });

  it("does not run the foreground watchdog for desktop sockets", async () => {
    vi.useFakeTimers();
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "visible",
    });

    const manager = new WebSocketManager({ probeConnectionAfterBackground: false });
    manager.connect("ws://relay/client");
    const ws1 = sockets[0]!;
    openAndAdmit(manager, ws1);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(sockets).toHaveLength(1);
    expect(ws1.sent).toEqual([]);
    manager.close();
  });

  it("does not replace a healthy OPEN socket for ordinary visible/focus notifications", () => {
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "visible",
    });
    const manager = new WebSocketManager({ probeConnectionAfterBackground: true });
    manager.connect("ws://relay/client");
    const ws1 = sockets[0]!;
    openAndAdmit(manager, ws1);

    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("focus"));

    expect(sockets).toHaveLength(1);
    expect(ws1.readyState).toBe(FakeWebSocket.OPEN);
    expect(ws1.sent).toEqual([]);
    manager.close();
  });

  it("keeps an OPEN desktop socket after returning from a long background period", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-10T00:00:00Z"));
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    let visibilityState: DocumentVisibilityState = "visible";
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visibilityState,
    });

    const manager = new WebSocketManager({ probeConnectionAfterBackground: false });
    const statuses: boolean[] = [];
    manager.onStatusChange((connected) => statuses.push(connected));
    manager.connect("ws://relay/client");
    const ws1 = sockets[0]!;
    openAndAdmit(manager, ws1);

    visibilityState = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(5_001);
    visibilityState = "visible";
    document.dispatchEvent(new Event("visibilitychange"));

    expect(sockets).toHaveLength(1);
    expect(ws1.readyState).toBe(FakeWebSocket.OPEN);
    expect(ws1.sent).toEqual([]);
    expect(statuses).toEqual([false, true]);

    manager.close();
  });

  it("keeps an OPEN mobile socket when the long-background liveness probe succeeds", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-10T00:00:00Z"));
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    let visibilityState: DocumentVisibilityState = "visible";
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visibilityState,
    });

    const manager = new WebSocketManager({ probeConnectionAfterBackground: true });
    const statuses: boolean[] = [];
    manager.onStatusChange((connected) => statuses.push(connected));
    manager.connect("ws://relay/client");
    const ws1 = sockets[0]!;
    openAndAdmit(manager, ws1);

    visibilityState = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(5_001);
    visibilityState = "visible";
    document.dispatchEvent(new Event("visibilitychange"));

    expect(sockets).toHaveLength(1);
    expect(ws1.readyState).toBe(FakeWebSocket.OPEN);
    expect(statuses).toEqual([false, true]);
    expect(ws1.sent).toHaveLength(1);
    const probe = JSON.parse(ws1.sent[0]!) as { type: string; requestId: string };
    expect(probe.type).toBe("latency_web_relay_ping");

    ws1.receive(JSON.stringify({ type: "latency_web_relay_pong", requestId: probe.requestId }));
    await vi.advanceTimersByTimeAsync(2_001);

    expect(sockets).toHaveLength(1);
    expect(ws1.readyState).toBe(FakeWebSocket.OPEN);
    expect(statuses).toEqual([false, true]);

    manager.close();
  });

  it("probes after a long mobile window blur when Android keeps visibilityState visible", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-10T00:00:00Z"));
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "visible",
    });

    const manager = new WebSocketManager({ probeConnectionAfterBackground: true });
    manager.connect("ws://relay/client");
    const ws1 = sockets[0]!;
    openAndAdmit(manager, ws1);

    window.dispatchEvent(new Event("blur"));
    await vi.advanceTimersByTimeAsync(5_001);
    window.dispatchEvent(new Event("focus"));

    expect(sockets).toHaveLength(1);
    expect(ws1.sent).toHaveLength(1);
    const probe = JSON.parse(ws1.sent[0]!) as { type: string; requestId: string };
    expect(probe.type).toBe("latency_web_relay_ping");

    ws1.receive(JSON.stringify({ type: "latency_web_relay_pong", requestId: probe.requestId }));
    await vi.advanceTimersByTimeAsync(2_001);
    expect(sockets).toHaveLength(1);
    expect(ws1.readyState).toBe(FakeWebSocket.OPEN);

    manager.close();
  });

  it("replaces an OPEN mobile socket when the long-background liveness probe times out", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-10T00:00:00Z"));
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    let visibilityState: DocumentVisibilityState = "visible";
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visibilityState,
    });

    const manager = new WebSocketManager({ probeConnectionAfterBackground: true });
    const statuses: boolean[] = [];
    manager.onStatusChange((connected) => statuses.push(connected));
    manager.connect("ws://relay/client");
    const ws1 = sockets[0]!;
    openAndAdmit(manager, ws1);

    visibilityState = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(5_001);
    visibilityState = "visible";
    document.dispatchEvent(new Event("visibilitychange"));

    expect(sockets).toHaveLength(1);
    expect(ws1.sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2_001);

    expect(sockets).toHaveLength(2);
    expect(ws1.readyState).toBe(FakeWebSocket.CLOSED);
    expect(statuses).toEqual([false, true, false]);
    sockets[1]!.open();
    expect(statuses).toEqual([false, true, false, false]);

    manager.close();
  });

  it("does not probe or replace a mobile socket after a short background period", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-10T00:00:00Z"));
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    let visibilityState: DocumentVisibilityState = "visible";
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visibilityState,
    });

    const manager = new WebSocketManager({ probeConnectionAfterBackground: true });
    manager.connect("ws://relay/client");
    const ws1 = sockets[0]!;
    openAndAdmit(manager, ws1);

    visibilityState = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(4_999);
    visibilityState = "visible";
    document.dispatchEvent(new Event("visibilitychange"));

    expect(sockets).toHaveLength(1);
    expect(ws1.readyState).toBe(FakeWebSocket.OPEN);
    expect(ws1.sent).toEqual([]);

    manager.close();
  });

  it("cancels a pending background probe when the socket closes on its own", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-10T00:00:00Z"));
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    let visibilityState: DocumentVisibilityState = "visible";
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visibilityState,
    });

    const manager = new WebSocketManager({ probeConnectionAfterBackground: true });
    manager.connect("ws://relay/client");
    const ws1 = sockets[0]!;
    openAndAdmit(manager, ws1);

    visibilityState = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(5_001);
    visibilityState = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
    expect(ws1.sent).toHaveLength(1);

    ws1.close();
    await vi.advanceTimersByTimeAsync(1_001);
    expect(sockets).toHaveLength(2);

    // The old 2-second probe timeout must not replace the reconnect attempt a second time.
    await vi.advanceTimersByTimeAsync(2_001);
    expect(sockets).toHaveLength(2);

    manager.close();
  });

  it("does not reconnect after the relay kicks this client", async () => {
    vi.useFakeTimers();
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    const manager = new WebSocketManager();
    const statuses: Array<{ connected: boolean; willReconnect?: boolean; closeCode?: number }> = [];
    manager.onStatusChange((connected, details) => {
      statuses.push({ connected, ...details });
    });
    manager.connect("ws://relay/client");
    const ws = sockets[0]!;
    openAndAdmit(manager, ws);

    ws.closeWithCode(RelayCloseCode.CLIENT_KICKED);
    await vi.advanceTimersByTimeAsync(30_000);

    expect(sockets).toHaveLength(1);
    expect(manager.isConnected()).toBe(false);
    expect(statuses.at(-1)).toEqual({
      connected: false,
      willReconnect: false,
      transportOpen: false,
      protocolReady: false,
      closeCode: RelayCloseCode.CLIENT_KICKED,
    });
  });

  it("does not reconnect and preserves why the Relay rejected the client protocol", async () => {
    vi.useFakeTimers();
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    const manager = new WebSocketManager();
    const statuses: Array<{
      connected: boolean;
      willReconnect?: boolean;
      disconnectReason?: string;
    }> = [];
    manager.onStatusChange((connected, details) => statuses.push({ connected, ...details }));
    manager.connect("ws://relay/client");
    const ws = sockets[0]!;
    ws.open();

    ws.closeWithCode(
      RelayCloseCode.CLIENT_PROTOCOL_REJECTED,
      RelayProtocolRejectReason.PAGE_OUTDATED,
    );
    await vi.advanceTimersByTimeAsync(30_000);

    expect(sockets).toHaveLength(1);
    expect(manager.isConnected()).toBe(false);
    expect(statuses.at(-1)).toMatchObject({
      connected: false,
      willReconnect: false,
      disconnectReason: "page_outdated",
    });
  });

  it("keeps reconnect backoff across raw opens and resets it only after protocol readiness", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    const manager = new WebSocketManager();
    manager.connect("ws://relay/client");

    sockets[0]!.open();
    sockets[0]!.closeWithCode(1006);
    await vi.advanceTimersByTimeAsync(499);
    expect(sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(sockets).toHaveLength(2);

    // A second transport open without a successful registration must stay in the next bucket.
    sockets[1]!.open();
    sockets[1]!.closeWithCode(1006);
    await vi.advanceTimersByTimeAsync(999);
    expect(sockets).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(sockets).toHaveLength(3);

    sockets[2]!.open();
    manager.markProtocolReady();
    sockets[2]!.closeWithCode(1006);
    await vi.advanceTimersByTimeAsync(499);
    expect(sockets).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(sockets).toHaveLength(4);
    manager.close();
  });

  it("reports a local protocol failure once and never reconnects", async () => {
    vi.useFakeTimers();
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    const manager = new WebSocketManager();
    const statuses: Array<{ connected: boolean; disconnectReason?: string }> = [];
    manager.onStatusChange((connected, details) => statuses.push({ connected, ...details }));
    manager.connect("ws://relay/client");
    sockets[0]!.open();

    manager.failPermanently("protocol_mismatch");
    await vi.advanceTimersByTimeAsync(30_000);

    expect(sockets).toHaveLength(1);
    expect(manager.isConnected()).toBe(false);
    expect(statuses.filter((status) => status.disconnectReason === "protocol_mismatch")).toEqual([
      expect.objectContaining({ disconnectReason: "protocol_mismatch" }),
    ]);
  });

  it("removes wake listeners on close so document/window do not retain the manager", () => {
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;

    const docAdds: string[] = [];
    const docRemoves: string[] = [];
    const winAdds: string[] = [];
    const winRemoves: string[] = [];
    const docAdd = vi.spyOn(document, "addEventListener");
    const docRemove = vi.spyOn(document, "removeEventListener");
    const winAdd = vi.spyOn(window, "addEventListener");
    const winRemove = vi.spyOn(window, "removeEventListener");

    docAdd.mockImplementation((type: string) => {
      docAdds.push(type);
    });
    docRemove.mockImplementation((type: string) => {
      docRemoves.push(type);
    });
    winAdd.mockImplementation((type: string) => {
      winAdds.push(type);
    });
    winRemove.mockImplementation((type: string) => {
      winRemoves.push(type);
    });

    const manager = new WebSocketManager();
    manager.connect("ws://relay/client");

    expect(docAdds).toContain("visibilitychange");
    expect(winAdds).toEqual(
      expect.arrayContaining(["online", "blur", "focus", "pagehide", "pageshow"]),
    );

    manager.close();

    // 每个被注册的 wake listener 在 close 时都该有一次匹配的 removeEventListener，
    // 否则 document/window 上残留匿名 lambda 引用，instance 永远拿不到 GC。
    expect(docRemoves).toContain("visibilitychange");
    expect(winRemoves).toEqual(
      expect.arrayContaining(["online", "blur", "focus", "pagehide", "pageshow"]),
    );

    docAdd.mockRestore();
    docRemove.mockRestore();
    winAdd.mockRestore();
    winRemove.mockRestore();
  });
});
