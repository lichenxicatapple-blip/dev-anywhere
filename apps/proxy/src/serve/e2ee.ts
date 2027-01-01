import { nanoid } from "nanoid";
import {
  acceptE2ee,
  E2eeCloseSchema,
  E2EE_DEFLATE_NEGOTIATION_TYPES,
  E2eeVerifiedInitSchema,
  isClientToProxyRelayControlType,
  REMOTE_DESKTOP_VERSIONS,
  RelayControlSchema,
  desktopRoute,
  verifyDesktopRoute,
  relayVisible,
  readE2eeFrame,
  serializeControl,
  type E2eeChannel,
  type DesktopRoute,
  type PreviewScope,
} from "@dev-anywhere/shared";
import { receiveClipboard, type ClipboardReceiver } from "./clipboard-upload.js";
import { signText, type DeviceIdentity } from "../common/device-identity.js";

interface Binding {
  scope: PreviewScope;
  clientId: string;
  channel?: E2eeChannel;
  timer?: NodeJS.Timeout;
  incoming: Promise<void>;
  writes: number;
}

type RequestRoute = { binding: Binding; id?: string; expires: number };
const REQUEST_PREFIX = "e2-";
const optionalRequests = new Set([
  "agent_status_request",
  "agent_cli_config_update",
  "dir_create_request",
  "dir_list_request",
  "filesystem_roots_request",
  "proxy_info_request",
  "session_messages_request",
  "session_rename",
]);

// Scoped to one authenticated Relay connection. No operation may survive a
// superseded socket or use the unauthenticated message queue as a fallback.
export class ProxyE2ee {
  private readonly bindings = new Map<string, Binding>();
  private readonly requests = new Map<string, RequestRoute>();
  private readonly recentTurnResults = new Map<string, { raw: string; expires: number }>();
  constructor(
    private readonly identity: DeviceIdentity,
    private readonly write: (wire: string | Uint8Array) => void,
    private readonly deliver: (message: Record<string, unknown>) => void,
    private readonly clipboard?: ClipboardReceiver,
  ) {}

  private current(b: Binding) {
    return this.bindings.get(b.scope.bindingId) === b;
  }

  private close(b: Binding, notify = false) {
    if (!this.current(b)) return;
    this.bindings.delete(b.scope.bindingId);
    clearTimeout(b.timer);
    b.channel?.destroy();
    this.clipboard?.uploads.discardBinding(b.scope.bindingId);
    if (b.channel)
      this.deliver({ type: "remote_desktop_revoke", scope: b.scope, clientId: b.clientId });
    for (const [id, r] of this.requests) if (r.binding === b) this.requests.delete(id);
    if (notify) this.write(serializeControl({ type: "e2ee_close", ...b.scope }));
  }
  destroy() {
    this.recentTurnResults.clear();
    for (const b of this.bindings.values()) this.close(b);
  }

  desktop(scope: PreviewScope, leaseId: string) {
    const b = this.bindings.get(scope.bindingId);
    if (!b?.channel || b.scope.proxyId !== scope.proxyId)
      throw new Error("Missing secure desktop binding");
    return b.channel.desktop(leaseId);
  }

