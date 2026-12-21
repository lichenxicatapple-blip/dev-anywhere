import { EventEmitter } from "node:events";
import { utimesSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Socket } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEVICE_PREVIEW_DIRECT_CHANNEL_PREFIX,
  REMOTE_DESKTOP_INPUT_PREFIX,
  REMOTE_DESKTOP_MEDIA_PREFIX,
  FILE_PEER_LEASE_MS,
  FILE_PEER_SETUP_MS,
  FILE_PEER_STUN_SERVERS,
  type RelayControlMessage,
} from "@dev-anywhere/shared";
import { DirectFileTransfers } from "#src/serve/direct-file-transfer.js";
import { FileUploadReceiver } from "#src/serve/file-upload-receiver.js";
import { createSessionManagerFake } from "./test-fakes.js";

class Channel extends EventEmitter {
  readonly replies: Record<string, unknown>[] = [];
  constructor(private label: string) {
    super();
  }
  getLabel() {
    return this.label;
  }
  isOpen() {
    return true;
  }
  close = vi.fn();
  sendMessage(value: string) {
    if (value.startsWith("{")) this.replies.push(JSON.parse(value));
    return true;
  }
  sendMessageBinary = vi.fn(() => true);
  bufferedAmount = () => 0;
  maxMessageSize = () => 65_536;
  setBufferedAmountLowThreshold = vi.fn();
  onBufferedAmountLow = vi.fn();
  onOpen = vi.fn();
  onClosed = vi.fn();
  onError = vi.fn();
  onMessage(fn: () => void) {
    this.on("message", fn);
  }
  request(fields: object) {
    this.emit("message", JSON.stringify({ requestId: crypto.randomUUID(), ...fields }));
    return this.replies.at(-1);
  }
}

const native: Connection[] = [];
class Connection extends EventEmitter {
  readonly control = new Channel("control");
  constructor(
    readonly id: string,
    readonly config: { iceServers: string[] },
  ) {
    super();
    native.push(this);
  }
  close = vi.fn();
  onStateChange = vi.fn();
  signalingState = () => "have-local-offer";
  setRemoteDescription = vi.fn();
  addRemoteCandidate = vi.fn();
  createDataChannel = () => this.control;
  onDataChannel(fn: () => void) {
    this.on("data", fn);
  }
  onLocalDescription(fn: () => void) {
    this.on("description", fn);
  }
  onLocalCandidate(fn: () => void) {
    this.on("candidate", fn);
  }
  onGatheringStateChange(fn: () => void) {
    this.on("gathering", fn);
  }
}
const settings: unknown[] = [];
vi.mock("node-datachannel", () => ({
  PeerConnection: Connection,
  setSctpSettings: (value: unknown) => settings.push(value),
}));

const scope = { bindingId: "bound", proxyId: "proxy" };
const identity = { scope, clientId: "client" };
const start = () => ({
  type: "remote_file_peer_start" as const,
  ...identity,
  peerId: crypto.randomUUID(),
});
const candidate = { candidate: "candidate:1 1 UDP 1 192.0.2.1 5555 typ host", sdpMid: "0" };

