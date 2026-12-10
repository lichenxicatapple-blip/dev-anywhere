import { createSocket } from "node:dgram";
import { networkInterfaces } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";

function bind(address) {
  return new Promise((resolve, reject) => {
    const socket = createSocket("udp4");
    const onError = () => reject(new Error("Could not bind a local benchmark UDP socket"));
    socket.once("error", onError);
    socket.bind(0, address, () => {
      socket.off("error", onError);
      resolve(socket);
    });
  });
}

function percentiles(values) {
  values.sort((a, b) => a - b);
  const at = (q) => (values.length ? +values[Math.ceil(values.length * q) - 1].toFixed(3) : null);
  return { n: values.length, p50: at(0.5), p95: at(0.95), max: at(1) };
}

// One FIFO per link direction. The clocks run independently (full duplex).
function makeDirection(socket, clock, mbps, delayMs) {
  const pending = [];
  let timer,
    totalBytes = 0,
    socketErrors = 0;
  let packets = 0,
    bytes = 0,
    waitTimes = [],
    residenceTimes = [];
  function send(item) {
    // Exclude the requested propagation delay; include serialization and actual timer jitter.
    residenceTimes.push(Math.max(0, performance.now() - item.arrived - delayMs));
    socket.send(item.data, item.peer.port, item.peer.address, (error) => {
      if (error) {
        socketErrors++;
        return;
      }
      packets++;
      bytes += item.data.length;
      totalBytes += item.data.length;
    });
  }
  function drain() {
    timer = undefined;
    while (pending.length && pending[0].due <= performance.now()) send(pending.shift());
    if (pending.length) timer = setTimeout(drain, Math.max(0, pending[0].due - performance.now()));
  }
  return {
    forward(data, peer) {
      const arrived = performance.now();
      // Waiting behind prior packets excludes this datagram's own transmission time.
      const wait = Math.max(0, clock.freeAt - arrived);
      waitTimes.push(wait);
      clock.freeAt = arrived + wait + ((data.length + 28) * 8) / (mbps * 1000);
      const item = { data, peer, arrived, due: clock.freeAt + delayMs };
      pending.push(item);
      if (!timer) drain();
    },
    snapshot() {
      const metrics = {
        packets,
        bytes,
        totalBytes,
        socketErrors,
        queueWaitMs: percentiles(waitTimes),
        residenceMs: percentiles(residenceTimes),
      };
      packets = bytes = 0;
      waitTimes = [];
      residenceTimes = [];
      return metrics;
    },
    close() {
      clearTimeout(timer);
      pending.length = 0;
    },
  };
}

// Each peer is shown only the forwarder socket facing it. Preserve SDP credentials,
// fingerprints and SCTP parameters so DTLS and SCTP still terminate at the peers.
function installIceForwarder(origin) {
  if (location.origin !== origin || window !== window.top) return;
  const proto = RTCPeerConnection.prototype;
  const setRemote = proto.setRemoteDescription;
  const local = Object.getOwnPropertyDescriptor(proto, "localDescription");
  const bridges = new Map();
  const mediaBytes = new Map();
  // The normal benchmark counts each message on its actual preview channel.
  window.__recordPreviewUdpBytes = (pc, bytes) => {
    const id = bridges.get(pc)?.id ?? 0;
    mediaBytes.set(id, (mediaBytes.get(id) ?? 0) + bytes);
  };
  window.__previewUdpBytes = () => Object.fromEntries(mediaBytes);
  function rewrite(sdp, bridge, port) {
    const lines = sdp
      .trim()
      .split(/\r?\n/)
      .filter((line) => !/^a=(candidate:|end-of-candidates)/i.test(line));
    if (
      lines.filter((line) => line.startsWith("m=")).length !== 1 ||
      !lines.some((line) => line.startsWith("m=application "))
    ) {
      throw new Error("The UDP benchmark expects one SCTP media section");
    }
    return [
      ...lines.map((line) => {
        if (/^c=IN IP[46] /.test(line)) return "c=IN IP4 " + bridge.address;
        return line.replace(/^m=application \d+ /, "m=application " + port + " ");
      }),
      "a=candidate:991 1 UDP 2122260223 " + bridge.address + " " + port + " typ host",
      "a=end-of-candidates",
      "",
    ].join("\r\n");
  }
  proto.setRemoteDescription = async function (description) {
    if (description?.type !== "offer") return setRemote.call(this, description);
    const candidates = description.sdp
      .split(/\r?\n/)
      .filter((line) => line.startsWith("a=candidate:"))
      .map((line) => line.trim().split(/\s+/))
      .filter(
        ([, component, protocol, , , , , type]) =>
          component === "1" && protocol.toLowerCase() === "udp" && type === "host",
      )
      .map((parts) => ({ address: parts[4], port: Number(parts[5]) }));
    const bridge = await window.__openPreviewUdp(candidates);
    bridges.set(this, bridge);
    return setRemote.call(this, {
      type: description.type,
      sdp: rewrite(description.sdp, bridge, bridge.browserPort),
    });
  };
  Object.defineProperty(proto, "localDescription", {
    ...local,
    get() {
      const desc = local.get.call(this);
      const bridge = bridges.get(this);
      if (!bridge || desc?.type !== "answer") return desc;
      bridge.answered = true;
      return new RTCSessionDescription({
        type: desc.type,
        sdp: rewrite(desc.sdp, bridge, bridge.proxyPort),
      });
    },
  });
  window.__previewUdpPairs = async () => {
    const pairs = {};
    for (const [pc, bridge] of bridges) {
      if (!bridge.answered || pc.connectionState === "closed") continue;
      const stats = await pc.getStats();
      const transport = [...stats.values()].find(
        (stat) => stat.type === "transport" && stat.selectedCandidatePairId,
      );
      const pair = stats.get(transport?.selectedCandidatePairId);
      const remote = stats.get(pair?.remoteCandidateId);
      if (!pair) continue;
      const checks = {
        nominated: pair.nominated === true,
        iceSucceeded: pair.state === "succeeded",
        dtlsConnected: transport.dtlsState === "connected",
        udp: remote?.protocol === "udp",
        forwardedPort: remote?.port === bridge.browserPort,
        forwardedAddress: (remote?.address || remote?.ip) === bridge.address,
      };
      const failed = Object.keys(checks).filter((key) => !checks[key]);
      pairs[bridge.id] = {
        id: pair.id,
        changes: transport.selectedCandidatePairChanges,
        iceState: pair.state,
        verified: failed.length === 0,
        failed,
      };
    }
    return pairs;
  };
}

