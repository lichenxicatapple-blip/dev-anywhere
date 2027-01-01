import { E2eeAckSchema, E2eeSelectionSchema, type E2eeSelection } from "./schemas/e2ee.js";
import { RelayControlSchema } from "./schemas/relay-control.js";
import { desktopRoute, verifyDesktopRoute } from "./e2ee-desktop.js";
import { readE2eeFrame, relayVisible, startE2ee, type E2eeChannel } from "./e2ee.js";
import { E2EE_DEFLATE_NEGOTIATION_TYPES, supportsE2eeDeflateRaw } from "./e2ee-compression.js";
import type { PreviewScope } from "./schemas/preview-scope.js";
import { ControlErrorCode } from "./constants/control-errors.js";

export interface BrowserDevice {
  deviceId: string;
  networkId?: string;
  required?: boolean;
}
interface Gate {
  timer: ReturnType<typeof setTimeout>;
  inbound: (string | Uint8Array)[];
  outbound: string[];
  bytes: number;
  acceptInput: boolean;
}
interface SelectionAttempt extends Gate {
  proxyId: string;
  requestId: unknown;
}
interface Handshake extends Gate {
  selection: E2eeSelection;
  peer: string;
  response: string;
  client?: Awaited<ReturnType<typeof startE2ee>>;
  verifying?: boolean;
}

function parse(raw: string) {
  try {
    const msg = JSON.parse(raw);
    if (msg && typeof msg.type === "string") return msg as { type: string; [key: string]: unknown };
  } catch {
    /* The normal registration parser reports malformed controls. */
  }
}

// One instance per physical browser socket. Deliver the selection/restoration
// to RelayClient only after authenticating the ACK. This also gates direct PTY
// callers, including WebSocketManager's disconnected input queue.
export class BrowserE2ee {
  private snapshot?: E2eeSelection;
  private selecting?: SelectionAttempt;
  private selectedProxyId?: string;
  private peer?: string;
  private pending?: Handshake;
  private channel?: E2eeChannel;
  private readonly protectedProxies = new Set<string>();
  // Only these two operations terminate at Relay. An ordinary Proxy success
  // must arrive inside a verified envelope, even if a clear reply looks valid.
  private readonly relayRequests = new Map<string, "relay" | "cancel_auth">();
  private required: boolean;
  private closed = false;
  private legacy: boolean;
  constructor(
    private readonly io: {
      device?: BrowserDevice;
      previousPeer?: string;
      onBound?: (peer?: string) => void;
      signer: (selection: E2eeSelection) => Promise<(text: string) => Promise<string>>;
      write: (data: string | Uint8Array<ArrayBuffer>) => void;
      deliver: (data: string | Uint8Array) => void;
      fail: () => void;
    },
  ) {
    this.required = !!io.device?.required;
    this.legacy = !io.device;
    this.peer = io.previousPeer;
  }
  get secure() {
    return !!this.channel && !this.selecting;
  }
  get unpairedDevelopment() {
    return this.legacy && !this.selecting;
  }
  sendBinary(scope: PreviewScope, payload: Uint8Array) {
    const channel = this.channel;
    if (
      this.selecting ||
      !channel ||
      scope.bindingId !== channel.bindingId ||
      scope.proxyId !== this.snapshot?.proxyId
    )
      return false;
    this.seal(channel, payload);
    return true;
  }
  desktop(scope: PreviewScope, leaseId: string) {
    if (
      this.selecting ||
      !this.channel ||
      this.snapshot?.proxyId !== scope.proxyId ||
      this.channel.bindingId !== scope.bindingId
    )
      throw new Error("Missing secure desktop binding");
    return this.channel.desktop(leaseId);
  }
  private clear() {
    clearTimeout(this.pending?.timer);
    this.channel?.destroy();
    this.channel = undefined;
    this.relayRequests.clear();
    this.pending = undefined;
    this.snapshot = undefined;
    this.legacy = false;
  }
  destroy() {
    this.closed = true;
    clearTimeout(this.selecting?.timer);
    this.selecting = undefined;
    this.clear();
  }
  private fail() {
    if (this.closed) return;
    this.destroy();
    this.io.fail();
  }

