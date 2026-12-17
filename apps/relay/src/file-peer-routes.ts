import { WebSocket } from "ws";
import {
  FILE_PEER_LEASE_MS,
  MAX_ICE_CANDIDATES,
  serializeControl,
  type ControlMessage,
  type PreviewScope,
} from "@dev-anywhere/shared";
import type { RelayRegistry } from "./registry.js";

type ClientSignal = ControlMessage<
  "remote_file_peer_start" | "remote_file_peer_answer" | "remote_file_peer_candidate"
>;
type ProxySignal = ControlMessage<"remote_file_peer_offer" | "remote_file_peer_candidate">;

type Route = {
  scope: PreviewScope;
  clientId: string;
  client: WebSocket;
  proxy: WebSocket;
  peerId: string;
  lease: NodeJS.Timeout;
  offered: boolean;
  answered: boolean;
  fromClient: number;
  fromProxy: number;
};

/** ICE belongs to one generation. A lease covers the whole binding so a replaced
 * peer can drain existing media channels until the client releases them. */
export class FilePeerRoutes {
  private readonly routes = new Map<string, Route>();

  constructor(private readonly registry: RelayRegistry) {}

  fromClient(clientId: string | undefined, client: WebSocket, msg: ClientSignal): void {
    const { scope, peerId } = msg;
    if (
      !clientId ||
      (msg.clientId !== undefined && msg.clientId !== clientId) ||
      client.readyState !== WebSocket.OPEN ||
      !this.registry.isCurrentClientBinding(clientId, client, scope)
    )
      return;
    const proxy = this.registry.getProxy(scope.proxyId);
    if (proxy?.readyState !== WebSocket.OPEN) return;
    const route = this.routes.get(scope.bindingId);
    if (msg.type === "remote_file_peer_start") {
      if (route?.peerId === peerId) return;
      // An ICE restart must not keep postponing renewal for a draining preview.
      const lease =
        route?.lease ??
        setInterval(() => this.renew(scope.bindingId), FILE_PEER_LEASE_MS / 3).unref();
      this.routes.set(scope.bindingId, {
        scope,
        clientId,
        client,
        proxy,
        peerId,
        lease,
        offered: false,
        answered: false,
        fromClient: 0,
        fromProxy: 0,
      });
    } else {
      if (
        !route ||
        route.peerId !== peerId ||
        route.proxy !== proxy ||
        route.client !== client ||
        route.clientId !== clientId
      )
        return;
      if (msg.type === "remote_file_peer_answer") {
        if (!route.offered || route.answered) return;
        route.answered = true;
      } else if (++route.fromClient > MAX_ICE_CANDIDATES + 1) return;
    }
    proxy.send(serializeControl({ ...msg, clientId }));
  }

  fromProxy(proxy: WebSocket, msg: ProxySignal): void {
    const route = this.routes.get(msg.scope.bindingId);
    if (
      !route ||
      route.clientId !== msg.clientId ||
      route.proxy !== proxy ||
      route.scope.proxyId !== msg.scope.proxyId ||
      route.peerId !== msg.peerId ||
      !this.current(route)
    )
      return;
    if (msg.type === "remote_file_peer_offer") {
      if (route.offered) return;
      route.offered = true;
    } else if (++route.fromProxy > MAX_ICE_CANDIDATES + 1) return;
    route.client.send(serializeControl(msg));
  }

  /** Only the authenticated, answered generation may start a new viewer.
   * Existing channels may drain while their replacement negotiates. */
  canAttachPreview(client: WebSocket, scope: PreviewScope, peerId: string): boolean {
    const route = this.routes.get(scope.bindingId);
    return (
      !!route &&
      route.client === client &&
      route.scope.proxyId === scope.proxyId &&
      route.peerId === peerId &&
      route.answered &&
      this.current(route)
    );
  }

  private current({ clientId, scope, client, proxy }: Route): boolean {
    return (
      client.readyState === WebSocket.OPEN &&
      proxy.readyState === WebSocket.OPEN &&
      this.registry.getProxy(scope.proxyId) === proxy &&
      this.registry.isCurrentClientBinding(clientId, client, scope)
    );
  }

  private renew(bindingId: string): void {
    const route = this.routes.get(bindingId);
    if (!route) return;
    if (!this.current(route)) return this.revoke(bindingId);
    const { proxy, scope, clientId } = route;
    proxy.send(serializeControl({ type: "remote_file_peer_lease", scope, clientId }));
  }

  revoke(bindingId: string): void {
    const route = this.routes.get(bindingId);
    if (!route) return;
    this.routes.delete(bindingId);
    clearInterval(route.lease);
    const { proxy, scope, clientId } = route;
    if (proxy.readyState === WebSocket.OPEN) {
      proxy.send(serializeControl({ type: "remote_file_peer_revoke", scope, clientId }));
    }
  }

  disconnectProxy(proxyId: string): void {
    for (const { scope } of this.routes.values()) {
      if (scope.proxyId === proxyId) this.revoke(scope.bindingId);
    }
  }
}
