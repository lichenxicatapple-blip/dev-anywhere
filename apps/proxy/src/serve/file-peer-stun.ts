import { FILE_PEER_STUN_SERVERS, type RemoteIceCandidates } from "@dev-anywhere/shared";
import type { PeerConnection } from "node-datachannel";
import { serviceLogger } from "../common/logger.js";

// Native ICE selects one random STUN from a list. Choose one per generation
// ourselves, so an unreachable server cannot block the next host-only attempt.
const SERVERS = [...FILE_PEER_STUN_SERVERS, "stun:stun.l.google.com:19302"];
// After a healthy mapping failed to connect, try the other egress domain.
const OTHER_EGRESS = [2, 3, 1, 0];

function candidateCounts(candidates: RemoteIceCandidates, selected?: string) {
  const { host, srflx, prflx } = candidates.counts;
  const counts = { host, srflx, prflx };
  // A peer-reflexive candidate may only appear in the selected pair,
  // never in the trickled SDP. Keep only its type, never its address.
  if (selected === "host" || selected === "srflx" || selected === "prflx") counts[selected] ||= 1;
  return counts;
}

export class FilePeerStun {
  private readonly servers = SERVERS.map((url) => ({
    url,
    retryAt: 0,
    failures: 0,
    lastResult: 0,
  }));
  private sequence = 0;
  private cursor = 0;
  private lastDecision = 0;

  select(local: RemoteIceCandidates, remote: RemoteIceCandidates, route: "file" | "delegate") {
    const start = performance.now();
    const generation = ++this.sequence;
    // Prioritise the selected egress even if its first server is cooling
    // down. A linear scan starting at Douyu could pick Cloudflare twice.
    const domestic = this.servers.slice(0, 2);
    const overseas = this.servers.slice(2);
    const [primary, secondary] = this.cursor < 2 ? [domestic, overseas] : [overseas, domestic];
    if (this.cursor % 2) primary.reverse();
    const order = [...primary, ...secondary];
    const server =
      order.find((s) => s.retryAt <= start) ??
      order.reduce((a, b) => (a.retryAt < b.retryAt ? a : b));
    const index = this.servers.indexOf(server);
    let reported = false;
    let finished = false;
    const gathered = () => {
      if (reported || generation < server.lastResult) return;
      reported = true;
      server.lastResult = generation;
      if (local.counts.srflx) {
        server.failures = 0;
        server.retryAt = 0;
      } else {
        server.retryAt = performance.now() + Math.min(300_000, 15_000 * 2 ** server.failures++);
      }
    };
    return {
      url: server.url,
      gathered,
      finish: (
        state: "connected" | "failed" | "timeout",
        connection?: Pick<PeerConnection, "getSelectedCandidatePair">,
      ) => {
        if (finished) return;
        finished = true;
        // An SDP error or a remote cancellation can precede any STUN
        // response. Only completed gathering or a real timeout proves a miss.
        if (state === "timeout" || local.counts.srflx) gathered();
        if (generation > this.lastDecision) {
          this.lastDecision = generation;
          if (state !== "connected" && local.counts.srflx) this.cursor = OTHER_EGRESS[index]!;
        }
        let pair;
        try {
          pair = connection?.getSelectedCandidatePair();
        } catch {
          // A concurrently closing connection can lose its statistics.
        }
        serviceLogger.info(
          {
            stunHost: server.url.split(":")[1],
            local: candidateCounts(local, pair?.local.type),
            remote: candidateCounts(remote, pair?.remote.type),
            elapsedMs: Math.round(performance.now() - start),
            state,
          },
          route === "file" ? "File peer ICE" : "Delegate peer ICE",
        );
      },
    };
  }
}
