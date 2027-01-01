import { toast } from "@/components/toast";
import { forgetBrowserIdentity } from "@/lib/browser-identity";
import { createClientUuid } from "@/lib/client-operation-id";
import type { BrowserAuth } from "@/lib/device-auth";
import { clearRelayClientToken, toClientWsUrl } from "@/lib/relay-client-token";
import { isRelayProtocolIssue } from "@/lib/relay-protocol-admission";
import { useAppStore } from "@/stores/app-store";
import { ProxyStoreScope } from "@/stores/proxy-store";
import { useRemoteDesktopStore } from "@/stores/remote-desktop-store";
import { registerDispatchers } from "./dispatcher-registry";
import {
  createPhaseMachineTimers,
  disposePhaseMachineTimers,
  handleRelayMessage,
  handleWsStatusChange,
  resetBindingRecovery,
  type Timers,
} from "./phase-machine";
import { PreviewController, setForegroundPreviewController } from "./preview-controller";
import { bindProxyContext, createProxyContext } from "./proxy-context";
import {
  invalidateDisconnectedProxyList,
  useProxyRuntimes,
  type ProxyRuntime,
} from "./proxy-runtime";
import { RelayClient, type InboundMessage } from "./relay-client";
import { RelayPreflight } from "./relay-preflight";
import {
  createRelayReconnectLoop,
  RelayReconnectAttemptTimeoutError,
  type RelayReconnectLoop,
} from "./relay-reconnect-loop";
import { WebSocketManager } from "./websocket";

const MAX_WARM_PROXIES = 3;
const MAX_SAVED_INPUT_PROXIES = 16;

interface Slot extends ProxyRuntime {
  scope: ProxyStoreScope;
  timers: Timers;
  loop: RelayReconnectLoop;
  attempt: AbortController | null;
  admission: { resolve: () => void; reject: (error: Error) => void } | null;
  paused: boolean;
  unsubscribe: () => void;
}

// Never retain a whole chat slice (history, approvals, activity) after eviction.
function unsentInput(slot: Slot) {
  return Object.entries(slot.context.chat.getState().bySessionId).flatMap(
    ([sessionId, { inputDraft, draftAttachments, quotedMessage, messages }]) => {
      const queued = messages.filter((m) => m.role === "user" && m.deliveryStatus === "queued");
      if (!inputDraft.trim() && !draftAttachments.length && !quotedMessage && !queued.length)
        return [];
      return [{ sessionId, inputDraft, draftAttachments, quotedMessage, queued }];
    },
  );
}

// Map order is visit order. Neither background traffic nor a successful
// reconnect constitutes a visit. The initial, unbound socket becomes the first
// selected slot, so there is never an extra list-only connection.
export class ProxyPool {
  private readonly slots = new Map<string, Slot>();
  private readonly savedInput = new Map<string, ReturnType<typeof unsentInput>>();
  private readonly preflight = new RelayPreflight();
  private foreground: Slot | null = null;
  private pending: { slot: Slot; proxyId: string; fresh: boolean } | null = null;

  constructor(private readonly onForeground: (runtime: ProxyRuntime | null) => void) {}

  start(token: string | null) {
    const slot = this.createSlot(useAppStore.getState().clientId, token);
    this.activate(slot);
    slot.loop.start();
  }

