import type { PtySemanticState } from "@dev-anywhere/shared";
import type { Terminal } from "@xterm/headless";

const states = ["working", "blocked", "idle", "done", "error", "clear"] as const;

interface Osc7501Record {
  state: (typeof states)[number];
  id: string;
  parent?: string;
  kind?: string;
  app?: string;
  progress?: string;
  title?: string;
  msg?: string;
}

interface ProgramStatus {
  state: PtySemanticState;
  meta?: { title?: string; tool?: string };
}

const MAX_RECORDS = 64;
const utf8 = new TextDecoder("utf-8", { fatal: true });

function decodeText(encoded?: string): string | undefined {
  if (!encoded || !/^[a-zA-Z0-9+/]+={0,2}$/.test(encoded)) return undefined;
  try {
    return utf8.decode(Buffer.from(encoded, "base64")) || undefined;
  } catch {
    // A malformed optional label must not invalidate a real state change.
    return undefined;
  }
}

function parseRecord(data: string): Osc7501Record | null {
  const fields = new Map<string, string>();
  for (const field of data.split(":")) {
    const separator = field.indexOf("=");
    if (separator > 0) fields.set(field.slice(0, separator), field.slice(separator + 1));
  }
  const value = fields.get("state");
  const state = states.find((candidate) => candidate === value);
  if (!state) return null;
  return {
    state,
    id: fields.get("id") ?? "",
    parent: fields.get("parent"),
    kind: fields.get("kind")?.trim(),
    app: fields.get("app"),
    progress: fields.get("progress"),
    title: decodeText(fields.get("title")),
    msg: decodeText(fields.get("msg")),
  };
}

/** The main program and each subagent own separate, independently cleared records. */
export class Osc7501Tracker {
  private readonly records = new Map<string, Osc7501Record>();
  private status?: ProgramStatus;

  get isActive(): boolean {
    return this.status !== undefined;
  }

  get semanticState(): PtySemanticState {
    return this.status?.state ?? "turn_complete";
  }

  /** A null display state means the Proxy may have rejected a previous idle guess. */
  push(
    data: string,
    currentState: PtySemanticState | null | undefined = this.status?.state,
  ): ProgramStatus | null {
    const record = parseRecord(data);
    if (!record) return null;
    const { id } = record;
    if (record.state === "clear") {
      if (id) this.records.delete(id);
      else this.records.clear();
    } else {
      if (!this.records.has(id) && this.records.size >= MAX_RECORDS) {
        for (const key of this.records.keys()) {
          if (key === "") continue;
          this.records.delete(key);
          break;
        }
      }
      this.records.set(id, record);
    }

    const previous = this.status;
    const next = this.aggregate();
    this.status = next;
    if (currentState !== next.state) return next;
    if (next.state !== "approval_wait") return null;
    // The first authoritative block may replace a text approval with stale metadata.
    if (
      previous?.state === "approval_wait" &&
      previous.meta?.title === next.meta?.title &&
      previous.meta?.tool === next.meta?.tool
    ) {
      return null;
    }
    return next;
  }

  private aggregate(): ProgramStatus {
    let working = false;
    for (const record of this.records.values()) {
      if (record.state === "blocked") {
        const title = record.msg || record.title;
        return {
          state: "approval_wait",
          meta: {
            ...(title ? { title } : {}),
            ...(record.kind ? { tool: record.kind } : {}),
          },
        };
      }
      if (record.state === "working") working = true;
    }
    return { state: working ? "working" : "turn_complete" };
  }
}

export type PtyProgramStatusOptions = {
  onQueryResponse: (data: string) => void;
} & (
  | { tracker?: never } // Plain shells only own the terminal handshake.
  | {
      tracker: Osc7501Tracker;
      getCurrentState?: () => PtySemanticState | null;
      onStatus: (status: ProgramStatus) => void;
    }
);

export function attachPtyProgramStatusHandler(
  terminal: Terminal,
  options: PtyProgramStatusOptions,
): void {
  terminal.parser.registerOscHandler(7501, (data) => {
    if (data === "?") {
      options.onQueryResponse("\x1b]7501;?\x1b\\");
      return true;
    }
    if (!options.tracker) return false;
    const status = options.tracker.push(data, options.getCurrentState?.());
    if (status) options.onStatus(status);
    return true;
  });
}
