import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEVICE_PREVIEW_DIRECT_CHANNEL_PREFIX,
  DEVICE_PREVIEW_INPUT_CHANNEL_PREFIX,
  DIRECT_FILE_CHANNEL,
  DIRECT_FILE_PEER_READY,
  FILE_PEER_STUN_SERVERS,
  type FilePeerRequest,
  type FileIceCandidate,
} from "@dev-anywhere/shared";
import { DirectFileRoute } from "./direct-file-transfer";
import { transferFile } from "./file-transfer-routes";

class Channel extends EventTarget {
  readyState = "open";
  bufferedAmount = 0;
  close = vi.fn();
  send = vi.fn((_message: string) => {});
  constructor(readonly label: string) {
    super();
  }
  receive(message: string | ArrayBuffer) {
    this.dispatchEvent(new MessageEvent("message", { data: message }));
  }
}

const connections: Connection[] = [];
class Connection extends EventTarget {
  readonly control = new Channel(DIRECT_FILE_CHANNEL);
  readonly connectionState = "connected";
  readonly iceGatheringState = "gathering";
  readonly channels: Channel[] = [];
  close = vi.fn();
  addIceCandidate = vi.fn(async () => {});
  setRemoteDescription = vi.fn(async () => {});
  createAnswer = vi.fn(async () => ({ type: "answer", sdp: "no-inline-candidates" }));
  setLocalDescription = vi.fn(async () => {});
  constructor(readonly config: RTCConfiguration) {
    super();
    connections.push(this);
  }
  createDataChannel(label: string) {
    const channel = new Channel(label);
    this.channels.push(channel);
    return channel;
  }
  emit(name: string, payload: object) {
    this.dispatchEvent(Object.assign(new Event(name), payload));
  }
  ready() {
    this.emit("datachannel", { channel: this.control });
    this.control.receive(DIRECT_FILE_PEER_READY);
  }
}

const candidate = { candidate: "candidate:1 1 udp 1 192.0.2.1 1234 typ host", sdpMid: "0" };
const transfer = { direction: "download" as const, path: "/f", version: { size: 5, mtimeMs: 123 } };

