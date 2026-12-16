import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import {
  DELEGATION_ACK_BYTES,
  DELEGATION_CHUNK_BYTES,
  DELEGATION_STREAM_PREFIX,
  DELEGATION_WINDOW_BYTES,
  decodeFileStreamFrame,
  encodeFileStreamFrame,
} from "@dev-anywhere/shared";
import { DelegationFileRoutes } from "../delegation-file-routes.js";

function endpoint() {
  const send = vi.fn<(frame: string | Buffer) => void>();
  return {
    socket: { readyState: WebSocket.OPEN, send } as unknown as WebSocket,
    send,
    last: () => JSON.parse(send.mock.lastCall![0].toString()),
  };
}

function setup(size = DELEGATION_WINDOW_BYTES * 2) {
  const routes = new DelegationFileRoutes();
  const source = endpoint(),
    destination = endpoint(),
    a = endpoint(),
    b = endpoint();
  const progress = vi.fn();
  const current = vi.fn(() => true);
  routes.connected(source.socket, a.socket);
  routes.connected(destination.socket, b.socket);
  const deliveryId = randomUUID();
  routes.authorize(deliveryId, {
    source: source.socket,
    destination: destination.socket,
    current,
    progress,
    files: [{ fileName: "file.dat", mtimeMs: 1, size }],
  });
  const streamId = DELEGATION_STREAM_PREFIX + randomUUID();
  const open = { type: "agent_delegate_file_open", deliveryId, streamId, index: 0 } as const;
  const ack = (offset: number) => ({ type: "agent_delegate_file_ack", streamId, offset }) as const;
  const data = (sequence: number, length = DELEGATION_CHUNK_BYTES, socket = a.socket) => {
    const buffer = Buffer.from(encodeFileStreamFrame(streamId, sequence, Buffer.alloc(length)));
    routes.binary(socket, decodeFileStreamFrame(buffer)!, buffer);
    return buffer;
  };
  return {
    routes,
    source,
    destination,
    a,
    b,
    progress,
    current,
    open,
    ack,
    data,
    streamId,
    deliveryId,
  };
}

