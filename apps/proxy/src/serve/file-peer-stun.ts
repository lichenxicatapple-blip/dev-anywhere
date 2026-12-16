import { FILE_PEER_STUN } from "@dev-anywhere/shared";

// libdatachannel chooses one random server when given a list. Learn from
// trickled srflx candidates, without delaying host ICE for an external probe.
export class FilePeerStun {
  private readonly servers = [
    FILE_PEER_STUN,
    "stun:stun.miwifi.com:3478",
    "stun:stun.l.google.com:19302",
  ].map((url) => ({
    url,
    retryAt: 0,
    failures: 0,
    lastResult: 0,
  }));
  private sequence = 0;

  select() {
    const now = performance.now();
    const server =
      this.servers.find((item) => item.retryAt <= now) ??
      this.servers.reduce((a, b) => (a.retryAt < b.retryAt ? a : b));
    const generation = ++this.sequence;
    let done = false;
    return {
      url: server.url,
      report: (healthy: boolean) => {
        if (done || generation < server.lastResult) return;
        server.lastResult = generation;
        done = true;
        if (healthy) {
          server.failures = 0;
          server.retryAt = 0;
        } else {
          server.retryAt = performance.now() + Math.min(300_000, 15_000 * 2 ** server.failures++);
        }
      },
    };
  }
}
