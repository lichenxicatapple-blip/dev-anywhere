import { createHash, randomBytes } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { setTimeout as delay } from "node:timers/promises";
import { decodeFileStreamFrame, DELEGATION_ACK_BYTES } from "@dev-anywhere/shared";
import { requestDelegation } from "#src/common/service-control.js";
import { paths, useDelegationHarness } from "./delegation-fixture.js";

function hash(bytes: Buffer) {
  return createHash("sha256").update(bytes).digest("hex");
}

describe("native Proxy to Proxy WebRTC delegation", () => {
  const { file, proxy, serve } = useDelegationHarness();

  async function pair() {
    const a = await proxy("p1", ["source"]);
    const b = await proxy("p2", ["target"]);
    const files = vi.spyOn(a.agent.sender, "send");
    const binary = vi.spyOn(a.fileSocket, "send");
    const append = vi.spyOn(b.uploads, "append");
    const direct = vi.spyOn(b.uploads, "receive");
    const controls = (side: typeof a) => side.control.mock.calls.map(([line]) => JSON.parse(line));
    return { a, b, files, binary, append, direct, controls };
  }

  it("delivers multiple attachments including empty files on one peer with zero file socket frames", async () => {
    const { a, b, files, binary, append, direct, controls } = await pair();
    const payloads = [randomBytes(4_194_321), Buffer.alloc(0), randomBytes(235_127)];
    const socket = await serve(a.agent);
    const input = a.input(payloads.map((bytes, index) => file(`测试 ${index}.bin`, bytes)));
    const start = performance.now();
    const result = await requestDelegation(socket, input);
    const elapsed = performance.now() - start;
    const sent = controls(a);
    const received = controls(b);
    expect(result?.[0].status).toBe("delivered");
    expect(sent.filter((m) => m.type === "agent_delegate_peer_offer")).toHaveLength(1);
    expect(received.filter((m) => m.type === "agent_delegate_peer_answer")).toHaveLength(1);
    expect(
      received.filter((m) => m.type === "agent_delegate_peer_published").map((m) => m.index),
    ).toEqual([0, 1, 2]);
    expect(
      sent.some(
        (m) =>
          m.type === "agent_delegate_peer_candidate" &&
          m.candidate?.candidate.includes(" typ host"),
      ),
    ).toBe(true);
    expect(direct).toHaveBeenCalledTimes(3);
    expect(files).not.toHaveBeenCalled();
    expect(binary).not.toHaveBeenCalled();
    expect(append).not.toHaveBeenCalled();
    expect(b.worker).toHaveBeenCalledOnce();
    const output = paths(b.worker.mock.calls[0][1].content);
    expect(output.map((path) => hash(readFileSync(path)))).toEqual(payloads.map(hash));
    expect(readdirSync(b.dir)).toHaveLength(3);
    console.info("WebRTC delegation", {
      elapsedMs: Math.round(elapsed),
      bytes: payloads.reduce((n, b) => n + b.length, 0),
      fileFrames: binary.mock.calls.length,
    });
  }, 10000);

  it("renews all leases with real cumulative disk ACKs for longer than the 30s idle budget", async () => {
    const { a, b, direct, controls, binary, files } = await pair();
    const receive = b.agent.receiver.receiveDirect.bind(b.agent.receiver);
    vi.spyOn(b.agent.receiver, "receiveDirect").mockImplementation(
      async (id, index, channel, notify) => {
        const read = channel.read.bind(channel);
        let bytes = 0;
        vi.spyOn(channel, "read").mockImplementation(async () => {
          const frame = await read();
          if (frame instanceof Uint8Array) {
            bytes += frame.byteLength;
            if (bytes % DELEGATION_ACK_BYTES === 0) await delay(2_000);
          }
          return frame;
        });
        return receive(id, index, channel, notify);
      },
    );
    const bytes = randomBytes(18 * DELEGATION_ACK_BYTES);
    const socket = await serve(a.agent);
    const start = performance.now();
    const result = await requestDelegation(socket, a.input([file("slow.bin", bytes)]));
    const elapsed = performance.now() - start;
    expect(elapsed).toBeGreaterThan(34_000);
    expect(result?.[0].status).toBe("delivered");
    const offsets = controls(b)
      .filter((m) => m.type === "agent_delegate_peer_progress")
      .map((m) => m.offset);
    expect(offsets).toEqual(Array.from({ length: 18 }, (_, i) => (i + 1) * DELEGATION_ACK_BYTES));
    expect(direct).toHaveBeenCalledOnce();
    expect(files).not.toHaveBeenCalled();
    expect(binary).not.toHaveBeenCalled();
    expect(hash(readFileSync(paths(b.worker.mock.calls[0][1].content)[0]))).toBe(hash(bytes));
    console.info("Slow WebRTC delegation", {
      elapsedMs: Math.round(elapsed),
      confirmed: offsets.length,
      fileFrames: 0,
    });
  }, 55_000);

  it("takes over a half-open writer and relays only the suffix at the destination's true offset", async () => {
    const { a, b, files, binary, append } = await pair();
    const payload = randomBytes(6_123_459);
    let recovering = false,
      interrupted = false;
    const recover = b.uploads.recover.bind(b.uploads);
    vi.spyOn(b.uploads, "recover").mockImplementation((upload) => {
      recovering = true;
      return recover(upload);
    });
    const receive = b.agent.receiver.receiveDirect.bind(b.agent.receiver);
    vi.spyOn(b.agent.receiver, "receiveDirect").mockImplementation((id, index, channel, notify) => {
      const send = channel.send.bind(channel),
        close = channel.close.bind(channel);
      // Lose all subsequent ACKs and native close notifications. Only
      // FileUploadReceiver.recover can unblock this direct writer.
      let halfOpen = false;
      vi.spyOn(channel, "send").mockImplementation((frame) => {
        if (halfOpen) return;
        send(frame);
        if (!(frame instanceof Uint8Array) && frame.type === "ack") halfOpen = true;
      });
      vi.spyOn(channel, "close").mockImplementation((error) => {
        if (!recovering) return;
        interrupted = true;
        close(error);
      });
      return receive(id, index, channel, notify);
    });
    const offsets: number[] = [];
    const [result] = await a.agent.send(a.input([file("video.mp4", payload)]), {
      signal: new AbortController().signal,
      progress(e) {
        if (e.phase !== "written") return;
        offsets.push(e.offset);
        if (e.offset === DELEGATION_ACK_BYTES) a.agent.peers.disconnect();
      },
    });
    expect(result.status).toBe("delivered");
    expect(interrupted).toBe(true);
    expect(files).toHaveBeenCalledOnce();
    expect(append).toHaveBeenCalledOnce();
    const resume = append.mock.calls[0][1];
    expect(resume).toBeGreaterThanOrEqual(DELEGATION_ACK_BYTES);
    expect(resume).toBeLessThan(payload.byteLength);
    const forwarded = binary.mock.calls.reduce(
      (sum, [raw]) =>
        sum + (raw instanceof Uint8Array ? decodeFileStreamFrame(raw)!.data.byteLength : 0),
      0,
    );
    expect(resume + forwarded).toBe(payload.length);
    expect(offsets).toEqual([...new Set(offsets)].sort((x, y) => x - y));
    expect(offsets.at(-1)).toBe(payload.byteLength);
    expect(b.worker).toHaveBeenCalledOnce();
    expect(readdirSync(b.dir)).toHaveLength(1);
    expect(hash(readFileSync(paths(b.worker.mock.calls[0][1].content)[0]))).toBe(hash(payload));
    console.info("WebRTC takeover", { resume, forwarded, bytes: payload.length });
  }, 10_000);

  it("recovers a published file after losing only its P2P saved receipt", async () => {
    const { a, b, files, binary, append } = await pair();
    const payload = randomBytes(748_239);
    const receive = b.agent.receiver.receiveDirect.bind(b.agent.receiver);
    vi.spyOn(b.agent.receiver, "receiveDirect").mockImplementation((id, index, channel, notify) => {
      const send = channel.send.bind(channel);
      vi.spyOn(channel, "send").mockImplementation((frame) => {
        if (!(frame instanceof Uint8Array) && frame.type === "saved") return;
        send(frame);
      });
      return receive(id, index, channel, notify);
    });
    const start = performance.now();
    const [result] = await a.agent.send(a.input([file("proof.pdf", payload)]));
    expect(performance.now() - start).toBeLessThan(2500);
    expect(result.status).toBe("delivered");
    expect(files).toHaveBeenCalledOnce();
    expect(append).not.toHaveBeenCalled();
    expect(binary.mock.calls.every(([frame]) => typeof frame === "string")).toBe(true);
    expect(b.worker).toHaveBeenCalledOnce();
    expect(readdirSync(b.dir)).toHaveLength(1);
    expect(hash(readFileSync(paths(b.worker.mock.calls[0][1].content)[0]))).toBe(hash(payload));
  }, 10_000);

  it("falls back once for the entire batch when no ICE candidate can reach the other peer", async () => {
    const { a, b, files, direct, controls } = await pair();
    for (const { control } of [a, b]) {
      const send = control.getMockImplementation()!;
      control.mockImplementation((raw) => {
        const message = JSON.parse(raw);
        if (message.type === "agent_delegate_peer_candidate") return true;
        for (const field of ["offer", "answer"])
          if (message[field])
            message[field] = message[field].replace(/^a=candidate:.*\r?\n/gmu, "");
        return send(JSON.stringify(message));
      });
    }
    const bytes = [randomBytes(345_123), randomBytes(10)];
    const start = performance.now();
    const [result] = await a.agent.send(
      a.input(bytes.map((payload, i) => file(`no-ice-${i}.zip`, payload))),
    );
    const elapsed = performance.now() - start;
    expect(result.status).toBe("delivered");
    expect(elapsed).toBeLessThan(4_500);
    expect(controls(a).filter((m) => m.type === "agent_delegate_peer_offer")).toHaveLength(1);
    expect(controls(b).filter((m) => m.type === "agent_delegate_peer_answer")).toHaveLength(1);
    expect(direct).not.toHaveBeenCalled();
    expect(files).toHaveBeenCalledTimes(2);
    expect(
      paths(b.worker.mock.calls[0][1].content).map((path) => hash(readFileSync(path))),
    ).toEqual(bytes.map(hash));
    console.info("Unreachable ICE", { elapsedMs: Math.round(elapsed) });
  }, 8_000);

  it("limits ready on a reused peer to a separate budget then keeps later files on Relay", async () => {
    const { a, b, files, direct } = await pair();
    let withheld = 0;
    const receive = b.agent.receiver.receiveDirect.bind(b.agent.receiver);
    vi.spyOn(b.agent.receiver, "receiveDirect").mockImplementation((id, index, channel, notify) => {
      if (index === 1) {
        const send = channel.send.bind(channel);
        vi.spyOn(channel, "send").mockImplementation((frame) => {
          if (!(frame instanceof Uint8Array) && frame.type === "ready") {
            withheld = performance.now();
            return;
          }
          send(frame);
        });
      }
      return receive(id, index, channel, notify);
    });
    const payloads = [randomBytes(14), randomBytes(819_211), randomBytes(128)];
    const [result] = await a.agent.send(
      a.input(payloads.map((bytes, i) => file(`record-${i}.mp3`, bytes))),
    );
    const elapsed = performance.now() - withheld;
    expect(result.status).toBe("delivered");
    expect(withheld).toBeGreaterThan(0);
    expect(elapsed).toBeLessThan(2_000);
    expect(direct).toHaveBeenCalledTimes(2);
    expect(files.mock.calls.map(([transfer]) => transfer.index)).toEqual([1, 2]);
    expect(
      paths(b.worker.mock.calls[0][1].content).map((path) => hash(readFileSync(path))),
    ).toEqual(payloads.map(hash));
    console.info("Lost ready", { elapsedMs: Math.round(elapsed) });
  }, 8_000);

  it("waits for the Relay publication barrier even if P2P saved arrives first", async () => {
    const { a, b, files } = await pair();
    const send = b.control.getMockImplementation()!;
    let release!: () => void;
    let seen!: () => void;
    const arrived = new Promise<void>((resolve) => {
      seen = resolve;
    });
    b.control.mockImplementation((raw) => {
      if (JSON.parse(raw).type !== "agent_delegate_peer_published") return send(raw);
      release = () => {
        send(raw);
      };
      seen();
      return true;
    });
    const pending = a.agent.send(a.input([file("race.txt", "receipt")]));
    await arrived;
    await delay(100);
    expect(
      a.control.mock.calls.some(([raw]) => JSON.parse(raw).type === "agent_delegate_commit"),
    ).toBe(false);
    expect(b.worker).not.toHaveBeenCalled();
    release();
    expect((await pending)[0].status).toBe("delivered");
    expect(b.worker).toHaveBeenCalledOnce();
    expect(files).not.toHaveBeenCalled();
  });

  it("recovers a silent ACK blackhole without waiting for native close or the 30s lease", async () => {
    const { a, b, files, append } = await pair();
    const payload = randomBytes(2_417_111);
    const receive = b.agent.receiver.receiveDirect.bind(b.agent.receiver);
    vi.spyOn(b.agent.receiver, "receiveDirect").mockImplementation((id, index, channel, notify) => {
      const send = channel.send.bind(channel);
      vi.spyOn(channel, "send").mockImplementation((frame) => {
        if (!(frame instanceof Uint8Array) && frame.type === "ack") return;
        send(frame);
      });
      return receive(id, index, channel, notify);
    });
    const start = performance.now();
    const [result] = await a.agent.send(a.input([file("silent.bin", payload)]));
    const elapsed = performance.now() - start;
    expect(result.status).toBe("delivered");
    expect(elapsed).toBeLessThan(8_000);
    expect(files).toHaveBeenCalledOnce();
    expect(append).toHaveBeenCalledOnce();
    const offset = append.mock.calls[0][1];
    expect(offset).toBeGreaterThanOrEqual(DELEGATION_ACK_BYTES);
    expect(offset).toBeLessThan(payload.length);
    expect(hash(readFileSync(paths(b.worker.mock.calls[0][1].content)[0]))).toBe(hash(payload));
    console.info("Silent ACK loss", { elapsedMs: Math.round(elapsed), offset });
  }, 10_000);

  it("rejects an out-of-order attachment before opening any direct writer", async () => {
    const { a, b, files, direct } = await pair();
    const receive = b.agent.receiver.receiveDirect.bind(b.agent.receiver);
    const invalid = vi
      .spyOn(b.agent.receiver, "receiveDirect")
      .mockImplementation((id, index, channel, notify) => receive(id, index + 1, channel, notify));
    const payloads = [randomBytes(131_213), randomBytes(131_213)];
    const [result] = await a.agent.send(
      a.input(payloads.map((bytes, i) => file(`ordered-${i}.bin`, bytes))),
    );
    expect(invalid).toHaveBeenCalledOnce();
    expect(direct).not.toHaveBeenCalled();
    expect(files).toHaveBeenCalledTimes(2);
    expect(result.status).toBe("delivered");
    expect(
      paths(b.worker.mock.calls[0][1].content).map((path) => hash(readFileSync(path))),
    ).toEqual(payloads.map(hash));
  }, 8_000);

  it.each(["cancel", "source change"])(
    "discards exactly this delivery's published and pending attachments on %s",
    async (cause) => {
      const { a, b, files, direct, controls } = await pair();
      const existing = await a.agent.send(a.input([file("keep.txt", "earlier delivery")]));
      expect(existing[0].status).toBe("delivered");
      const keep = paths(b.worker.mock.calls[0][1].content)[0];
      const before = readdirSync(b.dir);
      const controller = new AbortController();
      const batch = a.input([
        file("one.txt", "new delivery"),
        file("two.bin", randomBytes(3_237_911)),
      ]);
      let stopped = false;
      const [result] = await a.agent.send(batch, {
        signal: controller.signal,
        progress(event) {
          if (event.phase !== "written" || event.index !== 1 || stopped) return;
          stopped = true;
          if (cause === "cancel") controller.abort();
          else {
            file("two.bin", "changed");
            a.agent.peers.disconnect();
          }
        },
      });
      expect(stopped).toBe(true);
      expect(result.status).toBe("transfer_failed");
      await vi.waitFor(() => expect(readdirSync(b.dir)).toEqual(before));
      expect(readFileSync(keep, "utf8")).toBe("earlier delivery");
      expect(direct).toHaveBeenCalledTimes(3);
      expect(files).not.toHaveBeenCalled();
      expect(controls(a).filter((m) => m.type === "agent_delegate_commit")).toHaveLength(1);
      expect(b.worker).toHaveBeenCalledOnce();
    },
    10_000,
  );
});
