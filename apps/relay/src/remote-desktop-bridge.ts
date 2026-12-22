import type { Request, Response } from "express";
import { nanoid } from "nanoid";
import { WebSocket } from "ws";
import {
  decodeDevicePreviewH264ProxyPacket,
  encodeDevicePreviewH264HttpPacket,
  desktopVersion,
  supportsDesktopInput,
  serializeControl,
  type ControlMessage,
  type DesktopVersion,
  type PreviewScope,
  type RemoteDesktopAction,
  type RemoteDesktopResult,
} from "@dev-anywhere/shared";
import type { RelayRegistry } from "./registry.js";

type ClientRequest = ControlMessage<"remote_desktop_request">;
type Generation = { socket: WebSocket; connectionId: string; versions: number[] };
type Binding = { client: WebSocket; scope: PreviewScope; clientId: string; generation: Generation };
type Viewer = Binding & {
  version: DesktopVersion;
  preciseScroll?: true;
  displayGeneration?: number;
  transition: number;
  background: boolean;
  controller: boolean;
  grantEpoch: number;
  sync?: { id: number; confirmed: boolean };
  lastSyncId: number;
  locked: boolean;
  leaseId: string;
  paused: boolean;
  stream?: Stream;
  offer?: Offer;
};
type Offer = { id: string; ticket: string; failedPeerId?: string; timer: NodeJS.Timeout };
type Pending = Binding & {
  version: DesktopVersion;
  transition?: number;
  enablingSyncId?: number;
  requestId: string;
  leaseId?: string;
  kind: RemoteDesktopAction["kind"];
  timer: NodeJS.Timeout;
};
type Stream = {
  viewer: Viewer;
  res: Response;
  id: string;
  ticket: string;
  ws?: WebSocket;
  timer?: NodeJS.Timeout;
  seq: number;
  started: boolean;
  config?: Uint8Array;
};
const OPEN_MS = 10_000;
const closeCode = { kind: "error", code: "disconnected" } as const;

// A viewer belongs to a pair of live control sockets. Media tickets and HTTP
// transports are replaceable and cannot be used to renew a viewer or to send input.
export class RemoteDesktopBridge {
  private readonly proxies = new Map<string, Generation>();
  private readonly viewers = new Map<string, Viewer>();
  private readonly pending = new Map<string, Pending>();
  private readonly tickets = new Map<string, Stream>();
  private readonly unsubscribe: () => void;
  constructor(
    private readonly registry: RelayRegistry,
    private readonly clientToken?: string,
  ) {
    this.unsubscribe = registry.onBindingCleared((id) => this.forget(id));
  }

