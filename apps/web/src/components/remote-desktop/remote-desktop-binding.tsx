import { createContext, useCallback, useContext, useEffect, useMemo, type ReactNode } from "react";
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
  const mediaHost = useCallback(
    (node: HTMLDivElement | null) => client?.setMediaHost(node),
    [client],
  );
  useEffect(() => {
    if (!client) return;
    const hide = () => client.pageHide();
    const freeze = () => client.freeze();
    window.addEventListener("pagehide", hide);
    document.addEventListener("freeze", freeze);
    return () => {
      window.removeEventListener("pagehide", hide);
      document.removeEventListener("freeze", freeze);
      client.dispose();
    };
  }, [client]);
  return (
    <Desktop.Provider value={client}>
      {client ? (
        <div
          ref={mediaHost}
          aria-hidden="true"
          className="pointer-events-none fixed left-0 top-0 size-px overflow-hidden opacity-0"
        />
      ) : null}
      {children}
    </Desktop.Provider>
  );
}

export function useRemoteDesktopClient() {
  return useContext(Desktop);
}
