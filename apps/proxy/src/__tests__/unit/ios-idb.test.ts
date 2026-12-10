import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  Server,
  ServerCredentials,
  type ServerDuplexStream,
  type ServerReadableStream,
  type sendUnaryData,
} from "@grpc/grpc-js";
import protobuf from "protobufjs";
import { describe, expect, it } from "vitest";
import {
  findPasteMenuItem,
  IdbJpegDecoder,
  openIdbSession,
} from "../../serve/device-preview/ios-idb.js";

const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
const header = Buffer.alloc(24);
header[0] = 1;
header[1] = 24;
const frame = Buffer.concat([Buffer.from([4, 0, 0, 0]), jpeg]);
const udid = "12345678-1234-1234-1234-123456789ABC";

describe("idb MJPEG framing", () => {
  it("recognizes split headers, fragmented JPEGs, and adjacent frames", () => {
    for (const split of [1, 2, 3, 4, 7, 23, 24, 25, 29, 1024]) {
      const decoder = new IdbJpegDecoder();
      const wire = Buffer.concat([header, frame, frame]);
      const frames: Buffer[] = [];
      for (let pos = 0; pos < wire.length; pos += split)
        decoder.push(wire.subarray(pos, pos + split), (image) => frames.push(image));
      expect(frames).toEqual([jpeg, jpeg]);
    }
  });
  it("rejects invalid lengths and malformed frames instead of allocating or publishing them", () => {
    for (const bad of [
      Buffer.alloc(4),
      Buffer.alloc(4, 255),
      Buffer.from([4, 0, 0, 0, 0, 0, 0, 0]),
    ]) {
      const decoder = new IdbJpegDecoder();
      expect(() => decoder.push(Buffer.concat([header, bad]), () => {})).toThrow();
    }
  });
});

describe("simulator paste menu", () => {
  const labels = {
    paste: new Set(["粘贴", "Coller"]),
    dismiss: new Set(["Fermer le menu contextuel"]),
  };
  const button = {
    type: "Button",
    AXLabel: "Coller",
    frame: { x: 40, y: 70, width: 90, height: 42 },
  };
  const menuItem = { ...button, type: "StaticText", traits: ["MenuItem"] };
  const dismiss = { type: "Button", AXLabel: "Fermer le menu contextuel" };
  it("requires an edit menu or the native context-menu dismiss control", () => {
    expect(findPasteMenuItem([menuItem], labels)).toBe(menuItem);
    expect(findPasteMenuItem([button, dismiss], labels)).toBe(button);
    expect(findPasteMenuItem([button], labels)).toBeUndefined();
  });
  it("leaves privacy prompts, duplicate candidates, and unmeasured items alone", () => {
    expect(findPasteMenuItem([menuItem, { type: "Alert" }], labels)).toBeUndefined();
    expect(findPasteMenuItem([button, dismiss, menuItem], labels)).toBeUndefined();
    expect(
      findPasteMenuItem([{ ...menuItem, frame: { x: 0, y: 0, width: 0, height: 0 } }], labels),
    ).toBeUndefined();
    expect(findPasteMenuItem([{ ...menuItem, AXLabel: "允许粘贴" }], labels)).toBeUndefined();
  });
});

const wire = protobuf.parse(`
  syntax="proto3";
  message Video { message Start { uint32 fps=2;uint32 format=3; } Start start=1; }
  message Envelope { message Payload { bytes data=2; } Payload payload=2; }
  message Event {message Point {double x=1;double y=2;} message Touch {Point point=1;}
    message Action {Touch touch=1;} message Press {Action action=1;int32 direction=2;} Press press=1;}
`).root;
const raw = (b: Buffer) => b;
function rpc(name: string, responseStream: boolean) {
  return {
    path: "/idb.CompanionService/" + name,
    requestStream: true,
    responseStream,
    requestSerialize: raw,
    requestDeserialize: raw,
    responseSerialize: raw,
    responseDeserialize: raw,
  };
}

