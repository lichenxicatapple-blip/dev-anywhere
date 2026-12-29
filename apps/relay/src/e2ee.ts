import { WebSocket } from "ws";
import {
  readE2eeFrame,
  serializeControl,
  RelayErrorCode,
  RelayCloseCode,
  RelayProtocolRejectReason,
  type E2eeDevice,
  type E2eeInit,
  type E2eeAck,
  type PreviewScope,
} from "@dev-anywhere/shared";
import type { AuthenticatedSocket, DeviceAdmission } from "./identity/admission.js";
import type { RelayRegistry } from "./registry.js";
import type { RemoteDesktopBridge } from "./remote-desktop-bridge.js";

type Client = AuthenticatedSocket & {
  clientId?: string;
  boundProxyId?: string;
  bindingId?: string;
};
type Binding = PreviewScope & {
  client: Client;
  clientId: string;
  proxy: WebSocket;
  clientDevice: E2eeDevice;
  proxyDevice: E2eeDevice;
  phase: "selected" | "init" | "secure";
  deadline?: NodeJS.Timeout;
  ephemeral?: string;
  c2p: bigint;
  p2c: bigint;
};

function reject(ws: WebSocket) {
  if (ws.readyState === WebSocket.OPEN)
    ws.send(
      serializeControl({
        type: "relay_error",
        code: RelayErrorCode.INVALID_MESSAGE,
        message: "Invalid or unencrypted binding traffic",
      }),
    );
}

// Only the two authenticated sockets for a binding generation may use it.
// No session IDs, history/snapshot request IDs, credentials or keys are stored
// here. The monotonic check is an early filter. Peers additionally verify GCM.
export class E2eeRelay {
  private readonly bindings = new Map<string, Binding>();
  // Retain the policy while a registered development Proxy is offline. The
  // binding entry and all key exchange data are discarded on disconnect.
  private readonly encryptedClients = new WeakSet<Client>();
  constructor(
    private readonly registry: RelayRegistry,
    private readonly auth: DeviceAdmission,
    private readonly desktop: RemoteDesktopBridge,
  ) {
    registry.onBindingCleared((id) => this.clear(id));
  }
  get required() {
    return this.auth.required;
  }
  protectedProxy(ws: AuthenticatedSocket) {
    return this.required || !!ws.authDeviceId;
  }
  protectedClient(ws: Client) {
    return (
      this.required ||
      this.encryptedClients.has(ws) ||
      (!!ws.boundProxyId &&
        !!(this.registry.getProxy(ws.boundProxyId) as AuthenticatedSocket | undefined)
          ?.authDeviceId)
    );
  }
  private device(
    ws: AuthenticatedSocket,
    role: "client" | "proxy",
    proxyId?: string,
  ): E2eeDevice | undefined {
    const device = ws.authDeviceId && this.auth.store.device(ws.authDeviceId);
    if (
      !device ||
      device.role !== role ||
      device.status !== "active" ||
      device.authEpoch !== ws.authEpoch ||
      !device.x25519PublicKey ||
      (role === "proxy" && device.proxyId !== proxyId)
    )
      return;
    const { deviceId, ed25519PublicKey, x25519PublicKey, authEpoch } = device;
    return { deviceId, ed25519PublicKey, x25519PublicKey, authEpoch };
  }
  selection(client: Client, proxyId: string, bindingId: string) {
    const proxy = this.registry.getProxy(proxyId);
    if (proxy && !this.protectedProxy(proxy)) {
      this.encryptedClients.delete(client);
      return client.authDeviceId ? { e2eeRequired: false } : {};
    }
    const clientDevice = this.device(client, "client");
    const proxyDevice = proxy && this.device(proxy, "proxy", proxyId);
    if (
      !proxy ||
      !clientDevice ||
      !proxyDevice ||
      !client.clientId ||
      !this.registry.isCurrentClientBinding(client.clientId, client, { proxyId, bindingId })
    ) {
      client.close(RelayCloseCode.CLIENT_PROTOCOL_REJECTED, RelayProtocolRejectReason.E2EE_FAILED);
      return;
    }
    this.encryptedClients.add(client);
    const b: Binding = {
      proxyId,
      bindingId,
      client,
      clientId: client.clientId,
      proxy,
      clientDevice,
      proxyDevice,
      phase: "selected",
      c2p: 0n,
      p2c: 0n,
    };
    this.bindings.set(bindingId, b);
    // A client which never sends init must not keep an incomplete binding
    // alive indefinitely. Allow time for the peers' own 8 s timeouts first.
    b.deadline = setTimeout(() => {
      if (this.bindings.get(bindingId) === b && b.phase !== "secure") this.failed(proxy, b);
    }, 12_000).unref();
    return {
      e2eeRequired: true,
      networkId: this.auth.store.networkId,
      clientDeviceId: clientDevice.deviceId,
      peerDevice: proxyDevice,
    };
  }