describe("delegation file routing", () => {
  it("counts only fresh target progress and fences late direct receipts when the Relay open wins", () => {
    const { routes, source, destination, deliveryId, progress, a, b, open, ack } = setup(100);
    const peer = { deliveryId, peerId: randomUUID() };
    const offer = { type: "agent_delegate_peer_offer", ...peer, offer: "offer" } as const;
    routes.signal(source.socket, offer);
    routes.signal(destination.socket, {
      type: "agent_delegate_peer_answer",
      ...peer,
      answer: "answer",
    });
    const report = { type: "agent_delegate_peer_progress", ...peer, index: 0, offset: 50 } as const;
    routes.signal(source.socket, report);
    routes.signal(b.socket, report);
    routes.signal(destination.socket, { ...report, index: 1 });
    routes.signal(destination.socket, { ...report, offset: 101 });
    expect(progress).not.toHaveBeenCalled();
    routes.signal(destination.socket, report);
    routes.signal(destination.socket, report);
    routes.signal(destination.socket, { ...report, offset: 40 });
    expect(progress).toHaveBeenCalledOnce();
    routes.handle(a.socket, open);
    expect(destination.last()).toEqual({ type: "agent_delegate_peer_close", ...peer });
    expect(b.last()).toEqual(open);
    routes.signal(destination.socket, { type: "agent_delegate_peer_published", ...peer, index: 0 });
    routes.signal(source.socket, offer);
    expect(routes.complete(deliveryId)).toBe(false);
    expect(progress).toHaveBeenCalledOnce();
    routes.handle(b.socket, ack(60));
    expect(a.last()).toEqual(ack(60));
    expect(progress).toHaveBeenCalledTimes(2);
    routes.revoke(deliveryId);
  });

  it("isolates file sockets, control sockets, and unrelated deliveries", () => {
    const { routes, a, b, source, destination, open, ack, data, progress } = setup();
    const outsider = endpoint();
    for (const socket of [source.socket, b.socket, outsider.socket]) routes.handle(socket, open);
    routes.handle(a.socket, { ...open, deliveryId: "another" });
    expect(b.send).not.toHaveBeenCalled();
    routes.handle(a.socket, open);
    expect(b.last()).toEqual(open);
    routes.handle(a.socket, ack(0));
    routes.handle(outsider.socket, ack(0));
    expect(a.send).not.toHaveBeenCalled();
    routes.handle(b.socket, ack(0));
    expect(a.last()).toEqual(ack(0));
    data(0, 10, b.socket);
    data(0, 10, outsider.socket);
    expect(b.send).toHaveBeenCalledOnce();
    const frame = data(0);
    expect(b.send.mock.lastCall![0]).toBe(frame);
    expect(progress).not.toHaveBeenCalled();
    expect(source.send).not.toHaveBeenCalled();
    expect(destination.send).not.toHaveBeenCalled();
  });

  it("allows a bounded credit window, renews only on advancing destination ACKs and never pauses the shared socket", () => {
    const { routes, a, b, open, ack, data, progress, streamId, deliveryId } = setup();
    routes.handle(a.socket, open);
    routes.handle(b.socket, ack(0));
    const full = DELEGATION_WINDOW_BYTES / DELEGATION_CHUNK_BYTES;
    const more = DELEGATION_ACK_BYTES / DELEGATION_CHUNK_BYTES;
    for (let n = 0; n < full; n++) data(n);
    expect(b.send).toHaveBeenCalledTimes(1 + full);
    expect(progress).not.toHaveBeenCalled();
    for (const offset of [DELEGATION_ACK_BYTES, DELEGATION_ACK_BYTES, 1])
      routes.handle(b.socket, ack(offset));
    expect(progress).toHaveBeenCalledOnce();
    expect(a.send).toHaveBeenCalledTimes(2);
    for (let n = full; n < full + more; n++) data(n);
    expect(b.send).toHaveBeenCalledTimes(1 + full + more);
    data(full + more, 1);
    expect(a.last()).toEqual({ type: "agent_delegate_file_reset", streamId, retryable: false });
    expect(b.last()).toEqual(a.last());
    expect(routes.complete(deliveryId)).toBe(false);
  });

  it.each(["future-ack", "sequence-gap", "oversize", "stale-control", "before-open-ack"])(
    "rejects %s without forwarding invalid data",
    (error) => {
      const { routes, a, b, current, open, ack, data, progress } = setup();
      routes.handle(a.socket, open);
      if (error !== "before-open-ack") routes.handle(b.socket, ack(0));
      if (error === "stale-control") current.mockReturnValue(false);
      if (error === "future-ack") routes.handle(b.socket, ack(1));
      else
        data(
          error === "sequence-gap" ? 1 : 0,
          error === "oversize" ? DELEGATION_CHUNK_BYTES + 1 : DELEGATION_CHUNK_BYTES,
        );
      expect(progress).not.toHaveBeenCalled();
      expect(a.last()).toMatchObject({ type: "agent_delegate_file_reset", retryable: false });
      expect(b.last()).toEqual(a.last());
    },
  );

  it("fences a replaced socket, resumes beyond the last ACK, and counts a replayed saved receipt once", () => {
    const { routes, destination, a, b, open, ack, data, progress, deliveryId, streamId } =
      setup(100);
    routes.handle(a.socket, open);
    routes.handle(b.socket, ack(0));
    data(0, 100);
    routes.handle(b.socket, ack(50));
    const replacement = endpoint();
    routes.connected(destination.socket, replacement.socket);
    routes.disconnected(destination.socket, b.socket);
    expect(a.last()).toEqual({ type: "agent_delegate_file_reset", streamId, retryable: true });
    const recovered = DELEGATION_STREAM_PREFIX + randomUUID();
    routes.handle(a.socket, { ...open, streamId: recovered });
    routes.handle(b.socket, { ...ack(100), streamId: recovered });
    routes.handle(replacement.socket, ack(100));
    expect(progress).toHaveBeenCalledOnce();
    routes.handle(replacement.socket, { ...ack(100), streamId: recovered });
    expect(progress).toHaveBeenCalledTimes(2);
    const finish = { type: "agent_delegate_file_finish", streamId: recovered } as const;
    const saved = { type: "agent_delegate_file_saved", streamId: recovered } as const;
    routes.handle(replacement.socket, saved);
    expect(routes.complete(deliveryId)).toBe(false);
    routes.handle(a.socket, finish);
    routes.handle(replacement.socket, saved);
    expect(routes.complete(deliveryId)).toBe(true);
    expect(progress).toHaveBeenCalledTimes(3);
    const retry = DELEGATION_STREAM_PREFIX + randomUUID();
    routes.handle(a.socket, { ...open, streamId: retry });
    routes.handle(replacement.socket, { ...ack(100), streamId: retry });
    routes.handle(a.socket, { ...finish, streamId: retry });
    routes.handle(replacement.socket, { ...saved, streamId: retry });
    expect(a.last()).toEqual({ ...saved, streamId: retry });
    expect(progress).toHaveBeenCalledTimes(3);
    expect(routes.complete(deliveryId)).toBe(true);
    routes.revoke(deliveryId);
    replacement.send.mockClear();
    routes.handle(a.socket, open);
    expect(replacement.send).not.toHaveBeenCalled();
  });
});
