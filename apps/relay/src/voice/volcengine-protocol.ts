import { gunzipSync, gzipSync } from "node:zlib";

export const VolcengineEvent = {
  StartConnection: 1,
  FinishConnection: 2,
  ConnectionStarted: 50,
  ConnectionFailed: 51,
  ConnectionFinished: 52,
  StartSession: 100,
  CancelSession: 101,
  FinishSession: 102,
  SessionStarted: 150,
  SessionFinished: 152,
  SessionFailed: 153,
  TaskRequest: 200,
  TTSResponse: 352,
} as const;

const CLIENT_FULL_REQUEST = 0x1;
const SERVER_FULL_RESPONSE = 0x9;
const SERVER_ACK = 0xb;
const SERVER_ERROR = 0xf;
const MSG_WITH_EVENT = 0x4;
const JSON_SERIALIZATION = 0x1;
const NONE = 0x0;
const GZIP = 0x1;
export const MAX_FRAME_BYTES = 8 * 1024 * 1024;

export type VolcengineServerFrame =
  | { kind: "event"; event: number; id: string; payload: Record<string, unknown> }
  | { kind: "audio"; event: typeof VolcengineEvent.TTSResponse; id: string; payload: Buffer }
  | { kind: "error"; errorCode: number; message: string };

const eventHeader = Buffer.from([
  0x11,
  (CLIENT_FULL_REQUEST << 4) | MSG_WITH_EVENT,
  (JSON_SERIALIZATION << 4) | GZIP,
  0,
]);

function uint32(value: number): Buffer {
  const bytes = Buffer.allocUnsafe(4);
  bytes.writeUInt32BE(value);
  return bytes;
}

export function packAsrFrame(payload: object, last = false): Buffer {
  const audio = Buffer.isBuffer(payload);
  const body = gzipSync(audio ? payload : JSON.stringify(payload));
  const prefix = Buffer.from([0x11, audio ? (last ? 0x22 : 0x20) : 0x10, audio ? 0x01 : 0x11, 0]);
  return Buffer.concat([prefix, uint32(body.length), body]);
}

export function packConnectionFrame(event: number, payload: object = {}): Buffer {
  const body = gzipSync(JSON.stringify(payload));
  return Buffer.concat([eventHeader, uint32(event), uint32(body.length), body]);
}

export function packSessionFrame(event: number, sessionId: string, payload: object = {}): Buffer {
  const id = Buffer.from(sessionId);
  const body = gzipSync(JSON.stringify(payload));
  return Buffer.concat([
    eventHeader,
    uint32(event),
    uint32(id.length),
    id,
    uint32(body.length),
    body,
  ]);
}

// A WebSocket message contains one frame. Validate lengths before reading or decompressing it.
export function unpackServerFrame(buf: Buffer): VolcengineServerFrame | null {
  if (buf.length < 4 || buf.length > MAX_FRAME_BYTES || buf[0] >> 4 !== 1) return null;
  let offset = (buf[0] & 0xf) * 4;
  if (offset < 4 || offset > buf.length) return null;
  const type = buf[1] >> 4;
  const flags = buf[1] & 0xf;
  const serial = buf[2] >> 4;
  const compression = buf[2] & 0xf;
  if (compression !== NONE && compression !== GZIP) return null;
  if (type !== SERVER_ERROR && type !== SERVER_FULL_RESPONSE && type !== SERVER_ACK) return null;

  if (flags & 1) offset += 4;
  let event = 0;
  let id = "";
  let errorCode: number | undefined;
  if (type === SERVER_ERROR) {
    if (offset + 4 > buf.length) return null;
    errorCode = buf.readUInt32BE(offset);
    offset += 4;
  } else if (flags & MSG_WITH_EVENT) {
    if (offset + 8 > buf.length) return null;
    event = buf.readInt32BE(offset);
    const idLength = buf.readUInt32BE(offset + 4);
    offset += 8;
    if (idLength > buf.length - offset) return null;
    id = buf.toString("utf8", offset, offset + idLength);
    offset += idLength;
  }
  if (offset + 4 > buf.length) return null;
  const length = buf.readUInt32BE(offset);
  offset += 4;
  if (length !== buf.length - offset) return null;
  const data = buf.subarray(offset);
  try {
    const bytes =
      compression === GZIP ? gunzipSync(data, { maxOutputLength: MAX_FRAME_BYTES }) : data;
    if (errorCode !== undefined)
      return { kind: "error", errorCode, message: bytes.toString("utf8") };
    if (type === SERVER_ACK && event === VolcengineEvent.TTSResponse) {
      return { kind: "audio", event, id, payload: bytes };
    }
    if (serial !== JSON_SERIALIZATION && bytes.length > 0 && event !== 0) return null;
    const payload = bytes.length ? JSON.parse(bytes.toString("utf8")) : {};
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
    return { kind: "event", event, id, payload };
  } catch {
    return null;
  }
}