  private createSlot(clientId: string, token: string | null = null): Slot {
    const scope = new ProxyStoreScope();
    const context = createProxyContext(scope);
    const timers = createPhaseMachineTimers(context);
    const ws = new WebSocketManager({
      device() {
        const auth = useAppStore.getState().relayAuth;
        return auth?.authMode === "device"
          ? { deviceId: auth.deviceId, networkId: auth.networkId, required: !auth.openDevelopment }
          : undefined;
      },
      onReconnect: () => {
        if (!slot.paused && !timers.disposed && !slot.attempt) slot.loop.start();
        return true;
      },
      onResume: () => this.resume(slot),
    });
    const relay = new RelayClient(ws, clientId);
    bindProxyContext(relay, context);
    const loop = createRelayReconnectLoop(async (signal) => {
      try {
        await this.connect(slot, signal, token);
      } finally {
        token = null;
      }
    });
    const slot: Slot = {
      scope,
      context,
      ws,
      relay,
      timers,
      loop,
      paused: false,
      attempt: null,
      admission: null,
      unsubscribe() {
        unsubStatus();
        unsubRelay();
        unsubDispatchers();
        unsubConnection();
      },
    };
    const unsubConnection = context.connection.subscribe(() => {
      if (this.foreground !== slot || timers.disposed) return;
      const { selectedProxyId } = context.connection.getState();
      if (selectedProxyId && !this.slots.has(selectedProxyId)) this.remember(selectedProxyId, slot);
      this.project(slot);
    });
    const unsubStatus = ws.onStatusChange((connected, status) => {
      if (timers.disposed || slot.paused) return;
      if (status?.sessionEnded) {
        this.endSession(status.sessionEnded === "auth_revoked");
        return;
      }
      if (!connected && !status?.transportOpen) relay.clearBoundProxy();
      handleWsStatusChange(connected, timers, relay, status);
      if (!connected && !status?.transportOpen && slot === this.foreground) this.refreshProxyList();
      if (connected && status?.protocolReady) slot.admission?.resolve();
      else if (!status?.transportOpen) slot.admission?.reject(new Error("连接已断开"));
    });
    const unsubRelay = relay.onMessage((message) => this.onMessage(slot, message));
    const unsubDispatchers = registerDispatchers(relay, context);
    return slot;
  }

  private project(slot: Slot) {
    const {
      connected,
      proxyOnline,
      selectedProxyId,
      selectedProxyName,
      terminalShells,
      terminalShellsLoaded,
      phase,
      phaseBeforeDisconnect,
      relayConnectionIssue,
    } = slot.context.connection.getState();
    useAppStore.setState({
      connected,
      proxyOnline,
      selectedProxyId,
      selectedProxyName,
      terminalShells,
      terminalShellsLoaded,
      phase,
      phaseBeforeDisconnect,
      relayConnectionIssue,
    });
  }

  private remember(proxyId: string, slot: Slot) {
    const added = !this.slots.has(proxyId);
    this.slots.delete(proxyId);
    this.slots.set(proxyId, slot);
    if (added) {
      slot.context.session.getState().bindOwner(proxyId);
      const saved = this.savedInput.get(proxyId);
      if (saved) {
        this.savedInput.delete(proxyId);
        const chat = slot.context.chat.getState();
        for (const { sessionId, inputDraft, draftAttachments, quotedMessage, queued } of saved) {
          chat.setInputDraft(sessionId, inputDraft);
          chat.setQuotedMessage(sessionId, quotedMessage);
          for (const attachment of draftAttachments) chat.addDraftAttachment(sessionId, attachment);
          for (const message of queued) chat.upsertUserMessage(sessionId, message);
        }
      }
      // At capacity, destroy() publishes the final membership in one update.
      if (this.slots.size <= MAX_WARM_PROXIES) useProxyRuntimes.setState(new Map(this.slots), true);
    }
  }

  private evictBackgroundSlot() {
    let oldest: { id: string; slot: Slot; input: ReturnType<typeof unsentInput> } | undefined;
    for (const [id, slot] of this.slots) {
      if (slot === this.foreground) continue;
      const input = unsentInput(slot);
      if (!input.length) return this.destroy(slot);
      oldest ??= { id, slot, input };
    }
    if (!oldest) return;
    const { id, slot, input } = oldest;
    this.savedInput.set(id, input);
    if (input.some(({ queued }) => queued.length)) {
      const name = slot.context.connection.getState().selectedProxyName ?? id;
      toast.info(`${name} 的排队消息已暂存，切回该开发机后可继续发送`);
    }
    if (this.savedInput.size > MAX_SAVED_INPUT_PROXIES) {
      const first = this.savedInput.keys().next().value!;
      this.savedInput.delete(first);
      toast.warning(`暂存已满，已清除 ${first} 的未发送内容`);
    }
    this.destroy(slot);
  }

