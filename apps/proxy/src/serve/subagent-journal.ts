import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import {
  IdSchema,
  SubagentPermissionSchema,
  SubagentSnapshotSchema,
  providerValues,
} from "@dev-anywhere/shared";

const entrySchema = z
  .object({
    parentProxyId: IdSchema,
    targetProxyId: IdSchema,
    targetName: z.string().max(256),
    parent: z
      .object({
        name: z.string().min(1).max(256),
        mode: z.enum(["pty", "json"]),
        revision: z.number().int().nonnegative(),
      })
      .strict(),
    provider: z.enum(providerValues),
    effectivePermission: SubagentPermissionSchema,
    // Compare the normalized invocation without retaining the caller's cwd or argv.
    fingerprint: z.string().length(64),
    child: SubagentSnapshotSchema,
    closing: z.enum(["user_terminated", "parent_terminated", "closed"]).optional(),
  })
  .strict();
export type SubagentEntry = z.infer<typeof entrySchema>;

export function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function subagentPath(sessionsPath: string, proxyId: string, relayUrl: string) {
  return join(
    dirname(sessionsPath),
    "subagents",
    digest([proxyId, relayUrl.replace(/\/$/, "")]),
    "subagents.json",
  );
}

function privateDirectory(path: string) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") return;
  const system = join(process.env.SystemRoot ?? "C:\\Windows", "System32");
  const sid = execFileSync(join(system, "whoami.exe"), ["/user", "/fo", "csv", "/nh"], {
    encoding: "utf8",
    windowsHide: true,
  }).match(/S-1-[0-9-]+/)?.[0];
  if (!sid) throw new Error("Cannot resolve subagent owner");
  execFileSync(
    join(system, "icacls.exe"),
    [path, "/inheritance:r", "/grant:r", `*${sid}:(OI)(CI)F`],
    { windowsHide: true },
  );
}

// One writer per profile (the service runtime lock). A damaged file must not
// silently reset quotas, tombstones or authority to close a session.
export class SubagentJournal {
  readonly entries = new Map<string, SubagentEntry>();
  private initialized = false;
  constructor(private readonly path: string) {
    if (!existsSync(path)) return;
    const list = z.array(entrySchema).parse(JSON.parse(readFileSync(path, "utf8")));
    for (const entry of list) this.entries.set(entry.child.relation.relationId, entry);
    if (list.length !== this.entries.size) throw new Error("Duplicate subagent relationship");
  }
  save(entry: SubagentEntry, patch: Partial<SubagentEntry> = {}) {
    if (!this.initialized) {
      privateDirectory(dirname(this.path));
      this.initialized = true;
    }
    const temp = this.path + "." + randomUUID();
    const id = entry.child.relation.relationId;
    const next = new Map(this.entries).set(id, entrySchema.parse({ ...entry, ...patch }));
    try {
      writeFileSync(temp, JSON.stringify([...next.values()]), { mode: 0o600, flag: "wx" });
      renameSync(temp, this.path);
      Object.assign(entry, patch);
      this.entries.set(id, entry);
    } finally {
      rmSync(temp, { force: true });
    }
  }
}