  control(msg: Record<string, unknown>) {
    if (msg.type === "e2ee_close") {
      const close = E2eeCloseSchema.safeParse(msg);
      if (!close.success || close.data.proxyId !== this.identity.proxyId) return;
      const b = this.bindings.get(close.data.bindingId);
      if (b) this.close(b);
      return;
    }
    if (msg.type === "e2ee_init") {
      const parsed = E2eeVerifiedInitSchema.safeParse(msg);
      if (!parsed.success) return;
      const init = parsed.data;
      const { bindingId, proxyId, clientId } = init;
      if (this.bindings.has(bindingId)) return;
      const b: Binding = {
        scope: { bindingId, proxyId },
        clientId,
        incoming: Promise.resolve(),
        writes: 0,
      };
      this.bindings.set(bindingId, b);
      b.timer = setTimeout(() => this.close(b, true), 8000).unref();
      void acceptE2ee(init, this.identity, (text) => signText(this.identity, text))
        .then(({ ack, channel }) => {
          if (!this.current(b)) return channel.destroy();
          clearTimeout(b.timer);
          b.channel = channel;
          this.write(serializeControl(ack));
          const now = Date.now();
          for (const [sid, cached] of this.recentTurnResults) {
            if (cached.expires <= now) this.recentTurnResults.delete(sid);
            else this.send(b, cached.raw);
          }
        })
        .catch(() => this.close(b, true));
      return;
    }
    if (typeof msg.type !== "string" || !relayVisible(msg.type)) return;
    // A cancellation may immediately follow an encrypted auth. Preserve that
    // ordering even though WebCrypto is asynchronous.
    if (msg.type === "remote_desktop_revoke" || msg.type === "remote_desktop_stream_start") {
      const scope = msg.scope as PreviewScope | undefined;
      const b = scope && this.bindings.get(scope.bindingId);
      if (!b || b.scope.proxyId !== scope.proxyId || msg.clientId !== b.clientId) return;
      b.incoming = b.incoming
        .then(() => {
          if (this.current(b)) this.deliver(msg);
        })
        .catch(() => this.close(b, true));
      return;
    }
    this.deliver(msg);
  }

  frame(data: Uint8Array) {
    let bindingId;
    try {
      bindingId = readE2eeFrame(data).bindingId;
    } catch {
      return;
    }
    const b = this.bindings.get(bindingId);
    if (!b?.channel) return;
    // Queue immediately so that the channel's byte and frame budgets apply
    // even when a slow native operation is in flight.
    const opened = b.channel.open(data);
    void opened.catch(() => this.close(b, true));
    b.incoming = b.incoming
      .then(async () => {
        const { payload, route } = await opened;
        if (!this.current(b)) return;
        if (typeof payload !== "string") {
          if (++b.writes > 8) throw new Error("Too many clipboard writes");
          void receiveClipboard(this.clipboard, bindingId, payload)
            .then((reply) => {
              if (this.current(b)) this.send(b, serializeControl(reply));
            })
            .catch(() => this.close(b, true))
            .finally(() => {
              b.writes--;
            });
          return;
        }
        const msg = JSON.parse(payload) as Record<string, unknown>;
        if (msg.type === "user_input" && !route) {
          if (typeof msg.sessionId === "string") this.recentTurnResults.delete(msg.sessionId);
          // RelayRouter applies the original envelope schema.
          this.deliver(msg);
          return;
        }
        const control = RelayControlSchema.parse(msg);
        if (
          "e2eeDeflate" in control &&
          control.e2eeDeflate === true &&
          E2EE_DEFLATE_NEGOTIATION_TYPES.has(control.type)
        ) {
          b.channel?.enableJsonCompression();
        }
        const forwardedControl =
          "e2eeDeflate" in control ? { ...control, e2eeDeflate: undefined } : control;
        if (
          "scope" in control &&
          control.scope &&
          (control.scope.bindingId !== bindingId || control.scope.proxyId !== b.scope.proxyId)
        )
          throw new Error("Wrong binding");
        if (control.type === "remote_desktop_request") {
          verifyDesktopRoute(control, route);
          if (
            !control.remoteDesktopVersions?.includes(REMOTE_DESKTOP_VERSIONS[0]) ||
            control.action.kind === "cancel_auth" ||
            control.action.kind === "relay"
          )
            throw new Error("Invalid desktop command");
          this.deliver({
            type: "remote_desktop_command",
            desktopVersion: REMOTE_DESKTOP_VERSIONS[0],
            scope: b.scope,
            clientId: b.clientId,
            requestId: control.requestId,
            action: control.action,
          });
          return;
        }
        if (
          route ||
          relayVisible(control.type) ||
          !isClientToProxyRelayControlType(control.type) ||
          (control.type === "subagent_close" && control.bindingId !== bindingId)
        )
          throw new Error("Invalid private control direction");
        // A response may originate hours later in a different callback (e.g.
        // terminal IPC). Give only request/response RPCs an internal ID. Never
        // rewrite tool approval identifiers, which are domain identifiers.
        const id = "requestId" in control ? control.requestId : undefined;
        if (
          (typeof id === "string" || optionalRequests.has(control.type)) &&
          control.type !== "permission_request_delivered"
        ) {
          const now = Date.now();
          for (const [token, r] of this.requests) {
            if (r.expires > now) break;
            this.requests.delete(token);
          }
          if (this.requests.size >= 8192) throw new Error("Too many pending requests");
          const token = REQUEST_PREFIX + nanoid();
          this.requests.set(token, { binding: b, id, expires: now + 120_000 });
          this.deliver({ ...forwardedControl, requestId: token });
        } else this.deliver(forwardedControl);
      })
      .catch(() => this.close(b, true));
  }