describe("Proxy file peer authority", () => {
  let transfers: DirectFileTransfers;
  let sent: RelayControlMessage[];
  let directory: string;
  const desktop = vi.fn();
  const media = Object.assign(new EventEmitter(), { destroy: vi.fn(), write: vi.fn() });
  beforeEach(() => {
    vi.useFakeTimers();
    directory = mkdtempSync(join(tmpdir(), "da-file-peer-"));
    writeFileSync(join(directory, "sample.mp4"), "abcdef");
    sent = [];
    transfers = new DirectFileTransfers(
      createSessionManagerFake([
        {
          id: "session",
          kind: "agent",
          mode: "json",
          provider: "claude",
          state: "idle",
          createdAt: 1,
          updatedAt: 1,
          cwd: directory,
          pid: 1,
        },
      ]),
      {
        getProxyId: () => scope.proxyId,
        sendRawNow: (raw) => {
          sent.push(JSON.parse(raw));
          return true;
        },
      },
      new FileUploadReceiver(directory),
      () => media as unknown as Socket,
      desktop,
    );
  });
  afterEach(() => {
    transfers.closeAll();
    native.length = 0;
    vi.useRealTimers();
    vi.clearAllMocks();
    rmSync(directory, { recursive: true, force: true });
  });

  it("separates desktop channels from worker IPC and carries the authenticated peer identity", async () => {
    const msg = start();
    await transfers.start(msg);
    const peer = native[0]!;
    const video = new Channel(REMOTE_DESKTOP_MEDIA_PREFIX + "desktop");
    const input = new Channel(REMOTE_DESKTOP_INPUT_PREFIX + "desktop");
    peer.emit("data", video);
    peer.emit("data", input);
    expect(desktop).toHaveBeenCalledTimes(2);
    expect(desktop.mock.calls[0]?.slice(0, 4)).toEqual([
      expect.objectContaining({ ...identity, peerId: msg.peerId }),
      "desktop",
      false,
      video,
    ]);
    expect(desktop.mock.calls[1]?.[2]).toBe(true);
    expect(media.listenerCount("data")).toBe(0);
  });
  it("trickles before gathering completes, queues early ICE and never sends null to native", async () => {
    const msg = start();
    const loading = transfers.start(msg);
    const ice = { ...msg, type: "remote_file_peer_candidate" as const, candidate };
    transfers.candidate(ice);
    await loading;
    const peer = native[0]!;
    expect(peer.config.iceServers).toEqual([FILE_PEER_STUN_SERVERS[0]]);
    peer.emit("description", "offer-without-candidates", "offer");
    expect(sent).toEqual([
      { ...msg, type: "remote_file_peer_offer", offer: "offer-without-candidates" },
    ]);
    peer.emit("candidate", "a=" + candidate.candidate, "0");
    peer.emit("candidate", "a=" + candidate.candidate, "0");
    peer.emit("gathering", "complete");
    expect(sent.slice(1)).toEqual([ice, { ...ice, candidate: null }]);
    transfers.candidate({ ...ice, clientId: "wrong", candidate: null });
    transfers.candidate(ice);
    transfers.candidate({ ...ice, candidate: null });
    expect(peer.addRemoteCandidate).not.toHaveBeenCalled();
    const answer = {
      ...msg,
      type: "remote_file_peer_answer" as const,
      answer: "answer-without-candidates",
    };
    transfers.answer({ ...answer, scope: { ...scope, bindingId: "wrong" } });
    expect(peer.setRemoteDescription).not.toHaveBeenCalled();
    transfers.answer(answer);
    expect(peer.addRemoteCandidate).toHaveBeenCalledAfter(peer.setRemoteDescription);
    expect(peer.addRemoteCandidate).toHaveBeenCalledExactlyOnceWith(candidate.candidate, "0");
  });

  it("tries an alternate egress on the next WebRTC generation after an ICE timeout with srflx", async () => {
    const open = vi.spyOn(Channel.prototype, "isOpen").mockReturnValueOnce(false);
    try {
      await transfers.start(start());
      const first = native[0]!;
      first.emit("candidate", "a=candidate:2 1 UDP 1 192.0.2.1 3333 typ srflx", "0");
      first.emit("gathering", "complete");
      vi.advanceTimersByTime(FILE_PEER_SETUP_MS + 1);
      expect(first.close).toHaveBeenCalledOnce();
      await transfers.start(start());
      expect(native[1]?.config.iceServers).toEqual([FILE_PEER_STUN_SERVERS[2]]);
    } finally {
      open.mockRestore();
    }
  });

  it("rotates an unresponsive STUN only for the next generation, then retries after cooldown", async () => {
    const msg = start();
    await transfers.start(msg);
    const peer = native[0]!;
    vi.advanceTimersByTime(FILE_PEER_SETUP_MS + 1);
    expect(peer.close).not.toHaveBeenCalled();
    await transfers.start({ ...start(), scope: { ...scope, bindingId: "second" } });
    expect(native[1]?.config.iceServers).toHaveLength(1);
    expect(native[1]?.config.iceServers[0]).toBe(FILE_PEER_STUN_SERVERS[1]);
    expect(peer.close).not.toHaveBeenCalled();
    vi.advanceTimersByTime(15_001);
    await transfers.start({ ...start(), scope: { ...scope, bindingId: "third" } });
    expect(native[2]?.config.iceServers).toEqual([FILE_PEER_STUN_SERVERS[0]]);
    expect(settings).toEqual([{ minRetransmitTimeout: 450 }]);
  });

  it("cannot resurrect pending imports, renew another scope or serve after lease expiry", async () => {
    const pending = transfers.start(start());
    transfers.binding({ type: "remote_file_peer_revoke", ...identity });
    await pending;
    expect(native).toHaveLength(0);
    await transfers.start(start());
    const peer = native[0]!;
    vi.advanceTimersByTime(FILE_PEER_LEASE_MS - 1);
    transfers.binding({ type: "remote_file_peer_lease", ...identity });
    vi.advanceTimersByTime(FILE_PEER_LEASE_MS - 2);
    expect(peer.control.request({ type: "ping" })).toMatchObject({ type: "pong" });
    transfers.binding({ type: "remote_file_peer_lease", ...identity, clientId: "other" });
    vi.advanceTimersByTime(3);
    expect(peer.close).toHaveBeenCalledOnce();
    peer.control.request({ type: "metadata", sessionId: "session", path: "sample.mp4" });
    expect(peer.control.replies).toHaveLength(1);
  });

  it("retires grants and control while draining active preview, but revokes all immediately on unbind", async () => {
    await transfers.start(start());
    const peer = native[0]!;
    const preview = new Channel(DEVICE_PREVIEW_DIRECT_CHANNEL_PREFIX + "lease");
    peer.emit("data", preview);
    const grant = peer.control.request({
      type: "open",
      sessionId: "session",
      transfer: {
        direction: "download",
        path: "sample.mp4",
        version: { size: 6, mtimeMs: 0 },
      },
    });
    await transfers.start(start());
    expect(peer.close).not.toHaveBeenCalled();
    const stale = new Channel(String(grant?.channelId));
    peer.emit("data", stale);
    expect(stale.close).toHaveBeenCalledOnce();
    peer.control.request({ type: "ping" });
    expect(peer.control.replies).toHaveLength(1);
    transfers.binding({ type: "remote_file_peer_revoke", ...identity });
    expect(media.destroy).toHaveBeenCalledOnce();
    expect(preview.close).toHaveBeenCalledOnce();
    for (const p of native) expect(p.close).toHaveBeenCalledOnce();
  });

  it("never sends finish if a direct source changes during transmission", async () => {
    await transfers.start(start());
    const peer = native[0]!;
    const meta = peer.control.request({
      type: "metadata",
      sessionId: "session",
      path: "sample.mp4",
    })!;
    const grant = peer.control.request({
      type: "open",
      sessionId: "session",
      transfer: {
        direction: "download",
        path: meta.path,
        version: meta.version,
      },
    });
    const file = new Channel(String(grant?.channelId));
    file.sendMessageBinary.mockImplementationOnce(() => {
      utimesSync(join(directory, "sample.mp4"), 1, 1);
      return true;
    });
    peer.emit("data", file);
    await vi.waitFor(() => expect(file.replies.at(-1)).toMatchObject({ type: "ready", size: 6 }));
    file.emit("message", JSON.stringify({ type: "ready", size: 6 }));
    await vi.waitFor(() => expect(file.close).toHaveBeenCalled());
    expect(file.sendMessageBinary).toHaveBeenCalledOnce();
    expect(file.replies.some((msg) => msg.type === "finish")).toBe(false);
    expect(file.replies.at(-1)).toMatchObject({ type: "error", errorCode: "OPERATION_CONFLICT" });
  });

  it("checks the session, rejects same-size mtime drift, and consumes each grant at most once", async () => {
    await transfers.start(start());
    const peer = native[0]!;
    const query = { type: "metadata", sessionId: "session", path: "sample.mp4" };
    expect(peer.control.request({ ...query, sessionId: "absent" })).toMatchObject({
      errorCode: "SESSION_NOT_FOUND",
    });
    const meta = peer.control.request(query);
    expect(meta).toMatchObject({
      type: "metadata",
      version: { size: 6, mtimeMs: expect.any(Number) },
    });
    const grant = peer.control.request({
      type: "open",
      sessionId: "session",
      transfer: {
        direction: "download",
        path: meta!.path,
        version: { size: 6, mtimeMs: 1 },
        range: { start: 1, end: 3, size: 6 },
      },
    });
    const file = new Channel(String(grant?.channelId));
    peer.emit("data", file);
    const replay = new Channel(file.getLabel());
    peer.emit("data", replay);
    expect(replay.close).toHaveBeenCalledOnce();
    await vi.waitFor(() =>
      expect(file.replies).toEqual([
        { type: "error", message: "文件版本已改变", errorCode: "OPERATION_CONFLICT" },
      ]),
    );
    expect(file.sendMessageBinary).not.toHaveBeenCalled();
  });
});