  private activate(slot: Slot) {
    const previous = this.foreground;
    const { selectedProxyId } = slot.context.connection.getState();
    if (selectedProxyId) this.remember(selectedProxyId, slot);
    if (slot === previous) return;
    this.foreground = slot;
    this.onForeground(slot);
    setForegroundPreviewController(slot.context.previews);
    // Voice Pilot stops synchronously on a selection change. Do this before
    // notifying chat/session subscribers, including for duplicate session IDs.
    slot.scope.activate(() => this.project(slot));
    if (slot.relay.id) useAppStore.getState().setClientId(slot.relay.id);
    if (this.slots.size > MAX_WARM_PROXIES) this.evictBackgroundSlot();
    if (!previous || previous.timers.disposed) return;
    const old = previous.context.connection.getState();
    if (!old.selectedProxyId) this.destroy(previous);
    else if (
      !old.proxyOnline &&
      useAppStore
        .getState()
        .proxies.some((proxy) => proxy.proxyId === old.selectedProxyId && !proxy.online)
    )
      this.pause(previous);
  }

  activateWarm(proxyId: string, name: string | undefined): boolean {
    const slot = this.slots.get(proxyId);
    if (!slot || slot.paused || slot.timers.disposed) return false;
    const app = slot.context.connection.getState();
    const scope = slot.relay.getPreviewScope();
    if (
      !app.connected ||
      !app.proxyOnline ||
      !scope ||
      scope.proxyId !== proxyId ||
      slot.relay.getBoundProxyId() !== proxyId ||
      !slot.context.previews.isActive(slot.relay, scope)
    )
      return false;
    app.setProxy(proxyId, name ?? app.selectedProxyName);
    app.transitionToPhase("session_browsing");
    this.activate(slot);
    return true;
  }

  // Keep the old foreground intact until registration and proxy_select have
  // both succeeded. Manual admission owns the target's binding until finish().
  async prepare(proxyId: string, name: string): Promise<RelayClient> {
    const current = this.foreground;
    if (!current) throw new Error("请先连接开发机");
    let slot = this.slots.get(proxyId);
    const fresh = !slot;
    if (!slot) {
      slot = current.context.connection.getState().selectedProxyId
        ? this.createSlot(createClientUuid())
        : current;
      slot.context.session.setState({ loadingProxyName: name });
    }
    this.pending = { slot, proxyId, fresh };
    resetBindingRecovery(slot.timers);
    slot.timers.selecting = true;
    slot.paused = false;
    if (!slot.context.connection.getState().connected) {
      const connecting = await this.connect(slot);
      if (!connecting || slot.timers.disposed || slot.paused) throw new Error("连接已取消");
      if (!slot.context.connection.getState().connected) {
        await new Promise<void>((resolve, reject) => {
          slot.admission = { resolve, reject };
        }).finally(() => {
          slot.admission = null;
        });
      }
    }
    return slot.relay;
  }

  finish(success: boolean) {
    const pending = this.pending;
    if (!pending) return;
    this.pending = null;
    const { slot, fresh } = pending;
    slot.timers.selecting = false;
    if (slot.timers.disposed) return;
    if (success) this.activate(slot);
    else if (slot !== this.foreground) {
      if (fresh) this.destroy(slot);
      else this.pause(slot);
    } else if (slot.context.connection.getState().relayConnectionIssue === "unreachable") {
      slot.loop.start();
    }
  }

  private proxyListSource(): Slot | undefined {
    return this.foreground?.context.connection.getState().connected
      ? this.foreground
      : [...this.slots.values()].find((slot) => slot.context.connection.getState().connected);
  }

  isProxyListSource(relay: RelayClient): boolean {
    return this.proxyListSource()?.relay === relay;
  }

  private refreshProxyList() {
    this.proxyListSource()?.relay.listProxies();
  }

  private onMessage(slot: Slot, message: InboundMessage) {
    if (slot.paused || slot.timers.disposed) return;
    if (
      message.type === "relay_client_kicked" &&
      (message.reason === "logged_out" || message.reason === "auth_revoked")
    ) {
      this.endSession(message.reason === "auth_revoked");
      return;
    }
    if (
      message.type === "proxy_offline" ||
      (message.type === "client_register_response" && message.status === "proxy_offline")
    ) {
      const app = useAppStore.getState();
      if (app.proxies.some((p) => p.proxyId === message.proxyId && p.online)) {
        app.setProxies(
          app.proxies.map((p) => (p.proxyId === message.proxyId ? { ...p, online: false } : p)),
        );
      }
      const offline = this.slots.get(message.proxyId);
      if (offline && offline !== this.foreground) {
        this.pause(offline);
        this.refreshProxyList();
        return;
      }
    }
    if (message.type === "proxy_remove_response") {
      // Give request-scoped handlers this ACK before removal closes their own
      // transport and rejects any other outstanding requests.
      queueMicrotask(() => void handleRelayMessage(message, slot.timers, slot.relay));
      return;
    }
    void handleRelayMessage(message as Record<string, unknown>, slot.timers, slot.relay);
    if (message.type === "proxy_list_response" && this.isProxyListSource(slot.relay)) {
      for (const proxy of message.proxies) {
        const background = this.slots.get(proxy.proxyId);
        if (!background || background === this.foreground || background.timers.selecting) continue;
        if (!proxy.online) this.pause(background);
        else if (background.paused) {
          background.paused = false;
          background.loop.start();
        }
      }
    }
  }

