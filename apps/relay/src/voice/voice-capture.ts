import {
  chmodSync,
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join, resolve } from "node:path";

const DIRECTORY = "voice-captures";
const MAX_BYTES = 64 * 1024 * 1024;
const MAX_PAIRS = 30;
const HEADER_BYTES = 44;
const active = new Set<string>();

function bestEffort(fn: () => void) {
  try {
    fn();
  } catch {
    // Audio and control delivery must survive disk errors, including a full volume.
  }
}

// Run once at startup even if no voice socket is ever opened. Remove only the
// diagnostic artifacts. rmSync unlinks a symlink instead of following it.
export function cleanupVoiceDiagnostics(dataDir?: string): void {
  if (!dataDir || process.env.RELAY_VOICE_DIAGNOSTICS === "1") return;
  bestEffort(() => rmSync(join(dataDir, DIRECTORY), { recursive: true, force: true }));
  for (const name of ["voice-turns.ndjson", "voice-turns.ndjson.1"]) {
    bestEffort(() => unlinkSync(join(dataDir, name)));
  }
}

function prune(dir: string) {
  const groups = new Map<string, { files: string[]; bytes: number; modified: number }>();
  let total = 0;
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    if (!item.isFile()) continue;
    const match = /^(.+)\.(?:wav|frames\.ndjson)$/.exec(item.name);
    if (!match) continue;
    const path = join(dir, item.name);
    const stem = join(dir, match[1]);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat?.isFile()) continue;
    const group = groups.get(stem) ?? { files: [], bytes: 0, modified: 0 };
    group.files.push(path);
    group.bytes += stat.size;
    group.modified = Math.max(group.modified, stat.mtimeMs);
    groups.set(stem, group);
    total += stat.size;
  }
  for (const [stem, group] of [...groups].sort((a, b) => a[1].modified - b[1].modified)) {
    if (groups.size <= MAX_PAIRS && total <= MAX_BYTES) break;
    if (active.has(stem)) continue;
    for (const path of group.files) bestEffort(() => unlinkSync(path));
    groups.delete(stem);
    total -= group.bytes;
  }
}

function wavHeader(bytes: number) {
  const header = Buffer.alloc(HEADER_BYTES);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + bytes, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // linear PCM
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16000, 24);
  header.writeUInt32LE(32000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(bytes, 40);
  return header;
}

interface CaptureSession {
  sessionId: string;
  sessionTitle?: string;
  dialogId: string;
}

export interface VoiceCapture {
  wavFile: string;
  append(pcm: Buffer): void;
  checkpoint(): void;
  record(event: "asr_frame" | "copilot_action", payload: object): void;
  close(): void;
}

export function startVoiceCapture(
  dataDir: string | undefined,
  session: CaptureSession,
): VoiceCapture | undefined {
  if (!dataDir || process.env.RELAY_VOICE_DIAGNOSTICS !== "1") return;
  const dir = resolve(dataDir, DIRECTORY);
  const startedAt = new Date().toISOString();
  const slice = (id: string) => id.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 12);
  const name = [
    startedAt.replace(/[-:.]/g, ""),
    slice(session.sessionId),
    slice(session.dialogId),
  ].join("-");
  const stem = join(dir, name);
  const wavFile = join(DIRECTORY, name + ".wav");
  const wavPath = stem + ".wav";
  const framesPath = stem + ".frames.ndjson";
  let wav: number | undefined;
  let frames: number | undefined;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!lstatSync(dir).isDirectory()) return;
    chmodSync(dir, 0o700);
    // Exclusive opens prevent replacing an existing capture. Append mode would ignore
    // the explicit offset when rewriting the RIFF header on Linux.
    wav = openSync(wavPath, "wx", 0o600);
    frames = openSync(framesPath, "wx", 0o600);
    writeFileSync(wav, wavHeader(0));
    writeFileSync(
      frames,
      JSON.stringify({
        event: "start",
        sessionId: session.sessionId,
        sessionTitle: session.sessionTitle ?? null,
        dialogId: session.dialogId,
        wavFile,
        startedAt,
      }) + "\n",
    );
  } catch {
    for (const [fd, path] of [
      [wav, wavPath],
      [frames, framesPath],
    ] as const) {
      if (fd === undefined) continue;
      bestEffort(() => closeSync(fd));
      bestEffort(() => unlinkSync(path));
    }
    return;
  }

  active.add(stem);
  bestEffort(() => prune(dir));
  const start = performance.now();
  const audioFd = wav;
  const frameFd = frames;
  let dataBytes = 0;
  let closed = false;
  function checkpoint() {
    if (closed) return;
    bestEffort(() => writeSync(audioFd, wavHeader(dataBytes), 0, HEADER_BYTES, 0));
  }
  return {
    wavFile,
    append(pcm) {
      if (closed) return;
      bestEffort(() => {
        let offset = 0;
        while (offset < pcm.length) {
          const count = writeSync(
            audioFd,
            pcm,
            offset,
            pcm.length - offset,
            HEADER_BYTES + dataBytes,
          );
          if (!count) break;
          dataBytes += count;
          offset += count;
        }
      });
    },
    checkpoint,
    record(event, payload) {
      if (closed) return;
      bestEffort(() =>
        writeFileSync(
          frameFd,
          JSON.stringify({
            ...payload,
            event,
            offsetMs: Math.round(performance.now() - start),
          }) + "\n",
        ),
      );
    },
    close() {
      if (closed) return;
      checkpoint();
      closed = true;
      bestEffort(() => closeSync(audioFd));
      bestEffort(() => closeSync(frameFd));
      active.delete(stem);
      if (!dataBytes) {
        bestEffort(() => unlinkSync(wavPath));
        bestEffort(() => unlinkSync(framesPath));
      }
    },
  };
}
