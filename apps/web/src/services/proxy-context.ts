import { createProxyConnection, useAppStore } from "@/stores/app-store";
import { useChatStore } from "@/stores/chat-store";
import { useCommandStore } from "@/stores/command-store";
import { useFileStore } from "@/stores/file-store";
import { usePreviewStore } from "@/stores/preview-store";
import type { ProxyStoreScope } from "@/stores/proxy-store";
import { useSessionControlsStore } from "@/stores/session-controls-store";
import { useSessionStore } from "@/stores/session-store";
import { useSourceControlStore } from "@/stores/source-control-store";
import { PreviewController, previewController } from "./preview-controller";
import type { RelayClient } from "./relay-client";

export function createProxyContext(scope?: ProxyStoreScope) {
  return {
    connection: scope ? createProxyConnection() : useAppStore,
    session: useSessionStore.forScope(scope),
    chat: useChatStore.forScope(scope),
    sourceControl: useSourceControlStore.forScope(scope),
    controls: useSessionControlsStore.forScope(scope),
    commands: useCommandStore.forScope(scope),
    file: useFileStore.forScope(scope),
    web: usePreviewStore.forScope(scope),
    previews: scope ? new PreviewController({ storeScope: scope }) : previewController,
    isForeground: () => !scope || scope.isForeground(),
  };
}

export type ProxyContext = ReturnType<typeof createProxyContext>;

// Requests may complete after navigation. Keep the association with the client
// that issued them, including while a retired client's promises are unwinding.
type ScopedClient = Pick<RelayClient, "getPreviewScope">;
const contexts = new WeakMap<ScopedClient, ProxyContext>();

export function bindProxyContext(relay: RelayClient, context: ProxyContext) {
  contexts.set(relay, context);
}

export function proxyContext(relay: ScopedClient): ProxyContext {
  return contexts.get(relay) ?? createProxyContext();
}

type RequestKind = "messages" | "resources";
const latest = new WeakMap<RelayClient, Partial<Record<RequestKind, symbol>>>();

// A route cleanup cancels same-machine updates. When the owner was demoted,
// allow its last in-flight snapshot to populate the original bucket, unless
// the binding changed, the session ended, or a newer request superseded it.
export function beginSessionRequest(relay: RelayClient, sessionId: string, kind: RequestKind) {
  const ctx = proxyContext(relay);
  const scope = relay.getPreviewScope?.();
  const token = Symbol(sessionId);
  const requests = latest.get(relay) ?? {};
  requests[kind] = token;
  latest.set(relay, requests);
  const current = (cancelled: boolean) => {
    if (requests[kind] !== token || (cancelled && ctx.isForeground())) return false;
    if (scope && !ctx.previews.isActive(relay, scope)) return false;
    const { sessionListLoaded, sessions } = ctx.session.getState();
    return (
      !sessionListLoaded ||
      sessions.some((s) => s.sessionId === sessionId && s.state !== "terminated")
    );
  };
  return { ctx, current };
}
