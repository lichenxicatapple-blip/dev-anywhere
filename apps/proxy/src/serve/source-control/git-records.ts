import {
  GitCommitOidSchema,
  isValidSourceControlRepoPath,
  type SourceControlBranchInfo,
  type SourceControlFileEntry,
  type SourceControlFileStatus,
} from "@dev-anywhere/shared";

export function truncateGitText(value: string, limit: number): string {
  return value.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, "");
}

export interface Change {
  entry: SourceControlFileEntry;
  oldMode?: string;
  newMode?: string;
  oldOid?: string;
  newOid?: string;
  dirty?: boolean;
}

type Area = "staged" | "unstaged";
type StatusReceiver = (area: Area, change: Change) => void;
type StatsReceiver = (
  path: string,
  stats: Pick<SourceControlFileEntry, "additions" | "deletions" | "binary">,
) => void;

const fileStatus: Record<string, SourceControlFileStatus> = {
  M: "modified",
  A: "added",
  D: "deleted",
  R: "renamed",
  C: "copied",
  T: "typechange",
  U: "conflicted",
  "?": "untracked",
};

function change(
  code: string,
  path: string,
  oldMode?: string,
  newMode?: string,
  oldOid?: string,
  newOid?: string,
  oldPath?: string,
): Change | undefined {
  const status = fileStatus[code];
  if (!status || !isValidSourceControlRepoPath(path)) return;
  const entry: SourceControlFileEntry = { path, status };
  if (code === "R" || code === "C") {
    if (!oldPath || !isValidSourceControlRepoPath(oldPath)) return;
    entry.oldPath = oldPath;
  }
  if (oldMode === "160000" || newMode === "160000") entry.submodule = true;
  return {
    entry,
    oldMode: oldMode === "000000" ? undefined : oldMode,
    newMode: newMode === "000000" ? undefined : newMode,
    oldOid: oldOid && !/^0+$/u.test(oldOid) ? oldOid : undefined,
    newOid: newOid && !/^0+$/u.test(newOid) ? newOid : undefined,
  };
}

// Porcelain v2 with -z puts the destination first, followed by a separate
// source record. Split only the fixed fields: whitespace in paths is literal.
export function statusRecords(branch: SourceControlBranchInfo, receive: StatusReceiver) {
  let rename: string | undefined;
  return (record: string) => {
    const line = rename ?? record;
    const oldPath = rename ? record : undefined;
    rename = undefined;
    if (line.startsWith("# branch.")) {
      const [key, value, behind] = line.slice(9).split(" ");
      if (key === "oid" && GitCommitOidSchema.safeParse(value).success) branch.oid = value;
      if (key === "head") {
        branch.detached = value === "(detached)";
        branch.head = branch.detached ? "HEAD" : truncateGitText(value, 256);
      }
      if (key === "upstream") branch.upstream = truncateGitText(value, 256);
      if (key === "ab") {
        branch.ahead = Math.abs(Number(value));
        branch.behind = Math.abs(Number(behind));
      }
      return;
    }
    if (line.startsWith("? ")) {
      const file = change("?", line.slice(2));
      if (file) receive("unstaged", file);
      return;
    }
    const kind = line[0];
    if (kind === "2" && oldPath === undefined) {
      rename = line;
      return;
    }
    if (kind !== "1" && kind !== "2" && kind !== "u") return;
    const fields = line.split(" ", kind === "1" ? 8 : kind === "2" ? 9 : 10);
    const path = line.slice(fields.join(" ").length + 1);
    const [, xy, sub, head, index, worktree, headOid, indexOid] = fields;
    if (kind === "u") {
      // For conflicts the worktree diff is relative to stage 2 (--ours).
      const file = change("U", path, fields[4], fields[6], fields[8]);
      if (file) receive("unstaged", file);
      return;
    }
    const staged = change(xy[0], path, head, index, headOid, indexOid, oldPath);
    if (staged) receive("staged", staged);
    const unstaged = change(xy[1], path, index, worktree, indexOid, undefined, oldPath);
    if (unstaged) {
      if (sub[0] === "S") unstaged.dirty = sub[2] === "M" || sub[3] === "U";
      receive("unstaged", unstaged);
    }
  };
}

// --raw -z --numstat emits all raw records followed by all stats. Unlike
// status, both rename formats place the source before the destination.
export function diffRecords(receive?: (file: Change) => void, stats?: StatsReceiver) {
  let raw: string[] | undefined;
  let counts: string[] | undefined;
  let source: string | undefined;
  return (record: string) => {
    if (raw) {
      const [oldMode, newMode, oldOid, newOid, status] = raw;
      if ((status[0] === "R" || status[0] === "C") && source === undefined) {
        source = record;
        return;
      }
      const file = change(status[0], record, oldMode, newMode, oldOid, newOid, source);
      if (file) receive?.(file);
      raw = undefined;
      source = undefined;
      return;
    }
    if (!counts && record.startsWith(":")) {
      raw = record.slice(1).split(" ");
      return;
    }
    let path = record;
    if (!counts) {
      counts = record.split("\t", 2);
      path = record.slice(counts.join("\t").length + 1);
      if (!path) return;
    } else if (source === undefined) {
      source = record;
      return;
    }
    const [added, deleted] = counts;
    stats?.(
      path,
      added === "-" || deleted === "-"
        ? { binary: true }
        : { additions: Number(added), deletions: Number(deleted), binary: false },
    );
    counts = undefined;
    source = undefined;
  };
}