// An in-progress ICE check is not conclusive. Re-read only the same nominated
// transport after freezing the sample, and still require a succeeded final observation.
async function confirmIceChecks(start, end, activeIds, readPairs) {
  const counts = {};
  const isChecking = (id) => {
    const first = start[id],
      current = end[id];
    return (
      first?.verified &&
      Number.isInteger(first.changes) &&
      current?.id === first.id &&
      current.changes === first.changes &&
      ["in-progress", "inprogress"].includes(current.iceState) &&
      current.failed.length === 1 &&
      current.failed[0] === "iceSucceeded"
    );
  };
  let pending = activeIds.filter(isChecking);
  if (!pending.length) return counts;
  const deadline = performance.now() + 300;
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), 300);
  });
  try {
    while (pending.length && performance.now() + 40 < deadline) {
      await sleep(40);
      if (performance.now() >= deadline) break;
      const observations = await Promise.race([readPairs(), timeout]);
      if (!observations || performance.now() > deadline) break;
      for (const id of pending) {
        end[id] = observations[id];
        counts[id] = (counts[id] ?? 0) + 1;
      }
      // A different pair, a changed selection count or any terminal state is final.
      pending = pending.filter(isChecking);
    }
  } finally {
    clearTimeout(timer);
  }
  return counts;
}