  // Gate direct senders from the moment selection leaves this socket. Never
  // move unscoped PTY input from a previous machine onto the newly chosen one.
  private select(proxyId: string, requestId: unknown) {
    clearTimeout(this.selecting?.timer);
    const attempt: SelectionAttempt = {
      proxyId,
      requestId,
      bytes: 0,
      inbound: [],
      outbound: [],
      acceptInput: !this.selectedProxyId || this.selectedProxyId === proxyId,
      timer: setTimeout(() => {
        if (this.selecting === attempt) this.fail();
      }, 10_000),
    };
    this.selecting = attempt;
  }
  private start(raw: string, msg: unknown, attempt?: SelectionAttempt) {
    const selection = E2eeSelectionSchema.parse(msg);
    const device = this.io.device;
    if (
      device &&
      (selection.clientDeviceId !== device.deviceId ||
        (device.networkId && selection.networkId !== device.networkId))
    )
      return this.fail();
    const previous = this.pending;
    // The Proxy can be replaced before its first ACK. Preserve the original
    // registration/selection response, but authenticate the new generation.
    if (
      previous &&
      parse(raw)?.type === "proxy_online" &&
      previous.selection.proxyId === selection.proxyId
    )
      raw = JSON.stringify({ ...parse(previous.response), ...selection });
    this.clear();
    this.protectedProxies.add(selection.proxyId);
    this.snapshot = selection;
    this.selectedProxyId = selection.proxyId;
    const { networkId, proxyId, clientDeviceId, peerDevice } = selection;
    const peer = JSON.stringify([
      networkId,
      proxyId,
      clientDeviceId,
      peerDevice.deviceId,
      peerDevice.authEpoch,
      peerDevice.ed25519PublicKey,
      peerDevice.x25519PublicKey,
    ]);
    const samePeer = !this.peer || this.peer === peer;
    const p: Handshake = {
      response: raw,
      selection,
      peer,
      bytes: attempt?.bytes ?? 0,
      inbound: [],
      outbound: samePeer ? (attempt?.outbound ?? []) : [],
      acceptInput: samePeer && (attempt?.acceptInput ?? true),
      timer: setTimeout(() => {
        if (this.pending === p) this.fail();
      }, 8000),
    };
    this.pending = p;
    void this.io
      .signer(selection)
      .then((sign) => startE2ee(selection, sign))
      .then((client) => {
        if (this.pending !== p) return;
        p.client = client;
        this.io.write(JSON.stringify(client.init));
      })
      .catch(() => {
        if (this.pending === p) this.fail();
      });
  }
  private ack(msg: unknown) {
    const p = this.pending;
    const ack = E2eeAckSchema.parse(msg);
    if (!p || ack.bindingId !== p.selection.bindingId) return;
    if (!p.client || p.verifying) return this.fail();
    p.verifying = true;
    void p.client
      .finish(ack)
      .then((channel) => {
        if (this.pending !== p) return channel.destroy();
        clearTimeout(p.timer);
        this.pending = undefined;
        this.channel = channel;
        try {
          this.peer = p.peer;
          this.io.onBound?.(p.peer);
          this.io.deliver(p.response);
          for (const data of p.outbound) this.send(data);
          for (const data of p.inbound) this.receive(data);
        } catch {
          if (this.channel === channel) this.fail();
        }
      })
      .catch(() => {
        if (this.pending === p) this.fail();
      });
  }
  private room(p: Gate, data: string | Uint8Array) {
    p.bytes += typeof data === "string" ? data.length * 2 : data.length;
    if (p.bytes <= 16 * 1024 * 1024 && p.inbound.length + p.outbound.length < 1024) return true;
    this.fail();
    return false;
  }
  send(raw: string): boolean {
    if (this.closed) return false;
    const msg = parse(raw);
    if (
      !this.legacy &&
      msg?.type === "remote_file_upload_url_request" &&
      msg.kind === "clipboard_image"
    )
      return false;
    if (msg?.type === "remote_desktop_request" && !this.channel && !this.pending) return false;
    if (
      msg?.type === "proxy_select" &&
      typeof msg.proxyId === "string" &&
      (this.io.device || this.required || this.snapshot)
    )
      this.select(msg.proxyId, msg.requestId);
    if (this.unpairedDevelopment || (msg && relayVisible(msg.type))) {
      this.io.write(raw);
      return true;
    }
    const p = this.selecting ?? this.pending;
    if (p) {
      if (!p.acceptInput || msg?.scope || msg?.bindingId || !this.room(p, raw)) return false;
      p.outbound.push(raw);
      return true;
    }
    const channel = this.channel;
    if (!channel || !msg) return false;
    if (msg.scope) {
      const scope = msg.scope as Partial<PreviewScope>;
      if (scope.proxyId !== this.snapshot?.proxyId || scope.bindingId !== channel.bindingId)
        return false;
    }
    if (msg.type === "subagent_close" && msg.bindingId !== channel.bindingId) return false;
    const wire =
      msg.e2eeDeflate === undefined &&
      E2EE_DEFLATE_NEGOTIATION_TYPES.has(msg.type) &&
      supportsE2eeDeflateRaw()
        ? JSON.stringify({ ...msg, e2eeDeflate: true })
        : raw;
    let route;
    if (msg.type === "remote_desktop_request") {
      const request = RelayControlSchema.safeParse(msg);
      if (
        !request.success ||
        request.data.type !== "remote_desktop_request" ||
        request.data.scope.bindingId !== channel.bindingId ||
        request.data.scope.proxyId !== this.snapshot?.proxyId
      )
        return false;
      route = desktopRoute(request.data);
      const { requestId, action } = request.data;
      if (action.kind === "relay" || action.kind === "cancel_auth") {
        if (this.relayRequests.size >= 256) return false;
        this.relayRequests.set(requestId, action.kind);
      }
    }
    this.seal(channel, wire, route);
    return true;
  }
  private seal(channel: E2eeChannel, ...args: Parameters<E2eeChannel["seal"]>) {
    void channel
      .seal(...args)
      .then((data) => {
        if (this.channel === channel) this.io.write(data);
      })
      .catch(() => {
        if (this.channel === channel) this.fail();
      });
  }

