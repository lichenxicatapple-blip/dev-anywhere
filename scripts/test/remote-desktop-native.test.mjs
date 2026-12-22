import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, before, after } from "node:test";
import { inflateSync } from "node:zlib";

const source = fileURLToPath(
  new URL("../../apps/proxy/assets/macos/rfb-vt-bridge.swift", import.meta.url),
);
const max = 2 * 1024 * 1024;
function readFrom(stream) {
  const iterator = stream[Symbol.asyncIterator]();
  let pending = Buffer.alloc(0);
  return async (n) => {
    while (pending.length < n) {
      const { done, value } = await iterator.next();
      assert(!done, "unexpected EOF from native fixture");
      pending = Buffer.concat([pending, value]);
    }
    const bytes = pending.subarray(0, n);
    pending = pending.subarray(n);
    return bytes;
  };
}
function records(stream) {
  const read = readFrom(stream);
  return async (expected) => {
    let text = "";
    for (let i = 0; i < 4096; i++) {
      const c = (await read(1))[0];
      if (c === 10) break;
      text += String.fromCharCode(c);
    }
    const header = JSON.parse(text);
    const { type } = header;
    if (expected) assert.equal(type, expected, JSON.stringify(header));
    assert(header.bytes <= max);
    const body = await read(header.bytes);
    const nals = Array.from(
      body.toString("hex").matchAll(/00000001(..)/gu),
      (m) => Number.parseInt(m[1], 16) & 31,
    );
    if (type === "configuration") {
      assert(nals.includes(7) && nals.includes(8));
      assert(!nals.includes(5));
    } else if (type === "frame") {
      assert(!nals.includes(7) && !nals.includes(8));
      assert.equal(nals.includes(5), header.keyframe);
      assert(header.durationMs > 0 && header.durationMs <= 66);
    }
    return { header, body };
  };
}
function launch(t, file, args = []) {
  const child = spawn(file, args, { stdio: ["pipe", "pipe", "inherit", "pipe", "pipe"] });
  const guard = setTimeout(() => child.kill("SIGKILL"), 15_000);
  t.after(() => {
    clearTimeout(guard);
    if (child.exitCode === null) child.kill("SIGKILL");
  });
  return { child, record: records(child.stdout), exit: once(child, "exit") };
}
function be(n, size = 4) {
  const b = Buffer.alloc(size);
  b.writeUIntBE(n < 0 ? n + 2 ** (size * 8) : n, 0, size);
  return b;
}
const dimensions = (w, h) => Buffer.concat([be(w, 2), be(h, 2)]);
const rect = (w, h, format = 0) =>
  Buffer.concat([Buffer.from([0, 0, 0, 1]), Buffer.alloc(4), dimensions(w, h), be(format)]);
