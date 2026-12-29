import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DesktopCipher,
  RemoteDesktopInputAckSchema,
  type RemoteDesktopDirectInput,
  type RemoteDesktopInputAck,
} from "@dev-anywhere/shared";
import { DevicePreviewInputRoute, OrderedInputRoute } from "./device-preview-input-route";

const scope = { bindingId: "binding", proxyId: "proxy" };
const event = { grantEpoch: 2, inputSeq: 1, input: { kind: "button", button: "home" } } as const;
const ack = {
  type: "device_preview_input_ack",
  scope,
  leaseId: "l",
  grantEpoch: 2,
  inputSeq: 1,
  success: true,
} as const;

class InputChannel extends EventTarget {
  readyState = "open";
  close = vi.fn(() => {
    this.readyState = "closed";
    this.dispatchEvent(new Event("close"));
  });
  send = vi.fn();
  receive(message: unknown) {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(message) }));
  }
}
function fixture() {
  const route = new DevicePreviewInputRoute(scope, "l");
  const channel = new InputChannel();
  route.authorize(2);
  route.attach(channel as unknown as RTCDataChannel);
  const abort = new AbortController();
  const send = vi.fn(async (inputSeq: number) => ({ ...ack, inputSeq }));
  const input = (inputSeq: number, text = false) =>
    route.send(
      { ...event, inputSeq, input: text ? { kind: "text", text: "clipboard" } : event.input },
      abort.signal,
      () => send(inputSeq),
    );
  return { route, channel, abort, send, input };
}

describe("ordered device input", () => {
  afterEach(() => vi.useRealTimers());
  it("seals ordered desktop keys and falls back through the binding on an unauthenticated ACK", async () => {
    const secret = await crypto.subtle.importKey(
      "raw",
      crypto.getRandomValues(new Uint8Array(32)),
      "HKDF",
      false,
      ["deriveKey"],
    );
    const web = new DesktopCipher(secret, scope.bindingId, "l", "c2p");
    const proxy = new DesktopCipher(secret, scope.bindingId, "l", "p2c");
    const route = new OrderedInputRoute<RemoteDesktopDirectInput, RemoteDesktopInputAck>(
      scope,
      "l",
      RemoteDesktopInputAckSchema,
      web,
    );
    const channel = new InputChannel();
    const signal = new AbortController().signal;
    const key = {
      displayGeneration: 1,
      grantEpoch: 2,
      inputSeq: 1,
      input: { kind: "key", keysym: 0xffe9, down: true },
    } as const;
    const receipt = { scope, leaseId: "l", grantEpoch: 2, inputSeq: 1, success: true };
    const fallback = vi.fn(async () => ({ ...receipt, inputSeq: 2 }));
    route.authorize(2);
    route.attach(channel as unknown as RTCDataChannel);
    const first = route.send(key, signal, fallback);
    const release = { ...key, inputSeq: 2, input: { ...key.input, down: false } };
    const second = route.send(release, signal, fallback);
    await vi.waitFor(() => expect(channel.send).toHaveBeenCalledTimes(2));
    for (const [index, expected] of [key, release].entries()) {
      const wire = channel.send.mock.calls[index]![0];
      expect(wire).not.toContain("keysym");
      expect(await proxy.openInput(wire)).toEqual(expected);
    }
    channel.dispatchEvent(new MessageEvent("message", { data: await proxy.sealInput(receipt) }));
    await expect(first).resolves.toEqual(receipt);
    expect(fallback).not.toHaveBeenCalled();
    channel.receive({ ...receipt, inputSeq: 2, success: false });
    await expect(second).resolves.toMatchObject({ inputSeq: 2, success: true });
    expect(fallback).toHaveBeenCalledOnce();
    expect(channel.close).toHaveBeenCalledOnce();
    route.close();
  });
  it("sends hot events without WS and ignores stale identities and epochs", async () => {
    const { channel, input, send } = fixture();
    const key = input(1);
    expect(JSON.parse(channel.send.mock.calls[0]![0])).toEqual(event);
    for (const patch of [
      { scope: { ...scope, bindingId: "old" } },
      { leaseId: "other" },
      { grantEpoch: 1 },
    ]) {
      channel.receive({ ...ack, ...patch, success: false, error: "stale", errorCode: "UNKNOWN" });
    }
    channel.receive(ack);
    expect(await key).toEqual(ack);
    expect(send).not.toHaveBeenCalled();
  });
  it("gates WS text and later commands behind direct events without blocking same-route moves", async () => {
    const { channel, input, send } = fixture();
    const all = [input(1), input(2), input(3, true), input(4)];
    expect(channel.send).toHaveBeenCalledTimes(2);
    expect(send).not.toHaveBeenCalled();
    channel.receive({ ...ack, inputSeq: 2 });
    expect(send).not.toHaveBeenCalled();
    channel.receive(ack);
    expect(send.mock.calls).toEqual([[3], [4]]);
    await Promise.all(all);
    const key = input(5);
    channel.receive({ ...ack, inputSeq: 5 });
    await key;
    expect(channel.send).toHaveBeenCalledTimes(3);
  });
  it("retries only unconfirmed sequences over WS in order when direct ACKs disappear", async () => {
    vi.useFakeTimers();
    const { channel, input, send } = fixture();
    const pending = Promise.all([input(1), input(2), input(3), input(4, true)]);
    channel.receive(ack);
    await vi.advanceTimersByTimeAsync(849);
    expect(send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect((await pending).map((x) => x.inputSeq)).toEqual([1, 2, 3, 4]);
    expect(send.mock.calls).toEqual([[2], [3], [4]]);
    expect(channel.close).toHaveBeenCalledTimes(1);
    await input(5);
    expect(send).toHaveBeenLastCalledWith(5);
  });
  it("never replays a revoked or cancelled request, including after a new grant", async () => {
    const { route, input, channel, abort, send } = fixture();
    const pending = Promise.allSettled([input(1), input(2, true)]);
    route.revoke(2);
    expect((await pending).every((x) => x.status === "rejected")).toBe(true);
    route.authorize(3);
    await expect(input(3)).rejects.toThrow("控制权");
    const last = route.send({ ...event, grantEpoch: 3 }, abort.signal, () => send(1));
    route.revoke(2);
    abort.abort();
    channel.close();
    await expect(last).rejects.toMatchObject({ name: "AbortError" });
    expect(send).not.toHaveBeenCalled();
  });
});