  private pause(slot: Slot) {
    if (slot.paused || slot.timers.disposed) return;
    slot.paused = true;
    this.cancel(slot);
    resetBindingRecovery(slot.timers);
    const app = slot.context.connection.getState();
    app.setConnected(false);
    app.setProxyOnline(false);
    if (app.phase !== "reconnecting") app.setPhase("reconnecting");
    slot.context.previews.dispose();
    slot.relay.clearBoundProxy();
    slot.ws.close();
    invalidateDisconnectedProxyList();
  }

  remove(proxyId: string, removesColdSelection = false) {
    this.savedInput.delete(proxyId);
    const slot =
      this.slots.get(proxyId) ??
      (this.pending?.proxyId === proxyId ? this.pending.slot : null) ??
      (removesColdSelection ? this.foreground : null);
    if (!slot) return;
    const current = slot === this.foreground;
    if (current && this.pending && slot !== this.pending.slot) this.finish(false);
    this.destroy(slot);
    if (current) this.startNewSelection();
  }

  private startNewSelection() {
    const slot = this.createSlot(createClientUuid());
    this.activate(slot);
    slot.loop.start();
  }

  private cancel(slot: Slot) {
    slot.loop.stop();
    slot.attempt?.abort();
    slot.attempt = null;
    slot.admission?.reject(new Error("连接已取消"));
  }

  private destroy(slot: Slot) {
    if (slot.timers.disposed) return;
    if (slot === this.foreground) this.foreground = null;
    if (slot === this.pending?.slot) {
      this.pending = null;
      useAppStore.getState().setProxySwitchTarget(null);
    }
    this.cancel(slot);
    slot.unsubscribe();
    disposePhaseMachineTimers(slot.timers);
    slot.relay.clearBoundProxy();
    slot.ws.close();
    slot.scope.dispose();
    const { selectedProxyId } = slot.context.connection.getState();
    slot.context.connection.setState(slot.context.connection.getInitialState());
    if (selectedProxyId && this.slots.get(selectedProxyId) === slot) {
      this.slots.delete(selectedProxyId);
      useProxyRuntimes.setState(new Map(this.slots), true);
      useRemoteDesktopStore.getState().disconnect(selectedProxyId);
    }
  }

  clear() {
    this.savedInput.clear();
    const all = new Set([...this.slots.values(), this.foreground, this.pending?.slot]);
    for (const slot of all) if (slot) this.destroy(slot);
    this.onForeground(null);
    new ProxyStoreScope().activate();
    setForegroundPreviewController(new PreviewController());
    useAppStore.setState({
      connected: false,
      proxyOnline: false,
      selectedProxyId: null,
      selectedProxyName: null,
      terminalShells: null,
      terminalShellsLoaded: false,
      proxySwitchTarget: null,
      phaseBeforeDisconnect: null,
      phase: "proxy_selecting",
      relayConnectionIssue: null,
      proxies: [],
      proxyListLoaded: false,
    });
  }

  // Stop all transport activity before the logout POST. Until it succeeds we
  // still own these stores and the device identity. Only resume live slots.
  suspendForLogout() {
    this.finish(false);
    useAppStore.getState().setProxySwitchTarget(null);
    const foreground = this.foreground;
    const slots = new Set(this.slots.values());
    if (foreground) slots.add(foreground);
    const live = [...slots].filter((slot) => !slot.paused);
    for (const slot of live) this.pause(slot);
    this.onForeground(null);
    return () => {
      if (!foreground || foreground.timers.disposed || foreground !== this.foreground) return;
      this.onForeground(foreground);
      for (const slot of live) {
        if (slot.timers.disposed) continue;
        slot.paused = false;
        slot.loop.start();
      }
    };
  }