describe("macOS desktop helper", { skip: process.platform !== "darwin" }, () => {
  let dir, file, fixture;
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "da-rfb-"));
    file = join(dir, "native");
    fixture = join(dir, "socketpair");
    const build = (output, flags) =>
      execFileSync(
        "/usr/bin/swiftc",
        [
          "-swift-version",
          "5",
          "-module-cache-path",
          join(dir, "modules"),
          ...flags,
          source,
          "-o",
          output,
        ],
        { timeout: 90_000 },
      );
    build(file, ["-O"]);
    build(fixture, ["-D", "RFB_SOCKETPAIR_TEST"]);
  });
  after(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });
  it("encodes distinct configuration and IDR records and accepts another forced IDR", async (t) => {
    const { record, exit } = launch(t, file, ["--smoke"]);
    await record("size");
    await record("configuration");
    assert((await record("frame")).header.keyframe);
    await record("frame");
    await record("configuration");
    assert((await record("frame")).header.keyframe);
    await record("complete");
    assert.equal((await exit)[0], 0);
  });
  it("never promotes missed P frames and fails only on consecutive encoder errors", async (t) => {
    const steps = [
      "frame",
      ...Array(7).fill("drop"),
      "error",
      "error",
      "drop",
      "error",
      "error",
      "frame",
      "error",
      "error",
      "error",
    ];
    const { record, exit } = launch(t, fixture, ["--test-recovery", ...steps]);
    for (let i = 0; i < steps.length - 1; i++) {
      assert.equal((await record("recovery")).header.needsIDR, false);
    }
    const { header } = await record("error");
    assert.equal(header.code, "encoder_unavailable");
    assert.equal(header.stage, "encode");
    assert.equal(header.osStatus, -12903);
    assert.equal((await exit)[0], 1);
  });
  it("allows five seconds of IDR drops and resets the budget after an emitted IDR", async (t) => {
    const { record, exit } = launch(t, fixture, [
      "--test-recovery",
      ...Array(4).fill("drop"),
      "frame",
      "resync",
      ...Array(5).fill("drop"),
    ]);
    for (let second = 0; second < 10; second++) {
      assert.equal((await record("recovery")).header.needsIDR, second !== 4);
    }
    const { header } = await record("error");
    assert.equal(header.code, "encoder_unavailable");
    assert.equal(header.stage, "idr_timeout");
    assert.equal(header.osStatus, 0);
    assert.equal((await exit)[0], 1);
  });
  it("exits on parent EOF even when the frame reader is blocked", async (t) => {
    const { child, record, exit } = launch(t, file, ["--eof-smoke"]);
    await record("waiting");
    const start = Date.now();
    child.stdin.end();
    assert.equal((await exit)[0], 0);
    assert(Date.now() - start < 1500);
  });
  it("refuses servers offering only None or classic VNC", async (t) => {
    const { child, record, exit } = launch(t, fixture);
    const socket = child.stdio[4];
    socket.write(Buffer.concat([Buffer.from("RFB 003.008\n"), Buffer.from([2, 1, 2])]));
    assert.equal((await record("error")).header.code, "unsupported_server");
    assert.equal((await exit)[0], 1);
  });
  function consoleFixture(t, initial = {}, args = []) {
    const path = join(mkdtempSync(join(dir, "console-")), "console.json");
    const set = (patch) => {
      writeFileSync(
        path + ".tmp",
        JSON.stringify({
          kCGSSessionOnConsoleKey: true,
          kCGSessionLoginDoneKey: true,
          kCGSSessionUserNameKey: "fixture",
          CGSSessionUniqueSessionUUID: "console-A",
          ...patch,
        }),
      );
      renameSync(path + ".tmp", path);
    };
    set(initial);
    return { ...launch(t, fixture, [path, ...args]), set };
  }
  async function handshake({ child, record }, result = 0, size = dimensions(640, 480)) {
    const socket = child.stdio[4];
    const read = readFrom(socket);
    const command = (value) => child.stdin.write(JSON.stringify(value) + "\n");
    socket.write("RFB 003.889\n");
    assert.equal((await read(12)).toString(), "RFB 003.008\n");
    socket.write(Buffer.from([3, 1, 2, 30]));
    assert.equal((await read(1))[0], 30);
    socket.write(Buffer.concat([dimensions(2, 128), Buffer.alloc(256, 42)]));
    const challenge = await record("challenge");
    assert.equal(challenge.header.generator, 2);
    assert.equal(challenge.body.length, 256);
    // No real identity, password, system clipboard or screen is used.
    child.stdio[3].end(Buffer.alloc(256, 7));
    assert.deepEqual(await read(256), Buffer.alloc(256, 7));
    socket.write(be(result));
    if (result) return;
    assert.equal((await read(1))[0], 1);
    socket.write(Buffer.concat([size, Buffer.alloc(20)]));
    assert.equal((await read(20))[0], 0);
    assert.equal((await read(20))[0], 2);
    await record("ready");
    return { socket, read, command };
  }
  for (const hd of [false, true]) {
    it(`delivers the last static update after a high-detail 1080p burst (hd=${hd})`, async (t) => {
      const ctx = consoleFixture(t, {}, ["--trace-encoder"]);
      const { socket, read, command } = await handshake(ctx, 0, dimensions(1920, 1080));
      command({ type: "capture", hd, generation: 1 });
      const { header: size } = await ctx.record("size");
      if (!size.hardware) {
        ctx.child.stdin.end();
        await ctx.exit;
        return t.skip("VideoToolbox hardware rate control unavailable");
      }
      assert.deepEqual([size.width, size.height], hd ? [1920, 1080] : [1280, 720]);
      const { header: settings } = await ctx.record("settings");
      assert.equal(settings.interval, 1 / 60);
      assert.equal(settings.fps, 60);
      assert.equal(settings.gop, 600);
      assert.equal(settings.bitrate, hd ? 3_500_000 : 1_500_000);
      const pixels = Buffer.alloc(1920 * 1080 * 4, 128);
      const words = new Uint32Array(pixels.buffer, pixels.byteOffset, 1920 * 1080);
      const header = rect(1920, 1080);
      async function picture(requestedIDR) {
        let packet = await ctx.record();
        let drops = 0;
        while (packet.header.type === "attempt") {
          assert.equal(packet.header.requestedIDR, requestedIDR);
          assert(packet.header.dropped);
          drops++;
          packet = await ctx.record();
        }
        const config = packet.header.type === "configuration";
        const output = config ? await ctx.record("frame") : packet;
        assert.equal(output.header.type, "frame", JSON.stringify(output.header));
        assert.equal(output.header.keyframe, config);
        assert.equal((await ctx.record("attempt")).header.requestedIDR, requestedIDR);
        if (requestedIDR) assert(config);
        return drops;
      }
      let totalDrops = 0;
      for (let frame = 0; frame < 24; frame++) {
        assert.deepEqual((await read(10)).subarray(0, 2), Buffer.from([3, frame ? 1 : 0]));
        // Switch from a plain lock screen to deterministic, changing BGRA detail.
        if (frame) {
          let seed = frame;
          for (let i = 0; i < words.length; i++) {
            seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
            words[i] = 0xff000000 | (seed >>> 8);
          }
        }
        socket.write(header);
        socket.write(pixels);
        // No more input until this surface is actually emitted. A rate-control
        // drop must retry even when the last desktop update is followed by silence.
        const drops = await picture(frame === 0);
        if (frame) totalDrops += drops;
        if (frame >= 12 && drops && totalDrops >= 3) {
          t.diagnostic(`Delivered ${frame} updates through ${totalDrops} rate-control drops`);
          break;
        }
      }
      // On a static screen an explicit resync must still produce a fresh pair.
      command({ type: "resync" });
      await picture(true);
      ctx.child.stdin.end();
      assert.equal((await ctx.exit)[0], 0);
    });
  }
  it("requires real ARD acceptance even for an already locked console", async (t) => {
    const ctx = consoleFixture(t, { CGSSessionScreenIsLocked: true });
    await handshake(ctx, 1);
    assert.equal((await ctx.record("error")).header.code, "auth_failed");
    assert.equal((await ctx.exit)[0], 1);
  });
  it("allows a fresh login at the lock screen, then ends on relock after an observed unlock", async (t) => {
    const ctx = consoleFixture(t, { CGSSessionScreenIsLocked: true });
    const { command, read } = await handshake(ctx);
    command({ type: "capture", hd: false, generation: 1 });
    assert.equal((await read(10))[0], 3);
    await ctx.record("size");
    const typeKey = (serial) =>
      command({ type: "input", serial, input: { kind: "shortcut", keys: [65] } });
    typeKey(1);
    assert.equal((await ctx.record("ack")).header.ok, true);
    await read(16);
    ctx.set({}); // unlocked macOS omits the lock key
    typeKey(2);
    assert.equal((await ctx.record("ack")).header.ok, true);
    await read(16);
    ctx.set({ CGSSessionScreenIsLocked: true });
    typeKey(3);
    assert.equal((await ctx.record("error")).header.code, "locked");
    assert.equal((await ctx.exit)[0], 1);
  });
  it("detects a lock even on a paused, idle desktop with no input", async (t) => {
    const ctx = consoleFixture(t);
    await handshake(ctx);
    ctx.set({ CGSSessionScreenIsLocked: true });
    assert.equal((await ctx.record("error")).header.code, "locked");
    assert.equal((await ctx.exit)[0], 1);
  });
  it("rejects a different session UUID during authentication before sending the response", async (t) => {
    const ctx = consoleFixture(t);
    const socket = ctx.child.stdio[4];
    const read = readFrom(socket);
    socket.write(
      Buffer.concat([
        Buffer.from("RFB 003.889\n"),
        Buffer.from([1, 30]),
        dimensions(2, 128),
        Buffer.alloc(256, 42),
      ]),
    );
    await ctx.record("challenge");
    await read(13);
    ctx.set({ CGSSessionUniqueSessionUUID: "console-B" });
    ctx.child.stdio[3].end(Buffer.alloc(256, 7));
    assert.equal((await ctx.record("error")).header.code, "locked");
    assert.equal((await ctx.exit)[0], 1);
    await assert.rejects(read(1), /unexpected EOF/);
  });
  for (const [key, value] of Object.entries({
    kCGSSessionOnConsoleKey: false,
    kCGSessionLoginDoneKey: false,
    kCGSSessionUserNameKey: "other-user",
    CGSSessionUniqueSessionUUID: "",
  })) {
    it(`does not start locked-screen authentication with invalid ${key}`, async (t) => {
      const ctx = consoleFixture(t, { CGSSessionScreenIsLocked: true, [key]: value });
      ctx.child.stdio[4].write(Buffer.concat([Buffer.from("RFB 003.889\n"), Buffer.from([1, 30])]));
      assert.equal((await ctx.record("error")).header.code, "locked");
      assert.equal((await ctx.exit)[0], 1);
    });
  }
  it("does not provide a pending paste when the console user changes", async (t) => {
    const ctx = consoleFixture(t);
    const { command, socket, read } = await handshake(ctx);
    command({ type: "capture", hd: false, generation: 1 });
    await ctx.record("size");
    await read(10);
    const header = Buffer.from([3, 0, 0, 0]);
    socket.write(Buffer.concat([header, be(-8), be(0x19000001), be(0)]));
    assert.equal((await ctx.record("clipboard")).header.utf8, true);
    await read(16);
    command({ type: "input", serial: 1, input: { kind: "text", text: "测试", clipboard: true } });
    assert.equal((await read(12)).readUInt32BE(8), 0x08000001);
    ctx.set({ kCGSSessionUserNameKey: "other-user" });
    socket.write(Buffer.concat([header, be(-4), be(0x02000001)]));
    assert.equal((await ctx.record("error")).header.code, "locked");
    assert.equal((await ctx.exit)[0], 1);
    await assert.rejects(read(1), /unexpected EOF/);
  });
  it("uses a socketpair for ARD framing, incremental updates, resize, input release and UTF-8 paste", async (t) => {
    const ctx = launch(t, fixture);
    const { child, record, exit } = ctx;
    const { socket, read, command } = await handshake(ctx);
    command({ type: "capture", hd: false, generation: 1 });
    assert.deepEqual((await read(10)).subarray(0, 2), Buffer.from([3, 0]));
    socket.write(Buffer.concat([rect(640, 480), Buffer.alloc(640 * 480 * 4, 123)]));
    assert.equal((await record("size")).header.width, 640);
    await record("configuration");
    await record("frame");
    assert.deepEqual((await read(10)).subarray(0, 2), Buffer.from([3, 1]));
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(child.stdout.readableLength, 0);
    command({ type: "resync" });
    assert.equal((await record("configuration")).header.generation, 1);
    assert.equal((await record("frame")).header.generation, 1);
    // Updating the profile while a static incremental request is still
    // outstanding must yield a fresh, complete IDR without a second socket.
    command({ type: "capture", hd: true, generation: 2 });
    assert.equal((await record("size")).header.generation, 2);
    assert.equal((await record("configuration")).header.generation, 2);
    const next = (await record("frame")).header;
    assert.equal(next.generation, 2);
    assert(next.keyframe);
    socket.write(rect(480, 640, -223));
    assert.equal((await read(10))[1], 0);
    socket.write(Buffer.concat([rect(480, 640), Buffer.alloc(640 * 480 * 4, 10)]));
    assert.equal((await record("size")).header.height, 640);
    await record("configuration");
    await record("frame");
    assert.equal((await read(10))[1], 1);

    let seq = 0;
    async function input(payload) {
      command({ type: "input", input: payload, serial: ++seq });
      const { header } = await record("ack");
      assert.equal(header.serial, seq);
      assert.equal(header.ok, true);
    }
    await input({ kind: "pointer", x: 1, y: 1, buttons: 1 });
    assert.deepEqual(await read(6), Buffer.concat([Buffer.from([5, 1]), dimensions(479, 639)]));
    await input({ kind: "key", keysym: 0xffe7, down: true });
    assert.equal((await read(8))[1], 1);
    await input({ kind: "release" });
    assert.equal((await read(8))[1], 0);
    assert.equal((await read(6))[1], 0);

    // No local paste is inferred from an unsolicited server clipboard update.
    const clipboardHeader = Buffer.from([3, 0, 0, 0]);
    socket.write(Buffer.concat([clipboardHeader, be(16385), Buffer.alloc(16385)]));
    socket.write(Buffer.concat([clipboardHeader, be(-8), be(0x11000001), be(65535)]));
    assert.equal((await record("clipboard")).header.utf8, true);
    assert.equal((await read(16))[0], 6);
    await input({ kind: "text", text: "中文\n第二行", clipboard: true });
    const header = await read(8);
    assert.equal(header[0], 6);
    const bytes = await read(-header.readInt32BE(4));
    assert.equal(bytes.readUInt32BE(0), 0x10000001);
    const text = inflateSync(bytes.subarray(4));
    assert.equal(text.subarray(4).toString(), "中文\r\n第二行\0");
    const chord = await read(32);
    assert.deepEqual(
      [0, 8, 16, 24].map((i) => chord.readUInt32BE(i + 4)),
      [0xffe7, 118, 118, 0xffe7],
    );
    socket.write(Buffer.concat([clipboardHeader, be(-8), be(0x19000001), be(0)]));
    assert.equal((await record("clipboard")).header.utf8, true);
    assert.equal((await read(16)).readUInt32BE(8), 0x03000001);
    command({
      type: "input",
      serial: ++seq,
      input: { kind: "text", text: "批准", clipboard: true },
    });
    assert.equal((await read(12)).readUInt32BE(8), 0x08000001);
    socket.write(Buffer.concat([clipboardHeader, be(-4), be(0x02000001)]));
    assert.equal((await record("ack")).header.ok, true);
    const upload = await read(-(await read(8)).readInt32BE(4));
    assert.equal(inflateSync(upload.subarray(4)).subarray(4).toString(), "批准\0");
    await read(32);
    // A partial rectangle blocks the frame reader. Lifetime EOF still wins.
    socket.write(rect(480, 640));
    child.stdin.end();
    assert.equal((await exit)[0], 0);
  });
});