  private send(b: Binding, payload: string | Uint8Array, route?: DesktopRoute) {
    if (!b.channel) return;
    void b.channel
      .seal(payload, route)
      .then((wire) => {
        if (this.current(b)) this.write(wire);
      })
      .catch(() => this.close(b, true));
  }

  binary(data: Uint8Array) {
    for (const b of this.bindings.values()) this.send(b, data);
  }
  raw(raw: string) {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return false;
    }
    if (!msg || typeof msg.type !== "string") return false;
    const { type, requestId } = msg;
    // Git data is always a single-binding RPC. A malformed reply must never
    // fall through to the encrypted broadcast path.
    if (type.startsWith("source_control_") && typeof requestId !== "string") return false;
    if (
      typeof msg.sessionId === "string" &&
      (type === "user_input" ||
        type === "assistant_message" ||
        type === "assistant_tool_use" ||
        type === "tool_use_request")
    ) {
      this.recentTurnResults.delete(msg.sessionId);
    }
    if (relayVisible(type)) {
      // Project the Relay's own session index even when a caller bypasses
      // toSessionSyncEntry. Never send an arbitrary snapshot as session_sync.
      this.write(type === "session_sync" ? serializeControl(RelayControlSchema.parse(msg)) : raw);
      return true;
    }
    if (type === "remote_desktop_result" || type === "remote_desktop_event") {
      const desktop = RelayControlSchema.parse(msg);
      if (desktop.type !== "remote_desktop_result" && desktop.type !== "remote_desktop_event")
        return false;
      const b = this.bindings.get(desktop.scope.bindingId);
      if (
        !b?.channel ||
        b.scope.proxyId !== desktop.scope.proxyId ||
        (desktop.type === "remote_desktop_result" && desktop.clientId !== b.clientId)
      )
        return false;
      this.send(b, raw, desktopRoute(desktop));
      return true;
    }
    if (typeof requestId === "string" && type !== "permission_decision_result") {
      const route = this.requests.get(requestId);
      if (!route || route.expires <= Date.now()) return false;
      this.requests.delete(requestId);
      this.send(route.binding, JSON.stringify({ ...msg, requestId: route.id }));
      return true;
    }
    const activeBindings = [...this.bindings.values()];
    if (
      type === "turn_result" &&
      typeof msg.sessionId === "string" &&
      !activeBindings.some((b) => Boolean(b.channel))
    ) {
      this.recentTurnResults.set(msg.sessionId, { raw, expires: Date.now() + 15_000 });
      if (this.recentTurnResults.size > 64) {
        this.recentTurnResults.delete(this.recentTurnResults.keys().next().value!);
      }
    }
    for (const b of activeBindings) {
      if (type === "preview_state_event" || type === "preview_removed_event") {
        this.send(
          b,
          JSON.stringify({
            ...msg,
            type: type === "preview_state_event" ? "preview_state_push" : "preview_removed_push",
            scope: b.scope,
          }),
        );
      } else this.send(b, raw);
    }
    return true;
  }
}
