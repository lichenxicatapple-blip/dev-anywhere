import { checkRelayClientPreflight } from "@/lib/relay-client-auth";
import { useAppStore } from "@/stores/app-store";

interface Flight {
  controller: AbortController;
  consumers: Set<AbortSignal>;
  promise: ReturnType<typeof checkRelayClientPreflight>;
}

// All sockets share one HttpOnly session. In particular, simultaneous wakeups
// must not race each other to issue a new cookie or enroll a browser identity.
// Each slot retains its own timeout and can leave without cancelling its peers.
export class RelayPreflight {
  private flight: Flight | null = null;

  async check(signal: AbortSignal, token: string | null = null) {
    signal.throwIfAborted();
    let flight = token ? null : this.flight;
    if (!flight) {
      const controller = new AbortController();
      const relayUrl = useAppStore.getState().relayUrl || window.location.origin;
      flight = {
        controller,
        consumers: new Set(),
        promise: checkRelayClientPreflight(relayUrl, token, controller.signal),
      };
      this.flight = flight;
    }
    flight.consumers.add(signal);
    const release = () => {
      flight.consumers.delete(signal);
      if (flight.consumers.size) return;
      if (flight === this.flight) this.flight = null;
      if (signal.aborted) flight.controller.abort(signal.reason);
    };
    let onAbort: () => void;
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => {
        release();
        reject(signal.reason);
      };
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      return await Promise.race([flight.promise, aborted]);
    } finally {
      signal.removeEventListener("abort", onAbort!);
      if (!signal.aborted) release();
    }
  }
}
