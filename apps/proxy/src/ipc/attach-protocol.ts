import type { Socket } from "node:net";
import {
  IdSchema,
  providerValues,
  ptyOwnerValues,
  SessionState,
  TerminalShellFamilySchema,
} from "@dev-anywhere/shared";
import { z } from "zod";

export const AttachSessionSchema = z.object({
  id: IdSchema,
  name: z.string().optional(),
  kind: z.enum(["agent", "terminal"]),
  mode: z.enum(["pty", "json"]),
  provider: z.enum(providerValues),
  ptyOwner: z.enum(ptyOwnerValues).optional(),
  shellFamily: TerminalShellFamilySchema.optional(),
  cwd: z.string(),
  state: z.enum(SessionState),
  createdAt: z.number(),
  updatedAt: z.number(),
  attachable: z.boolean(),
  claudeSessionId: z.string().optional(),
  historySessionId: z.string().optional(),
});
export type AttachSession = z.infer<typeof AttachSessionSchema>;

const geometry = {
  cols: z.int().min(0).max(4096),
  rows: z.int().min(0).max(2048),
};
export const AttachRequestSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("list") }),
  z.strictObject({ type: z.literal("open"), sessionId: IdSchema, ...geometry }),
  z.strictObject({ type: z.literal("input"), data: z.string() }),
  z.strictObject({ type: z.literal("resize"), ...geometry }),
]);

export const AttachResponseSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("list"),
    sessions: z.array(AttachSessionSchema),
    // Kept separate from --json. Old shell workers have no session marker in their environment.
    ptyPids: z.record(z.string(), z.int().positive()),
  }),
  z.object({ type: z.literal("snapshot"), bytes: z.int().nonnegative() }),
  z.object({ type: z.literal("output"), bytes: z.int().nonnegative() }),
  z.object({
    type: z.literal("error"),
    code: z.enum([
      "invalid_request",
      "session_missing",
      "json_session",
      "terminal_unavailable",
      "snapshot_timeout",
      "buffer_overflow",
    ]),
    session: AttachSessionSchema.optional(),
  }),
  z.object({
    type: z.literal("closed"),
    reason: z.enum(["session_exited", "terminal_disconnected", "service_stopping"]),
    exitCode: z.int().optional(),
  }),
]);
export type AttachResponse = z.infer<typeof AttachResponseSchema>;

export function attachLine(message: z.infer<typeof AttachRequestSchema> | AttachResponse): string {
  return JSON.stringify(message) + "\n";
}

// Only the headers are NDJSON. Each snapshot/output header is followed by exactly
// "bytes" raw bytes, which can go straight to stdout even across partial socket reads.
export function readAttachMessages<T extends { type: string }>(
  socket: Socket,
  schema: z.ZodType<T>,
  onMessage: (message: T) => void,
  onInvalid: () => void,
  onBytes?: (data: Buffer, remaining: number) => void,
): void {
  const lineLimit = onBytes ? 4 * 1024 * 1024 : 256 * 1024;
  const parts: Buffer[] = [];
  let length = 0;
  let remaining = 0;
  socket.on("data", (chunk: Buffer) => {
    let start = 0;
    while (start < chunk.length && !socket.destroyed && !socket.writableEnded) {
      if (remaining && onBytes) {
        const end = Math.min(chunk.length, start + remaining);
        remaining -= end - start;
        onBytes(chunk.subarray(start, end), remaining);
        start = end;
        continue;
      }
      const newline = chunk.indexOf(10, start);
      const part = chunk.subarray(start, newline < 0 ? chunk.length : newline);
      length += part.length;
      if (length > lineLimit) return onInvalid();
      if (newline < 0) {
        parts.push(part);
        return;
      }
      const line = parts.length ? Buffer.concat([...parts, part], length) : part;
      parts.length = 0;
      length = 0;
      start = newline + 1;
      let message: T;
      try {
        message = schema.parse(JSON.parse(line.toString("utf8")));
      } catch {
        return onInvalid();
      }
      if ("bytes" in message && typeof message.bytes === "number") remaining = message.bytes;
      onMessage(message);
    }
  });
}
