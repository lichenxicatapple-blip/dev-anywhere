import assert from "node:assert/strict";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import test from "node:test";
import { attachPreviewUdp } from "./device-preview-udp.mjs";

const nominated = { id: "pair-A", changes: 1, iceState: "succeeded", verified: true, failed: [] };
const checking = {
  ...nominated,
  iceState: "in-progress",
  verified: false,
  failed: ["iceSucceeded"],
};

async function sample(t, observations) {
  const origin = "http://127.0.0.1";
  const frame = { url: () => origin };
  let openBridge,
    id,
    reads = 0;
  const page = {
    exposeBinding: async (_, fn) => {
      openBridge = fn;
    },
    addInitScript: async () => {},
    mainFrame: () => frame,
    evaluate: async () => {
      if (++reads === 2) await echo(); // Extra traffic after steady-state counters froze.
      return { [id]: observations.shift() ?? checking };
    },
  };
  const udp = await attachPreviewUdp(page, origin, 3, 0);
  t.after(() => udp.close());
  const proxy = createSocket("udp4"),
    browser = createSocket("udp4");
  for (const socket of [proxy, browser]) {
    t.after(() => socket.close());
    socket.bind(0, "127.0.0.1");
    await once(socket, "listening");
  }
  const peer = await openBridge({ frame }, [proxy.address()]);
  id = peer.id;
  proxy.on("message", (data, remote) => proxy.send(data, remote.port, remote.address));
  const payload = Buffer.alloc(48);
  payload.writeUInt32BE(0x2112a442, 4);
  async function echo() {
    const response = once(browser, "message", { signal: AbortSignal.timeout(1000) });
    browser.send(payload, peer.browserPort, peer.address);
    assert.deepEqual((await response)[0], payload);
  }
  await udp.startSample();
  await echo();
  return udp.finishSample({}, { [id]: 1 }, 1, 0);
}

test("a temporary ICE check on the same nominated pair keeps the original sample", async (t) => {
  const {
    active: [result],
  } = await sample(t, [nominated, checking, nominated]);
  assert.equal(result.iceRechecks, 1);
  assert.equal(result.up.packets, 1);
  assert.equal(result.down.packets, 1);
  assert.equal(result.up.bytes, 48);
});

test("a changed pair cannot become valid during an ICE recheck", async (t) => {
  await assert.rejects(
    sample(t, [nominated, checking, { ...nominated, id: "pair-B", changes: 2 }, nominated]),
    (error) =>
      error.message.includes("selectedPairChanged") &&
      error.message.includes("selectionCountChanged"),
  );
});

test("a timed-out or failed check never verifies the sample", async (t) => {
  await assert.rejects(sample(t, [nominated, checking]), /end\.iceSucceeded/);
  await assert.rejects(
    sample(t, [nominated, { ...checking, iceState: "failed" }, nominated]),
    (error) =>
      error.message.includes('"iceRechecks":0') &&
      error.message.includes('"iceStateAtEnd":"failed"'),
  );
});