  register(proxyId: string, socket: WebSocket, connectionId: string, versions?: number[]) {
    const old = this.proxies.get(proxyId);
    if (old) this.disconnected(proxyId, old.socket);
    this.proxies.set(proxyId, {
      socket,
      connectionId,
      versions: versions?.slice() ?? [],
    });
  }
  disconnected(proxyId: string, socket: WebSocket) {
    const old = this.proxies.get(proxyId);
    if (!old || old.socket !== socket) return;
    this.proxies.delete(proxyId);
    for (const [id, p] of this.pending)
      if (p.generation === old) {
        this.finish(id, p);
        this.reply(p.client, p, p.requestId, closeCode);
      }
    for (const v of this.viewers.values())
      if (v.generation === old) {
        if (this.currentClient(v))
          v.client.send(
            serializeControl({
              type: "remote_desktop_event",
              scope: v.scope,
              leaseId: v.leaseId,
              event: { kind: "closed", code: "disconnected" },
            }),
          );
        this.remove(v);
      }
  }
  private currentClient(b: Pick<Binding, "client" | "scope" | "clientId">) {
    return (
      b.client.readyState === WebSocket.OPEN &&
      this.registry.isCurrentClientBinding(b.clientId, b.client, b.scope)
    );
  }
  private valid(b: Binding) {
    return (
      this.currentClient(b) &&
      this.proxies.get(b.scope.proxyId) === b.generation &&
      this.registry.getProxy(b.scope.proxyId) === b.generation.socket &&
      b.generation.socket.readyState === WebSocket.OPEN
    );
  }
  private reply(
    client: WebSocket,
    b: Pick<Binding, "scope" | "clientId" | "client">,
    requestId: string,
    result: RemoteDesktopResult,
  ) {
    if (this.currentClient(b))
      client.send(
        serializeControl({ type: "remote_desktop_response", scope: b.scope, requestId, result }),
      );
  }
  private finish(id: string, p: Pending) {
    clearTimeout(p.timer);
    this.pending.delete(id);
  }
  private revoke(b: Binding, leaseId?: string) {
    const { generation, scope, clientId } = b;
    if (
      generation.socket.readyState === WebSocket.OPEN &&
      this.proxies.get(scope.proxyId) === generation
    )
      generation.socket.send(
        serializeControl({ type: "remote_desktop_revoke", scope, clientId, leaseId }),
      );
  }
  private forget(bindingId: string) {
    const v = this.viewers.get(bindingId);
    let binding: Binding | undefined = v;
    for (const [id, p] of this.pending)
      if (p.scope.bindingId === bindingId) {
        this.finish(id, p);
        binding = p;
      }
    if (binding) this.revoke(binding);
    if (v) this.remove(v);
  }
  private remove(v: Viewer) {
    if (this.viewers.get(v.scope.bindingId) !== v) return;
    this.viewers.delete(v.scope.bindingId);
    this.detach(v);
  }
  private detach(v: Viewer) {
    clearTimeout(v.offer?.timer);
    v.offer = undefined;
    if (v.stream) this.close(v.stream);
  }
  fromClient(clientId: string, client: WebSocket, msg: ClientRequest, secure: boolean) {
    const { requestId, action } = msg;
    if (!this.registry.isCurrentClientBinding(clientId, client, msg.scope)) return;
    const current = this.registry.getClientBinding(clientId)!;
    const scope = { bindingId: current.bindingId, proxyId: current.proxyId };
    const base = { client, clientId, scope };
    const reply = (result: RemoteDesktopResult) => this.reply(client, base, requestId, result);
    const generation = this.proxies.get(scope.proxyId);
    if (!generation) return reply(closeCode);
    const version = desktopVersion(generation.versions, msg.remoteDesktopVersions);
    if (!version) return reply({ kind: "error", code: "unsupported" });
    if (!secure || !this.clientToken) return reply({ kind: "error", code: "insecure" });
    const identity = { ...base, generation };
    if (!this.valid(identity)) return reply(closeCode);
    const viewer = this.viewers.get(scope.bindingId);
    if (
      "leaseId" in action &&
      (!viewer || viewer.leaseId !== action.leaseId || !this.valid(viewer))
    )
      return reply({ kind: "error", code: "expired" });
    if (
      (viewer && viewer.version !== version) ||
      (version === 1 && "displayGeneration" in action) ||
      (version < 3 &&
        (action.kind === "select_display" ||
          action.kind === "background" ||
          action.kind === "foreground" ||
          ("quality" in action && action.quality === "balanced"))) ||
      (version >= 3 && (action.kind === "pause" || action.kind === "resume")) ||
      (action.kind === "input" &&
        !supportsDesktopInput(action.input, version, viewer?.preciseScroll))
    )
      return reply({ kind: "error", code: "protocol" });
    if (
      viewer &&
      ("displayGeneration" in action || action.kind === "input" || action.kind === "relay") &&
      action.displayGeneration !== viewer.displayGeneration
    )
      return reply({ kind: "error", code: "expired" });
    if (
      viewer &&
      (action.kind === "select_display" ||
        action.kind === "request_unicode_access" ||
        (version >= 2 &&
          action.kind === "input" &&
          action.input.kind === "text" &&
          action.input.clipboard))
    ) {
      if (
        viewer.paused ||
        viewer.locked ||
        !viewer.controller ||
        action.grantEpoch !== viewer.grantEpoch
      )
        return reply({ kind: "error", code: "forbidden" });
      if (
        action.kind === "input" &&
        action.input.kind === "text" &&
        (!viewer.sync?.confirmed || viewer.sync.id !== action.input.syncId)
      )
        return reply({ kind: "error", code: "forbidden" });
    }
    if (
      viewer?.background &&
      (action.kind === "input" ||
        action.kind === "select_display" ||
        action.kind === "claim" ||
        action.kind === "clipboard_sync" ||
        action.kind === "request_unicode_access")
    )
      return reply({ kind: "error", code: "forbidden" });
    if (action.kind === "cancel_auth") {
      // Only cancel the pending proof for this live binding. A response that
      // already won the race is handled by the client's lease-specific close.
      for (const [id, pending] of this.pending) {
        if (
          pending.kind !== "auth" ||
          pending.scope.bindingId !== scope.bindingId ||
          pending.client !== client
        )
          continue;
        this.finish(id, pending);
        this.revoke(pending);
        this.reply(client, pending, pending.requestId, closeCode);
      }
      return reply({ kind: "ok" });
    }
    if (action.kind === "auth" && viewer) return reply({ kind: "error", code: "busy" });
    if (action.kind === "relay") {
      if (!viewer || viewer.paused) return reply({ kind: "error", code: "expired" });
      clearTimeout(viewer.offer?.timer);
      const id = nanoid(),
        ticket = nanoid(32);
      viewer.offer = {
        id,
        ticket,
        failedPeerId: action.failedPeerId,
        timer: setTimeout(() => {
          if (viewer.offer?.id === id) viewer.offer = undefined;
        }, OPEN_MS).unref(),
      };
      return reply({ kind: "relay", streamId: id, ticket });
    }
    // Do not retain action payloads in the outstanding request table or timers.
    const kind = action.kind;
    if (
      this.pending.size >= 1024 ||
      (kind === "auth" &&
        [...this.pending.values()].some(
          (p) => p.scope.bindingId === scope.bindingId && p.kind === kind,
        ))
    )
      return reply({ kind: "error", code: "busy" });
    if (viewer && (action.kind === "background" || action.kind === "foreground")) {
      if (action.revision <= viewer.transition) return reply({ kind: "error", code: "expired" });
      viewer.transition = action.revision;
      if (action.kind === "background") {
        viewer.background = true;
        viewer.sync = undefined;
        if (action.immediate) {
          viewer.paused = true;
          this.detach(viewer);
        }
      }
    }
    if (viewer && (kind === "pause" || kind === "resume")) {
      viewer.transition++;
      if (kind === "pause") {
        viewer.paused = true;
        viewer.sync = undefined;
        this.detach(viewer);
      }
    }
    if (viewer && action.kind === "clipboard_sync") {
      if (
        viewer.paused ||
        viewer.locked ||
        !viewer.controller ||
        viewer.grantEpoch !== action.grantEpoch ||
        action.syncId <= viewer.lastSyncId
      )
        return reply({ kind: "error", code: "forbidden" });
      viewer.lastSyncId = action.syncId;
      viewer.sync = action.enabled ? { id: action.syncId, confirmed: false } : undefined;
    }
    const id = nanoid();
    const timer = setTimeout(
      () => this.timeout(id),
      kind === "probe" ? 90_000 : kind === "auth" ? 20_000 : 6000,
    ).unref();
    this.pending.set(id, {
      ...identity,
      version,
      transition: viewer?.transition,
      enablingSyncId:
        action.kind === "clipboard_sync" && action.enabled ? action.syncId : undefined,
      kind,
      requestId,
      timer,
      leaseId: "leaseId" in action ? action.leaseId : undefined,
    });
    generation.socket.send(
      serializeControl({
        type: "remote_desktop_command",
        requestId: id,
        clientId,
        scope,
        action,
        ...(version !== 1 ? { desktopVersion: version } : {}),
      }),
    );
  }
  private cancelEnable(p: Pending) {
    if (p.enablingSyncId === undefined) return;
    const viewer = this.viewers.get(p.scope.bindingId);
    if (viewer && viewer.leaseId === p.leaseId && viewer.sync?.id === p.enablingSyncId)
      viewer.sync = undefined;
  }
  private timeout(id: string) {
    const p = this.pending.get(id);
    if (!p) return;
    this.finish(id, p);
    this.cancelEnable(p);
    if (p.kind === "auth") this.revoke(p);
    this.reply(p.client, p, p.requestId, { kind: "error", code: "timeout" });
  }
  fromProxy(
    socket: WebSocket,
    msg: ControlMessage<"remote_desktop_result" | "remote_desktop_event">,
  ) {
    const { bindingId, proxyId } = msg.scope;
    const gen = this.proxies.get(proxyId);
    if (!gen || gen.socket !== socket) return;
    const viewer = this.viewers.get(bindingId);
    if (msg.type === "remote_desktop_event") {
      if (
        !viewer ||
        viewer.leaseId !== msg.leaseId ||
        viewer.generation !== gen ||
        !this.valid(viewer)
      )
        return;
      const event = msg.event;
      if (
        event.kind === "displays" ||
        (event.kind === "size" && event.displayGeneration !== undefined)
      ) {
        if (viewer.version < 3 || event.displayGeneration !== viewer.displayGeneration) return;
      } else if (event.kind === "held") {
        if (viewer.version < 3 || !viewer.background || viewer.transition !== event.revision)
          return;
        viewer.paused = true;
        viewer.sync = undefined;
        this.detach(viewer);
      } else if (event.kind === "display") {
        if (viewer.version === 1 || event.displayGeneration <= (viewer.displayGeneration ?? 0))
          return;
        viewer.displayGeneration = event.displayGeneration;
        viewer.locked = event.locked;
        viewer.sync = undefined;
        this.detach(viewer);
      } else if (event.kind === "unicode_input") {
        if (
          viewer.version === 1 ||
          viewer.paused ||
          viewer.locked ||
          viewer.displayGeneration !== event.displayGeneration
        )
          return;
      } else if (event.kind === "control") {
        if (event.grantEpoch < viewer.grantEpoch) return;
        if (event.grantEpoch !== viewer.grantEpoch || !event.controller) viewer.sync = undefined;
        viewer.controller = event.controller;
        viewer.grantEpoch = event.grantEpoch;
      } else if (
        event.kind === "clipboard_text" &&
        (viewer.version === 1 ||
          viewer.paused ||
          viewer.locked ||
          !viewer.controller ||
          viewer.grantEpoch !== event.grantEpoch ||
          !viewer.sync?.confirmed ||
          viewer.sync.id !== event.syncId ||
          viewer.displayGeneration !== event.displayGeneration)
      )
        return;
      if (event.kind === "closed") this.remove(viewer);
      viewer.client.send(serializeControl(msg));
      return;
    }
    const p = this.pending.get(msg.requestId);
    if (
      !p ||
      p.generation !== gen ||
      p.scope.bindingId !== bindingId ||
      p.clientId !== msg.clientId ||
      !this.valid(p)
    )
      return;
    this.finish(msg.requestId, p);
    if (p.leaseId && p.leaseId !== viewer?.leaseId)
      return this.reply(p.client, p, p.requestId, closeCode);
    if (
      viewer &&
      (p.kind === "pause" ||
        p.kind === "resume" ||
        p.kind === "background" ||
        p.kind === "foreground" ||
        p.kind === "claim") &&
      viewer.transition !== p.transition
    )
      return this.reply(p.client, p, p.requestId, closeCode);
    const result = msg.result;
    if (result.kind !== "ok") this.cancelEnable(p);
    else if (p.enablingSyncId !== undefined) {
      if (viewer?.sync?.id !== p.enablingSyncId)
        return this.reply(p.client, p, p.requestId, { kind: "error", code: "expired" });
      viewer.sync.confirmed = true;
    }
    if (result.kind !== "error") {
      const expected =
        p.kind === "probe"
          ? "probe"
          : p.kind === "auth" ||
              p.kind === "claim" ||
              p.kind === "resume" ||
              p.kind === "foreground"
            ? "authorized"
            : "ok";
      if (result.kind !== expected)
        return this.reply(p.client, p, p.requestId, { kind: "error", code: "protocol" });
      if (result.kind === "authorized") {
        if (
          p.version >= 2 !== !!result.display ||
          (result.preciseScroll && p.version < 5) ||
          (p.kind !== "auth" && viewer && viewer.preciseScroll !== result.preciseScroll) ||
          (p.version < 3 && result.display?.displays !== undefined) ||
          (p.version >= 3
            ? result.desktopVersion !== p.version
            : result.desktopVersion !== undefined)
        ) {
          if (p.kind === "auth") this.revoke(p, result.leaseId);
          return this.reply(p.client, p, p.requestId, { kind: "error", code: "protocol" });
        }
        if (p.kind === "auth") {
          if (viewer) return this.reply(p.client, p, p.requestId, { kind: "error", code: "busy" });
          this.viewers.set(bindingId, {
            client: p.client,
            scope: p.scope,
            clientId: p.clientId,
            generation: gen,
            leaseId: result.leaseId,
            paused: false,
            version: p.version,
            preciseScroll: result.preciseScroll,
            transition: 0,
            background: false,
            lastSyncId: 0,
            controller: result.controller,
            grantEpoch: result.grantEpoch,
            displayGeneration: result.display?.displayGeneration,
            locked: result.display?.locked ?? false,
          });
        } else if (!viewer || viewer.leaseId !== result.leaseId)
          return this.reply(p.client, p, p.requestId, closeCode);
        else {
          if (p.kind === "resume" || p.kind === "foreground") {
            if (
              result.display &&
              result.display.displayGeneration < (viewer.displayGeneration ?? 0)
            )
              return this.reply(p.client, p, p.requestId, { kind: "error", code: "expired" });
            viewer.paused = viewer.background = false;
            if (result.display?.displayGeneration !== viewer.displayGeneration) this.detach(viewer);
          }
          if (
            result.display &&
            result.display.displayGeneration >= (viewer.displayGeneration ?? 0)
          ) {
            if (
              viewer.displayGeneration !== result.display.displayGeneration ||
              result.display.locked
            )
              viewer.sync = undefined;
            viewer.displayGeneration = result.display.displayGeneration;
            viewer.locked = result.display.locked;
          }
          if (result.grantEpoch >= viewer.grantEpoch) {
            if (result.grantEpoch !== viewer.grantEpoch || !result.controller)
              viewer.sync = undefined;
            viewer.grantEpoch = result.grantEpoch;
            viewer.controller = result.controller;
          }
        }
      }
      if (viewer && p.kind === "pause") {
        viewer.paused = true;
        this.detach(viewer);
      }
      if (viewer && p.kind === "disconnect") this.remove(viewer);
    }
    this.reply(p.client, p, p.requestId, result);
  }