describe("WarmPeer", () => {
  let route: DirectFileRoute;
  let generation: string;
  let requests: FilePeerRequest[];
  let pong: boolean;
  let signaling: {
    bindingId: string;
    requestOffer: (id: string) => Promise<string>;
    sendAnswer: (id: string, answer: string) => boolean;
    sendCandidate: (id: string, candidate: FileIceCandidate) => void;
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("RTCPeerConnection", Connection);
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const ctrl = new AbortController();
      setTimeout(() => ctrl.abort(new DOMException("deadline", "TimeoutError")), ms);
      return ctrl.signal;
    });
    route = new DirectFileRoute();
    requests = [];
    pong = true;
    signaling = {
      bindingId: "bound",
      requestOffer: vi.fn(async (id: string) => {
        generation = id;
        route.candidate(id, candidate);
        route.candidate(id, candidate);
        return "offer";
      }),
      sendAnswer: vi.fn((_id: string, _answer: string) => {
        const peer = connections.at(-1)!;
        peer.control.send.mockImplementation((raw) => {
          const message = JSON.parse(raw) as FilePeerRequest;
          requests.push(message);
          const { requestId } = message;
          if (message.type === "open")
            peer.control.receive(JSON.stringify({ type: "opened", channelId: "file", requestId }));
          if (message.type === "ping" && pong)
            peer.control.receive(JSON.stringify({ type: "pong", requestId }));
        });
        peer.ready();
        return true;
      }),
      sendCandidate: vi.fn(),
    };
  });
  afterEach(() => {
    route.reset();
    connections.length = 0;
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("answers immediately while gathering, forwards end once, and never feeds stale generations", async () => {
    route.start(signaling);
    expect(route.ready).toBe(false);
    const relay = vi.fn(() => true);
    expect(await transferFile({ fileDirect: route }, { relay, direct: async () => false })).toBe(
      true,
    );
    await vi.advanceTimersByTimeAsync(0);
    const first = connections[0]!;
    expect(first.config.iceServers).toEqual([{ urls: FILE_PEER_STUN_SERVERS }]);
    expect(signaling.sendAnswer).toHaveBeenCalledWith(generation, "no-inline-candidates");
    expect(first.addIceCandidate).toHaveBeenCalledAfter(first.setRemoteDescription);
    expect(first.addIceCandidate).toHaveBeenCalledExactlyOnceWith(candidate);
    first.emit("icecandidate", { candidate });
    first.emit("icecandidate", { candidate: null });
    first.emit("icecandidate", { candidate: null });
    expect(signaling.sendCandidate).toHaveBeenCalledTimes(2);
    expect(signaling.sendCandidate).toHaveBeenLastCalledWith(generation, null);
    const old = generation;
    route.start(signaling);
    await vi.advanceTimersByTimeAsync(0);
    route.candidate(old, null);
    expect(connections[1]!.addIceCandidate).toHaveBeenCalledTimes(1);
    route.candidate(generation, null);
    expect(connections[1]!.addIceCandidate).toHaveBeenCalledTimes(2);
    expect(first.close).toHaveBeenCalledOnce();
  });

  it("handles ready arriving before the browser open event within the same deadline", async () => {
    route.start(signaling);
    await vi.advanceTimersByTimeAsync(0);
    const first = connections[0]!;
    const opening = route.open("session", transfer);
    await vi.advanceTimersByTimeAsync(0);
    const wire = first.channels[0]!;
    wire.readyState = "connecting";
    wire.receive(JSON.stringify({ type: "ready", size: 5 }));
    await vi.advanceTimersByTimeAsync(50);
    expect(wire.close).not.toHaveBeenCalled();
    wire.readyState = "open";
    wire.dispatchEvent(new Event("open"));
    const stream = await opening;
    expect(stream?.size).toBe(5);
    stream?.close(true);
    expect(requests.map((msg) => msg.type)).toEqual(["open"]);

    const stuck = route.open("session", transfer);
    await vi.advanceTimersByTimeAsync(750);
    const next = first.channels[1]!;
    next.readyState = "connecting";
    next.receive(JSON.stringify({ type: "ready", size: 5 }));
    await vi.advanceTimersByTimeAsync(100);
    expect(await stuck).toBeUndefined();
    expect(next.close).toHaveBeenCalledOnce();
  });

  it("opens one independent ordered input channel on the authenticated media peer", async () => {
    route.start(signaling);
    await vi.advanceTimersByTimeAsync(0);
    const peer = connections[0]!;
    const create = vi.spyOn(peer, "createDataChannel");
    const viewer = new AbortController();
    expect(route.previewPeerId).toBe(generation);
    route.watchDevicePreview("hot", viewer.signal, (media, _fail, _note, peerId, openInput) => {
      expect(peerId).toBe(generation);
      expect(media.label).toBe(DEVICE_PREVIEW_DIRECT_CHANNEL_PREFIX + "hot");
      expect(create).toHaveBeenCalledTimes(1);
      const input = openInput();
      expect(input).not.toBe(media);
      expect(openInput()).toBe(input);
      expect(create).toHaveBeenLastCalledWith(DEVICE_PREVIEW_INPUT_CHANNEL_PREFIX + "hot", {
        ordered: true,
      });
      expect(create).toHaveBeenCalledTimes(2);
    });
    viewer.abort();
    expect(peer.channels[0]?.close).toHaveBeenCalledOnce();
    expect(peer.channels[1]?.close).toHaveBeenCalledOnce();
    expect(peer.close).not.toHaveBeenCalled();
  });

  it("limits grant plus first ready to 850ms, rechecks a single miss and drains an existing preview on replacement", async () => {
    route.start(signaling);
    await vi.advanceTimersByTimeAsync(0);
    const peer = connections[0]!;
    const viewer = new AbortController();
    const observe = vi.fn();
    route.watchDevicePreview("lease", viewer.signal, observe);
    const relay = vi.fn(() => true);
    const download = () =>
      transferFile(
        { fileDirect: route },
        {
          direct: async (route) => ((await route.open("session", transfer)) ? false : undefined),
          relay,
        },
      );
    const first = download();
    await vi.advanceTimersByTimeAsync(849);
    expect(relay).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await first).toBe(true);
    expect(peer.channels[1]!.close).toHaveBeenCalledOnce();
    expect(peer.channels[0]!.close).not.toHaveBeenCalled();
    expect(peer.close).not.toHaveBeenCalled();
    expect(requests.map((m) => m.type)).toEqual(["open", "ping"]);
    expect(route.ready).toBe(true);
    const second = download();
    await vi.advanceTimersByTimeAsync(850);
    expect(await second).toBe(true);
    expect(connections).toHaveLength(2);
    expect(peer.close).not.toHaveBeenCalled();
    expect(observe).toHaveBeenCalledOnce();
    viewer.abort();
    expect(peer.close).toHaveBeenCalledOnce();
    expect(connections[1]!.close).not.toHaveBeenCalled();
  });

  it("uses live preview feedback for idle control checks and probes again when traffic stops", async () => {
    vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    route.start(signaling);
    await vi.advanceTimersByTimeAsync(0);
    const viewer = new AbortController();
    const observe = vi.fn();
    route.watchDevicePreview("lease", viewer.signal, observe);
    await vi.advanceTimersByTimeAsync(9_500);
    observe.mock.calls[0]![2]();
    await vi.advanceTimersByTimeAsync(500);
    expect(requests).toHaveLength(0);
    viewer.abort();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(requests.map((m) => m.type)).toEqual(["ping"]);
  });

  it("checks foreground, visibility and network liveness and replaces an unresponsive control", async () => {
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    route.start(signaling);
    await vi.advanceTimersByTimeAsync(10_000);
    hidden.mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(requests).toHaveLength(1);
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
    pong = false;
    window.dispatchEvent(new Event("online"));
    expect(requests.map((m) => m.type)).toEqual(["ping", "ping", "ping"]);
    await vi.advanceTimersByTimeAsync(1_501);
    expect(connections[0]!.close).toHaveBeenCalledOnce();
    expect(connections).toHaveLength(2);
    expect(route.ready).toBe(true);
  });

  it.each(["download", "upload"] as const)(
    "uses incoming %s traffic as a heartbeat even when pong is lost",
    async (direction) => {
      route.start(signaling);
      await vi.advanceTimersByTimeAsync(0);
      const first = connections[0]!;
      const opening = route.open(
        "session",
        direction === "download"
          ? transfer
          : {
              direction,
              kind: "file",
              size: 5,
              uploadId: crypto.randomUUID(),
              mimeType: "application/octet-stream",
            },
      );
      await vi.advanceTimersByTimeAsync(0);
      first.channels[0]!.receive(JSON.stringify({ type: "ready", size: 5 }));
      const stream = (await opening)!;
      pong = false;
      await vi.advanceTimersByTimeAsync(9000);
      const receive = (bytes: number) =>
        first.channels[0]!.receive(
          direction === "download" ? new ArrayBuffer(1) : JSON.stringify({ type: "ack", bytes }),
        );
      receive(1);
      await vi.advanceTimersByTimeAsync(1000);
      expect(requests.map((m) => m.type)).toEqual(["open"]);
      window.dispatchEvent(new Event("online"));
      await vi.advanceTimersByTimeAsync(700);
      receive(2);
      await vi.advanceTimersByTimeAsync(800);
      expect(requests.map((m) => m.type)).toEqual(["open", "ping"]);
      expect(stream.signal.aborted).toBe(false);
      expect(first.close).not.toHaveBeenCalled();
      stream.close(true);
      pong = true;
      await vi.advanceTimersByTimeAsync(18500);
      expect(requests.map((m) => m.type)).toEqual(["open", "ping", "ping"]);
    },
  );

  it("interrupts a stalled file on heartbeat loss without cutting the old preview", async () => {
    route.start(signaling);
    await vi.advanceTimersByTimeAsync(0);
    const first = connections[0]!;
    const viewer = new AbortController();
    route.watchDevicePreview("lease", viewer.signal, vi.fn());
    const opening = route.open("session", transfer);
    await vi.advanceTimersByTimeAsync(0);
    first.channels[1]!.receive(JSON.stringify({ type: "ready", size: 5 }));
    const stream = await opening;
    expect(stream).toBeDefined();
    pong = false;
    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(1500);
    expect(stream?.signal.aborted).toBe(true);
    expect(first.channels[1]!.close).toHaveBeenCalledOnce();
    expect(first.channels[0]!.close).not.toHaveBeenCalled();
    expect(first.close).not.toHaveBeenCalled();
    expect(connections).toHaveLength(2);
    viewer.abort();
    expect(first.close).toHaveBeenCalledOnce();
  });

  it("does not retry or cool the peer on user cancellation", async () => {
    route.start(signaling);
    await vi.advanceTimersByTimeAsync(0);
    const controller = new AbortController();
    const relay = vi.fn();
    const result = transferFile(
      { fileDirect: route },
      {
        direct: (route) => route.open("session", transfer, controller.signal),
        relay,
        signal: controller.signal,
      },
    );
    await vi.advanceTimersByTimeAsync(100);
    controller.abort();
    await expect(result).rejects.toMatchObject({ name: "AbortError" });
    expect(relay).not.toHaveBeenCalled();
    expect(requests.map((msg) => msg.type)).toEqual(["open"]);
    expect(route.ready).toBe(true);
  });
});
