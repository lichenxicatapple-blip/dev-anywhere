import { describe, expect, it, vi } from "vitest";
import {
  DIRECT_FILE_CHUNK_BYTES,
  DirectFileChannel,
  FilePeerTraffic,
  receiveDirectFile,
  sendDirectFile,
} from "../direct-file-transfer.js";
import { MAX_ICE_CANDIDATES, RemoteIceCandidates } from "../file-peer.js";
import {
  RelayControlSchema,
  isClientToProxyRelayControlType,
  isProxyToClientRelayControlType,
} from "../schemas/relay-control.js";

const chunk = new Uint8Array(DIRECT_FILE_CHUNK_BYTES);
async function* payload(count: number) {
  for (let i = 0; i < count; i++) yield chunk;
}

describe("direct file sliding window", () => {
  it("advances a cumulative window only after writes and pipelines more than one ACK interval", async () => {
    let releaseFirst!: () => void;
    let releaseNext!: () => void;
    const first = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const next = new Promise<void>((resolve) => {
      releaseNext = resolve;
    });
    let sent = 0;
    let written = 0;
    const progress: number[] = [];
    const size = 80 * chunk.length;
    const sender = new DirectFileChannel((frame) => {
      if (frame instanceof Uint8Array) sent += frame.length;
      receiver.receive(frame);
    });
    const receiver = new DirectFileChannel((frame) => sender.receive(frame));
    const receiving = receiveDirectFile(receiver, size, async (bytes) => {
      if (written === 0) await first;
      if (written === 4 * chunk.length) await next;
      written += bytes.length;
    }).then(() => receiver.send({ type: "saved" }));
    const sending = sendDirectFile(sender, payload(80), size, (bytes) => progress.push(bytes));
    await vi.waitFor(() => expect(sent).toBe(8 * chunk.length));
    expect(progress).toEqual([]);
    releaseFirst();
    await vi.waitFor(() => expect(sent).toBe(12 * chunk.length));
    expect(progress).toEqual([4 * chunk.length]);
    releaseNext();
    await Promise.all([sending, receiving]);
    expect(sent).toBe(size);
    expect(written).toBe(size);
    expect(progress.at(-1)).toBe(size - 4 * chunk.length);
  });

  it("resumes on low water, respects SCTP message size and unblocks both waits on close", async () => {
    let buffered = 512 * 1024;
    let drain!: () => void;
    const send = vi.fn();
    const sender = new DirectFileChannel(send, {
      maxMessageSize: chunk.length,
      bufferedAmount: () => buffered,
      onLow: (low, notify) => {
        expect(low).toBeLessThan(buffered);
        drain = notify;
      },
    });
    const pending = sendDirectFile(sender, payload(80), 80 * chunk.length);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(send).not.toHaveBeenCalled();
    buffered = 0;
    drain();
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(8));
    sender.close();
    await expect(pending).rejects.toThrow("文件直连已断开");
    const small = new DirectFileChannel(send, {
      maxMessageSize: 16384,
      bufferedAmount: () => 0,
      onLow: () => {},
    });
    expect(small.chunkBytes).toBe(16384);
    await expect(sendDirectFile(small, payload(1), chunk.length)).rejects.toThrow(
      "文件分块大小无效",
    );
  });

  it("grows only with measured write ACKs, then reduces the window on a slower receiver", async () => {
    const clock = vi.spyOn(performance, "now").mockReturnValue(10);
    const send = vi.fn();
    const sender = new DirectFileChannel(send);
    const pending = sendDirectFile(sender, payload(120), 120 * chunk.length);
    const step = async (count: number, now: number) => {
      clock.mockReturnValue(now);
      if (count) sender.receive(JSON.stringify({ type: "ack", bytes: count * chunk.length }));
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    };
    try {
      await step(0, 10);
      expect(send).toHaveBeenCalledTimes(8);
      await step(4, 10);
      await step(8, 110);
      expect(send).toHaveBeenCalledTimes(24);
      await step(24, 210);
      expect(send).toHaveBeenCalledTimes(24 + 48);
      await step(72, 3810);
      expect(send).toHaveBeenCalledTimes(72 + 8);
    } finally {
      clock.mockRestore();
      sender.close();
      await expect(pending).rejects.toThrow("文件直连已断开");
    }
  });

  it("gives control a turn only at a real ACK boundary and resumes sliding afterwards", async () => {
    const traffic = new FilePeerTraffic();
    let sent = 0;
    const sender = new DirectFileChannel(
      () => {
        sent++;
        if (sent === 1) traffic.controlSent();
      },
      { traffic, maxMessageSize: chunk.length, bufferedAmount: () => 0, onLow: () => {} },
    );
    const pending = sendDirectFile(sender, payload(16), 16 * chunk.length);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(sent).toBe(4);
    sender.receive(JSON.stringify({ type: "ack", bytes: 4 * chunk.length }));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(sent).toBe(12);
    sender.close();
    await expect(pending).rejects.toThrow("文件直连已断开");
  });

  it("coalesces control turns per sender and protects only active displays", () => {
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    try {
      const traffic = new FilePeerTraffic();
      const a = traffic.sender(),
        b = traffic.sender();
      traffic.controlSent();
      traffic.controlSent();
      expect([a(), a(), b()]).toEqual([true, false, true]);
      clock.mockReturnValue(300);
      expect(a()).toBe(false);
      traffic.previews++;
      expect([a(), a(), b()]).toEqual([true, false, true]);
      traffic.previews--;
      clock.mockReturnValue(600);
      expect(b()).toBe(false);
    } finally {
      clock.mockRestore();
    }
  });

  it("rejects over-credit, oversized messages and a peer that ignores receive backpressure", async () => {
    const sender = new DirectFileChannel(() => {});
    const pending = sendDirectFile(sender, payload(1), chunk.length);
    sender.receive(JSON.stringify({ type: "ack", bytes: chunk.length + 1 }));
    await expect(pending).rejects.toThrow("确认的文件大小不一致");
    const receiver = new DirectFileChannel(() => {});
    receiver.receive(new Uint8Array(chunk.length + 1));
    await expect(receiver.read()).rejects.toThrow("文件分块大小无效");
    const stalled = new DirectFileChannel(() => {});
    for (let i = 0; i < 55; i++) stalled.receive(chunk);
    await expect(stalled.read()).rejects.toThrow("超过文件传输窗口");
  });
});

