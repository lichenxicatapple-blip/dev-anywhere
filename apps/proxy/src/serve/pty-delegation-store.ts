import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { IdSchema, SessionState } from "@dev-anywhere/shared";
import { z } from "zod";
import { serviceLogger } from "../common/logger.js";
import type { SessionManager } from "./session-manager.js";

const MAX_PER_SESSION = 32;
const MAX_ITEMS = 128;
const MAX_BYTES = 4 * 1024 * 1024;

// Same allowed controls as delegation text, but prompts also have a header
// and local paths. Never tolerate a persisted terminal escape sequence.
// eslint-disable-next-line no-control-regex
const PROMPT = /^[^\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]+$/u;

const pendingSchema = z.strictObject({
  sessionId: IdSchema,
  sessionCreatedAt: z.number().nonnegative(),
  messageId: IdSchema,
  deliveryId: IdSchema,
  prompt: z.string().regex(PROMPT),
  enqueuedAt: z.number().nonnegative(),
});
export type PendingPtyDelegation = z.infer<typeof pendingSchema>;

function snapshot(items: PendingPtyDelegation[]): string {
  return JSON.stringify({ version: 1, items });
}

function warn(stage: string, code: string) {
  // In particular, a JSON.parse error can contain part of a private prompt.
  serviceLogger.warn({ stage, code }, "Pending PTY delegation storage error");
}

function persist(path: string, data: string | undefined) {
  if (data === undefined) return rmSync(path, { force: true });

  const tmp = `${path}.${randomUUID()}.tmp`;
  let cleanup = true;
  try {
    try {
      writeFileSync(tmp, data, { flag: "wx", mode: 0o600, flush: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") cleanup = false;
      throw error;
    }
    renameSync(tmp, path);
    cleanup = false;
  } finally {
    if (cleanup) rmSync(tmp, { force: true });
  }
}

/** One ordered snapshot per profile. Only the daemon holding the profile lock writes it. */
export class PtyDelegationStore {
  private items: PendingPtyDelegation[] = [];
  private bytes = Buffer.byteLength(snapshot([]));
  private dirty = false;
  private readOnly = false;

  constructor(
    private readonly path: string | undefined,
    sessions: Pick<SessionManager, "getRuntimeSession">,
  ) {
    if (path) this.load(path, sessions);
  }

  private load(path: string, sessions: Pick<SessionManager, "getRuntimeSession">): void {
    let raw: string;
    try {
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.size > MAX_BYTES) {
        this.readOnly = true;
        return warn("load", "INVALID_FILE");
      }
      raw = readFileSync(path, "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return;
      this.readOnly = true;
      return warn("load", code ?? "IO_ERROR");
    }

    let document: unknown;
    try {
      document = JSON.parse(raw);
    } catch {
      return warn("load", "INVALID_JSON");
    }
    if (!document || typeof document !== "object" || !("version" in document)) {
      return warn("load", "INVALID_SNAPSHOT");
    }
    if (document.version !== 1) {
      this.readOnly = true;
      return warn("load", "UNSUPPORTED_VERSION");
    }
    if (!("items" in document) || !Array.isArray(document.items)) {
      return warn("load", "INVALID_ITEMS");
    }
    for (const rawItem of document.items) {
      if (this.items.length === MAX_ITEMS) break;
      if (!rawItem || typeof rawItem !== "object") continue;
      const parsed = pendingSchema.safeParse(rawItem);
      if (!parsed.success) continue;
      const item = parsed.data;
      const session = sessions.getRuntimeSession(item.sessionId);
      if (
        session?.mode !== "pty" ||
        session.kind !== "agent" ||
        ("state" in session && session.state === SessionState.TERMINATED) ||
        session.createdAt !== item.sessionCreatedAt ||
        this.byMessage(item.messageId) ||
        !this.hasRoom(item.sessionId)
      )
        continue;
      this.items.push(item);
    }
    if (this.items.length !== document.items.length || !this.items.length) this.saveRemoval();
    else this.bytes = Buffer.byteLength(snapshot(this.items));
  }

  byMessage(messageId: string) {
    return this.items.find((item) => item.messageId === messageId);
  }

  head(sessionId: string) {
    return this.items.find((item) => item.sessionId === sessionId);
  }

  hasRoom(sessionId: string): boolean {
    return (
      this.bytes < MAX_BYTES &&
      this.items.length < MAX_ITEMS &&
      this.items.filter((item) => item.sessionId === sessionId).length < MAX_PER_SESSION
    );
  }

  canAppend(item?: PendingPtyDelegation): boolean {
    if (this.readOnly) return false;
    if (!item) return true;
    if (
      !this.hasRoom(item.sessionId) ||
      this.byMessage(item.messageId) ||
      !pendingSchema.safeParse(item).success
    )
      return false;
    // Adding one array element changes only its own JSON and the comma.
    const separator = this.items.length ? 1 : 0;
    return this.bytes + separator + Buffer.byteLength(JSON.stringify(item)) <= MAX_BYTES;
  }

  append(item: PendingPtyDelegation): boolean {
    if (!this.canAppend(item)) return false;
    const next = [...this.items, item];
    const data = snapshot(next);
    // Commit before acknowledging. A failed append never mutates the live FIFO.
    if (!this.save(data)) return false;
    this.items = next;
    this.bytes = Buffer.byteLength(data);
    this.dirty = false;
    return true;
  }

  remove(sessionId: string, head?: PendingPtyDelegation): void {
    const next = this.items.filter((item) => (head ? item !== head : item.sessionId !== sessionId));
    if (next.length === this.items.length) return this.retryDirty();
    this.items = next;
    this.saveRemoval();
  }

  retryDirty(): void {
    if (this.dirty) this.saveRemoval();
  }

  private saveRemoval(): void {
    // Once written to IPC, never put the item back into the live FIFO on an
    // I/O error. Later operations persist the newest snapshot, not this one.
    const data = snapshot(this.items);
    this.bytes = Buffer.byteLength(data);
    this.dirty = !this.save(this.items.length ? data : undefined);
  }

  private save(data: string | undefined): boolean {
    if (this.readOnly) return false;
    try {
      if (this.path) persist(this.path, data);
      return true;
    } catch (error) {
      warn("save", (error as NodeJS.ErrnoException).code ?? "IO_ERROR");
      return false;
    }
  }
}
