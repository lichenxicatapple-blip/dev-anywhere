import { createChatMessageHandler } from "./chat-dispatcher";
import { dispatchPreviewMessage } from "./preview-dispatcher";
import type { ProxyContext } from "./proxy-context";
import type { RelayClient } from "./relay-client";
import { dispatchResourceMessage } from "./resource-dispatcher";
import { createSessionMessageHandler } from "./session-dispatcher";

export function registerDispatchers(relay: RelayClient, context: ProxyContext): () => void {
  const chat = createChatMessageHandler(relay, context);
  const session = createSessionMessageHandler(context);
  return relay.onMessage((message) => {
    const { selectedProxyId } = context.connection.getState();
    if (!selectedProxyId || relay.getBoundProxyId() !== selectedProxyId) return;
    // An idle snapshot can release queued user input. Only let a committed
    // snapshot do so, and keep the resulting optimistic "working" state.
    if (session(message)) chat(message);
    dispatchResourceMessage(message, context);
    dispatchPreviewMessage(relay, message, context);
  });
}
