import { EventEmitter } from "node:events";
import type { Socket } from "node:net";
import { Duplex } from "node:stream";
import type { DataChannel } from "node-datachannel";
import { expect, it, vi } from "vitest";
import { forwardDirectInput } from "#src/serve/device-preview/direct-preview-input.js";

const button = { grantEpoch: 9, inputSeq: 1, input: { kind: "button", button: "home" } };

function fixture() {
  const events = new EventEmitter();
  const data = {
    isOpen: () => true,
    sendMessage: vi.fn((_message: string) => true),
    bufferedAmount: () => 0,
    close: vi.fn(),
    onClosed: (fn: () => void) => events.on("close", fn),
    onError: (fn: () => void) => events.on("error", fn),
    onMessage: (fn: () => void) => events.on("message", fn),
  };
  const writes: unknown[] = [];
  const socket = new Duplex({
    read() {},
    write(line, _encoding, done) {
      writes.push(JSON.parse(line.toString()));
      done();
    },
  });
  const lifetime = new AbortController();
  const onClose = vi.fn();
  forwardDirectInput(
    data as unknown as DataChannel,
    () => socket as unknown as Socket,
    lifetime.signal,
    onClose,
  );
  return { events, data, writes, socket, lifetime, onClose };
}

it("accepts only bounded gesture commands and returns the worker ACK over its independent channel", async () => {
  const { events, data, writes, socket, lifetime, onClose } = fixture();
  events.emit("message", JSON.stringify(button));
  expect(writes).toEqual([{ type: "serve_preview_input_event", event: button }]);
  expect(data.sendMessage).not.toHaveBeenCalled();
  const ack = {
    type: "device_preview_input_ack",
    scope: { proxyId: "p", bindingId: "b" },
    leaseId: "l",
    grantEpoch: 9,
    inputSeq: 1,
    success: true,
  };
  socket.push(JSON.stringify({ type: "preview_worker_input_ack", ack }) + "\n");
  await vi.waitFor(() => expect(data.sendMessage).toHaveBeenCalledOnce());
  expect(JSON.parse(data.sendMessage.mock.calls[0]![0])).toEqual(ack);
  lifetime.abort();
  events.emit("message", JSON.stringify(button));
  expect(writes).toHaveLength(1);
  expect(onClose).toHaveBeenCalledOnce();
  expect(socket.destroyed).toBe(true);
});

it.each([
  { input: { kind: "text", text: "private" } },
  { grantEpoch: 0 },
  { leaseId: "other" },
  { type: "device_preview_input_grant" },
  { input: { kind: "orientation", orientation: "other" } },
])("rejects unauthorised direct input fields %j before IPC", (change) => {
  const { events, writes, onClose } = fixture();
  events.emit("message", JSON.stringify({ ...button, ...change }));
  expect(writes).toHaveLength(0);
  expect(onClose).toHaveBeenCalledOnce();
});

it("keeps at most 32 unconfirmed events in the IPC bridge", () => {
  const { events, writes, onClose } = fixture();
  for (let inputSeq = 1; inputSeq <= 33; inputSeq++)
    events.emit("message", JSON.stringify({ ...button, inputSeq }));
  expect(writes).toHaveLength(32);
  expect(onClose).toHaveBeenCalledOnce();
});