describe.skipIf(process.platform === "win32")("idb private companion transport", () => {
  it("awaits HID dispatch, retains the drag across RPCs, and survives a rapid 15→30→15 retune", async () => {
    const dir = await mkdtemp(join(tmpdir(), "da-idb-test-"));
    const launcher = join(dir, "companion");
    const argsFile = join(dir, "args");
    await writeFile(
      launcher,
      '#!/bin/sh\nprintf "%s\\n" "$@" > "$IDB_TEST_ARGS"\nexec sleep 30\n',
      { mode: 0o700 },
    );
    const videoStarts: number[] = [];
    const touches: unknown[] = [];
    let ack: (() => void) | undefined;
    const server = new Server();
    server.addService(
      { hid: rpc("hid", false), video: rpc("video_stream", true) },
      {
        hid(stream: ServerReadableStream<Buffer, Buffer>, callback: sendUnaryData<Buffer>) {
          stream.on("data", (b: Buffer) =>
            touches.push(
              wire
                .lookupType("Event")
                .toObject(wire.lookupType("Event").decode(b), { defaults: true }),
            ),
          );
          stream.on("end", () => {
            ack = () => callback(null, Buffer.alloc(0));
          });
        },
        video(stream: ServerDuplexStream<Buffer, Buffer>) {
          stream.on("data", (b: Buffer) => {
            const msg = wire.lookupType("Video").decode(b) as unknown as {
              start?: { fps: number; format: number };
            };
            if (!msg.start) return;
            videoStarts.push(msg.start.fps);
            expect(msg.start.format).toBe(3);
            const payload = { data: Buffer.concat([header, frame, frame]) };
            stream.write(Buffer.from(wire.lookupType("Envelope").encode({ payload }).finish()));
          });
          stream.on("end", () => stream.end());
        },
      },
    );
    const opening = openIdbSession({
      command: launcher,
      udid,
      env: { ...process.env, IDB_TEST_ARGS: argsFile },
    });
    let session: Awaited<ReturnType<typeof openIdbSession>> | undefined;
    try {
      await expect
        .poll(async () =>
          stat(argsFile).then(
            () => true,
            () => false,
          ),
        )
        .toBe(true);
      const args = (await readFile(argsFile, "utf8")).trim().split("\n");
      expect(args.slice(0, 3)).toEqual(["--udid", udid, "--grpc-domain-sock"]);
      expect(args.slice(4)).toEqual(["--idle-shutdown-time", "60"]);
      expect((await stat(join(args[3], ".."))).mode & 0o077).toBe(0);
      await new Promise<void>((resolve, reject) =>
        server.bindAsync("unix:" + args[3], ServerCredentials.createInsecure(), (err) =>
          err ? reject(err) : resolve(),
        ),
      );
      session = await opening;
      for (const [phase, x, y] of [
        ["down", 12, 13],
        ["move", 30, 50],
        ["up", 31, 56],
      ] as const) {
        ack = undefined;
        let delivered = false;
        const input = session.touch(phase, x, y).then(() => {
          delivered = true;
        });
        await expect.poll(() => typeof ack).toBe("function");
        expect(delivered).toBe(false);
        (ack as unknown as () => void)();
        await input;
      }
      expect(touches).toEqual(
        [
          [12, 13, 0],
          [30, 50, 0],
          [31, 56, 1],
        ].map(([x, y, direction]) => ({
          press: { action: { touch: { point: { x, y } } }, direction },
        })),
      );
      const frames = session.frames()[Symbol.asyncIterator]();
      try {
        expect((await frames.next()).value).toEqual(jpeg);
        session.setFrameRate(30);
        session.setFrameRate(15);
        await delay(20);
        expect((await frames.next()).value).toEqual(jpeg);
        expect(videoStarts).toEqual([15, 15]);
      } finally {
        await frames.return?.();
      }
    } finally {
      server.forceShutdown();
      await session?.close();
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);
});
