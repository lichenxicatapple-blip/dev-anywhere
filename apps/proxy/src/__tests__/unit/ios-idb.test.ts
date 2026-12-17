import { IosH264Stream } from "../../serve/device-preview/ios-h264.js";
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
import { describe, expect, it, vi } from "vitest";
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

describe("idb H.264 access units", () => {
  const portrait = Buffer.from("0000000167640034ace804c0149e6a4000000168ce06", "hex");
  const landscape = Buffer.from("00000167420029f4029026f5220000000168ce06", "hex");
  const idr = Buffer.from("0000010611220000000165aa00000165bb", "hex");
  const delta = Buffer.from("000000014180", "hex");

  it("keeps the first SPS/PPS + multi-slice IDR and follows cropped, rotated SPS geometry", () => {
    const size = vi.fn();
    const stream = new IosH264Stream(size);
    expect(stream.parse(delta, 60)).toEqual([]);
    expect(stream.parse(Buffer.concat([portrait, idr]), 60)).toEqual([
      {
        format: "h264_annex_b",
        kind: "configuration",
        keyframe: false,
        durationMs: 0,
        data: portrait,
      },
      { format: "h264_annex_b", kind: "frame", keyframe: true, durationMs: 17, data: idr },
    ]);
    expect(size).toHaveBeenCalledWith(1206, 2622);
    expect(stream.parse(delta, 60)[0]?.data).toBe(delta);
    expect(stream.parse(Buffer.concat([landscape, idr]), 30)[1]?.durationMs).toBe(33);
    expect(size).toHaveBeenLastCalledWith(1310, 602);
  });

  it("gates deltas until a new closed GOP after an oversized AU and rejects truncated SPS", () => {
    const stream = new IosH264Stream(vi.fn());
    stream.parse(Buffer.concat([portrait, idr]), 60);
    expect(stream.parse(Buffer.alloc(2 * 1024 * 1024 + 1), 60)).toEqual([]);
    expect(stream.parse(delta, 60)).toEqual([]);
    expect(stream.parse(idr, 60)).toEqual([]);
    expect(stream.parse(Buffer.concat([portrait, idr]), 60)).toHaveLength(2);
    expect(() => stream.parse(Buffer.from([1, 2, 3]), 30)).toThrow("Annex B");
    expect(() => stream.parse(Buffer.from("0000016700000168810000016580", "hex"), 30)).toThrow(
      "Truncated",
    );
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
  message Video { message Start { uint32 fps=2;uint32 format=3;double compressionQuality=4;double scaleFactor=5;double keyFrameRate=7; } Start start=1; }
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
  it("streams one gesture until UP, releases abandoned contacts and starts at the requested frame rate", async () => {
    const dir = await mkdtemp(join(tmpdir(), "da-idb-test-"));
    const launcher = join(dir, "companion");
    const argsFile = join(dir, "args");
    await writeFile(
      launcher,
      '#!/bin/sh\nprintf "%s\\n" "$@" > "$IDB_TEST_ARGS"\nexec sleep 30\n',
      { mode: 0o700 },
    );
    const videoStarts: number[] = [];
    const h264Starts: unknown[] = [];
    const initialH264 = Buffer.from(
      "0000000167640034ace804c0149e6a4000000168ce060000016580",
      "hex",
    );
    const delta = Buffer.from("0000014180", "hex");
    const touches: unknown[] = [];
    const streams: { deadline: number | Date; fail: () => void; cancelled: boolean }[] = [];
    let ack: (() => void) | undefined;
    const server = new Server();
    server.addService(
      { hid: rpc("hid", false), video: rpc("video_stream", true) },
      {
        hid(stream: ServerReadableStream<Buffer, Buffer>, callback: sendUnaryData<Buffer>) {
          const call = {
            deadline: stream.getDeadline(),
            fail: () => callback(new Error("test stream failed")),
            cancelled: false,
          };
          streams.push(call);
          stream.on("cancelled", () => {
            call.cancelled = true;
          });
          stream.on("data", (b: Buffer) =>
            touches.push(
              wire
                .lookupType("Event")
                .toObject(wire.lookupType("Event").decode(b), { defaults: true }),
            ),
          );
          stream.on("end", () => {
            const complete = () => callback(null, Buffer.alloc(0));
            if (call === streams[0]) ack = complete;
            else if (!stream.cancelled) complete();
          });
        },
        video(stream: ServerDuplexStream<Buffer, Buffer>) {
          stream.on("data", (b: Buffer) => {
            const msg = wire.lookupType("Video").decode(b) as unknown as {
              start?: { fps: number; format: number };
            };
            if (!msg.start) return;
            if (!msg.start.format) {
              h264Starts.push({ ...msg.start });
              for (const data of [initialH264, delta])
                stream.write(
                  Buffer.from(wire.lookupType("Envelope").encode({ payload: { data } }).finish()),
                );
              return;
            }
            videoStarts.push(msg.start.fps);
            expect(msg.start.format).toBe(3);
            const payload = { data: Buffer.concat([header, frame, frame]) };
            stream.write(Buffer.from(wire.lookupType("Envelope").encode({ payload }).finish()));
          });
          stream.on("end", () => stream.end());
        },
      },
    );
    const startup = new AbortController();
    const opening = openIdbSession({
      command: launcher,
      udid,
      env: { ...process.env, IDB_TEST_ARGS: argsFile },
      signal: startup.signal,
    });
    let session: Awaited<ReturnType<typeof openIdbSession>> | undefined;
    try {
      // Wait for the complete arguments, not just creation of an empty file.
      // The helper runs in a new process that competes with other Vitest workers.
      const args = await Promise.race([
        vi.waitFor(
          async () => {
            const lines = (await readFile(argsFile, "utf8")).trim().split("\n");
            expect(lines).toHaveLength(6);
            return lines;
          },
          { timeout: 5000 },
        ),
        opening.then((): never => {
          throw new Error("Unexpected connection before server startup");
        }),
      ]);
      expect(args.slice(0, 3)).toEqual(["--udid", udid, "--grpc-domain-sock"]);
      expect(args.slice(4)).toEqual(["--idle-shutdown-time", "60"]);
      expect((await stat(join(args[3], ".."))).mode & 0o077).toBe(0);
      await new Promise<void>((resolve, reject) =>
        server.bindAsync("unix:" + args[3], ServerCredentials.createInsecure(), (err) =>
          err ? reject(err) : resolve(),
        ),
      );
      session = await opening;
      await session.touch("down", 12, 13);
      await session.touch("move", 30, 50);
      await expect.poll(() => touches.length).toBe(2);
      expect(streams).toHaveLength(1);
      expect(streams[0].deadline).toBe(Infinity);
      expect(session.touchActive).toBe(true);
      expect(ack).toBeUndefined();
      let delivered = false;
      const input = session.touch("up", 31, 56).then(() => {
        delivered = true;
      });
      await expect.poll(() => typeof ack).toBe("function");
      expect(delivered).toBe(false);
      ack!();
      await input;
      expect(streams).toHaveLength(1);
      expect(touches).toEqual(
        [
          [12, 13, 0],
          [30, 50, 0],
          [31, 56, 1],
        ].map(([x, y, direction]) => ({
          press: { action: { touch: { point: { x, y } } }, direction },
        })),
      );
      const lease = new AbortController();
      await session.touch("down", 3, 7, lease.signal);
      await expect.poll(() => touches.length).toBe(4);
      lease.abort();
      await Promise.all([session.releaseTouch(), session.releaseTouch()]);
      expect(streams).toHaveLength(3);
      expect(streams[1].cancelled).toBe(true);
      expect(touches.at(-1)).toMatchObject({
        press: { direction: 1, action: { touch: { point: { x: 3, y: 7 } } } },
      });

      await session.touch("down", 8, 9);
      await expect.poll(() => touches.length).toBe(6);
      streams[3].fail();
      await expect.poll(() => touches.length).toBe(7);
      await session.releaseTouch();
      expect(touches.at(-1)).toMatchObject({ press: { direction: 1 } });
      expect(session.touchActive).toBe(false);
      await expect(session.touch("move", 2, 3)).rejects.toThrow("no longer active");
      await session.touch("down", 3, 6);
      await expect.poll(() => touches.length).toBe(8);
      await session.touch("cancel", 3, 6);
      expect(touches.at(-1)).toMatchObject({ press: { direction: 1 } });
      session.configureVideo({ fps: 60, tier: "smooth" });
      const frames = session.frames()[Symbol.asyncIterator]();
      try {
        expect((await frames.next()).value).toEqual(jpeg);
        session.configureVideo({ fps: 30, tier: "smooth" });
        session.configureVideo({ fps: 15, tier: "smooth" });
        await delay(20);
        expect((await frames.next()).value).toEqual(jpeg);
        expect(videoStarts).toEqual([60, 15]);
      } finally {
        await frames.return?.();
      }
      session.configureVideo({ fps: 60, tier: "auto" });
      const h264 = session.frames(undefined, "h264_annex_b")[Symbol.asyncIterator]();
      try {
        expect((await h264.next()).value).toEqual(initialH264);
        expect((await h264.next()).value).toEqual(delta);
        session.requestKeyframe();
        session.requestKeyframe();
        expect((await h264.next()).value).toEqual(initialH264);
        session.configureVideo({ fps: 60, tier: "hd" });
        expect((await h264.next()).value).toEqual(initialH264);
        session.configureVideo({ fps: 30, tier: "smooth" });
        expect((await h264.next()).value).toEqual(initialH264);
        const auto = {
          fps: 60,
          format: 0,
          compressionQuality: 0.8,
          scaleFactor: 0.75,
          keyFrameRate: 1,
        };
        expect(h264Starts).toEqual([
          auto,
          auto,
          { ...auto, compressionQuality: 0.85, scaleFactor: 1 },
          { ...auto, fps: 30, compressionQuality: 0.45, scaleFactor: 0.5 },
        ]);
      } finally {
        await h264.return?.();
      }
      await session.touch("down", 15, 12);
      await expect.poll(() => touches.length).toBe(10);
      await session.close();
      expect(touches).toHaveLength(11);
      expect(touches.at(-1)).toMatchObject({ press: { direction: 1 } });
    } finally {
      startup.abort();
      server.forceShutdown();
      await (session ?? (await opening.catch(() => undefined)))?.close();
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);
});
