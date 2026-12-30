import assert from "node:assert/strict";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, before, after } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { inflateSync } from "node:zlib";

const source = fileURLToPath(
  new URL("../../apps/proxy/assets/macos/rfb-vt-bridge.swift", import.meta.url),
);
const unicodeSource = fileURLToPath(
  new URL("../../apps/proxy/assets/macos/desktop-unicode-input.swift", import.meta.url),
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
function records(stream, read = readFrom(stream)) {
  return async (expected) => {
    let text = "";
    for (let i = 0; i < 4096; i++) {
      const c = (await read(1))[0];
      if (c === 10) break;
      text += String.fromCharCode(c);
    }
    const header = JSON.parse(Buffer.from(text, "latin1").toString("utf8"));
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
  let dir, file, fixture, unicodeFixture;
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "da-rfb-"));
    file = join(dir, "native");
    fixture = join(dir, "socketpair");
    const build = (output, flags, input = source) =>
      execFileSync(
        "/usr/bin/swiftc",
        [
          "-swift-version",
          "5",
          "-module-cache-path",
          join(dir, "modules"),
          ...flags,
          input,
          "-o",
          output,
        ],
        { timeout: 90_000 },
      );
    build(file, ["-O"]);
    build(fixture, ["-D", "RFB_SOCKETPAIR_TEST"]);
    // Compile the production entry point, but only ever launch the fixture.
    build(join(dir, "desktop-unicode-input"), ["-O"], unicodeSource);
    unicodeFixture = join(dir, "unicode-fixture");
    build(unicodeFixture, ["-D", "DESKTOP_UNICODE_TEST"], unicodeSource);
  });
  after(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });
  function rendezvous(t, socketName = "input.sock") {
    const folder = mkdtempSync(join(realpathSync("/tmp"), "da-native-"));
    t.after(() => rmSync(folder, { recursive: true, force: true }));
    const socketPath = join(folder, socketName);
    const boot = join(folder, "bootstrap.json");
    const nonce = "ba".repeat(32);
    const prepare = (parentPid = process.pid) =>
      writeFileSync(boot, JSON.stringify({ nonce, parentPid, socketPath }), { mode: 0o600 });
    return { folder, socketPath, boot, nonce, prepare };
  }
  async function inputFixture(t, flags = []) {
    const { socketPath, boot, nonce, prepare } = rendezvous(t);
    const server = createServer();
    t.after(() => server.close());
    server.listen(socketPath);
    await once(server, "listening");
    chmodSync(socketPath, 0o600);
    prepare();
    const connected = once(server, "connection");
    const { child, exit } = launch(t, unicodeFixture, [...flags, "--bootstrap", boot]);
    const [socket] = await Promise.race([connected, exit.then(([code]) => [code])]);
    assert.equal(typeof socket, "object", "Aux failed to connect: " + socket);
    t.after(() => socket.destroy());
    const read = readFrom(socket);
    assert.equal((await read(65)).toString(), nonce + "\n");
    assert(!existsSync(boot));
    server.close();
    socket.write("ready\n");
    let serial = 0;
    const send = async (fields) => {
      socket.write(
        JSON.stringify({
          serial: ++serial,
          consoleUUID: "fixture",
          op: "type",
          granted: true,
          ...fields,
        }) + "\n",
      );
      let line = "";
      for (;;) {
        const byte = (await read(1))[0];
        if (byte === 10) break;
        line += String.fromCharCode(byte);
        assert(line.length < 2048);
      }
      const result = JSON.parse(line);
      assert.equal(result.serial, serial);
      assert(!("text" in result));
      return result;
    };
    return {
      send,
      socket,
      child,
      exit,
      close: async () => {
        socket.end();
        assert.equal((await exit)[0], 0);
      },
    };
  }
  it("builds an isolated universal LSUIElement app, verifies its signature and seals the final zip", () => {
    const build = fileURLToPath(new URL("../macos/build-unicode-aux-app.sh", import.meta.url));
    execFileSync("/bin/bash", [build, "--output-dir", dir], { timeout: 180000 });
    const archive = join(dir, "DEV-Anywhere-Aux.app.zip");
    const manifest = readFileSync(join(dir, "DEV-Anywhere-Aux.manifest.json"), "utf8");
    const spec = JSON.parse(manifest);
    assert.equal(manifest, JSON.stringify(spec, null, 2) + "\n");
    assert(!spec.signed);
    assert.equal(createHash("sha256").update(readFileSync(archive)).digest("hex"), spec.sha256);
    execFileSync("/usr/bin/ditto", ["-x", "-k", archive, dir]);
    const app = join(dir, "DEV Anywhere Aux.app");
    const plist = JSON.parse(
      execFileSync("/usr/bin/plutil", [
        "-convert",
        "json",
        "-o",
        "-",
        join(app, "Contents/Info.plist"),
      ]),
    );
    assert.equal(plist.CFBundleName, "DEV Anywhere Aux");
    assert.equal(plist.CFBundleDisplayName, plist.CFBundleName);
    assert.equal(plist.CFBundleIdentifier, "top.vita-tools.dev-anywhere.aux");
    assert.equal(plist.CFBundleIconFile, "AppIcon");
    assert.deepEqual(
      readFileSync(join(app, "Contents/Resources/AppIcon.icns")),
      readFileSync(new URL("../../apps/proxy/assets/macos/DEV-Anywhere-Aux.icns", import.meta.url)),
    );
    assert.equal(plist.LSUIElement, true);
    assert.equal(plist.CFBundleVersion, String(spec.build));
    const signature = spawnSync("/usr/bin/codesign", ["-d", "--verbose=4", app], {
      encoding: "utf8",
    });
    assert.equal(signature.status, 0);
    assert.match(signature.stderr, /^Signature=adhoc$/mu);
    execFileSync("/usr/bin/codesign", [
      "--verify",
      "--deep",
      "--strict",
      '-R=identifier "top.vita-tools.dev-anywhere.aux"',
      app,
    ]);
    assert.deepEqual(
      execFileSync("/usr/bin/lipo", ["-archs", join(app, "Contents/MacOS/desktop-unicode-input")], {
        encoding: "utf8",
      })
        .trim()
        .split(/\s+/u)
        .sort(),
      ["arm64", "x86_64"],
    );
  });
  it("accepts a single named bootstrap alongside LaunchServices arguments", async (t) => {
    const { send, close } = await inputFixture(t, [
      "-psn_0_12345",
      "-ApplePersistenceIgnoreState",
      "YES",
      "-NSDocumentRevisionsDebugMode",
      "NO",
    ]);
    assert.equal((await send({ op: "preflight" })).state, "ready");
    await close();
  });
  it("rejects ambiguous launch arguments before consuming the bootstrap file", async (t) => {
    const { boot, prepare } = rendezvous(t);
    prepare();
    for (const args of [
      [],
      [boot],
      ["--bootstrap"],
      ["--bootstrap", "relative/bootstrap.json"],
      ["--bootstrap", boot, "--bootstrap", boot],
      ["-psn_0_12345", boot, "--bootstrap", boot],
      ["--bootstrap", boot, "unexpected"],
      ["--unknown", "--bootstrap", boot],
    ]) {
      assert.equal((await launch(t, unicodeFixture, args).exit)[0], 1);
      assert(existsSync(boot));
    }
  });
  it("rejects public, symlinked and mismatched launch records", async (t) => {
    for (const mode of ["dir", "file", "link", "pid", "socket"]) {
      const { folder, socketPath, boot, prepare } = rendezvous(t);
      const server = createServer((socket) => socket.destroy());
      t.after(() => server.close());
      server.listen(socketPath);
      await once(server, "listening");
      chmodSync(socketPath, mode === "socket" ? 0o666 : 0o600);
      prepare(mode === "pid" ? process.ppid : process.pid);
      if (mode === "dir") chmodSync(folder, 0o755);
      if (mode === "file") chmodSync(boot, 0o644);
      if (mode === "link") {
        renameSync(boot, boot + ".target");
        symlinkSync(boot + ".target", boot);
      }
      assert.equal((await launch(t, unicodeFixture, ["--bootstrap", boot]).exit)[0], 1, mode);
    }
  });
  it("never echoes malformed requests", async (t) => {
    const { socket, exit, child } = await inputFixture(t);
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk.toString();
    });
    socket.write('{"op":"type","text":"do not echo"}\n');
    assert.equal((await exit)[0], 1);
    assert.equal(output, "");
  });
  for (const name of ["input", "bridge"]) {
    it(
      name + " exits on NOTE_EXIT even if a copy of the authenticated socket is still open",
      async (t) => {
        const { socketPath, boot, nonce, prepare } = rendezvous(t, name + ".sock");
        const proxy = spawn(
          process.execPath,
          [
            "-e",
            `
      const server=require("node:net").createServer(socket=>{
        socket.once("data",chunk=>{
          socket.write("ready\\n");
          process.send(chunk.toString(),socket,{keepOpen:true});
        });
      });
      server.listen(process.argv[1],()=>{
        require("node:fs").chmodSync(process.argv[1],0o600);
        process.send("listening");
      });
    `,
            socketPath,
          ],
          { stdio: ["ignore", "ignore", "inherit", "ipc"] },
        );
        t.after(() => {
          if (proxy.exitCode === null && !proxy.signalCode) proxy.kill();
        });
        assert.equal((await once(proxy, "message"))[0], "listening");
        prepare(proxy.pid);
        const connected = once(proxy, "message");
        const { exit } = launch(t, name === "input" ? unicodeFixture : fixture, [
          "--bootstrap",
          boot,
        ]);
        const [hello, socket] = await Promise.race([connected, exit]);
        assert.equal(hello, nonce + "\n");
        t.after(() => socket.destroy());
        proxy.kill("SIGTERM");
        assert.equal((await exit)[0], 0);
      },
    );
  }
  it("splits Unicode only between complete graphemes and preflights the whole edit", async (t) => {
    const { send, close } = await inputFixture(t);
    for (const glyph of ["🙂", "e\u0301", "👩‍👩‍👧‍👦", "🇨🇳", "👍🏽"]) {
      const edit = await send({ text: "a".repeat(19) + glyph + "x" });
      assert.equal(edit.ok, true);
      assert.deepEqual(edit.chunks, [19, glyph.length + 1]);
    }
    assert.deepEqual((await send({ text: "中".repeat(20) })).chunks, [20]);
    assert.equal((await send({ text: "🙂".repeat(256) })).ok, true);
    for (const suffix of [
      "\t",
      "\r",
      "\n",
      "\0",
      "\x1b",
      "\x7f",
      "\x85",
      "\u2028",
      "\u2029",
      "a" + "\u0301".repeat(20),
      "🙂".repeat(246),
    ]) {
      const edit = await send({ text: "中".repeat(21) + suffix });
      assert(!edit.ok);
      assert.deepEqual(edit.chunks, []);
    }
    await close();
  });
  it("separates permission requests from preflight and stops before any stale console or revoked fragment", async (t) => {
    const { send, close } = await inputFixture(t);
    for (const op of ["preflight", "request", "type"]) {
      const denied = await send({ op, text: "中文", granted: false });
      assert.equal(denied.state, "permission_required");
      assert.equal(denied.requested, op === "request");
      assert.deepEqual(denied.chunks, []);
      const locked = await send({ op, text: "中文", lockedAt: 0, granted: false });
      assert(!locked.ok && !locked.requested);
      assert.deepEqual(locked.chunks, []);
    }
    const changed = await send({ text: "中文", consoleUUID: "another-console" });
    assert.equal(changed.state, "unavailable");
    assert.deepEqual(changed.chunks, []);
    for (const patch of [{ lockedAt: 1 }, { revokedAt: 1 }]) {
      const partial = await send({ text: "中".repeat(60), ...patch });
      assert(!partial.ok);
      assert.deepEqual(partial.chunks, [20]);
    }
    assert.equal((await send({ op: "preflight" })).state, "ready");
    await close();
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
  function consoleState(path, initial) {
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
    return set;
  }
  function consoleFixture(t, initial = {}, args = []) {
    const path = join(mkdtempSync(join(dir, "console-")), "console.json");
    const set = consoleState(path, initial);
    return { ...launch(t, fixture, [path, ...args]), set };
  }
  const appleExtension = Buffer.from("000000000001bff6e7ebfc0000000000000000000000", "hex");
  const appleRfb = {
    apple: true,
    payload: Buffer.concat([appleExtension, Buffer.from("Mac")]),
    expectCaptureInit: true,
  };
  it("keeps probe on 3.8 and stops before authentication even with a 3.889 banner", async (t) => {
    const { child, record, exit } = launch(t, fixture, ["--probe"]);
    const socket = child.stdio[4];
    const read = readFrom(socket);
    socket.write("RFB 003.889\n");
    assert.equal((await read(12)).toString(), "RFB 003.008\n");
    socket.write(Buffer.from([1, 30]));
    await record("probe");
    assert.equal((await exit)[0], 0);
    assert.equal(socket.bytesRead, 12);
  });
  async function challenge(
    socket,
    record,
    { apple = false, banner = apple ? "RFB 003.889\n" : "RFB 003.008\n" } = {},
  ) {
    const read = readFrom(socket);
    socket.write(banner);
    assert.equal((await read(12)).toString(), apple ? "RFB 003.889\n" : "RFB 003.008\n");
    socket.write(Buffer.from([3, 1, 2, 30]));
    assert.equal((await read(1))[0], 30);
    socket.write(Buffer.concat([dimensions(2, 128), Buffer.alloc(256, 42)]));
    const challenge = await record("challenge");
    assert.equal(challenge.header.generator, 2);
    assert.equal(challenge.body.length, 256);
    return read;
  }
  async function handshake(
    { child, record, bridge, socket = child.stdio[4] },
    result = 0,
    size = dimensions(640, 480),
    rfb = {},
  ) {
    const command = (value) => (bridge ?? child.stdin).write(JSON.stringify(value) + "\n");
    const read = await challenge(socket, record, rfb);
    // No real identity, password, system clipboard or screen is used.
    if (bridge) {
      command({ type: "challenge_response", bytes: 256 });
      bridge.write(Buffer.alloc(17, 7));
      bridge.write(Buffer.alloc(239, 7));
    } else child.stdio[3].end(Buffer.alloc(256, 7));
    assert.deepEqual(await read(256), Buffer.alloc(256, 7));
    socket.write(be(result));
    if (result) return;
    assert.equal((await read(1))[0], rfb.apple ? 0x81 : 1);
    const payload = rfb.payload ?? Buffer.alloc(0);
    socket.write(Buffer.concat([size, Buffer.alloc(16), be(payload.length), payload]));
    assert.deepEqual(
      await read(20),
      Buffer.from("000000002018000100ff00ff00ff100800000000", "hex"),
    );
    assert.deepEqual(
      await read(20),
      Buffer.from("0200000400000000ffffff21ffffff20c0a1e5ce", "hex"),
    );
    if (rfb.expectCaptureInit) {
      // AutoFrameBufferUpdate must follow SetEncodings, disable push and cover all of ServerInit.
      assert.deepEqual(
        await read(16),
        Buffer.concat([Buffer.from("09000000ffffffff00000000", "hex"), size]),
      );
    }
    const ready = (await record("ready")).header;
    assert.equal(ready.consoleUUID, "console-A");
    assert(Array.isArray(ready.displays));
    assert(ready.activeDisplayId);
    return { socket, read, command, ready };
  }
  const fullImage = (value = 73) =>
    Buffer.concat([rect(640, 480), Buffer.alloc(640 * 480 * 4, value)]);
  const main = { id: 42, primary: true, x: 0, y: 0, w: 320, h: 240 };
  const left = { id: 7, x: -320, y: 0, w: 320, h: 240 };
  const updateRequest = (x, y, w, h, incremental = false) =>
    Buffer.concat([Buffer.from([3, Number(incremental)]), dimensions(x, y), dimensions(w, h)]);
  const autoUpdate = (x, y, w, h, interval = 0) =>
    Buffer.concat([be(0x09000000), be(interval), dimensions(x, y), dimensions(w, h)]);
  async function expectDisplayQuery(read) {
    assert.deepEqual(
      await read(28),
      Buffer.from("0200000600000000ffffff21ffffff20c0a1e5ce0000044d00000451", "hex"),
    );
  }
  // Apple DisplayInfo2 v5. Deliberately keep the logical-point and pixel
  // rectangles distinct. Each helper returns a one-rectangle update.
  function displayInfo2(width, height, panels) {
    const body = Buffer.alloc(22 + 56 * panels.length);
    body.writeUInt16BE(body.length - 2);
    body.writeUInt16BE(5, 2);
    dimensions(width >> 1, height >> 1).copy(body, 4);
    dimensions(width, height).copy(body, 8);
    body.writeUInt32BE(0xffffffff, 12);
    body.writeUInt16BE(panels.length, 20);
    panels.forEach(([id, x, y, w, h], index) => {
      const at = 22 + index * 56;
      body.writeUInt32BE(id, at + 16);
      body.writeInt16BE(-100, at + 22);
      dimensions(y, x).copy(body, at + 28);
      dimensions(y + h, x + w).copy(body, at + 32);
    });
    return Buffer.concat([rect(0, 0, 0x451), body]);
  }
  const together = (...updates) =>
    Buffer.concat([be(updates.length), ...updates.map((update) => update.subarray(4))]);
  const office = [
    { id: 5, primary: true, x: 0, y: 0, w: 1920, h: 1080 },
    { id: 1, x: -1312, y: 325, w: 1312, h: 848 },
  ];
  async function bridgeFixture(t, greeting = "ready\n") {
    const { socketPath, boot, nonce, prepare } = rendezvous(t, "bridge.sock");
    const server = createServer();
    t.after(() => server.close());
    server.listen(socketPath);
    await once(server, "listening");
    chmodSync(socketPath, 0o600);
    prepare();
    const connected = once(server, "connection");
    const ctx = consoleFixture(t, {}, ["--bootstrap", boot]);
    const [bridge] = await Promise.race([connected, ctx.exit]);
    assert.equal(typeof bridge, "object", "helper failed to connect: " + bridge);
    t.after(() => bridge.destroy());
    const read = readFrom(bridge);
    assert.equal((await read(65)).toString(), nonce + "\n");
    assert(!existsSync(boot));
    server.close();
    bridge.write(greeting);
    return { ...ctx, bridge, record: records(bridge, read), socket: ctx.child.stdio[4] };
  }

  async function exerciseBridge(ctx) {
    const { ready, socket, read, command } = await handshake(ctx);
    assert.equal(ready.edge, 0);
    assert.equal(ready.activeDisplayId, "all");
    command({ type: "capture", generation: 1, edge: 0, maxHeight: 1080, bitrate: 2200000 });
    assert.deepEqual(await read(10), updateRequest(0, 0, 640, 480));
    socket.write(fullImage());
    assert.equal((await ctx.record("size")).header.sourceWidth, 640);
    await ctx.record("configuration");
    assert.equal((await ctx.record("frame")).header.keyframe, true);
    assert.deepEqual(await read(10), updateRequest(0, 0, 640, 480, true));
    command({ type: "input", serial: 1, edge: 0, input: { kind: "key", keysym: 97, down: true } });
    const ack = (await ctx.record("ack")).header;
    assert(ack.ok && ack.serial === 1);
    assert.deepEqual(await read(8), Buffer.from([4, 1, 0, 0, 0, 0, 0, 97]));
    return read;
  }

  it("Aqua bootstrap rejects missing, duplicate, relative and conflicting arguments before consumption", (t) => {
    const { boot, prepare } = rendezvous(t, "bridge.sock");
    prepare();
    for (const args of [
      ["--bootstrap"],
      ["--bootstrap", "relative/bootstrap.json"],
      ["--bootstrap", boot, "--bootstrap", boot],
      ...["--probe", "--smoke", "--hardware-smoke", "--eof-smoke", "--unknown"].map((flag) => [
        flag,
        "--bootstrap",
        boot,
      ]),
      ["--bootstrap", boot, "extra"],
    ]) {
      const { status, stdout } = spawnSync(fixture, args, { timeout: 2000 });
      assert.equal(status, 1);
      assert.equal(stdout.length, 0);
      assert(existsSync(boot));
    }
  });

  it("Aqua bootstrap validates ownership modes, file identity, nonce shape, socket and peer pid", async (t) => {
    for (const kind of [
      "dir-mode",
      "dir-link",
      "file-mode",
      "file-link",
      "hard-link",
      "oversize",
      "socket-mode",
      "socket-path",
      "nonce",
      "pid",
      "peer",
    ]) {
      const { folder, socketPath, boot, nonce, prepare } = rendezvous(t, "bridge.sock");
      const server = createServer((socket) => {
        socket.on("data", () => assert.fail("sent nonce to an unverified peer"));
        socket.on("error", () => {});
        t.after(() => socket.destroy());
      });
      t.after(() => server.close());
      server.listen(socketPath);
      await once(server, "listening");
      chmodSync(socketPath, kind === "socket-mode" ? 0o666 : 0o600);
      prepare(kind === "pid" ? 1 : kind === "peer" ? process.ppid : process.pid);
      let path = boot;
      if (kind === "dir-mode") chmodSync(folder, 0o755);
      if (kind === "file-mode") chmodSync(boot, 0o644);
      if (kind === "dir-link") {
        const alias = folder + "-alias";
        symlinkSync(folder, alias);
        t.after(() => rmSync(alias, { force: true }));
        path = join(alias, "bootstrap.json");
      }
      if (kind === "file-link") {
        renameSync(boot, boot + ".old");
        symlinkSync(boot + ".old", boot);
      }
      if (kind === "hard-link") linkSync(boot, boot + ".link");
      if (kind === "oversize") writeFileSync(boot, "x".repeat(1025));
      if (kind === "nonce" || kind === "socket-path")
        writeFileSync(
          boot,
          JSON.stringify({
            socketPath: kind === "socket-path" ? join(folder, "input.sock") : socketPath,
            parentPid: process.pid,
            nonce: kind === "nonce" ? nonce.toUpperCase() : nonce,
          }),
        );
      const { exit } = launch(t, fixture, ["--bootstrap", path]);
      assert.equal((await exit)[0], 1, kind);
    }
  });

  it("Aqua requires the Proxy's exact ready line", async (t) => {
    const ctx = await bridgeFixture(t, "wrong\n");
    assert.equal((await ctx.exit)[0], 1);
  });

  it("Aqua challenge_response, capture and ordered input share the verified channel; EOF releases keys", async (t) => {
    const ctx = await bridgeFixture(t);
    const read = await exerciseBridge(ctx);
    ctx.bridge.end();
    assert.deepEqual(await read(8), Buffer.from([4, 0, 0, 0, 0, 0, 0, 97]));
    assert.equal((await ctx.exit)[0], 0);
  });

  it("Aqua rejects incorrect challenge_response types and lengths", async (t) => {
    for (const bad of [
      { type: "input", bytes: 256 },
      { type: "challenge_response", bytes: 255 },
      { type: "challenge_response", bytes: 257 },
    ]) {
      const ctx = await bridgeFixture(t);
      await challenge(ctx.socket, ctx.record);
      ctx.bridge.write(JSON.stringify(bad) + "\n");
      assert.equal((await ctx.record("error")).header.code, "protocol");
      assert.equal((await ctx.exit)[0], 1);
    }
  });
  it("Aqua EOF interrupts a blocked RFB read, challenge header or partial binary response", async (t) => {
    for (const phase of ["banner", "header", "payload", "result"]) {
      const ctx = await bridgeFixture(t);
      if (phase !== "banner") {
        const read = await challenge(ctx.socket, ctx.record);
        if (phase === "payload" || phase === "result") {
          ctx.bridge.write('{"type":"challenge_response","bytes":256}\n');
          ctx.bridge.write(Buffer.alloc(phase === "result" ? 256 : 1, 7));
          if (phase === "result") await read(256);
        }
      }
      const start = Date.now();
      ctx.bridge.end();
      assert.equal((await ctx.exit)[0], 0, phase);
      assert(Date.now() - start < 1500, phase);
    }
  });
  it("Aqua bounds an unterminated command and closes without waiting for RFB", async (t) => {
    const ctx = await bridgeFixture(t);
    await handshake(ctx);
    ctx.bridge.write(Buffer.alloc(65537, 32));
    assert.equal((await ctx.exit)[0], 0);
  });
  it(
    "launchctl bootstraps the Aqua bridge in the current GUI and bootout works after plist removal",
    { timeout: 20000 },
    async (t) => {
      const { tsImport } = await import("tsx/esm/api");
      const { launchInAquaGui, hasAquaSession, toolEnv } = await tsImport(
        "../../apps/proxy/src/serve/remote-desktop/mac-aqua-launch.ts",
        import.meta.url,
      );
      const { openMacChannel } = await tsImport(
        "../../apps/proxy/src/serve/remote-desktop/mac-private-channel.ts",
        import.meta.url,
      );
      const uid = process.getuid();
      if (!(await hasAquaSession(uid))) {
        assert.notEqual(
          spawnSync("/bin/launchctl", ["print", "gui/" + uid], { stdio: "ignore", timeout: 2000 })
            .status,
          0,
        );
        return t.skip("No logged-in GUI on this host");
      }
      const { folder } = rendezvous(t);
      const path = join(folder, "console.json");
      consoleState(path, { CGSSessionScreenIsLocked: true });
      const rfb = createServer();
      const signal = AbortSignal.timeout(12000);
      rfb.listen(path + ".sock");
      t.after(() => rfb.close());
      await once(rfb, "listening", { signal });
      chmodSync(path + ".sock", 0o600);
      let job;
      const connected = once(rfb, "connection", { signal });
      t.after(async () => {
        await job?.bootout();
      });
      const { socket: bridge } = await openMacChannel("bridge", signal, async (boot, opening) => {
        job = await launchInAquaGui({
          labelPrefix: "top.vita-tools.dev-anywhere.test",
          programArguments: [fixture, path, "--bootstrap", boot],
          env: toolEnv,
          signal: opening,
        });
        return job;
      });
      t.after(() => bridge.destroy());
      const [socket] = await connected;
      t.after(() => socket.destroy());
      const target = "gui/" + uid + "/" + job.label;
      const status = execFileSync("/bin/launchctl", ["print", target], {
        encoding: "utf8",
        timeout: 2000,
        stdio: ["ignore", "pipe", "ignore"],
      });
      const originalPath = status.match(/^\s*path = (.+\.plist)$/mu)?.[1];
      assert(originalPath && !existsSync(originalPath), "launch plist should already be removed");
      await exerciseBridge({ bridge, socket, record: records(bridge) });
      await job.bootout();
      const result = spawnSync("/bin/launchctl", ["print", target], {
        timeout: 2000,
        stdio: "ignore",
      });
      assert.equal(result.status, 113);
    },
  );
  it("crops a Retina framebuffer, seals the old view and maps clicks to both edges and all screens", async (t) => {
    const ctx = consoleFixture(
      t,
      { displays: [left, { ...main, id: 81, primary: false, mirrored: true }, main] },
      ["--trace-viewport"],
    );
    const { ready, command, socket, read } = await handshake(ctx, 0, dimensions(1280, 480));
    const { record } = ctx;
    assert.equal(ready.activeDisplayId, "42");
    assert.deepEqual(ready.displays, [
      { id: "42", primary: true, width: 640, height: 480, label: "显示器 1" },
      { id: "7", primary: false, width: 640, height: 480, label: "显示器 2" },
    ]);
    const capture = (edge) =>
      command({ type: "capture", maxHeight: 1080, generation: edge + 1, edge });
    const select = (edge, displayId) =>
      command({ type: "select_display", edge, displayId, serial: 14 });
    const pointer = (edge, x, y, buttons = 0) =>
      command({ type: "input", edge, serial: 15, input: { kind: "pointer", x, y, buttons } });
    const expectPixels = async (first, last) => {
      const sample = (await record("fixturePixels")).header;
      assert.deepEqual([sample.first, sample.last], [first, last]);
      await record("configuration");
      assert.equal((await record("frame")).header.keyframe, true);
    };
    const both = Buffer.alloc(1280 * 480 * 4, 41);
    for (let row = 0; row < 480; row++) both.fill(82, (row * 1280 + 640) * 4, (row + 1) * 1280 * 4);
    capture(0);
    assert.equal((await record("size")).header.sourceWidth, 640);
    assert.deepEqual(await read(10), updateRequest(640, 0, 640, 480));
    // Even if the server sends overscan, pixels from the other display
    // never reach either edge of the encoder's surface.
    socket.write(Buffer.concat([rect(1280, 480), both]));
    await expectPixels(82, 82);
    assert.deepEqual(await read(10), updateRequest(0, 0, 1280, 480, true));
    pointer(0, 0, 0, 1);
    assert((await record("ack")).header.ok);
    assert.deepEqual(await read(6), Buffer.from([5, 1, 2, 128, 0, 0]));
    select(0, "7");
    assert.deepEqual(await read(6), Buffer.from([5, 0, 2, 128, 0, 0]));
    const second = (await record("displays")).header;
    assert.equal(second.edge, 1);
    assert.equal(second.activeDisplayId, "7");
    assert((await record("ack")).header.ok);
    capture(1);
    await record("size");
    // A fallback pull covers both displays, so its response must be drained.
    assert.deepEqual(await read(10), updateRequest(0, 0, 1, 1));
    socket.write(rawUpdate([0, 0, 3, 3, 22]));
    assert.deepEqual(await read(10), updateRequest(0, 0, 640, 480));
    pointer(0, 1, 1);
    assert.equal((await record("ack")).header.reason, "edge");
    // A late rectangle from the old screen is outside the new viewport and keeps input blocked.
    socket.write(rawUpdate([640, 0, 640, 480, 82]));
    pointer(1, 1, 1);
    assert.equal((await record("ack")).header.reason, "deadline");
    socket.write(Buffer.concat([rect(1280, 480), both]));
    await expectPixels(41, 41);
    assert.deepEqual(await read(10), updateRequest(0, 0, 1280, 480, true));
    pointer(1, 1, 1);
    assert((await record("ack")).header.ok);
    assert.deepEqual(await read(6), Buffer.concat([Buffer.from([5, 0]), dimensions(639, 479)]));
    select(1, "missing");
    assert(!(await record("ack")).header.ok);
    select(1, "all");
    assert.equal((await record("displays")).header.activeDisplayId, "all");
    assert((await record("ack")).header.ok);
    capture(2);
    assert.equal((await record("size")).header.sourceWidth, 1280);
    assert.deepEqual(await read(10), updateRequest(0, 0, 1, 1));
    socket.write(rawUpdate([0, 0, 3, 3, 21]));
    assert.deepEqual(await read(10), updateRequest(0, 0, 1280, 480));
    socket.write(Buffer.concat([rect(1280, 480), both]));
    await expectPixels(41, 82);
    assert.deepEqual(await read(10), updateRequest(0, 0, 1280, 480, true));
    // Same physical RFB coordinates as on the old screen. Selection invalidates
    // the last position, even when no button was down during the transition.
    command({
      type: "input",
      edge: 2,
      serial: 16,
      input: { kind: "pointer", x: 639 / 1279, y: 1, buttons: 0, wheel: 1 },
    });
    assert((await record("ack")).header.ok);
    assert.deepEqual(await read(18), wirePointers(639, 479, [0, 16, 0]));
    pointer(2, 1, 1);
    assert((await record("ack")).header.ok);
    assert.deepEqual(await read(6), Buffer.concat([Buffer.from([5, 0]), dimensions(1279, 479)]));
    ctx.child.stdin.end();
    assert.equal((await ctx.exit)[0], 0);
  });
  it("handles a monitor above the main screen, rejects a locked switch and falls back on hotplug", async (t) => {
    const above = { ...left, x: 0, y: -240 };
    const ctx = consoleFixture(t, { displays: [above, main] });
    const { ready, read, socket, command } = await handshake(ctx, 0, dimensions(320, 480));
    assert.equal(ready.activeDisplayId, "42");
    command({ type: "capture", edge: 0, generation: 1, maxHeight: 1080 });
    await ctx.record("size");
    assert.deepEqual(await read(10), updateRequest(0, 240, 320, 240));
    // Vertical overscan exercises clipped leading rows.
    socket.write(Buffer.concat([rect(320, 480), Buffer.alloc(320 * 480 * 4, 96)]));
    await ctx.record("configuration");
    await ctx.record("frame");
    await read(10);
    command({ type: "select_display", displayId: "7", edge: 0, serial: 1 });
    assert.equal((await ctx.record("displays")).header.activeDisplayId, "7");
    assert((await ctx.record("ack")).header.ok);
    command({ type: "capture", edge: 1, generation: 2, maxHeight: 1080 });
    await ctx.record("size");
    assert.deepEqual(await read(10), updateRequest(0, 0, 1, 1));
    socket.write(rawUpdate([0, 0, 3, 3, 42]));
    assert.deepEqual(await read(10), updateRequest(0, 0, 320, 240));
    socket.write(Buffer.concat([rect(320, 480), Buffer.alloc(320 * 480 * 4, 96)]));
    await ctx.record("configuration");
    await ctx.record("frame");
    await read(10);
    ctx.set({ displays: [main, { ...above, id: 8 }] });
    const changed = (await ctx.record("displays")).header;
    assert.equal(changed.activeDisplayId, "42");
    assert.equal(changed.edge, 2);
    ctx.set({ displays: [main], CGSSessionScreenIsLocked: true });
    assert.equal((await ctx.record("lock")).header.edge, 3);
    command({ type: "select_display", displayId: "all", edge: 3, serial: 2 });
    assert.deepEqual((await ctx.record("displays")).header.displays, []);
    assert(!(await ctx.record("ack")).header.ok);
    ctx.child.stdin.end();
    assert.equal((await ctx.exit)[0], 0);
  });
  for (const [label, panels] of [
    ["mirrored", [main, { ...left, mirrored: true }]],
    ["overlap", [main, { ...left, x: -319 }]],
    ["aspect mismatch", [main, { ...left, w: 150, x: -150 }]],
    ["no primary", [{ ...main, primary: false }, left]],
    ["ambiguous primary", [main, { ...left, primary: true }]],
    ["duplicate IDs", [main, { ...left, id: 42 }]],
    [
      "too many screens",
      [main, ...Array.from({ length: 8 }, (_, i) => ({ ...left, id: i + 1, x: -320 * (i + 1) }))],
    ],
  ]) {
    it("stays on the full desktop for " + label, async (t) => {
      const ctx = consoleFixture(t, { displays: panels });
      const { ready, read, command } = await handshake(ctx, 0, dimensions(640, 240));
      assert.deepEqual(ready.displays, []);
      assert.equal(ready.activeDisplayId, "all");
      command({ type: "capture", edge: 0, generation: 1, maxHeight: 1080 });
      assert.deepEqual(await read(10), updateRequest(0, 0, 640, 240));
      ctx.child.stdin.end();
      assert.equal((await ctx.exit)[0], 0);
    });
  }
  // Raw rectangles can be tiled in one update or sent as separate updates by
  // screensharingd. Never use their area sum to establish first-frame coverage.
  const rawUpdate = (...rects) =>
    Buffer.concat([
      be(rects.length),
      ...rects.flatMap(([x, y, w, h, value]) => [
        dimensions(x, y),
        dimensions(w, h),
        be(0),
        Buffer.alloc(w * h * 4, value),
      ]),
    ]);

  async function expectWaiting({ socket, read, command, record }, edge = 0) {
    // Order the input check after the last rectangle, without sleeping.
    socket.write(Buffer.concat([be(0x03000000), be(-8), be(0x11000001), be(65535)]));
    await record("clipboard");
    assert.equal((await read(16))[0], 6);
    command({ type: "input", edge, serial: 12, input: { kind: "key", keysym: 65, down: true } });
    const { header } = await record("ack");
    assert.equal(header.ok, false);
    assert(["deadline", "locked"].includes(header.reason));
  }

  async function expectSurface(record, generation, pixels, first = true) {
    // A normal VT rate-control drop retries the same dirty surface.
    let packet = (await record("fixturePixels")).header;
    do {
      assert.deepEqual([packet.first, packet.left, packet.last], pixels);
      packet = (await record()).header;
    } while (packet.type === "fixturePixels");
    if (first) {
      assert.equal(packet.type, "configuration");
      assert.equal(packet.generation, generation);
      packet = (await record("frame")).header;
      assert(packet.keyframe);
    }
    assert.equal(packet.type, "frame");
    assert.equal(packet.generation, generation);
  }

  // Model the combined-desktop dirty queue on the *other* end of the RFB
  // socket. One dirty rectangle consumes a pull even when no bytes are sent.
  function appleFrameServer({ socket, read }, panels) {
    let subscription,
      request,
      nowUs = 0,
      lastSendUs = 0;
    function intersect([x, y, w, h], [a, b, width, height]) {
      const l = Math.max(x, a),
        t = Math.max(y, b);
      const r = Math.min(x + w, a + width),
        bottom = Math.min(y + h, b + height);
      return l < r && t < bottom ? [l, t, r - l, bottom - t] : null;
    }
    return {
      clock(us) {
        nowUs = us >>> 0;
      },
      async receive(expected) {
        const type = await read(1);
        assert.equal(type[0], expected[0]);
        const packet = Buffer.concat([type, await read(expected.length - 1)]);
        assert.deepEqual(packet, expected);
        const area = [8, 6, 4, 2].map((n) => packet.readUInt16BE(packet.length - n));
        if (packet[0] === 9) {
          const interval = packet.readInt32BE(4);
          subscription = interval === -1 ? null : { area, interval: interval >>> 0 };
        } else {
          request = { area, incremental: !!packet[1] };
        }
      },
      metadata(packet) {
        request = subscription = null;
        socket.write(packet);
      },
      force(value) {
        assert(request && !request.incremental);
        const [x, y, w, h] = request.area;
        request = null;
        // Force expands by two pixels per edge and adds x to right again.
        // Clipping top to a display can shift the bottom down as well.
        for (const panel of panels) {
          const topShift = Math.min(2, Math.max(0, panel[1] - Math.max(0, y - 2)));
          const area = intersect([x - 2, y - 2, w + x + 4, h + 4 + topShift], panel);
          if (area) {
            socket.write(rawUpdate([...area, value]));
            lastSendUs = nowUs;
          }
        }
      },
      dirty(rect, value) {
        nowUs = (nowUs + 16_667) >>> 0;
        let area;
        if (request?.incremental) {
          area = request.area;
          request = null;
        } else if (subscription) {
          // Apple's ShouldAutoUpdate skips the clock check only when interval == 0;
          // any non-zero interval compares 32-bit unsigned microseconds without modular diff.
          if (subscription.interval !== 0 && nowUs < (lastSendUs + subscription.interval) >>> 0) {
            return false;
          }
          area = subscription.area;
        }
        const changed = area && intersect(rect, area);
        if (!changed) return false;
        socket.write(rawUpdate([...changed, value]));
        lastSendUs = nowUs;
        return true;
      },
    };
  }

  it("keeps the office crop live through off-screen dirt, display notifications, switches and lock", async (t) => {
    const ctx = consoleFixture(t, { displays: office }, ["--trace-viewport"]);
    const io = await handshake(ctx, 0, dimensions(6464, 2160), appleRfb);
    const { command, socket, read } = io;
    const primary = [2624, 0, 3840, 2160];
    const secondary = [0, 325, 2624, 1696];
    const server = appleFrameServer(io, [primary, secondary]);
    const info = displayInfo2(6464, 2160, [
      [5, ...primary],
      [1, ...secondary],
    ]);
    await expectDisplayQuery(read);
    server.metadata(info);
    assert.equal((await ctx.record("displays")).header.edge, 1);
    async function capture(edge, target, value, drain = false) {
      command({ type: "capture", edge, generation: edge, maxHeight: 720 });
      const { header } = await ctx.record("size");
      assert.deepEqual([header.sourceWidth, header.sourceHeight], target.slice(2));
      if (drain) {
        await server.receive(updateRequest(target[0], target[1], 1, 1));
        // Even entire old frames are not acknowledgments of the disable.
        socket.write(rawUpdate([...target, 90]));
        socket.write(rawUpdate([...target, 91]));
        await expectWaiting({ ...ctx, ...io }, edge);
        server.force(92);
      }
      await server.receive(updateRequest(...target));
      server.force(value);
      await expectSurface(ctx.record, edge, [value, value, value]);
      await server.receive(autoUpdate(...target));
      command({ type: "bitrate", generation: edge, bitrate: 4500000 });
      const other = target === primary ? secondary : primary;
      // Stay on the second display beyond the observed 1–3s freeze, with
      // a busy main display and infrequent changes on the selected one.
      const paced = target === secondary;
      for (let i = 1; i <= (paced ? 12 : 5); i++) {
        for (let n = 0; n < 32; n++) {
          if (paced) await delay(8);
          assert(!server.dirty([other[0] + 40 + n, other[1] + 50, 16, 16], 99));
        }
        assert(server.dirty([target[0], target[1], 32, 32], value + i));
        await expectSurface(ctx.record, edge, [value + i, value, value], false);
      }
    }
    await capture(1, primary, 25);
    // Natural 60 Hz ticks crossing the 71.58-minute 32-bit microsecond wrap
    // (0xffffffff -> 0) freeze Apple's non-modular clock compare if interval != 0.
    server.clock(0xffff_9000);
    assert(server.dirty([2624, 0, 32, 32], 37));
    await expectSurface(ctx.record, 1, [37, 25, 25], false);
    assert(server.dirty([2624, 0, 32, 32], 38));
    await expectSurface(ctx.record, 1, [38, 25, 25], false);
    for (const metadata of [
      info,
      rect(6464, 2160, -223),
      Buffer.concat([rect(0, 0, 0x44d), Buffer.alloc(10)]),
    ]) {
      server.metadata(metadata);
      await server.receive(autoUpdate(...primary));
      assert(server.dirty([2624, 0, 32, 32], 39));
      await expectSurface(ctx.record, 1, [39, 25, 25], false);
    }
    for (const [edge, displayId, from, to] of [
      [1, "1", primary, secondary],
      [2, "5", secondary, primary],
    ]) {
      command({ type: "select_display", edge, displayId, serial: edge });
      await server.receive(autoUpdate(...from, -1));
      assert.equal((await ctx.record("displays")).header.activeDisplayId, displayId);
      assert((await ctx.record("ack")).header.ok);
      await capture(edge + 1, to, 40 + edge * 10);
    }
    ctx.set({ displays: office, CGSSessionScreenIsLocked: true });
    assert.equal((await ctx.record("lock")).header.edge, 4);
    await server.receive(autoUpdate(...primary, -1));
    socket.write(rawUpdate([2624, 0, 320, 100, 83]));
    await capture(4, primary, 70, true);
    ctx.child.stdin.end();
    await server.receive(autoUpdate(...primary, -1));
    assert.equal((await ctx.exit)[0], 0);
  });

  for (const apple of [false, true]) {
    it(
      "repulls the whole desktop on off-screen dirt without auto-update (Apple=" + apple + ")",
      async (t) => {
        const payload = Buffer.from(appleExtension);
        payload[7] &= ~0x40;
        const ctx = consoleFixture(t, { displays: [main, left] }, ["--trace-viewport"]);
        const io = await handshake(ctx, 0, dimensions(640, 240), { apple, payload });
        const target = [320, 0, 320, 240];
        const server = appleFrameServer(io, [target, [0, 0, 320, 240]]);
        if (apple) await expectDisplayQuery(io.read);
        io.command({ type: "capture", edge: 0, generation: 1, maxHeight: 720 });
        await ctx.record("size");
        await server.receive(updateRequest(...target));
        server.force(20);
        await expectSurface(ctx.record, 1, [20, 20, 20]);
        for (let value = 21; value <= 24; value++) {
          await server.receive(updateRequest(0, 0, 640, 240, true));
          assert(server.dirty([20, 20, 20, 20], 99));
          await server.receive(updateRequest(0, 0, 640, 240, true));
          assert(server.dirty([320, 0, 20, 20], value));
          await expectSurface(ctx.record, 1, [value, 20, 20], false);
        }
        await server.receive(updateRequest(0, 0, 640, 240, true));
        io.command({ type: "select_display", edge: 0, displayId: "7", serial: 1 });
        assert.equal((await ctx.record("displays")).header.edge, 1);
        assert((await ctx.record("ack")).header.ok);
        io.command({ type: "capture", edge: 1, generation: 2, maxHeight: 720 });
        await ctx.record("size");
        // The visible crops are disjoint, but the pending pull covers BOTH
        // panels. Its late reply cannot count as the new screen's first frame.
        await server.receive(updateRequest(0, 0, 1, 1));
        io.socket.write(rawUpdate([...target, 87], [0, 0, 320, 240, 88]));
        await expectWaiting({ ...ctx, ...io }, 1);
        server.force(89);
        await server.receive(updateRequest(0, 0, 320, 240));
        server.force(31);
        await expectSurface(ctx.record, 2, [31, 31, 31]);
        ctx.child.stdin.end();
        assert.equal((await ctx.exit)[0], 0);
      },
    );
  }

  it("assembles a sleeping offset Retina desktop across raw updates and keeps the gap black", async (t) => {
    const ctx = consoleFixture(
      t,
      {
        displays: [],
        onlineDisplays: office,
        CGSSessionScreenIsLocked: true,
      },
      ["--trace-viewport"],
    );
    const io = await handshake(ctx, 0, dimensions(6464, 2160), appleRfb);
    const { socket, read, command, ready } = io;
    assert.deepEqual(ready.displays, []);
    assert.equal(ready.activeDisplayId, "all");
    command({ type: "capture", generation: 1, edge: 0, maxHeight: 1440 });
    const size = (await ctx.record("size")).header;
    assert.deepEqual([size.width, size.height], [2560, 854]);
    assert.deepEqual(await read(10), updateRequest(0, 0, 6464, 2160));
    socket.write(rawUpdate([2624, 0, 3840, 2160, 91]));
    await expectWaiting({ ...ctx, ...io });
    // Only the visible portion of the left panel intersects this framebuffer.
    socket.write(rawUpdate([0, 650, 2624, 1510, 39]));
    await expectSurface(ctx.record, 1, [0, 39, 91]);
    assert.deepEqual(await read(10), updateRequest(0, 0, 6464, 2160, true));
    socket.write(rawUpdate([0, 1080, 8, 4, 53]));
    await expectSurface(ctx.record, 1, [0, 53, 91], false);
    ctx.child.stdin.end();
    assert.equal((await ctx.exit)[0], 0);
  });

  it("drains padded probes in both directions on the offset Retina desktop without shifting clicks or scrolls", async (t) => {
    const ctx = consoleFixture(t, { displays: office }, ["--trace-viewport"]);
    const { record } = ctx;
    const io = await handshake(ctx, 0, dimensions(6464, 2160), appleRfb);
    const { ready, read, command, socket } = io;
    assert.deepEqual(ready.displays, []); // The logical union is 3232 x 1173.
    await expectDisplayQuery(read);
    // Use the returned pixel origin, not a 2x extrapolation of the CG offset.
    const info = displayInfo2(6464, 2160, [
      [1, 0, 325, 2624, 1696],
      [5, 2624, 0, 3840, 2160],
    ]);
    socket.write(info);
    const changed = (await record("displays")).header;
    assert.equal(changed.activeDisplayId, "5");
    assert.deepEqual(changed.displays, [
      { id: "5", primary: true, label: "显示器 1", width: 3840, height: 2160 },
      { id: "1", primary: false, label: "显示器 2", width: 2624, height: 1696 },
    ]);
    const capture = async (edge, w, h) => {
      command({ type: "capture", edge, generation: edge, maxHeight: 1440 });
      const size = (await record("size")).header;
      assert.deepEqual([size.sourceWidth, size.sourceHeight], [w, h]);
    };
    const input = async (edge, event, wire) => {
      command({ type: "input", serial: 10, edge, input: event });
      assert((await record("ack")).header.ok);
      assert.deepEqual(await read(wire.length), wire);
    };
    await capture(1, 3840, 2160);
    assert.deepEqual(await read(10), updateRequest(2624, 0, 3840, 2160));
    socket.write(rawUpdate([2624, 0, 3840, 2160, 24]));
    await expectSurface(record, 1, [24, 24, 24]);
    assert.deepEqual(await read(16), autoUpdate(2624, 0, 3840, 2160));
    const click = { kind: "pointer", x: 0, y: 0, buttons: 1 };
    await input(1, click, wirePointers(2624, 0, [1]));
    const scroll = { kind: "scroll", x: 1, y: 1, buttons: 0, dx: 0, dy: 10 };
    const wheel = (x, y) =>
      Buffer.concat([wirePointers(x, y, [0]), wireScroll(x, y, zeroAxis, [-10, -1, -65536])]);
    await input(1, scroll, wheel(6463, 2159));
    command({ type: "select_display", edge: 1, displayId: "1", serial: 11 });
    assert.equal((await record("displays")).header.activeDisplayId, "1");
    assert((await record("ack")).header.ok);
    await capture(2, 2624, 1696);
    // Disjoint switch pulls the target screen immediately with no 1x1 probe.
    assert.deepEqual(await read(16), autoUpdate(2624, 0, 3840, 2160, -1));
    assert.deepEqual(await read(10), updateRequest(0, 325, 2624, 1696));
    // Stale old-display updates and two-pixel neighbor overscan do not complete Display 1.
    const neighbor = rawUpdate([2624, 323, 2, 1700, 99]);
    socket.write(together(rawUpdate([2624, 0, 3840, 2160, 25]), neighbor));
    await expectWaiting({ ...ctx, ...io }, 2);
    socket.write(together(info, rawUpdate([0, 325, 2624, 1696, 52]), neighbor));
    await expectSurface(record, 2, [52, 52, 52]);
    assert.deepEqual(await read(16), autoUpdate(0, 325, 2624, 1696));
    await input(2, click, wirePointers(0, 325, [1]));
    await input(2, scroll, wheel(2623, 2020));

    // Pause/resume on the same offset screen still drains; when clipping top from 323
    // up to display.top 325, screensharingd shifts bottom down by +2 (325..330, height 5).
    command({ type: "pause" });
    command({ type: "capture", edge: 2, generation: 20, maxHeight: 1440 });
    assert.equal((await record("size")).header.sourceWidth, 2624);
    assert.deepEqual(await read(16), autoUpdate(0, 325, 2624, 1696, -1));
    assert.deepEqual(await read(10), updateRequest(0, 325, 1, 1));
    socket.write(rawUpdate([0, 325, 3, 6, 87]));
    await expectWaiting({ ...ctx, ...io }, 2);
    socket.write(rawUpdate([0, 325, 3, 5, 88]));
    assert.deepEqual(await read(10), updateRequest(0, 325, 2624, 1696));
    socket.write(together(rawUpdate([0, 325, 2624, 1696, 54]), rawUpdate([0, 325, 3, 5, 89])));
    await expectSurface(record, 20, [54, 54, 54]);
    assert.deepEqual(await read(16), autoUpdate(0, 325, 2624, 1696));

    // Disjoint switch back to Display 5 also skips the probe.
    command({ type: "select_display", edge: 2, displayId: "5", serial: 12 });
    assert.equal((await record("displays")).header.activeDisplayId, "5");
    assert((await record("ack")).header.ok);
    await capture(3, 3840, 2160);
    assert.deepEqual(await read(16), autoUpdate(0, 325, 2624, 1696, -1));
    assert.deepEqual(await read(10), updateRequest(2624, 0, 3840, 2160));
    socket.write(rawUpdate([2624, 0, 3840, 2160, 72]));
    await expectSurface(record, 3, [72, 72, 72]);
    assert.deepEqual(await read(16), autoUpdate(2624, 0, 3840, 2160));

    // Pause/resume on Display 5 (x=2624) exercises Apple's right += x probe expansion.
    command({ type: "pause" });
    command({ type: "capture", edge: 3, generation: 30, maxHeight: 1440 });
    assert.equal((await record("size")).header.sourceWidth, 3840);
    assert.deepEqual(await read(16), autoUpdate(2624, 0, 3840, 2160, -1));
    assert.deepEqual(await read(10), updateRequest(2624, 0, 1, 1));
    // No intersection, too tall, or one pixel too far right: none is a wake.
    socket.write(rawUpdate([2625, 0, 2, 3, 90], [2624, 0, 2627, 4, 91], [2624, 0, 2628, 3, 92]));
    await expectWaiting({ ...ctx, ...io }, 3);
    // screensharingd adds x again to the right edge, then pads and clips.
    socket.write(rawUpdate([2624, 0, 2627, 3, 93]));
    assert.deepEqual(await read(10), updateRequest(2624, 0, 3840, 2160));
    socket.write(rawUpdate([2624, 0, 3840, 2160, 74], [2624, 0, 2627, 3, 94]));
    await expectSurface(record, 30, [74, 74, 74]);
    assert.deepEqual(await read(16), autoUpdate(2624, 0, 3840, 2160));
    ctx.child.stdin.end();
    assert.equal((await ctx.exit)[0], 0);
  });

  const offsetPanels = [main, { ...left, y: 80, h: 200 }];
  const equalPixels = [
    [7, 0, 0, 320, 240],
    [42, 320, 0, 320, 240],
  ];
  const equalInfo = displayInfo2(640, 240, equalPixels);

  it("rearms a cleared first pull and drains queued push frames across a same-screen pause", async (t) => {
    const ctx = consoleFixture(t, { displays: [main, left] }, ["--trace-viewport"]);
    const io = await handshake(ctx, 0, dimensions(640, 240), appleRfb);
    const { command, read, socket } = io;
    const view = [320, 0, 320, 240];
    const server = appleFrameServer(io, [view, [0, 0, 320, 240]]);
    await expectDisplayQuery(read);
    const capture = (generation) =>
      command({ type: "capture", edge: 0, generation, maxHeight: 720 });
    capture(1);
    await ctx.record("size");
    await server.receive(updateRequest(...view));
    // A metadata reset can share its update with a neighboring display's
    // overscan. There will be no further response to the original pull.
    server.metadata(together(rect(640, 240, -223), rawUpdate([318, 0, 2, 240, 99])));
    await server.receive(updateRequest(...view));
    server.force(33);
    await expectSurface(ctx.record, 1, [33, 33, 33]);
    await server.receive(autoUpdate(...view));
    command({ type: "pause" });
    command({ type: "pause" });
    await server.receive(autoUpdate(...view, -1));
    socket.write(rawUpdate([...view, 40]));
    capture(2);
    await ctx.record("size");
    await server.receive(updateRequest(320, 0, 1, 1));
    socket.write(rawUpdate([...view, 41]));
    socket.write(rawUpdate([...view, 42]));
    await expectWaiting({ ...ctx, ...io });
    server.force(43);
    await server.receive(updateRequest(...view));
    server.force(55);
    await expectSurface(ctx.record, 2, [55, 55, 55]);
    await server.receive(autoUpdate(...view));
    ctx.child.stdin.end();
    assert.equal((await ctx.exit)[0], 0);
  });

  it("seals equal-size DisplayInfo2 switches, retains the chosen ID and discards stale rectangles", async (t) => {
    const ctx = consoleFixture(t, { displays: offsetPanels }, ["--trace-viewport"]);
    const io = await handshake(ctx, 0, dimensions(640, 240), appleRfb);
    const { record } = ctx;
    const { socket, read, command } = io;
    await expectDisplayQuery(read);
    socket.write(equalInfo);
    assert.equal((await record("displays")).header.activeDisplayId, "42");
    command({ type: "capture", edge: 1, generation: 1, maxHeight: 1080 });
    await record("size");
    assert.deepEqual(await read(10), updateRequest(320, 0, 320, 240));
    socket.write(rawUpdate([320, 0, 320, 240, 17]));
    await expectSurface(record, 1, [17, 17, 17]);
    assert.deepEqual(await read(16), autoUpdate(320, 0, 320, 240));
    command({ type: "select_display", edge: 1, displayId: "7", serial: 1 });
    const changed = (await record("displays")).header;
    assert.deepEqual([changed.edge, changed.activeDisplayId], [2, "7"]);
    assert((await record("ack")).header.ok);
    command({ type: "capture", edge: 2, generation: 2, maxHeight: 1080 });
    await record("size");
    assert.deepEqual(await read(16), autoUpdate(320, 0, 320, 240, -1));
    assert.deepEqual(await read(10), updateRequest(0, 0, 320, 240));
    socket.write(rawUpdate([0, 0, 320, 120, 29]));
    socket.write(rawUpdate([0, 120, 320, 120, 43]));
    await expectWaiting({ ...ctx, ...io }, 2);
    // A new origin with unchanged framebuffer dimensions is still an edge.
    const moved = displayInfo2(640, 240, [
      [42, 0, 0, 320, 240],
      [7, 320, 0, 320, 240],
    ]);
    socket.write(together(moved, rawUpdate([0, 0, 320, 240, 99])));
    const next = (await record("displays")).header;
    assert.deepEqual([next.edge, next.activeDisplayId], [3, "7"]);
    command({ type: "capture", edge: 3, generation: 3, maxHeight: 1080 });
    await record("size");
    assert.deepEqual(await read(10), updateRequest(320, 0, 320, 240));
    socket.write(rawUpdate([320, 0, 320, 240, 53]));
    await expectSurface(record, 3, [53, 53, 53]);
    assert.deepEqual(await read(16), autoUpdate(320, 0, 320, 240));
    ctx.child.stdin.end();
    assert.equal((await ctx.exit)[0], 0);
  });

  it("takes framebuffer size from DisplayInfo2 alone even with an unusable map, then unplugs to one screen", async (t) => {
    const ctx = consoleFixture(t, { displays: offsetPanels }, ["--trace-viewport"]);
    const { read, socket, command } = await handshake(ctx, 0, dimensions(640, 240), appleRfb);
    const { record } = ctx;
    await expectDisplayQuery(read);
    command({ type: "capture", edge: 0, generation: 1, maxHeight: 1080 });
    await record("size");
    assert.deepEqual(await read(10), updateRequest(0, 0, 640, 240));
    socket.write(rawUpdate([320, 0, 320, 240, 73]));
    const smaller = displayInfo2(600, 240, [
      [42, 300, 0, 300, 240],
      [7, 0, 60, 301, 180], // Overlap invalidates only the crop.
    ]);
    socket.write(together(smaller, rawUpdate([320, 0, 320, 240, 98])));
    const resized = (await record("displays")).header;
    assert.deepEqual([resized.sourceWidth, resized.sourceHeight, resized.displays], [600, 240, []]);
    command({ type: "capture", edge: 1, generation: 2, maxHeight: 1080 });
    await record("size");
    assert.deepEqual(await read(10), updateRequest(0, 0, 600, 1));
    socket.write(rawUpdate([300, 0, 300, 1, 37]));
    assert.deepEqual(await read(10), updateRequest(0, 0, 600, 240));
    socket.write(rawUpdate([300, 0, 300, 240, 65], [0, 60, 300, 180, 55]));
    await expectSurface(record, 2, [0, 55, 65]);
    assert.deepEqual(await read(10), updateRequest(0, 0, 600, 240, true));
    command({ type: "pause" });
    command({ type: "input", edge: 1, serial: 1, input: { kind: "release" } });
    await record("ack");
    ctx.set({ displays: [main] });
    socket.write(displayInfo2(320, 240, [[42, 0, 0, 320, 240]]));
    const single = (await record("displays")).header;
    assert.deepEqual([single.edge, single.sourceWidth, single.sourceHeight], [2, 320, 240]);
    assert.deepEqual(single.displays, []);
    command({ type: "capture", edge: 2, generation: 3, maxHeight: 1080 });
    await record("size");
    assert.deepEqual(await read(10), updateRequest(0, 0, 1, 1));
    socket.write(rawUpdate([0, 0, 1, 1, 1]));
    assert.deepEqual(await read(10), updateRequest(0, 0, 320, 240));
    socket.write(rawUpdate([0, 0, 320, 240, 35]));
    await expectSurface(record, 3, [35, 35, 35]);
    ctx.child.stdin.end();
    assert.equal((await ctx.exit)[0], 0);
  });

  it("prefers Apple pixels over a proportional crop and drains its old overscan after a resize", async (t) => {
    const ctx = consoleFixture(t, { displays: [main, left] }, ["--trace-viewport"]);
    const { ready, read, command, socket } = await handshake(
      ctx,
      0,
      dimensions(640, 240),
      appleRfb,
    );
    assert.equal(ready.sourceWidth, 320);
    await expectDisplayQuery(read);
    socket.write(
      displayInfo2(640, 240, [
        [7, 0, 20, 280, 220],
        [42, 280, 0, 360, 240],
      ]),
    );
    assert.equal((await ctx.record("displays")).header.sourceWidth, 360);
    command({ type: "capture", edge: 1, generation: 1, maxHeight: 1080 });
    await ctx.record("size");
    assert.deepEqual(await read(10), updateRequest(280, 0, 360, 240));
    // Unrecognized IDs invalidate the old pixel map. CG still fits the new size exactly.
    socket.write(
      displayInfo2(512, 192, [
        [9, 0, 0, 200, 192],
        [42, 200, 0, 312, 192],
      ]),
    );
    const changed = (await ctx.record("displays")).header;
    assert.deepEqual([changed.sourceWidth, changed.sourceHeight], [256, 192]);
    command({ type: "capture", edge: 2, generation: 2, maxHeight: 1080 });
    await ctx.record("size");
    assert.deepEqual(await read(10), updateRequest(256, 0, 1, 1));
    socket.write(rawUpdate([0, 0, 640, 4, 95]));
    socket.write(rawUpdate([256, 0, 1, 1, 96]));
    assert.deepEqual(await read(10), updateRequest(256, 0, 256, 192));
    socket.write(rawUpdate([256, 0, 256, 192, 42]));
    await expectSurface(ctx.record, 2, [42, 42, 42]);
    ctx.child.stdin.end();
    assert.equal((await ctx.exit)[0], 0);
  });

  it("drops a previously verified pixel map on invalid DisplayInfo2 and consumes legacy DisplayInfo in place", async (t) => {
    const ctx = consoleFixture(t, { displays: offsetPanels }, ["--trace-viewport"]);
    const { read, command, socket } = await handshake(ctx, 0, dimensions(640, 240), appleRfb);
    await expectDisplayQuery(read);
    const alter = (offset, bytes) => {
      const packet = Buffer.from(equalInfo);
      bytes.copy(packet, 16 + offset);
      return packet;
    };
    const wrongCount = alter(20, be(3, 2));
    let edge = 0;
    for (const invalid of [
      Buffer.concat([rect(0, 0, 0x451), be(3, 2), Buffer.from([0, 5, 0])]),
      wrongCount,
      alter(2, be(6, 2)), // Unknown version.
      alter(8, dimensions(0, 240)),
      alter(12, be(42)), // Server already selected a display.
      alter(22 + 16, be(42)), // Duplicate ID.
      alter(22 + 16, be(99)), // Different active set.
      alter(22 + 28, be(-1, 2)), // Signed top.
      alter(22 + 30, be(1, 2)), // Bounding box no longer touches x=0.
      alter(22 + 34, be(321, 2)), // Overlap.
      alter(22 + 56 + 34, be(641, 2)), // Outside the framebuffer.
    ]) {
      socket.write(equalInfo);
      assert.equal((await ctx.record("displays")).header.activeDisplayId, "42");
      edge++;
      socket.write(invalid);
      const fallback = (await ctx.record("displays")).header;
      assert.deepEqual(
        [fallback.edge, fallback.activeDisplayId, fallback.displays],
        [++edge, "all", []],
      );
    }
    command({ type: "capture", edge, generation: 1, maxHeight: 1080 });
    await ctx.record("size");
    assert.deepEqual(await read(10), updateRequest(0, 0, 640, 240));
    // Old 0x44d carries a 10-byte header including a count, not a byte length.
    const legacy = Buffer.concat([
      rect(0, 0, 0x44d),
      dimensions(640, 240),
      be(0),
      be(2, 2),
      Buffer.alloc(56, 11),
    ]);
    socket.write(together(legacy, wrongCount, rawUpdate([0, 0, 640, 240, 75])));
    await expectSurface(ctx.record, 1, [75, 75, 75]);
    assert.deepEqual(await read(10), updateRequest(0, 0, 640, 240, true));
    ctx.child.stdin.end();
    assert.equal((await ctx.exit)[0], 0);
  });

  it("subscribes once on wake even when locked, then invalidates the map on a CG-only change", async (t) => {
    const locked = { CGSSessionScreenIsLocked: true, onlineDisplays: offsetPanels };
    const ctx = consoleFixture(t, { ...locked, displays: [] }, ["--trace-viewport"]);
    const { ready, read, command, socket } = await handshake(
      ctx,
      0,
      dimensions(640, 240),
      appleRfb,
    );
    assert(ready.locked);
    command({ type: "capture", generation: 1, edge: 0, maxHeight: 1080 });
    await ctx.record("size");
    assert.deepEqual(await read(10), updateRequest(0, 0, 640, 240));
    socket.write(rawUpdate([320, 0, 320, 240, 38]));
    socket.write(rawUpdate([0, 40, 320, 200, 44]));
    await expectSurface(ctx.record, 1, [0, 44, 38]);
    assert.deepEqual(await read(10), updateRequest(0, 0, 640, 240, true));
    ctx.set({ ...locked, displays: offsetPanels });
    await expectDisplayQuery(read);
    socket.write(equalInfo);
    assert.equal((await ctx.record("displays")).header.activeDisplayId, "42");
    command({ type: "capture", generation: 2, edge: 1, maxHeight: 1080 });
    await ctx.record("size");
    assert.deepEqual(await read(10), updateRequest(320, 0, 1, 1));
    socket.write(rawUpdate([320, 0, 1, 1, 18]));
    assert.deepEqual(await read(10), updateRequest(320, 0, 320, 240));
    socket.write(rawUpdate([320, 0, 320, 240, 50]));
    await expectSurface(ctx.record, 2, [50, 50, 50]);
    assert.deepEqual(await read(16), autoUpdate(320, 0, 320, 240));
    command({ type: "select_display", displayId: "7", serial: 1, edge: 1 });
    assert.equal((await ctx.record("ack")).header.ok, false);
    ctx.set({ ...locked, displays: [main, { ...offsetPanels[1], y: 95 }] });
    const fallback = (await ctx.record("displays")).header;
    assert.deepEqual([fallback.edge, fallback.activeDisplayId, fallback.displays], [2, "all", []]);
    command({ type: "capture", generation: 3, edge: 2, maxHeight: 1080 });
    await ctx.record("size");
    assert.deepEqual(await read(16), autoUpdate(320, 0, 320, 240, -1));
    assert.deepEqual(await read(10), updateRequest(0, 0, 640, 1));
    ctx.child.stdin.end();
    assert.equal((await ctx.exit)[0], 0);
  });

  it("requires valid Apple capabilities and an awake primary before requesting DisplayInfo", async (t) => {
    const missing = Buffer.from(appleExtension);
    missing[7] &= ~0x04;
    const malformed = Buffer.from(appleExtension);
    malformed[1] = 1;
    for (const [rfb, primary] of [
      [{ payload: appleExtension }, main],
      [{ ...appleRfb, payload: missing }, main],
      [{ apple: true, payload: malformed }, main],
      [appleRfb, { ...main, asleep: true }],
    ]) {
      const ctx = consoleFixture(t, { displays: [primary, left] });
      const { read, command } = await handshake(ctx, 0, dimensions(640, 240), rfb);
      command({ type: "capture", edge: 0, generation: 1, maxHeight: 1080 });
      assert.deepEqual(await read(10), updateRequest(320, 0, 320, 240));
      ctx.child.stdin.end();
      assert.equal((await ctx.exit)[0], 0);
    }
  });

  it("requires the actual display union in all mode and strict coverage of a selected screen", async (t) => {
    const displays = [main, { ...left, y: 60, h: 180 }];
    const ctx = consoleFixture(t, { displays }, ["--trace-viewport"]);
    const io = await handshake(ctx, 0, dimensions(640, 240), appleRfb);
    const { socket, read, command, ready } = io;
    await expectDisplayQuery(read);
    assert.equal(ready.activeDisplayId, "42");
    command({ type: "capture", generation: 1, edge: 0, maxHeight: 1080 });
    await ctx.record("size");
    assert.deepEqual(await read(10), updateRequest(320, 0, 320, 240));
    // Both projections are full, but the selected screen still has a hole.
    socket.write(rawUpdate([320, 0, 320, 120, 11], [320, 120, 160, 120, 12]));
    await expectWaiting({ ...ctx, ...io });
    socket.write(rawUpdate([320, 0, 320, 240, 29]));
    await expectSurface(ctx.record, 1, [29, 29, 29]);
    assert.deepEqual(await read(16), autoUpdate(320, 0, 320, 240));
    command({ type: "select_display", displayId: "all", edge: 0, serial: 1 });
    assert.equal((await ctx.record("displays")).header.activeDisplayId, "all");
    assert((await ctx.record("ack")).header.ok);
    command({ type: "capture", generation: 2, edge: 1, maxHeight: 1080 });
    await ctx.record("size");
    assert.deepEqual(await read(16), autoUpdate(320, 0, 320, 240, -1));
    assert.deepEqual(await read(10), updateRequest(320, 0, 1, 1));
    socket.write(rawUpdate([320, 0, 1, 1, 240]));
    assert.deepEqual(await read(10), updateRequest(0, 0, 640, 240));
    socket.write(rawUpdate([320, 0, 320, 240, 61], [0, 60, 320, 60, 74]));
    await expectWaiting({ ...ctx, ...io }, 1);
    socket.write(rawUpdate([0, 120, 320, 120, 63]));
    await expectSurface(ctx.record, 2, [0, 63, 61]);
    ctx.child.stdin.end();
    assert.equal((await ctx.exit)[0], 0);
  });

  it("accepts clipped Apple probes on 3.8 and ignores a separate neighbor update after full coverage", async (t) => {
    const ctx = consoleFixture(t, { displays: [main, left] }, ["--trace-viewport"]);
    const io = await handshake(ctx, 0, dimensions(640, 240));
    const { socket, read, command } = io;
    const capture = (generation) =>
      command({ type: "capture", generation, edge: 0, maxHeight: 1080, blocked: true });
    const full = updateRequest(320, 0, 320, 240);
    const incremental = updateRequest(0, 0, 640, 240, true);
    capture(1);
    await ctx.record("size");
    assert.deepEqual(await read(10), full);
    command({ type: "pause" });
    capture(2);
    await ctx.record("size");
    assert.deepEqual(await read(10), updateRequest(320, 0, 1, 1));
    // The left panel's slice is inside the padded bounds but misses the probe.
    socket.write(rawUpdate([318, 0, 2, 3, 91]));
    await expectWaiting({ ...ctx, ...io });
    socket.write(rawUpdate([320, 0, 320, 3, 92]));
    assert.deepEqual(await read(10), full);
    socket.write(rawUpdate([320, 0, 320, 240, 41]));
    assert.deepEqual(await read(10), incremental);
    socket.write(rawUpdate([318, 0, 2, 240, 93]));
    assert.deepEqual(await read(10), incremental);
    socket.write(rawUpdate([320, 0, 320, 3, 94]));
    assert.deepEqual(await read(10), incremental);
    command({ type: "bitrate", generation: 2, bitrate: 4000000 });
    await expectSurface(ctx.record, 2, [41, 41, 41]);
    // Once the IDR is out, the same shape is a legitimate incremental.
    socket.write(rawUpdate([320, 0, 320, 3, 55]));
    await expectSurface(ctx.record, 2, [55, 41, 41], false);
    ctx.child.stdin.end();
    assert.equal((await ctx.exit)[0], 0);
  });

  it("drains an unfinished full request across pause and ignores late wakes until the first IDR", async (t) => {
    const ctx = consoleFixture(t, {}, ["--trace-viewport"]);
    const io = await handshake(ctx);
    const { command, read, socket } = io;
    const full = updateRequest(0, 0, 640, 480);
    command({ type: "capture", generation: 1, edge: 0, maxHeight: 1080 });
    await ctx.record("size");
    assert.deepEqual(await read(10), full);
    command({ type: "pause" });
    command({ type: "capture", generation: 2, edge: 0, maxHeight: 1080, blocked: true });
    await ctx.record("size");
    assert.deepEqual(await read(10), updateRequest(0, 0, 1, 1));
    socket.write(fullImage(66));
    assert.deepEqual(await read(10), full);
    socket.write(rawUpdate([0, 0, 1, 1, 82]));
    await expectWaiting({ ...ctx, ...io });
    socket.write(fullImage(47));
    assert.deepEqual(await read(10), updateRequest(0, 0, 640, 480, true));
    // The new surface is complete but transport backpressure still holds the IDR.
    socket.write(rawUpdate([0, 0, 1, 1, 83]));
    assert.deepEqual(await read(10), updateRequest(0, 0, 640, 480, true));
    command({ type: "bitrate", generation: 2, bitrate: 4000000 });
    await expectSurface(ctx.record, 2, [47, 47, 47]);
    // The same one-pixel incremental is legitimate once streaming.
    socket.write(rawUpdate([0, 0, 1, 1, 35]));
    await expectSurface(ctx.record, 2, [35, 47, 47], false);
    ctx.child.stdin.end();
    assert.equal((await ctx.exit)[0], 0);
  });

  it("seals split full responses on lock and drains across an unverified layout with a gap at (0, 0)", async (t) => {
    // Mismatched aspect ratio: neither selecting a screen nor guessing a crop is safe.
    const displays = [main, { ...left, y: 80, h: 200 }];
    const ctx = consoleFixture(t, { displays }, ["--trace-viewport"]);
    const io = await handshake(ctx, 0, dimensions(640, 240), appleRfb);
    const { ready, read, socket, command } = io;
    await expectDisplayQuery(read);
    assert.deepEqual(ready.displays, []);
    const full = updateRequest(0, 0, 640, 240);
    command({ type: "capture", generation: 1, edge: 0, maxHeight: 1080 });
    await ctx.record("size");
    assert.deepEqual(await read(10), full);
    socket.write(rawUpdate([320, 0, 320, 240, 99]));
    await expectWaiting({ ...ctx, ...io });
    ctx.set({ displays, CGSSessionScreenIsLocked: true });
    assert.equal((await ctx.record("lock")).header.edge, 1);
    command({ type: "capture", generation: 2, edge: 1, maxHeight: 1080 });
    await ctx.record("size");
    // The server clips the probe to real displays. A 1x1 at the origin would get no reply.
    assert.deepEqual(await read(10), updateRequest(0, 0, 640, 1));
    socket.write(rawUpdate([0, 80, 320, 160, 98]));
    // A partial old display is not a fence. A swallowed probe can be retried.
    assert.deepEqual(await read(10), updateRequest(0, 0, 640, 1));
    socket.write(rawUpdate([320, 0, 320, 3, 97]));
    assert.deepEqual(await read(10), full);
    // Neither a late clipped probe nor repeated tiles can fill a projection gap.
    socket.write(rawUpdate([0, 0, 1, 1, 96], [160, 0, 160, 3, 95]));
    socket.write(rawUpdate([0, 80, 160, 160, 58], [320, 0, 320, 60, 46]));
    socket.write(rawUpdate([320, 80, 320, 160, 46], [320, 80, 320, 160, 46]));
    await expectWaiting({ ...ctx, ...io }, 1);
    socket.write(rawUpdate([160, 80, 160, 160, 58]));
    await expectWaiting({ ...ctx, ...io }, 1);
    socket.write(rawUpdate([320, 60, 320, 20, 46]));
    await expectSurface(ctx.record, 2, [0, 58, 46]);
    assert.deepEqual(await read(10), updateRequest(0, 0, 640, 240, true));
    ctx.child.stdin.end();
    assert.equal((await ctx.exit)[0], 0);
  });

  it("keeps both incremental display updates arriving inside one frame interval", async (t) => {
    const ctx = consoleFixture(t, { displays: [], onlineDisplays: [main, left] }, [
      "--trace-viewport",
    ]);
    const { socket, read, command } = await handshake(ctx, 0, dimensions(640, 240));
    command({ type: "capture", edge: 0, generation: 1, maxHeight: 1080, fps: 20, blocked: true });
    await ctx.record("size");
    assert.deepEqual(await read(10), updateRequest(0, 0, 640, 240));
    socket.write(rawUpdate([0, 60, 320, 180, 8], [320, 0, 320, 240, 9]));
    assert.deepEqual(await read(10), updateRequest(0, 0, 640, 240, true));
    socket.write(
      Buffer.concat([
        rawUpdate([0, 120, 4, 4, 17]),
        rawUpdate([636, 236, 4, 4, 28]),
        be(0x03000000),
        be(-8),
        be(0x11000001),
        be(65535),
      ]),
    );
    await ctx.record("clipboard");
    command({ type: "bitrate", generation: 1, bitrate: 4000000 });
    await expectSurface(ctx.record, 1, [0, 17, 28]);
    ctx.child.stdin.end();
    assert.equal((await ctx.exit)[0], 0);
  });

  it("cannot mistake a delayed wake from an earlier pause for the next full request's drain", async (t) => {
    const ctx = consoleFixture(t, {}, ["--trace-viewport"]);
    const { command, read, socket } = await handshake(ctx);
    const full = updateRequest(0, 0, 640, 480);
    const capture = async (generation) => {
      if (generation > 1) command({ type: "pause" });
      command({ type: "capture", generation, edge: 0, maxHeight: 1080 });
      assert.equal((await ctx.record("size")).header.generation, generation);
    };
    await capture(1);
    assert.deepEqual(await read(10), full);
    await capture(2);
    assert.deepEqual(await read(10), updateRequest(0, 0, 1, 1));
    socket.write(fullImage(11));
    assert.deepEqual(await read(10), full);
    await capture(3);
    assert.deepEqual(await read(10), updateRequest(0, 8, 1, 1));
    socket.write(rawUpdate([0, 0, 3, 3, 13]));
    await expectWaiting({ ...ctx, command, read, socket });
    socket.write(rawUpdate([0, 6, 3, 5, 22]));
    assert.deepEqual(await read(10), full);
    // Delayed copies of *both* probes must not overwrite the new pixels.
    socket.write(rawUpdate([0, 0, 640, 480, 33], [0, 6, 3, 5, 23], [0, 0, 3, 3, 13]));
    await expectSurface(ctx.record, 3, [33, 33, 33]);
    ctx.child.stdin.end();
    assert.equal((await ctx.exit)[0], 0);
  });

  it("retires split coverage and old-size fragments when DesktopSize shrinks mid-request", async (t) => {
    const ctx = consoleFixture(t, { displays: [], onlineDisplays: [main, left] }, [
      "--trace-viewport",
    ]);
    const io = await handshake(ctx, 0, dimensions(640, 240), appleRfb);
    const { command, read, socket } = io;
    command({ type: "capture", generation: 1, edge: 0, maxHeight: 1080 });
    await ctx.record("size");
    assert.deepEqual(await read(10), updateRequest(0, 0, 640, 240));
    socket.write(rawUpdate([0, 60, 320, 180, 41]));
    socket.write(rect(600, 240, -223));
    const { edge } = (await ctx.record("displays")).header;
    command({ type: "capture", generation: 2, edge, maxHeight: 1080 });
    await ctx.record("size");
    assert.deepEqual(await read(10), updateRequest(0, 0, 600, 1));
    socket.write(rawUpdate([320, 0, 320, 240, 42]));
    socket.write(rawUpdate([300, 0, 300, 1, 44]));
    assert.deepEqual(await read(10), updateRequest(0, 0, 600, 240));
    socket.write(rawUpdate([300, 0, 300, 240, 57]));
    await expectWaiting({ ...ctx, ...io }, edge);
    socket.write(rawUpdate([0, 60, 300, 180, 56]));
    await expectSurface(ctx.record, 2, [0, 56, 57]);
    ctx.child.stdin.end();
    assert.equal((await ctx.exit)[0], 0);
  });
  async function startDesktop(t, flags = [], rfb = {}) {
    const ctx = consoleFixture(t, {}, flags);
    const io = await handshake(ctx, 0, undefined, rfb);
    io.command({ type: "capture", generation: 1, edge: 0, maxHeight: 1080, bitrate: 2200000 });
    assert.deepEqual(await io.read(10), updateRequest(0, 0, 640, 480));
    io.socket.write(fullImage());
    await ctx.record("size");
    await ctx.record("configuration");
    assert.equal((await ctx.record("frame")).header.keyframe, true);
    assert.deepEqual(await io.read(10), updateRequest(0, 0, 640, 480, true));
    return { ...ctx, ...io };
  }
  it("drains a stale incremental, rejects incomplete overlapping updates and resumes on full coverage", async (t) => {
    const { command, record, socket, read, child, exit } = await startDesktop(t);
    command({ type: "pause" });
    command({ type: "capture", generation: 3, edge: 0, maxHeight: 1080 });
    assert.equal((await record("size")).header.generation, 3);
    assert.deepEqual(await read(10), Buffer.from([3, 0, 0, 0, 0, 0, 0, 1, 0, 1]));
    // An entire old desktop may still be in the pipe. It can't prime the new encoder.
    socket.write(fullImage(66));
    assert.deepEqual(
      await read(10),
      Buffer.concat([Buffer.from([3, 0, 0, 0, 0, 0]), dimensions(640, 480)]),
    );
    socket.write(Buffer.concat([rect(1, 1), Buffer.alloc(4)]));
    const half = (y) =>
      Buffer.concat([
        dimensions(0, y),
        dimensions(640, 240),
        be(0),
        Buffer.alloc(640 * 240 * 4, 91),
      ]);
    const tiled = (y) => Buffer.concat([be(2), half(0), half(y)]);
    socket.write(tiled(0));
    // A capability response provides a barrier on the same ordered test socket.
    socket.write(Buffer.concat([be(0x03000000), be(-8), be(0x11000001), be(65535)]));
    await record("clipboard");
    await read(16);
    command({ type: "input", edge: 0, serial: 1, input: { kind: "key", keysym: 65, down: true } });
    assert.equal((await record("ack")).header.ok, false);
    socket.write(tiled(240));
    assert.equal((await record("configuration")).header.generation, 3);
    const frame = (await record("frame")).header;
    assert(frame.keyframe && frame.generation === 3);
    child.stdin.end();
    assert.equal((await exit)[0], 0);
  });
  function wirePointers(x, y, masks) {
    return Buffer.concat(
      masks.map((mask) => Buffer.concat([Buffer.from([5, mask]), dimensions(x, y)])),
    );
  }
  // Expected values are independent of the Swift encoder, from in-memory
  // CGEvent(.pixel) samples. All offsets here are relative to the payload.
  function wireScroll(x, y, [px, linesX, fixedX], [py, linesY, fixedY]) {
    const payload = Buffer.alloc(54);
    payload.writeUInt16BE(11, 2);
    payload.writeInt16BE(linesX, 4);
    payload.writeInt16BE(linesY, 6);
    payload.writeInt32BE(fixedX, 0x0a);
    payload.writeInt32BE(fixedY, 0x0e);
    payload.writeInt32BE(px, 0x16);
    payload.writeInt32BE(py, 0x1a);
    payload.writeUInt32BE(2, 0x2e);
    payload.writeUInt16BE(x, 0x32);
    payload.writeUInt16BE(y, 0x34);
    return Buffer.concat([Buffer.from([0x17, 0, 0, 0x36]), payload]);
  }
  const zeroAxis = [0, 0, 0];
  it("negotiates v5 over the Aqua channel and accepts the exact 22-byte capability header", async (t) => {
    const ctx = await bridgeFixture(t);
    assert.equal(appleExtension.length, 22);
    const { ready, socket, read, command } = await handshake(ctx, 0, undefined, {
      ...appleRfb,
      payload: appleExtension,
    });
    assert.equal(ready.preciseScroll, true);
    command({ type: "capture", generation: 1, edge: 0, maxHeight: 1080 });
    assert.deepEqual(await read(10), updateRequest(0, 0, 640, 480));
    socket.write(fullImage());
    await ctx.record("size");
    await ctx.record("configuration");
    await ctx.record("frame");
    await read(10);
    command({
      type: "input",
      edge: 0,
      serial: 1,
      input: {
        kind: "scroll",
        x: 0,
        y: 1,
        buttons: 0,
        dx: 1,
        dy: 0,
      },
    });
    assert((await ctx.record("ack")).header.ok);
    assert.deepEqual(
      await read(64),
      Buffer.concat([wirePointers(0, 479, [0]), wireScroll(0, 479, [-1, -1, -6553], zeroAxis)]),
    );
    ctx.bridge.end();
    assert.equal((await ctx.exit)[0], 0);
  });
  it("resumes .889 on the lock screen using only explicit framebuffer requests", async (t) => {
    const { command, set, read, socket, record, child, exit } = await startDesktop(t, [], appleRfb);
    command({ type: "pause" });
    set({ CGSSessionScreenIsLocked: true });
    const lock = (await record("lock")).header;
    assert.equal(lock.locked, true);
    command({ type: "capture", generation: 2, edge: lock.edge, maxHeight: 1080 });
    await record("size");
    assert.deepEqual(await read(10), updateRequest(0, 0, 1, 1));
    socket.write(Buffer.concat([rect(1, 1), Buffer.alloc(4)]));
    assert.deepEqual(await read(10), updateRequest(0, 0, 640, 480));
    socket.write(fullImage());
    await record("configuration");
    assert.equal((await record("frame")).header.generation, 2);
    assert.deepEqual(await read(10), updateRequest(0, 0, 640, 480, true));
    child.stdin.end();
    assert.equal((await exit)[0], 0);
  });
  it("primes screensharingd once for the full Retina desktop and pulls only the selected display", async (t) => {
    const displays = [
      { ...left, x: -1920, w: 1920, h: 1080 },
      { ...main, w: 1920, h: 1080 },
    ];
    const ctx = consoleFixture(t, { displays });
    const { command, read, socket } = await handshake(ctx, 0, dimensions(7680, 2160), {
      ...appleRfb,
      payload: Buffer.from("000000000001bff6e723ec0000000000000000000000", "hex"),
    });
    await expectDisplayQuery(read);
    command({ type: "capture", generation: 1, edge: 0, maxHeight: 1080 });
    await ctx.record("size");
    assert.deepEqual(await read(10), updateRequest(3840, 0, 3840, 2160));
    socket.write(rect(3840, 1080, -223));
    const changed = (await ctx.record("displays")).header;
    command({ type: "capture", generation: 2, edge: changed.edge, maxHeight: 1080 });
    await ctx.record("size");
    assert.deepEqual(await read(10), updateRequest(1920, 0, 1920, 1080));
    ctx.child.stdin.end();
    assert.equal((await ctx.exit)[0], 0);
  });
  it("sends exact continuous X/Y deltas at cropped Retina coordinates in a single write", async (t) => {
    const ctx = consoleFixture(t, { displays: [left, main] }, ["--trace-pointer"]);
    const { ready, command, read, socket } = await handshake(
      ctx,
      0,
      dimensions(1280, 480),
      appleRfb,
    );
    assert.equal(ready.preciseScroll, true);
    assert.equal(ready.activeDisplayId, "42");
    await expectDisplayQuery(read);
    command({ type: "capture", generation: 1, edge: 0, maxHeight: 1080 });
    await ctx.record("size");
    assert.deepEqual(await read(10), updateRequest(640, 0, 640, 480));
    socket.write(Buffer.concat([rect(1280, 480), Buffer.alloc(1280 * 480 * 4, 42)]));
    await ctx.record("configuration");
    await ctx.record("frame");
    assert.deepEqual(await read(16), autoUpdate(640, 0, 640, 480));
    let serial = 0;
    const check = async (input, ...parts) => {
      command({ type: "input", edge: 0, serial: ++serial, input });
      if (parts.length) {
        const expected = Buffer.concat(parts);
        assert.equal((await ctx.record("fixturePointerWrite")).header.length, expected.length);
        assert.deepEqual(await read(expected.length), expected);
      }
      const { header } = await ctx.record("ack");
      assert.equal(header.serial, serial);
      assert.equal(header.ok, parts.length > 0);
    };
    const at = { kind: "scroll", x: 0, y: 0, buttons: 4, dx: -3, dy: 16 };
    for (const bad of [
      { dx: 481 },
      { dy: -481 },
      { dx: 0, dy: 0 },
      { dy: 0.5 },
      { buttons: 8 },
      { x: -1 },
    ])
      await check({ ...at, ...bad });
    await check(
      at,
      wirePointers(640, 0, [2]),
      wireScroll(640, 0, [3, 1, 19660], [-16, -1, -104857]),
    );
    await check({ ...at, dx: 0, dy: -1 }, wireScroll(640, 0, zeroAxis, [1, 1, 6553]));
    await check(
      { ...at, dx: 480, dy: -480 },
      wireScroll(640, 0, [-480, -48, -3145728], [480, 48, 3145728]),
    );
    await check(
      { ...at, buttons: 2, dx: 29, dy: 0 },
      wirePointers(640, 0, [4]),
      wireScroll(640, 0, [-29, -2, -190054], zeroAxis),
    );
    await check(
      { ...at, x: 1, y: 1, buttons: 2, dx: 1, dy: -3 },
      wirePointers(1279, 479, [4]),
      wireScroll(1279, 479, [-1, -1, -6553], [3, 1, 19660]),
    );
    await check({ kind: "release" }, wirePointers(1279, 479, [0]));
    await check(
      { ...at, x: 1, y: 1, buttons: 0, dx: 0, dy: 1 },
      wirePointers(1279, 479, [0]),
      wireScroll(1279, 479, zeroAxis, [-1, -1, -6553]),
    );
    ctx.child.stdin.end();
    assert.equal((await ctx.exit)[0], 0);
  });
  const noCaptureInit = Buffer.from(appleExtension);
  noCaptureInit[7] &= ~0x40;
  const noScroll = Buffer.from(appleExtension);
  noScroll[8] &= 0xfe;
  const invalidExtension = Buffer.from(appleExtension);
  invalidExtension[1] = 1;
  for (const [name, rfb, precise] of [
    ["3.8 server", { banner: "RFB 003.008\n", payload: appleExtension }, false],
    ["3.889 short", { apple: true, payload: appleExtension.subarray(0, 21) }, false],
    ["3.889 malformed", { apple: true, payload: invalidExtension }, false],
    ["3.889 without bit 9", { apple: true, payload: noCaptureInit }, true],
    ["3.889 without bit 23", { ...appleRfb, payload: noScroll }, false],
    ["3.889 with bits 9 and 23", appleRfb, true],
  ]) {
    it(
      "maps every button by negotiated banner independently of scroll support: " + name,
      async (t) => {
        const { command, ready, read, record, child, exit } = await startDesktop(
          t,
          ["--trace-pointer"],
          rfb,
        );
        assert.equal(ready.preciseScroll, precise ? true : undefined);
        let serial = 0;
        const center = { x: 0.5, y: 0.5, buttons: 0 };
        if (!precise) {
          command({
            type: "input",
            edge: 0,
            serial: ++serial,
            input: { ...center, kind: "scroll", dx: 1, dy: -1 },
          });
          assert.equal((await record("ack")).header.ok, false);
        }
        const masks = rfb.apple ? [0, 1, 4, 5, 2, 3, 6, 7] : [0, 1, 2, 3, 4, 5, 6, 7];
        for (const [buttons, mask] of masks.entries()) {
          const input = { ...center, kind: "pointer", buttons };
          command({ type: "input", edge: 0, serial: ++serial, input });
          assert.equal((await record("fixturePointerWrite")).header.length, 6);
          assert.deepEqual(await read(6), wirePointers(320, 240, [mask]));
          assert((await record("ack")).header.ok);
          command({
            type: "input",
            edge: 0,
            serial: ++serial,
            input: { ...input, wheel: -1, wheelX: 1 },
          });
          assert.equal((await record("fixturePointerWrite")).header.length, 12);
          assert.deepEqual(await read(12), wirePointers(320, 240, [8 | mask, mask]));
          assert((await record("ack")).header.ok);
        }
        child.stdin.end();
        assert.equal((await exit)[0], 0);
      },
    );
  }
  it("batches vertical wheel pairs once and never emits horizontal button bits to Apple", async (t) => {
    const { command, record, read, child, exit } = await startDesktop(t, ["--trace-pointer"]);
    let serial = 0;
    async function input(input, masks, x = 320, y = 240) {
      command({ type: "input", edge: 0, serial: ++serial, input });
      if (masks.length) {
        const expected = wirePointers(x, y, masks);
        assert.equal((await record("fixturePointerWrite")).header.length, expected.length);
        assert.deepEqual(await read(expected.length), expected);
      }
      const { header } = await record("ack");
      assert.equal(header.serial, serial);
      assert.equal(header.ok, true);
    }
    const center = { kind: "pointer", x: 0.5, y: 0.5, buttons: 0 };
    await input({ ...center, wheel: 3, wheelX: -2 }, [0, 16, 0, 16, 0, 16, 0]);
    await input({ ...center, wheel: -2, wheelX: 2 }, [8, 0, 8, 0]);
    await input({ ...center, wheelX: 24 }, []);
    await input({ ...center, wheelX: -24 }, []);
    await input({ ...center, buttons: 1, wheel: 1 }, [1, 17, 1]);
    await input({ ...center, buttons: 1, wheel: -1 }, [9, 1]);
    await input({ kind: "release" }, [0]);
    await input({ ...center, wheel: 1 }, [0, 16, 0]);
    await input({ kind: "release" }, []);
    await input({ ...center, wheel: -1 }, [0, 8, 0]);
    await input({ ...center, x: 1, wheel: 1 }, [0, 16, 0], 639);
    await input(center, [0]);
    await input({ ...center, wheel: 24 }, Array.from({ length: 24 }, () => [16, 0]).flat());
    child.stdin.end();
    assert.equal((await exit)[0], 0);
  });
  const wireKey = (symbol, down) =>
    Buffer.concat([Buffer.from([4, Number(down), 0, 0]), be(symbol)]);
  const wireChord = (symbols) =>
    Buffer.concat([
      ...symbols.map((symbol) => wireKey(symbol, true)),
      ...symbols.toReversed().map((symbol) => wireKey(symbol, false)),
    ]);

  it("translates Option on the RFB wire, preserves Command and releases the exact held keys", async (t) => {
    const { command, record, read, child, exit } = await startDesktop(t);
    let serial = 0;
    async function input(input) {
      command({ type: "input", serial: ++serial, edge: 0, input });
      assert.equal((await record("ack")).header.ok, true);
    }
    for (const [symbol, wire] of [
      [0xffeb, 0xffeb],
      [0xffec, 0xffec],
      [0xffea, 0xffe8],
      [0xffe9, 0xffe7],
    ]) {
      await input({ kind: "key", keysym: symbol, down: true });
      assert.deepEqual(await read(8), wireKey(wire, true));
      await input({ kind: "key", keysym: symbol, down: false });
      assert.deepEqual(await read(8), wireKey(wire, false));
    }
    await input({ kind: "shortcut", keys: [0xffeb, 119] });
    assert.deepEqual(await read(32), wireChord([0xffeb, 119]));
    await input({ kind: "shortcut", keys: [0xffeb, 0xffe9, 0xff1b] });
    assert.deepEqual(await read(48), wireChord([0xffeb, 0xffe7, 0xff1b]));
    // A chord must not release Option already held by the physical keyboard.
    await input({ kind: "key", keysym: 0xffe9, down: true });
    assert.deepEqual(await read(8), wireKey(0xffe7, true));
    await input({ kind: "shortcut", keys: [0xffeb, 0xffe9, 0xff1b] });
    assert.deepEqual(await read(32), wireChord([0xffeb, 0xff1b]));
    command({ type: "prepare_unicode", edge: 0, serial: ++serial });
    assert.equal((await record("ack")).header.ok, true);
    assert.deepEqual(await read(8), wireKey(0xffe7, false));
    child.stdin.end();
    assert.equal((await exit)[0], 0);
  });

  it("releases keyboard and mouse before requesting the system lock for exact Ctrl-Command-Q chords", async (t) => {
    const { command, record, read, child, exit } = await startDesktop(t);
    const send = (serial, input) => command({ type: "input", edge: 0, serial, input });
    send(1, { kind: "key", keysym: 0xffe9, down: true });
    send(2, { kind: "pointer", buttons: 1, x: 0, y: 0 });
    for (let i = 0; i < 2; i++) assert.equal((await record("ack")).header.ok, true);
    assert.deepEqual(await read(8), wireKey(0xffe7, true));
    assert.deepEqual(await read(6), Buffer.from([5, 1, 0, 0, 0, 0]));
    send(3, { kind: "shortcut", keys: [0xffe3, 0xffeb, 113] });
    assert.deepEqual(await read(8), wireKey(0xffe7, false));
    assert.deepEqual(await read(6), Buffer.from([5, 0, 0, 0, 0, 0]));
    await record("fixtureLock");
    assert.equal((await record("ack")).header.ok, true);
    send(4, { kind: "shortcut", keys: [81, 0xffeb, 0xffe3] });
    await record("fixtureLock");
    assert.equal((await record("ack")).header.ok, true);
    // Neither Alt nor a raw Meta keysym may trigger the lock shortcut.
    for (const modifier of [0xffe9, 0xffe7]) {
      send(5, { kind: "shortcut", keys: [0xffe3, modifier, 113] });
      assert.equal((await record("ack")).header.ok, true);
      assert.deepEqual(await read(48), wireChord([0xffe3, 0xffe7, 113]));
    }
    const extra = [0xffe3, 0xffeb, 0xffe1, 81];
    send(6, { kind: "shortcut", keys: extra });
    assert.equal((await record("ack")).header.ok, true);
    assert.deepEqual(await read(64), wireChord(extra));
    child.stdin.end();
    assert.equal((await exit)[0], 0);
  });
  it("falls back to one RFB lock chord if the system lock symbol is unavailable", async (t) => {
    const { command, record, read, child, exit } = await startDesktop(t, ["--no-lock-symbol"]);
    const keys = [0xffe3, 0xffeb, 113];
    command({ type: "input", serial: 1, edge: 0, input: { kind: "shortcut", keys } });
    assert.equal((await record("ack")).header.ok, true);
    assert.deepEqual(await read(48), wireChord(keys));
    child.stdin.end();
    assert.equal((await exit)[0], 0);
  });

  it("seals both lock edges, blocks stale commands and pastes but permits physical keys on a fresh lock screen", async (t) => {
    const { set, command, record, socket, read, exit } = await startDesktop(t);
    set({ CGSSessionScreenIsLocked: true });
    const locked = (await record("lock")).header;
    assert(locked.locked && locked.edge === 1);
    command({ type: "capture", generation: 2, edge: 0, maxHeight: 1080 });
    command({ type: "capture", generation: 3, edge: 1, maxHeight: 1080 });
    assert.equal((await record("size")).header.generation, 3);
    assert.deepEqual((await read(10)).subarray(6), dimensions(1, 1));
    socket.write(Buffer.concat([rect(1, 1), Buffer.alloc(4)]));
    assert.equal((await read(10))[1], 0);
    socket.write(fullImage(44));
    await record("configuration");
    assert.equal((await record("frame")).header.generation, 3);
    await read(10);
    const key = { kind: "key", keysym: 97, down: true };
    for (const [edge, input] of [
      [0, key],
      [1, { kind: "text", clipboard: true, text: "fixture" }],
      [1, { kind: "shortcut", keys: [0xffeb, 118] }],
      [1, { kind: "shortcut", keys: [0xffec, 86] }],
      [1, { kind: "shortcut", keys: [0xffe1, 0xff63] }],
    ]) {
      command({ type: "input", serial: 10, edge, input });
      assert.equal((await record("ack")).header.ok, false);
    }
    command({ type: "prepare_unicode", edge: 1, serial: 9 });
    assert.equal((await record("ack")).header.ok, false);
    command({ type: "clipboard_sync", edge: 1, syncId: 2, serial: 11 });
    assert.equal((await record("ack")).header.ok, false);
    // Locked: the lock command is a successful no-op. A held Super key
    // also blocks a separate V press. Neither may leave extra RFB bytes.
    command({
      type: "input",
      serial: 12,
      edge: 1,
      input: { kind: "shortcut", keys: [0xffe3, 0xffeb, 113] },
    });
    assert.equal((await record("ack")).header.ok, true);
    for (const [keysym, down, ok] of [
      [0xffeb, true, true],
      [118, true, false],
      [0xffeb, false, true],
    ]) {
      command({ type: "input", serial: 13, edge: 1, input: { kind: "key", keysym, down } });
      assert.equal((await record("ack")).header.ok, ok);
    }
    assert.deepEqual(await read(16), wireChord([0xffeb]));
    command({ type: "input", serial: 14, edge: 1, input: key });
    assert.equal((await record("ack")).header.ok, true);
    assert.deepEqual(await read(8), wireKey(key.keysym, true));
    set({});
    const unlocked = (await record("lock")).header;
    assert(!unlocked.locked && unlocked.edge === 2);
    assert.equal((await read(8))[1], 0);
    set({ CGSSessionUniqueSessionUUID: "another-console" });
    assert.equal((await record("error")).header.code, "locked");
    assert.equal((await exit)[0], 1);
  });
  it("fails closed if a fresh framebuffer never arrives after an edge", async (t) => {
    const { command, record, exit } = await startDesktop(t);
    command({ type: "pause" });
    command({ type: "capture", edge: 0, generation: 2, maxHeight: 1080 });
    await record("size");
    assert.equal((await record("error")).header.code, "timeout");
    assert.equal((await exit)[0], 1);
  });
  it("declares remote user activity when starting and resuming capture after pause", async (t) => {
    const ctx = consoleFixture(t, {}, ["--trace-wake"]);
    const { socket, read, command } = await handshake(ctx);
    command({ type: "capture", edge: 0, generation: 1, maxHeight: 1080, bitrate: 2200000 });
    await ctx.record("fixtureWake");
    assert.equal((await read(10))[1], 0);
    socket.write(fullImage());
    await ctx.record("size");
    await ctx.record("configuration");
    await ctx.record("frame");
    assert.equal((await read(10))[1], 1);
    // Steady-state re-capture does not re-declare activity; pause -> capture does.
    command({ type: "capture", edge: 0, generation: 2, maxHeight: 1080, bitrate: 4500000 });
    await ctx.record("size");
    await ctx.record("configuration");
    await ctx.record("frame");
    command({ type: "pause" });
    command({ type: "capture", edge: 0, generation: 3, maxHeight: 1080, bitrate: 2200000 });
    await ctx.record("fixtureWake");
    ctx.child.stdin.end();
    assert.equal((await ctx.exit)[0], 0);
  });
  it("releases held modifiers before Unicode and cancels a late Extended Clipboard request across opt-ins", async (t) => {
    const { command, record, socket, read, child, exit } = await startDesktop(t);
    let serial = 0;
    const request = (type, params = {}) => command({ type, edge: 0, serial: ++serial, ...params });
    const ack = async (id, ok = true) => {
      const { header } = await record("ack");
      assert.equal(header.serial, id);
      assert.equal(header.ok, ok);
    };
    request("input", { input: { kind: "key", keysym: 0xffeb, down: true } });
    await ack(1);
    assert.equal((await read(8))[1], 1);
    request("prepare_unicode");
    await ack(2);
    assert.equal((await read(8))[1], 0);
    const input = { kind: "text", clipboard: true, text: "新内容", syncId: 9 };
    request("input", { input });
    await ack(3, false);
    request("clipboard_sync", { syncId: 9 });
    await ack(4);
    request("input", { input: { ...input, syncId: 8 } });
    await ack(5, false);
    socket.write(Buffer.concat([be(0x03000000), be(-8), be(0x19000001), be(0)]));
    await record("clipboard");
    await read(16);
    request("input", { input });
    assert.equal((await read(12)).readUInt32BE(8), 0x08000001);
    request("clipboard_sync", { syncId: null });
    await ack(6, false);
    await ack(7);
    request("clipboard_sync", { syncId: 10 });
    await ack(8);
    socket.write(Buffer.concat([be(0x03000000), be(-4), be(0x02000001)]));
    socket.write(Buffer.concat([be(0x03000000), be(-8), be(0x11000001), be(65535)]));
    await record("clipboard");
    assert.equal((await read(16)).readUInt32BE(8), 0x03000001);
    request("input", { input });
    await ack(9, false);
    request("input", { input: { kind: "text", text: "不能回退到剪贴板", clipboard: false } });
    await ack(10, false);
    child.stdin.end();
    assert.equal((await exit)[0], 0);
  });
  it("expires a paste without a server Request or any new screen data", async (t) => {
    const { command, record, socket, read, child, exit } = await startDesktop(t);
    command({ type: "clipboard_sync", syncId: 99, serial: 1, edge: 0 });
    assert.equal((await record("ack")).header.ok, true);
    socket.write(Buffer.concat([be(0x03000000), be(-8), be(0x19000001), be(0)]));
    await record("clipboard");
    await read(16);
    command({
      type: "input",
      input: { kind: "text", clipboard: true, text: "fixture", syncId: 99 },
      serial: 2,
      edge: 0,
    });
    assert.equal((await read(12)).readUInt32BE(8), 0x08000001);
    const start = performance.now();
    const { header } = await record("ack");
    assert.deepEqual(header, { type: "ack", serial: 2, ok: false, reason: "deadline", bytes: 0 });
    assert(performance.now() - start < 2500);
    command({ type: "input", input: { kind: "key", keysym: 97, down: true }, serial: 3, edge: 0 });
    assert.equal((await record("ack")).header.ok, true);
    assert.equal((await read(8)).readUInt32BE(4), 97);
    child.stdin.end();
    assert.equal((await exit)[0], 0);
  });
  it("only shares new, non-sensitive UTF-8 changes after opt-in, excludes its own writes, and seals on lock", async (t) => {
    const { set, command, record, child, read, exit } = await startDesktop(t);
    const plain = "public.utf8-plain-text";
    const fixture = (text, types = [plain]) =>
      command({ type: "fixtureClipboard", text, types, serial: 21 });
    const ok = async (value = true) => assert.equal((await record("ack")).header.ok, value);
    fixture("pre-existing");
    await ok();
    command({ type: "clipboard_sync", edge: 0, syncId: 15, serial: 1 });
    await ok();
    for (const tag of ["ConcealedType", "TransientType", "AutoGeneratedType"]) {
      fixture("redacted", [plain, "org.nspasteboard." + tag]);
      await ok();
    }
    fixture("non-text", ["public.png"]);
    await ok();
    fixture("🙂".repeat(4097));
    await ok();
    fixture("invalid\0text");
    await ok();
    const input = { kind: "text", clipboard: true, syncId: 15, text: "中文🙂\n第二行" };
    command({ type: "input", serial: 2, edge: 0, input });
    await ok();
    const chord = await read(32);
    assert.deepEqual(
      [0, 8, 16, 24].map((i) => chord.readUInt32BE(i + 4)),
      [0xffeb, 118, 118, 0xffeb],
    );
    command({ type: "input", serial: 3, edge: 0, input: { ...input, text: "🙂".repeat(4097) } });
    await ok(false);
    fixture("远端新文本🙂");
    const change = await record("clipboard_text");
    assert.equal(change.body.toString(), "远端新文本🙂");
    assert.equal(change.header.syncId, 15);
    await ok();
    command({ type: "clipboard_sync", edge: 0, syncId: null, serial: 4 });
    await ok();
    fixture("disabled");
    await ok();
    command({ type: "clipboard_sync", edge: 0, syncId: 16, serial: 5 });
    await ok();
    set({ CGSSessionScreenIsLocked: true });
    await record("lock");
    fixture("after lock");
    await ok();
    child.stdin.end();
    assert.equal((await exit)[0], 0);
  });
  it("switches capture limits on the same source and starts each size with a fresh GOP", async (t) => {
    const ctx = consoleFixture(t);
    const { command, socket, read } = await handshake(ctx, 0, dimensions(3200, 1800));
    for (const [generation, width, maxHeight, bitrate] of [
      [1, 1920, 1080, 4_500_000],
      [2, 2560, 1440, 8_000_000],
      [3, 1280, 720, 2_200_000],
    ]) {
      command({ type: "capture", generation, edge: 0, maxHeight, bitrate });
      const size = (await ctx.record("size")).header;
      assert.deepEqual([size.sourceWidth, size.sourceHeight], [3200, 1800]);
      assert.deepEqual([size.generation, size.width, size.height], [generation, width, maxHeight]);
      if (generation === 1) {
        assert.equal((await read(10))[1], 0);
        socket.write(rect(3200, 1800));
        socket.write(Buffer.alloc(3200 * 1800 * 4, 73));
      }
      assert.equal((await ctx.record("configuration")).header.generation, generation);
      const frame = (await ctx.record("frame")).header;
      assert.equal(frame.generation, generation);
      assert.equal(frame.keyframe, true);
    }
    ctx.child.stdin.end();
    assert.equal((await ctx.exit)[0], 0);
  });
  for (const [label, sourceSize, expected] of [
    ["never upscales 1080p", [1920, 1080], [1920, 1080]],
    ["fits a portrait display", [1800, 3200], [1440, 2560]],
  ]) {
    it(label, async (t) => {
      const ctx = consoleFixture(t);
      const { command } = await handshake(ctx, 0, dimensions(...sourceSize));
      command({ type: "capture", generation: 1, edge: 0, maxHeight: 1440 });
      const size = (await ctx.record("size")).header;
      assert.deepEqual([size.width, size.height], expected);
      ctx.child.stdin.end();
      assert.equal((await ctx.exit)[0], 0);
    });
  }
  it("hot-tunes without another configuration or forced IDR and bounds static refinements", async (t) => {
    const ctx = consoleFixture(t, {}, ["--trace-encoder"]);
    const { command, socket, read } = await handshake(ctx);
    command({ type: "capture", maxHeight: 1080, edge: 0, generation: 1, bitrate: 2200000 });
    await read(10);
    socket.write(fullImage());
    await ctx.record("size");
    assert.equal((await ctx.record("settings")).header.bitrate, 2200000);
    await ctx.record("configuration");
    await ctx.record("frame");
    await ctx.record("attempt");
    await read(10);
    command({ type: "bitrate", generation: 1, bitrate: 3200000, fps: 50, refineBitrate: 4400000 });
    const tuned = async (bits) => assert.equal((await ctx.record("tuned")).header.bitrate, bits);
    await tuned(3200000);
    for (let i = 0; i < 2; i++) {
      await tuned(4400000);
      const frame = (await ctx.record("frame")).header;
      assert.equal(frame.keyframe, false);
      assert.equal(frame.generation, 1);
      assert.equal((await ctx.record("attempt")).header.requestedIDR, false);
      await tuned(3200000);
    }
    await new Promise((resolve) => setTimeout(resolve, 240));
    command({ type: "bitrate", generation: 1, bitrate: 1800000 });
    await tuned(1800000);
    command({ type: "bitrate", generation: 1, bitrate: 1500000, blocked: true });
    await tuned(1500000);
    for (const shade of [100, 101]) {
      socket.write(fullImage(shade));
      assert.equal((await read(10))[1], 1);
    }
    command({ type: "bitrate", generation: 1, bitrate: 2200000 });
    await tuned(2200000);
    assert.equal((await ctx.record("frame")).header.keyframe, false);
    assert.equal((await ctx.record("attempt")).header.requestedIDR, false);
    ctx.child.stdin.end();
    assert.equal((await ctx.exit)[0], 0);
  });
  for (const maxHeight of [720, 1080]) {
    it(`delivers the last static update after a high-detail 1080p burst (maxHeight=${maxHeight})`, async (t) => {
      const ctx = consoleFixture(t, {}, ["--trace-encoder"]);
      const { socket, read, command } = await handshake(ctx, 0, dimensions(1920, 1080));
      command({ type: "capture", maxHeight, edge: 0, generation: 1 });
      const { header: size } = await ctx.record("size");
      if (!size.hardware) {
        ctx.child.stdin.end();
        await ctx.exit;
        return t.skip("VideoToolbox hardware rate control unavailable");
      }
      assert.deepEqual([size.width, size.height], maxHeight === 1080 ? [1920, 1080] : [1280, 720]);
      const { header: settings } = await ctx.record("settings");
      assert.equal(settings.interval, 1 / 60);
      assert.equal(settings.fps, 60);
      assert.equal(settings.gop, 600);
      assert.equal(settings.bitrate, maxHeight === 1080 ? 3_500_000 : 1_500_000);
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
  it("reports an initially locked console and observes both lock edges while paused", async (t) => {
    const ctx = consoleFixture(t, { CGSSessionScreenIsLocked: true });
    const { ready } = await handshake(ctx);
    assert.equal(ready.locked, true);
    ctx.set({});
    const unlocked = (await ctx.record("lock")).header;
    assert(!unlocked.locked && unlocked.edge === 1);
    ctx.set({ CGSSessionScreenIsLocked: true });
    const locked = (await ctx.record("lock")).header;
    assert(locked.locked && locked.edge === 2);
    ctx.child.stdin.end();
    assert.equal((await ctx.exit)[0], 0);
  });
  it("disarms ScreensharingAgent restore-relock on .889 disconnect only when unlocked and no lock was requested", async (t) => {
    // Case 1: Started locked, unlocked remotely, resumed capture, held a key, then disconnected.
    {
      const ctx = consoleFixture(t, { CGSSessionScreenIsLocked: true });
      const { ready, read, socket, command } = await handshake(
        ctx,
        0,
        dimensions(640, 480),
        appleRfb,
      );
      assert.equal(ready.locked, true);
      ctx.set({});
      const unlocked = (await ctx.record("lock")).header;
      assert.equal(unlocked.locked, false);
      command({ type: "capture", generation: 1, edge: unlocked.edge, maxHeight: 1080 });
      await ctx.record("size");
      assert.deepEqual(await read(10), updateRequest(0, 0, 640, 480));
      socket.write(fullImage());
      await ctx.record("configuration");
      await ctx.record("frame");
      assert.deepEqual(await read(10), updateRequest(0, 0, 640, 480, true));
      command({
        type: "input",
        serial: 1,
        edge: unlocked.edge,
        input: { kind: "key", keysym: 97, down: true },
      });
      assert.equal((await ctx.record("ack")).header.ok, true);
      assert.deepEqual(await read(8), Buffer.from([4, 1, 0, 0, 0, 0, 0, 97]));

      const start = Date.now();
      ctx.child.stdin.end();
      // Key release precedes primaryCodec=0x3f2 + AutoFrameBufferUpdate(-1) + TCP FIN.
      assert.deepEqual(await read(8), Buffer.from([4, 0, 0, 0, 0, 0, 0, 97]));
      assert.deepEqual(await read(8), Buffer.from("02000001000003f2", "hex"));
      assert.deepEqual(await read(16), autoUpdate(0, 0, 640, 480, -1));
      await assert.rejects(read(1), /unexpected EOF/);
      socket.end();
      assert.deepEqual(await ctx.exit, [0, null]);
      assert(Date.now() - start < 1000);
      assert.equal(ctx.child.stdout.readableLength, 0);
    }

    // Case 2: Started locked and remained locked on disconnect -> do not disarm.
    {
      const ctx = consoleFixture(t, { CGSSessionScreenIsLocked: true });
      const { ready, read } = await handshake(ctx, 0, dimensions(640, 480), appleRfb);
      assert.equal(ready.locked, true);
      ctx.child.stdin.end();
      await assert.rejects(read(1), /unexpected EOF/);
      assert.deepEqual(await ctx.exit, [0, null]);
    }

    // Case 3: Unlocked console, user triggered Ctrl+Cmd+Q lock shortcut immediately before disconnect -> do not disarm.
    {
      const ctx = await startDesktop(t, [], appleRfb);
      const { ready, read, command } = ctx;
      assert.equal(ready.locked, false);
      command({
        type: "input",
        serial: 1,
        edge: 0,
        input: { kind: "shortcut", keys: [0xffe3, 0xffeb, 0x71] },
      });
      await ctx.record("fixtureLock");
      assert.equal((await ctx.record("ack")).header.ok, true);
      ctx.child.stdin.end();
      await assert.rejects(read(1), /unexpected EOF/);
      assert.deepEqual(await ctx.exit, [0, null]);
    }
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
    const ctx = await startDesktop(t);
    const { command, socket, read } = ctx;
    command({ type: "clipboard_sync", edge: 0, serial: 1, syncId: 1 });
    assert((await ctx.record("ack")).header.ok);
    const header = Buffer.from([3, 0, 0, 0]);
    socket.write(Buffer.concat([header, be(-8), be(0x19000001), be(0)]));
    assert.equal((await ctx.record("clipboard")).header.utf8, true);
    await read(16);
    command({
      type: "input",
      serial: 2,
      edge: 0,
      input: { kind: "text", text: "测试", clipboard: true, syncId: 1 },
    });
    assert.equal((await read(12)).readUInt32BE(8), 0x08000001);
    ctx.set({ kCGSSessionUserNameKey: "other-user" });
    socket.write(Buffer.concat([header, be(-4), be(0x02000001)]));
    assert.equal((await ctx.record("error")).header.code, "locked");
    assert.equal((await ctx.exit)[0], 1);
    await assert.rejects(read(1), /unexpected EOF/);
  });
  it("uses a socketpair for ARD framing, incremental updates, resize, input release and UTF-8 paste", async (t) => {
    const ctx = consoleFixture(t);
    const { child, record, exit } = ctx;
    const { socket, read, command } = await handshake(ctx);
    command({ type: "capture", edge: 0, maxHeight: 720, generation: 1 });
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
    command({ type: "capture", edge: 0, maxHeight: 1080, generation: 2 });
    assert.equal((await record("size")).header.generation, 2);
    assert.equal((await record("configuration")).header.generation, 2);
    const next = (await record("frame")).header;
    assert.equal(next.generation, 2);
    assert(next.keyframe);
    socket.write(rect(480, 640, -223));
    const { edge } = (await record("displays")).header;
    command({ type: "capture", edge, maxHeight: 1080, generation: 3 });
    assert.equal((await read(10))[1], 0);
    socket.write(Buffer.concat([rect(480, 640), Buffer.alloc(640 * 480 * 4, 10)]));
    assert.equal((await record("size")).header.height, 640);
    await record("configuration");
    await record("frame");
    assert.equal((await read(10))[1], 1);

    let seq = 0;
    async function input(payload) {
      command({ type: "input", edge, input: payload, serial: ++seq });
      const { header } = await record("ack");
      assert.equal(header.serial, seq);
      assert.equal(header.ok, true);
    }
    await input({ kind: "pointer", x: 1, y: 1, buttons: 1 });
    assert.deepEqual(await read(6), Buffer.concat([Buffer.from([5, 1]), dimensions(479, 639)]));
    await input({ kind: "key", keysym: 0xffeb, down: true });
    assert.equal((await read(8))[1], 1);
    await input({ kind: "release" });
    assert.equal((await read(8))[1], 0);
    assert.equal((await read(6))[1], 0);
    // The first wheel positions the cursor. Reversing in place only needs the pulses.
    await input({ kind: "pointer", x: 0.5, y: 0.5, buttons: 0, wheel: 3, wheelX: -2 });
    assert.deepEqual(await read(42), wirePointers(240, 320, [0, 16, 0, 16, 0, 16, 0]));
    await input({ kind: "pointer", x: 0.5, y: 0.5, buttons: 0, wheel: -2, wheelX: 2 });
    assert.deepEqual(await read(24), wirePointers(240, 320, [8, 0, 8, 0]));

    // No local paste is inferred from an unsolicited server clipboard update.
    const clipboardHeader = Buffer.from([3, 0, 0, 0]);
    socket.write(Buffer.concat([clipboardHeader, be(16385), Buffer.alloc(16385)]));
    socket.write(Buffer.concat([clipboardHeader, be(-8), be(0x11000001), be(65535)]));
    assert.equal((await record("clipboard")).header.utf8, true);
    assert.equal((await read(16))[0], 6);
    command({ type: "clipboard_sync", edge, serial: ++seq, syncId: 1 });
    assert((await record("ack")).header.ok);
    await input({ kind: "text", text: "中文\n第二行", clipboard: true, syncId: 1 });
    const header = await read(8);
    assert.equal(header[0], 6);
    const bytes = await read(-header.readInt32BE(4));
    assert.equal(bytes.readUInt32BE(0), 0x10000001);
    const text = inflateSync(bytes.subarray(4));
    assert.equal(text.subarray(4).toString(), "中文\r\n第二行\0");
    const chord = await read(32);
    assert.deepEqual(
      [0, 8, 16, 24].map((i) => chord.readUInt32BE(i + 4)),
      [0xffeb, 118, 118, 0xffeb],
    );
    socket.write(Buffer.concat([clipboardHeader, be(-8), be(0x19000001), be(0)]));
    assert.equal((await record("clipboard")).header.utf8, true);
    assert.equal((await read(16)).readUInt32BE(8), 0x03000001);
    command({
      type: "input",
      serial: ++seq,
      edge,
      input: { kind: "text", text: "批准", clipboard: true, syncId: 1 },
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