  endSession(revoked: boolean) {
    const auth = useAppStore.getState().relayAuth;
    clearRelayClientToken();
    this.requireLogin({ authMode: "login", issue: "missing_client_token", revoked });
    return forgetBrowserIdentity(
      auth?.authMode === "device" ? { deviceId: auth.deviceId } : undefined,
    ).catch(() => {
      // Next preflight also discards an inaccessible or revoked key.
    });
  }

  private requireLogin(auth: BrowserAuth) {
    this.clear();
    useAppStore.setState({ relayAuth: auth });
  }

  async reconnect(signal?: AbortSignal, token: string | null = null) {
    if (signal?.aborted) return;
    const slot = this.foreground ?? this.createSlot(createClientUuid());
    if (!this.foreground) this.activate(slot);
    await this.connect(slot, signal, token);
  }

  private async resume(slot: Slot): Promise<boolean> {
    if (slot.paused || slot.timers.disposed || slot.attempt) return false;
    return this.connect(slot, undefined, null, true);
  }

  private async connect(
    slot: Slot,
    signal?: AbortSignal,
    token: string | null = null,
    probeOnly = false,
  ): Promise<boolean> {
    if (slot.paused || slot.timers.disposed) return false;
    if (!signal) slot.loop.stop();
    slot.attempt?.abort();
    const attempt = new AbortController();
    slot.attempt = attempt;
    const cancel = () => attempt.abort(signal?.reason);
    if (signal?.aborted) cancel();
    else signal?.addEventListener("abort", cancel, { once: true });
    const timeout = signal
      ? null
      : setTimeout(() => attempt.abort(new RelayReconnectAttemptTimeoutError()), 5_000);
    const app = slot.context.connection.getState();
    try {
      const result = await this.preflight.check(attempt.signal, token);
      if (slot.attempt !== attempt || attempt.signal.aborted) return false;
      if (isRelayProtocolIssue(result)) {
        slot.ws.failPermanently(result);
        app.setRelayConnectionIssue(result);
        app.setConnected(false);
        app.setProxyOnline(false);
        slot.context.previews.dispose();
        if (slot === this.foreground) {
          useAppStore.setState({ relayAuth: null });
          invalidateDisconnectedProxyList();
        }
        slot.loop.stop();
        return false;
      }
      if (result.authMode === "login" || (result.authMode === "unsupported" && result.required)) {
        this.requireLogin(result);
        return false;
      }
      useAppStore.setState({ relayAuth: result });
      // An online event can retire the socket while a visibility probe is in
      // flight. Reuse the same cookie check and reopen that transport here.
      if (probeOnly && slot.ws.isConnected()) {
        app.setRelayConnectionIssue(null);
        return true;
      }
      // Keep any active relayConnectionIssue until the WebSocket finishes
      // client_register (phase-machine clears it on protocolReady). Clearing
      // it on HTTP preflight alone unblocks dialogs while the socket is dead.
      app.setConnected(false);
      app.setProxyOnline(false);
      if (slot === this.foreground) invalidateDisconnectedProxyList();
      slot.context.previews.dispose();
      if (app.selectedProxyId) {
        if (app.phase !== "reconnecting") app.setPhase("reconnecting");
      } else app.setPhase("connecting");
      slot.ws.connect(toClientWsUrl(useAppStore.getState().relayUrl || window.location.origin));
      return true;
    } catch (error) {
      if (
        slot.attempt !== attempt ||
        (attempt.signal.aborted &&
          !(attempt.signal.reason instanceof RelayReconnectAttemptTimeoutError))
      )
        return false;
      const failure = attempt.signal.reason ?? error;
      app.setRelayConnectionIssue("unreachable");
      if (!signal && !slot.timers.selecting) slot.loop.start();
      if (probeOnly) return false;
      throw failure;
    } finally {
      if (timeout) clearTimeout(timeout);
      signal?.removeEventListener("abort", cancel);
      if (slot.attempt === attempt) slot.attempt = null;
    }
  }
}