  handleHttpRequest(req: Request, res: Response) {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Accel-Buffering", "no");
    if (
      req.method !== "GET" ||
      !this.clientToken ||
      req.get("authorization") !== "Bearer " + this.clientToken
    ) {
      res.sendStatus(401);
      return;
    }
    const id = req.params.token;
    const v = [...this.viewers.values()].find((v) => v.offer?.id === id);
    const offer = v?.offer;
    if (
      !v ||
      !offer ||
      !this.valid(v) ||
      v.paused ||
      offer.ticket !== req.get("x-desktop-ticket")
    ) {
      res.sendStatus(404);
      return;
    }
    this.detach(v);
    const stream: Stream = {
      id: offer.id,
      ticket: nanoid(32),
      viewer: v,
      res,
      seq: -1,
      started: false,
    };
    v.stream = stream;
    this.tickets.set(stream.ticket, stream);
    stream.timer = setTimeout(() => this.close(stream), OPEN_MS).unref();
    res.once("close", () => this.close(stream));
    res.once("error", () => this.close(stream));
    v.generation.socket.send(
      serializeControl({
        type: "remote_desktop_stream_start",
        clientId: v.clientId,
        scope: v.scope,
        leaseId: v.leaseId,
        connectionId: v.generation.connectionId,
        streamId: stream.id,
        ticket: stream.ticket,
        failedPeerId: offer.failedPeerId,
        displayGeneration: v.displayGeneration,
      }),
    );
  }

