import { afterEach, describe, expect, it, vi } from "vitest";
import { FILE_PEER_STUN_SERVERS, RemoteIceCandidates } from "@dev-anywhere/shared";
const { info } = vi.hoisted(() => ({ info: vi.fn() }));
vi.mock("../../common/logger.js", () => ({ serviceLogger: { info } }));
import { FilePeerStun } from "../../serve/file-peer-stun.js";

function candidates(...types: string[]) {
  const queue = new RemoteIceCandidates();
  for (const type of types)
    queue.add({
      candidate: `candidate:1 1 UDP 1 192.0.2.1 4567 typ ${type}`,
      sdpMid: "private-mid",
    });
  queue.add(null);
  return queue;
}

describe("native file ICE selection", () => {
  afterEach(() => {
    vi.useRealTimers();
    info.mockClear();
  });
  it("rotates across egress domains even after a successful mapping, without blacklisting it", () => {
    const selector = new FilePeerStun();
    const urls = Array.from({ length: 5 }, (_, i) => {
      const attempt = selector.select(
        candidates("srflx", "host", "host"),
        candidates("prflx"),
        "delegate",
      );
      attempt.gathered();
      attempt.finish(i % 2 ? "failed" : "timeout");
      attempt.finish("failed");
      return attempt.url;
    });
    expect(urls).toEqual([
      "stun:stun.chat.bilibili.com:3478",
      "stun:stun.cloudflare.com:3478",
      "stun:stun.douyucdn.cn:18000",
      "stun:stun.l.google.com:19302",
      "stun:stun.chat.bilibili.com:3478",
    ]);
    expect(info).toHaveBeenCalledTimes(5);
    expect(info.mock.calls[0]).toEqual([
      {
        stunHost: "stun.chat.bilibili.com",
        local: { host: 1, srflx: 1, prflx: 0 },
        remote: { host: 0, srflx: 0, prflx: 1 },
        elapsedMs: expect.any(Number),
        state: "timeout",
      },
      "Delegate peer ICE",
    ]);
    expect(JSON.stringify(info.mock.calls)).not.toMatch(/192\.0|candidate:|private-mid/u);
  });
  it("counts native-only peer reflexive mappings without copying any selected pair details", () => {
    const selector = new FilePeerStun();
    const attempt = selector.select(candidates("host"), candidates(), "file");
    const base = {
      address: "192.0.2.2",
      port: 4567,
      transportType: "udp",
      candidate: "private-candidate",
      mid: "private-mid",
      priority: 10,
    };
    attempt.finish("connected", {
      getSelectedCandidatePair: () => ({
        local: { ...base, type: "host" },
        remote: { ...base, type: "prflx" },
      }),
    });
    expect(info.mock.calls[0]?.[0]).toEqual({
      stunHost: "stun.chat.bilibili.com",
      state: "connected",
      elapsedMs: expect.any(Number),
      local: { host: 1, srflx: 0, prflx: 0 },
      remote: { host: 0, srflx: 0, prflx: 1 },
    });
    expect(JSON.stringify(info.mock.calls)).not.toMatch(/192\.0|private|4567/u);
    expect(() =>
      selector.select(candidates(), candidates(), "file").finish("connected", {
        getSelectedCandidatePair: () => {
          throw new Error("private-address");
        },
      }),
    ).not.toThrow();
    expect(JSON.stringify(info.mock.calls)).not.toContain("private-address");
  });
  it("keeps the requested egress when the preferred server there is cooling down", () => {
    const selector = new FilePeerStun();
    const next = (...types: string[]) =>
      selector.select(candidates(...types), candidates(), "file");
    // A cancelled negotiation before gathering is not a failed STUN probe.
    next().finish("failed");
    const initial = next("srflx");
    expect(initial.url).toBe(FILE_PEER_STUN_SERVERS[0]);
    initial.finish("failed");
    const overseas = next("srflx");
    expect(overseas.url).toBe(FILE_PEER_STUN_SERVERS[2]);
    overseas.finish("failed");
    const douyu = next("host");
    expect(douyu.url).toBe(FILE_PEER_STUN_SERVERS[1]);
    douyu.gathered();
    douyu.finish("timeout");
    expect(next().url).toBe(FILE_PEER_STUN_SERVERS[0]);
  });
  it("backs off only missing mappings exponentially and ignores stale generations", () => {
    vi.useFakeTimers();
    const selector = new FilePeerStun();
    const next = (...types: string[]) =>
      selector.select(candidates(...types), candidates(), "file");
    const stale = next("srflx");
    const first = next("host");
    first.finish("timeout");
    stale.finish("failed");
    expect(next().url).toBe(FILE_PEER_STUN_SERVERS[1]);
    vi.advanceTimersByTime(15000);
    const second = next("host");
    expect(second.url).toBe(first.url);
    second.finish("connected");
    expect(next().url).toBe(first.url);
    second.gathered();
    vi.advanceTimersByTime(29999);
    expect(next().url).toBe(FILE_PEER_STUN_SERVERS[1]);
    vi.advanceTimersByTime(1);
    expect(next().url).toBe(first.url);
  });
});