  receive(data: string | Uint8Array) {
    if (this.closed) return;
    try {
      if (typeof data === "string") {
        const msg = parse(data);
        if (msg?.type === "e2ee_ack") return this.ack(msg);
        let attempt: SelectionAttempt | undefined;
        if (msg?.type === "proxy_select_response" && this.selecting) {
          if (msg.requestId !== this.selecting.requestId) return;
          attempt = this.selecting;
          clearTimeout(attempt.timer);
          this.selecting = undefined;
          if (msg.success === true && msg.proxyId !== attempt.proxyId) return this.fail();
        }
        if (msg?.type === "client_register_response") {
          this.clear();
          this.required ||= msg.e2eeRequired === true;
          this.legacy = !this.required && !this.io.device;
          if (msg.status !== "restored") return this.io.deliver(data);
        }
        if (
          msg &&
          ((msg.type === "client_register_response" && msg.status === "restored") ||
            (msg.type === "proxy_select_response" && msg.success === true) ||
            (msg.type === "proxy_online" && msg.bindingId))
        ) {
          if (msg.e2eeRequired === true) return this.start(data, msg, attempt);
          if (
            this.required ||
            this.protectedProxies.has(String(msg.proxyId)) ||
            (this.io.device && msg.e2eeRequired !== false)
          )
            return this.fail();
          this.clear();
          this.selectedProxyId = String(msg.proxyId);
          this.legacy = true;
          this.peer = undefined;
          this.io.onBound?.();
          return this.io.deliver(data);
        }
        if (
          (msg?.type === "proxy_offline" || msg?.type === "proxy_removed") &&
          msg.proxyId === this.snapshot?.proxyId
        ) {
          const interrupted = this.pending && parse(this.pending.response);
          this.clear();
          // Keep Relay admission usable if the Proxy went away during an
          // otherwise successful restore. Never deliver an unverified success.
          if (interrupted?.type === "client_register_response")
            this.io.deliver(JSON.stringify({ ...interrupted, status: "proxy_offline" }));
          else if (interrupted?.type === "proxy_select_response")
            this.io.deliver(
              JSON.stringify({
                type: "proxy_select_response",
                requestId: interrupted.requestId,
                success: false,
                errorCode: ControlErrorCode.PROXY_OFFLINE,
              }),
            );
        }
      }
      const p = this.pending;
      if (p) {
        if (this.room(p, data)) p.inbound.push(data);
        return;
      }
      if (this.legacy) return this.io.deliver(data);
      if (typeof data === "string") {
        const msg = parse(data);
        if (msg && (relayVisible(msg.type) || this.relayDesktopNotice(msg)))
          return this.io.deliver(data);
        return this.fail();
      }
      const channel = this.channel;
      if (!channel || readE2eeFrame(data).bindingId !== channel.bindingId) return;
      void channel
        .open(data)
        .then(({ payload, route }) => {
          if (this.channel !== channel) return;
          if (typeof payload !== "string") return this.io.deliver(payload);
          const msg = parse(payload);
          if (!msg || relayVisible(msg.type)) return this.fail();
          if (route || msg.type.startsWith("remote_desktop_")) {
            const d = RelayControlSchema.parse(msg);
            if (
              (d.type !== "remote_desktop_result" && d.type !== "remote_desktop_event") ||
              d.scope.bindingId !== channel.bindingId ||
              d.scope.proxyId !== this.snapshot?.proxyId
            )
              return this.fail();
            verifyDesktopRoute(d, route);
            if (d.type === "remote_desktop_result") {
              const { scope, requestId, result } = d;
              return this.io.deliver(
                JSON.stringify({ type: "remote_desktop_response", scope, requestId, result }),
              );
            }
          }
          this.io.deliver(payload);
        })
        .catch(() => {
          if (this.channel === channel) this.fail();
        });
    } catch {
      this.fail();
    }
  }

  private relayDesktopNotice(msg: { type: string }) {
    if (!this.channel || !msg.type.startsWith("remote_desktop_")) return false;
    const d = RelayControlSchema.parse(msg);
    if (d.type !== "remote_desktop_response" && d.type !== "remote_desktop_event") return false;
    if (d.scope.bindingId !== this.channel.bindingId || d.scope.proxyId !== this.snapshot?.proxyId)
      return false;
    if (d.type === "remote_desktop_event")
      return d.event.kind === "closed" && d.event.code === "disconnected";
    const kind = this.relayRequests.get(d.requestId);
    this.relayRequests.delete(d.requestId);
    return (
      d.result.kind === "error" ||
      (kind === "relay" && d.result.kind === "relay") ||
      (kind === "cancel_auth" && d.result.kind === "ok")
    );
  }
}