  takeTicket(ticket: string) {
    const stream = this.tickets.get(ticket);
    this.tickets.delete(ticket);
    if (!stream || !this.valid(stream.viewer) || stream.viewer.stream !== stream) return;
    return (ws: WebSocket) => {
      ws.on("error", () => this.close(stream));
      if (stream.viewer.stream !== stream || !this.valid(stream.viewer)) return ws.terminate();
      stream.ws = ws;
      ws.once("close", () => this.close(stream));
      ws.on("message", (data, binary) => {
        if (
          !binary ||
          !Buffer.isBuffer(data) ||
          stream.viewer.stream !== stream ||
          !this.valid(stream.viewer)
        )
          return this.close(stream);
        const packet = decodeDevicePreviewH264ProxyPacket(data);
        if (!packet || packet.streamId !== stream.id || packet.packetSequence <= stream.seq)
          return this.close(stream);
        if (stream.config && packet.packetSequence !== stream.seq + 1) return this.close(stream);
        stream.seq = packet.packetSequence;
        const record = encodeDevicePreviewH264HttpPacket(packet);
        if (packet.configuration) {
          if (stream.config) return this.close(stream);
          stream.config = record;
          return;
        }
        if (packet.keyframe !== !!stream.config || (!stream.started && !packet.keyframe))
          return this.close(stream);
        const { res } = stream;
        if (!stream.started) {
          clearTimeout(stream.timer);
          stream.started = true;
          res.setHeader("Content-Type", "application/octet-stream");
          res.setHeader("X-Remote-Desktop-Format", "h264_annex_b");
        }
        const bytes = stream.config ? Buffer.concat([stream.config, record]) : record;
        stream.config = undefined;
        if (!res.write(bytes) && !ws.isPaused) {
          // A single WS read may contain multiple frames even after pause().
          // Arm just one drain callback and deadline on this dedicated stream.
          ws.pause();
          stream.timer = setTimeout(() => this.close(stream), 10_000).unref();
          res.once("drain", () => {
            clearTimeout(stream.timer);
            if (stream.viewer.stream === stream) ws.resume();
          });
        }
      });
    };
  }
  private close(s: Stream) {
    if (s.viewer.stream !== s) return;
    s.viewer.stream = undefined;
    clearTimeout(s.timer);
    this.tickets.delete(s.ticket);
    s.ws?.terminate();
    if (!s.res.destroyed) {
      if (!s.res.headersSent) s.res.sendStatus(502);
      else s.res.destroy();
    }
  }
  dispose() {
    this.unsubscribe();
    for (const [id, g] of this.proxies) this.disconnected(id, g.socket);
  }
}
