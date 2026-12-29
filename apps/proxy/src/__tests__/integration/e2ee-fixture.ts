import { EventEmitter, once } from "node:events";
import { readFileSync } from "node:fs";
import { ServerResponse } from "node:http";
import { join } from "node:path";
import { expect, vi } from "vitest";
import { createLogger } from "@dev-anywhere/shared/logger";
import { WebSocket } from "ws";
import {
  BrowserE2ee,
  clientSessionText,
  RELAY_CONTROL_PROTOCOL_VERSION,
  REMOTE_DESKTOP_VERSIONS,
  serializeControl,
  type PreviewScope,
} from "@dev-anywhere/shared";
import { authPost, challengeSchema } from "#src/common/device-auth.js";

// Exercise the browser WebCrypto path with non-exportable private keys against
// a real device session and cookie. Never access a machine Proxy profile.
export async function enrollBrowser(url: string, token?: string, secure = false) {
  const http = url.replace("ws:", "http:");
  const keys = await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]);
  const agreement = await crypto.subtle.generateKey("X25519", false, ["deriveBits"]);
  if (!("privateKey" in keys) || !("privateKey" in agreement))
    throw new Error("WebCrypto unavailable");
  const spki = async (key: CryptoKey) =>
    Buffer.from(await crypto.subtle.exportKey("spki", key)).toString("base64url");
  const sign = async (text: string) =>
    Buffer.from(await crypto.subtle.sign("Ed25519", keys.privateKey, Buffer.from(text))).toString(
      "base64url",
    );
  const deviceKeys = {
    ed25519PublicKey: await spki(keys.publicKey),
    x25519PublicKey: await spki(agreement.publicKey),
  };
  const challenge = await authPost(http, "/auth/client/challenge", {}, challengeSchema);
  const origin = secure ? http.replace("http:", "https:") : http;
  const headers: Record<string, string> = secure
    ? { origin, "x-forwarded-proto": "https" }
    : { origin };
  const response = await fetch(http + "/api/auth/client/session", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({
      ...deviceKeys,
      deviceName: "Encrypted browser test",
      clientToken: token,
      challengeId: challenge.challengeId,
      signature: await sign(clientSessionText({ ...challenge, ...deviceKeys })),
    }),
  });
  if (!response.ok) throw new Error("Test enrollment failed: " + response.status);
  const { deviceId, networkId } = (await response.json()) as {
    deviceId: string;
    networkId: string;
  };
  headers.cookie = response.headers.get("set-cookie")!.split(";")[0];
  return { deviceId, networkId, headers, sign, required: !!token };
}

export class TestBrowser extends EventEmitter {
  readonly secure: BrowserE2ee;
  readonly received: Record<string, unknown>[] = [];
  readonly binary: Uint8Array[] = [];
  readonly sent: (string | Uint8Array)[] = [];
  scope!: PreviewScope;
  constructor(
    readonly socket: WebSocket,
    device: Awaited<ReturnType<typeof enrollBrowser>>,
  ) {
    super();
    this.secure = new BrowserE2ee({
      device,
      signer: async () => device.sign,
      write: (data) => {
        this.sent.push(data);
        socket.send(data);
      },
      fail: () => socket.close(4402, "failed"),
      deliver: (data) => {
        if (typeof data !== "string") {
          this.binary.push(data);
          return;
        }
        const msg = JSON.parse(data);
        if (msg.bindingId && msg.e2eeRequired)
          this.scope = { proxyId: msg.proxyId, bindingId: msg.bindingId };
        this.received.push(msg);
        this.emit("message", Buffer.from(data));
      },
    });
    socket.on("message", (raw: Buffer, binary) =>
      this.secure.receive(binary ? raw : raw.toString()),
    );
    socket.on("close", () => this.secure.destroy());
  }
  private async next(type: string) {
    const signal = AbortSignal.timeout(5000);
    while (true) {
      const [data] = await once(this, "message", { signal });
      const msg = JSON.parse(data.toString());
      if (msg.type === type) return msg;
    }
  }
  async init(
    clientId: string,
    proxyId: string,
    remoteDesktopVersions: number[] = [...REMOTE_DESKTOP_VERSIONS],
  ) {
    if (this.socket.readyState !== WebSocket.OPEN) await once(this.socket, "open");
    const registration = this.next("client_register_response");
    this.send(
      serializeControl({
        type: "client_register",
        protocolVersion: RELAY_CONTROL_PROTOCOL_VERSION,
        clientId,
        remoteDesktopVersions,
        browserName: "Test",
        osName: "macOS",
        deviceKind: "desktop",
      }),
    );
    const response = await registration;
    if (response.status !== "restored") await this.select(proxyId);
    return this;
  }
  async select(proxyId: string) {
    const selected = this.next("proxy_select_response");
    this.send(serializeControl({ type: "proxy_select", proxyId }));
    const msg = await selected;
    if (!this.secure.secure || msg.type !== "proxy_select_response" || !msg.success)
      throw new Error("Missing secure selection");
  }
  send(raw: string) {
    if (!this.secure.send(raw)) throw new Error("Cannot send to Proxy");
  }
  close() {
    this.socket.close();
  }
}

// Observe the application bytes before WebSocket masking/compression on BOTH
// sides of each socket, and the exact buffers Relay writes to the HTTP reader.
// Synchronous trace logs keep this check independent of logger flush timers.
export function observeRelay(dir: string) {
  const sends = vi.spyOn(WebSocket.prototype, "send");
  const writes = vi.spyOn(ServerResponse.prototype, "write");
  const logger = createLogger({ name: "relay-blind", logDir: dir, level: "trace", sync: true });
  const wsFrames = () =>
    sends.mock.calls.map(([data]) =>
      typeof data === "string" ? Buffer.from(data) : Buffer.from(data as Uint8Array),
    );
  const http = () =>
    Buffer.concat(
      writes.mock.calls.map(([data]) =>
        typeof data === "string" ? Buffer.from(data) : Buffer.from(data as Uint8Array),
      ),
    );
  return {
    logger,
    sends,
    wsFrames,
    http,
    assertBlind(canaries: string[]) {
      const wire = Buffer.concat(wsFrames());
      const logs = readFileSync(join(dir, "relay-blind.log"));
      expect(logs.length).toBeGreaterThan(0);
      expect(wire.includes('"e2ee_init"')).toBe(true);
      expect(wire.includes('"e2ee_ack"')).toBe(true);
      expect(sends.mock.calls.some(([data]) => typeof data !== "string")).toBe(true);
      for (const [where, bytes] of Object.entries({ wire, logs, http: http() })) {
        for (const canary of canaries) {
          expect(bytes.includes(canary), where + " contained " + canary).toBe(false);
        }
      }
    },
    restore() {
      sends.mockRestore();
      writes.mockRestore();
    },
  };
}
