import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startVoiceCapture } from "./voice-capture.js";
import { createVoiceTurnLogger } from "./turn-log.js";

describe("voice capture", () => {
  let dir: string;
  let captures: string;
  const session = { sessionId: "../../test-session", dialogId: "dialog-test" };
  beforeEach(() => {
    vi.stubEnv("RELAY_VOICE_DIAGNOSTICS", "1");
    dir = mkdtempSync(join(tmpdir(), "relay-record-"));
    captures = join(dir, "voice-captures");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it.each([undefined, "", "0", "true", "01"])(
    "does not record without explicit opt-in (%s)",
    (value) => {
      vi.stubEnv("RELAY_VOICE_DIAGNOSTICS", value);
      expect(startVoiceCapture(dir, session)).toBeUndefined();
      expect(createVoiceTurnLogger(dir)).toBeUndefined();
      expect(readdirSync(dir)).toEqual([]);
    },
  );

  it("creates a private PCM WAV and checkpoints actual lengths without overwriting samples", () => {
    const capture = startVoiceCapture(dir, session)!;
    const wav = join(dir, capture.wavFile);
    expect(readdirSync(captures)).toHaveLength(2);
    if (process.platform !== "win32") {
      expect(statSync(captures).mode & 0o777).toBe(0o700);
      for (const file of readdirSync(captures))
        expect(statSync(join(captures, file)).mode & 0o777).toBe(0o600);
    }
    const header = readFileSync(wav);
    expect(header.length).toBe(44);
    expect(header.toString("ascii", 0, 4)).toBe("RIFF");
    expect(header.toString("ascii", 8, 16)).toBe("WAVEfmt ");
    expect(header.toString("ascii", 36, 40)).toBe("data");
    expect([4, 16, 24, 28, 40].map((i) => header.readUInt32LE(i))).toEqual([
      36, 16, 16000, 32000, 0,
    ]);
    expect([20, 22, 32, 34].map((i) => header.readUInt16LE(i))).toEqual([1, 1, 2, 16]);
    const sample = Buffer.alloc(640, 11);
    capture.append(sample);
    capture.checkpoint();
    expect(readFileSync(wav).readUInt32LE(40)).toBe(640);
    capture.append(Buffer.from([15, 16]));
    capture.close();
    capture.close();
    capture.append(sample);
    const bytes = readFileSync(wav);
    expect(bytes.readUInt32LE(4)).toBe(bytes.length - 8);
    expect(bytes.readUInt32LE(40)).toBe(642);
    expect(bytes.subarray(44)).toEqual(Buffer.concat([sample, Buffer.from([15, 16])]));
  });

  it("skips missing or unavailable storage and removes an empty pair", () => {
    expect(startVoiceCapture(undefined, session)).toBeUndefined();
    const capture = startVoiceCapture(dir, session)!;
    capture.close();
    expect(readdirSync(captures)).toEqual([]);
    rmSync(captures, { recursive: true });
    writeFileSync(captures, "occupied");
    expect(startVoiceCapture(dir, session)).toBeUndefined();
  });

  function seed(name: string, age: number, bytes = 1) {
    const paths = [".wav", ".frames.ndjson"].map((ext) => join(captures, name + ext));
    for (const path of paths) {
      writeFileSync(path, "x");
      if (path.endsWith(".wav")) truncateSync(path, bytes);
      utimesSync(path, age, age);
    }
    return paths;
  }

  it("evicts whole pairs by mtime, counting the newly opened session and protecting live files", () => {
    const first = startVoiceCapture(dir, session)!;
    first.append(Buffer.alloc(4));
    const original = readdirSync(captures);
    for (const file of original) utimesSync(join(captures, file), 1, 1);
    const oldest = seed("z-oldest", 2);
    for (let i = 0; i < 28; i++) seed("a-" + i, i + 3);
    const second = startVoiceCapture(dir, { ...session, dialogId: "next" })!;
    expect(readdirSync(captures)).toHaveLength(60);
    expect(oldest.some((path) => existsSync(path))).toBe(false);
    expect(original.every((file) => existsSync(join(captures, file)))).toBe(true);
    second.close();
    first.close();
  });

  it("counts frame files and WAVs towards the 64 MiB budget", () => {
    mkdirSync(captures);
    const old = seed("old", 1, 64 * 1024 * 1024 - 44);
    const other = seed("other", 2);
    const capture = startVoiceCapture(dir, session)!;
    expect(old.some((path) => existsSync(path))).toBe(false);
    expect(other.every((path) => existsSync(path))).toBe(true);
    capture.close();
  });
});