describe("trickle ICE", () => {
  it("queues distinct candidates before SDP, caps memory and ends once per generation", () => {
    const early = new RemoteIceCandidates();
    const apply = vi.fn();
    for (let i = 0; i < MAX_ICE_CANDIDATES + 5; i++) {
      const candidate = { candidate: "candidate:" + i, sdpMid: "0" };
      early.add(candidate);
      early.add(candidate);
    }
    early.add(null);
    early.add(null);
    early.activate(apply);
    early.add({ candidate: "candidate:late", sdpMid: "0" });
    expect(apply).toHaveBeenCalledTimes(MAX_ICE_CANDIDATES + 1);
    expect(apply).toHaveBeenLastCalledWith(null);
    const next = new RemoteIceCandidates();
    next.activate(apply);
    next.add({ candidate: "candidate:0", sdpMid: "0" });
    expect(apply).toHaveBeenCalledTimes(MAX_ICE_CANDIDATES + 2);
  });

  it("forbids empty native candidates and keeps peer events off generic forwarding", () => {
    const signal = {
      type: "remote_file_peer_candidate",
      peerId: crypto.randomUUID(),
      scope: { bindingId: "b", proxyId: "p" },
    };
    expect(RelayControlSchema.safeParse({ ...signal, candidate: null }).success).toBe(true);
    for (const candidate of [
      "",
      "candidate:abc\r\na=end-of-candidates",
      "candidate:" + "x".repeat(2048),
    ]) {
      expect(
        RelayControlSchema.safeParse({ ...signal, candidate: { candidate, sdpMid: "0" } }).success,
      ).toBe(false);
    }
    for (const name of ["start", "offer", "answer", "candidate", "revoke", "lease"] as const) {
      const type = `remote_file_peer_${name}` as const;
      expect(isClientToProxyRelayControlType(type)).toBe(false);
      expect(isProxyToClientRelayControlType(type)).toBe(false);
    }
  });
});
