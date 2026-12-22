import { createContext, useContext, useEffect, useMemo, type ReactNode } from "react";
import { toast } from "@/components/toast";
import { relayClientRef } from "@/hooks/use-relay-setup";
import { RemoteDesktopClient } from "@/services/remote-desktop-client";
import type { PreviewScope } from "@/services/preview-scope";

const Desktop = createContext<RemoteDesktopClient | null>(null);

export function RemoteDesktopBinding({
  scope,
  children,
}: {
  scope: PreviewScope | null;
  children: ReactNode;
}) {
  const proxyId = scope?.proxyId,
    bindingId = scope?.bindingId,
    relay = relayClientRef;
  const client = useMemo(
    () =>
      proxyId && bindingId && relay
        ? new RemoteDesktopClient(
            { proxyId, bindingId },
            relay,
            (message) => toast.error(message),
            (message) => toast.info(message),
          )
        : null,
    [proxyId, bindingId, relay],
  );
  useEffect(() => () => client?.disconnect(), [client]);
  return <Desktop.Provider value={client}>{children}</Desktop.Provider>;
}

export function useRemoteDesktopClient() {
  return useContext(Desktop);
}