  private clear(id: string) {
    const b = this.bindings.get(id);
    this.bindings.delete(id);
    clearTimeout(b?.deadline);
    if (b && b.proxy.readyState === WebSocket.OPEN)
      b.proxy.send(serializeControl({ type: "e2ee_close", proxyId: b.proxyId, bindingId: id }));
  }
  disconnected(proxy: WebSocket) {
    for (const [id, b] of this.bindings) if (b.proxy === proxy) this.clear(id);
  }
  private current(b: Binding) {
    return (
      b.client.readyState === WebSocket.OPEN &&
      b.proxy.readyState === WebSocket.OPEN &&
      this.registry.getProxy(b.proxyId) === b.proxy &&
      this.registry.isCurrentClientBinding(b.clientId, b.client, b)
    );
  }
  private matches(b: Binding, msg: E2eeInit | E2eeAck) {
    return (
      this.current(b) &&
      msg.proxyId === b.proxyId &&
      msg.networkId === this.auth.store.networkId &&
      msg.clientDeviceId === b.clientDevice.deviceId &&
      msg.proxyDeviceId === b.proxyDevice.deviceId
    );
  }
  init(client: WebSocket, msg: E2eeInit) {
    const b = this.bindings.get(msg.bindingId);
    if (!b || b.client !== client || b.phase !== "selected" || !this.matches(b, msg))
      return reject(client);
    b.phase = "init";
    b.ephemeral = msg.clientEphemeralX25519;
    b.proxy.send(
      JSON.stringify({
        ...msg,
        clientId: b.clientId,
        e2eeRequired: true,
        peerDevice: b.clientDevice,
      }),
    );
  }
  ack(proxy: WebSocket, msg: E2eeAck) {
    const b = this.bindings.get(msg.bindingId);
    if (
      !b ||
      b.proxy !== proxy ||
      b.phase !== "init" ||
      !this.matches(b, msg) ||
      b.ephemeral !== msg.clientEphemeralX25519
    )
      return reject(proxy);
    b.phase = "secure";
    clearTimeout(b.deadline);
    b.deadline = undefined;
    b.ephemeral = undefined;
    b.client.send(serializeControl(msg));
  }
  failed(proxy: WebSocket, scope: PreviewScope) {
    const b = this.bindings.get(scope.bindingId);
    if (!b || b.proxy !== proxy || b.proxyId !== scope.proxyId || !this.current(b)) return;
    this.clear(scope.bindingId);
    b.client.close(RelayCloseCode.CLIENT_PROTOCOL_REJECTED, RelayProtocolRejectReason.E2EE_FAILED);
  }
  frame(ws: WebSocket, data: Buffer, side: "c2p" | "p2c", secureDesktop = false) {
    let frame;
    try {
      frame = readE2eeFrame(data);
    } catch {
      return reject(ws);
    }
    const { bindingId, direction, seq, route } = frame;
    const b = this.bindings.get(bindingId);
    if (
      !b ||
      !this.current(b) ||
      b.phase !== "secure" ||
      direction !== side ||
      ws !== (side === "c2p" ? b.client : b.proxy) ||
      seq <= b[side]
    )
      return reject(ws);
    b[side] = seq;
    if (route) {
      const scope = { proxyId: b.proxyId, bindingId };
      if (route.type === "request")
        this.desktop.fromClient(b.clientId, b.client, { ...route, scope }, secureDesktop, data);
      else if (route.type === "event") this.desktop.fromProxy(b.proxy, { ...route, scope }, data);
      else this.desktop.fromProxy(b.proxy, { ...route, scope, clientId: b.clientId }, data);
      return;
    }
    const dest = side === "c2p" ? b.proxy : b.client;
    dest.send(data, { binary: true, compress: false });
  }
  reject(ws: WebSocket) {
    reject(ws);
  }
}