export async function attachPreviewUdp(page, origin, mbps, delayMs) {
  const localAddresses = new Set(
    Object.values(networkInterfaces())
      .flat()
      .filter((net) => net.family === "IPv4")
      .map((net) => net.address),
  );
  const sockets = [];
  // Warm or overlapping ICE sessions share a single bandwidth budget in each direction.
  const upClock = { freeAt: 0 },
    downClock = { freeAt: 0 };
  const sessions = new Map();
  let closed = false,
    startingPairs;
  async function newSocket(address) {
    const socket = await bind(address);
    if (closed) {
      socket.close();
      throw new Error("UDP benchmark already closed");
    }
    sockets.push(socket);
    return socket;
  }
  await page.exposeBinding("__openPreviewUdp", async ({ frame }, candidates) => {
    if (closed || frame !== page.mainFrame() || new URL(frame.url()).origin !== origin) {
      throw new Error("Expected a local benchmark offer");
    }
    let rejectedPackets = 0,
      socketErrors = 0;
    const allowed = candidates.filter(
      ({ address, port }) =>
        localAddresses.has(address) && Number.isInteger(port) && port > 0 && port <= 65535,
    );
    const proxy = allowed.find((peer) => !peer.address.startsWith("127.")) ?? allowed[0];
    if (!proxy)
      throw new Error("The offer needs an IPv4 UDP host candidate assigned to this machine");
    const front = await newSocket(proxy.address);
    front.on("error", () => {
      socketErrors++;
    });
    const back = await newSocket(proxy.address);
    back.on("error", () => {
      socketErrors++;
    });
    const upstream = makeDirection(back, upClock, mbps, delayMs);
    const downstream = makeDirection(front, downClock, mbps, delayMs);
    let browser;
    const initialPackets = [];
    front.on("message", (data, peer) => {
      if (!localAddresses.has(peer.address)) {
        rejectedPackets++;
        return;
      }
      if (!browser) {
        // Learn the ephemeral Chrome endpoint from its first ICE connectivity check.
        if (data.length < 20 || data.readUInt32BE(4) !== 0x2112a442) {
          rejectedPackets++;
          return;
        }
        browser = { address: peer.address, port: peer.port };
        for (const packet of initialPackets) downstream.forward(packet, browser);
        initialPackets.length = 0;
      }
      if (peer.address === browser.address && peer.port === browser.port)
        upstream.forward(data, proxy);
      else rejectedPackets++;
    });
    back.on("message", (data, peer) => {
      if (peer.address !== proxy.address || peer.port !== proxy.port) {
        rejectedPackets++;
        return;
      }
      if (browser) downstream.forward(data, browser);
      else initialPackets.push(data);
    });
    const id = sessions.size + 1;
    sessions.set(id, {
      upstream,
      downstream,
      errors: () => socketErrors,
      rejected: () => rejectedPackets,
    });
    return {
      id,
      address: proxy.address,
      browserPort: front.address().port,
      proxyPort: back.address().port,
    };
  });
  await page.addInitScript(installIceForwarder, origin);
  const selectedPairs = () => page.evaluate(() => window.__previewUdpPairs());
  return {
    async startSample() {
      startingPairs = await selectedPairs();
      for (const session of sessions.values()) {
        session.upstream.snapshot();
        session.downstream.snapshot();
      }
    },
    async finishSample(startBytes, endBytes, directBytes, relayBytes) {
      // Snapshot forwarding first, before the asynchronous browser ICE query.
      const links = new Map(
        [...sessions].map(([id, s]) => [
          id,
          {
            up: s.upstream.snapshot(),
            down: s.downstream.snapshot(),
            rejectedPackets: s.rejected(),
            socketErrors: s.errors(),
          },
        ]),
      );
      const endingPairs = await selectedPairs();
      const activeIds = Object.keys(endBytes).filter((id) => endBytes[id] > (startBytes[id] ?? 0));
      const rechecks = await confirmIceChecks(startingPairs, endingPairs, activeIds, selectedPairs);
      const active = [];
      let verifiedBytes = 0;
      for (const [key, total] of Object.entries(endBytes)) {
        const id = Number(key),
          mediaBytes = total - (startBytes[id] ?? 0);
        if (!mediaBytes) continue; // Discard a warm file-transfer peer only if it carried no preview bytes.
        const start = startingPairs[id],
          end = endingPairs[id],
          link = links.get(id);
        const socketErrors = link
          ? link.socketErrors + link.up.socketErrors + link.down.socketErrors
          : null;
        const reasons = [];
        if (!end) reasons.push("endPairMissing");
        else if (!end.verified) reasons.push(...end.failed.map((key) => "end." + key));
        if (start && !start.verified) reasons.push(...start.failed.map((key) => "start." + key));
        if (start && end && start.id !== end.id) reasons.push("selectedPairChanged");
        if (start && end && start.changes !== end.changes) reasons.push("selectionCountChanged");
        if (!start && end && end.changes !== 1) reasons.push("firstSelectionUnverified");
        if (!link) reasons.push("forwarderMissing");
        else {
          if (!link.up.packets) reasons.push("noUpPackets");
          if (!link.down.packets) reasons.push("noDownPackets");
          if (link.down.totalBytes < total) reasons.push("insufficientForwardedBytes");
          if (socketErrors) reasons.push("socketErrors");
        }
        if (reasons.length) {
          const diagnostics = {
            reasons,
            mediaBytes,
            cumulativeMediaBytes: total,
            cumulativeDownBytes: link?.down.totalBytes ?? null,
            downPackets: link?.down.packets ?? null,
            upPackets: link?.up.packets ?? null,
            iceStateAtEnd: end?.iceState ?? null,
            iceRechecks: rechecks[id] ?? 0,
            selectionsAtStart: start?.changes ?? null,
            selectionsAtEnd: end?.changes ?? null,
            socketErrors,
          };
          throw new Error(
            "Active preview UDP path verification failed: " + JSON.stringify(diagnostics),
          );
        }
        active.push({
          mediaBytes,
          nominated: true,
          selectedPairChanges: end.changes ?? null,
          iceRechecks: rechecks[id] ?? 0,
          ...link,
        });
        verifiedBytes += mediaBytes;
      }
      if (!verifiedBytes || verifiedBytes !== directBytes || relayBytes)
        throw new Error(
          "Preview byte accounting failed: " +
            JSON.stringify({ verifiedBytes, directBytes, relayBytes }),
        );
      return { mbpsPerDirection: mbps, delayMsPerDirection: delayMs, active };
    },
    close() {
      closed = true;
      for (const s of sessions.values()) {
        s.upstream.close();
        s.downstream.close();
      }
      for (const socket of sockets) socket.close();
    },
  };
}
