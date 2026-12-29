import { reconnectRelayClient } from "@/hooks/use-relay-setup";
import { DeviceApiError, deviceJson } from "@/lib/device-api";
import { useAppStore } from "@/stores/app-store";

// A long-lived WebSocket can outlive the cookie. Retry reads once after the
// usual preflight, but never replay an approval, denial or revocation.
export async function readDeviceResource<T>(path: string, signal: AbortSignal): Promise<T> {
  const { relayUrl, relayAuth } = useAppStore.getState();
  try {
    return await deviceJson<T>(relayUrl, path, { signal });
  } catch (error) {
    if (signal.aborted || !(error instanceof DeviceApiError) || error.status !== 401) throw error;
    await reconnectRelayClient();
    const current = useAppStore.getState().relayAuth;
    if (
      signal.aborted ||
      current?.authMode !== "device" ||
      relayAuth?.authMode !== "device" ||
      current.deviceId !== relayAuth.deviceId
    )
      throw error;
    return deviceJson<T>(relayUrl, path, { signal });
  }
}
