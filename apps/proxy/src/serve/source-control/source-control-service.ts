import {
  ControlErrorCode,
  GitCommitOidSchema,
  RELAY_JSON_MESSAGE_MAX_BYTES,
  SOURCE_CONTROL_MAX_COMMITS,
  SOURCE_CONTROL_MAX_FILES,
  SOURCE_CONTROL_MAX_PATCH_BYTES,
  SourceControlDiffTargetSchema,
  SourceControlFileStatusSchema,
  SourceControlRepoPathSchema,
  type ControlMessage,
  type SourceControlBranchInfo,
  type SourceControlCommitDetail,
  type SourceControlCommitSummary,
  type SourceControlFileDiff,
  type SourceControlFileEntry,
} from "@dev-anywhere/shared";
import { sep } from "node:path";
import { fileDiff } from "./file-diff.js";
import { diffRecords, statusRecords, truncateGitText, type Change } from "./git-records.js";
import {
  formatWorktrees,
  listWorktrees,
  SourceControlError,
  withRepository,
  type Repository,
} from "./git-runner.js";

type StatusOptions = Pick<
  ControlMessage<"source_control_status_request">,
  "includeStats" | "commitLimit" | "worktreePath"
>;
type Status = Omit<
  ControlMessage<"source_control_status_response">,
  "type" | "requestId" | "sessionId"
>;
type DiffRequest = Pick<
  ControlMessage<"source_control_diff_request">,
  "target" | "path" | "oldPath" | "status" | "worktreePath"
>;

const STATUS = [
  "status",
  "--porcelain=v2",
  "--branch",
  "--ahead-behind",
  "-z",
  "-uall",
  "--ignore-submodules=none",
];
const DIFF = [
  "--no-ext-diff",
  "--no-textconv",
  "--no-color",
  "--no-relative",
  "--submodule=short",
  "--ignore-submodules=none",
  "--no-abbrev",
  "-C",
];
const LOG_FORMAT = "%H%x00%h%x00%s%x00%an%x00%at";
const LOG = [
  "log",
  "--no-show-signature",
  "--no-notes",
  "--no-decorate",
  "--no-patch",
  "--encoding=UTF-8",
  "-z",
];
const emptyBranch = (): SourceControlBranchInfo => ({
  head: "HEAD",
  detached: false,
  ahead: 0,
  behind: 0,
});

function summary(fields: string[], offset: number): SourceControlCommitSummary {
  const timestamp = Number(fields[offset + 4]) * 1000;
  return {
    oid: GitCommitOidSchema.parse(fields[offset]),
    shortOid: truncateGitText(fields[offset + 1], 16),
    subject: truncateGitText(fields[offset + 2], 1024),
    authorName: truncateGitText(fields[offset + 3], 256),
    authoredAt: Number.isSafeInteger(timestamp) && timestamp >= 0 ? timestamp : 0,
  };
}

async function history(repo: Repository, head: string | undefined, limit: number) {
  const commits: SourceControlCommitSummary[] = [];
  if (!head || !limit) return commits;
  const output = await repo.git([
    ...LOG,
    "-n",
    String(limit),
    "--format=" + LOG_FORMAT,
    "--end-of-options",
    head,
    "--",
  ]);
  const fields = output.toString().split("\0");
  for (let i = 0; i + 4 < fields.length; i += 5) commits.push(summary(fields, i));
  return commits;
}

async function commitDetail(repo: Repository, oid: string): Promise<SourceControlCommitDetail> {
  const out = await repo.git([
    ...LOG,
    "-1",
    "--format=" + LOG_FORMAT + "%x00%P%x00%b",
    "--end-of-options",
    oid + "^{commit}",
    "--",
  ]);
  const fields = out.toString().split("\0");
  return {
    ...summary(fields, 0),
    parentOids: fields[5]
      .split(" ")
      .filter(Boolean)
      .slice(0, 16)
      .map((parent) => GitCommitOidSchema.parse(parent)),
    body: truncateGitText(fields[6].trimEnd(), 16_384),
  };
}

// Use the same comparison for the list and the patch. Giving diff-tree two
// explicit trees avoids -m producing one set of files per merge parent.
function commitDiff(commit: SourceControlCommitDetail) {
  const parent = commit.parentOids[0];
  return [
    "diff-tree",
    "--no-commit-id",
    "-r",
    "--root",
    ...DIFF,
    ...(parent ? [parent] : []),
    commit.oid,
  ];
}

class FileList {
  readonly files: SourceControlFileEntry[] = [];
  private readonly byPath = new Map<string, SourceControlFileEntry>();

  add(entry: SourceControlFileEntry) {
    this.files.push(entry);
    this.byPath.set(entry.path, entry);
  }

  readonly stats = (path: string, values: Partial<SourceControlFileEntry>) => {
    const entry = this.byPath.get(path);
    if (entry) Object.assign(entry, values);
  };
}

class FileLimit {
  count = 0;
  // Leave ample space for stats, metadata, history and the RPC envelope.
  private remaining = RELAY_JSON_MESSAGE_MAX_BYTES - 1024 * 1024;
  truncated = false;

  append(list: FileList, entry: SourceControlFileEntry) {
    this.count++;
    if (this.truncated) return;
    this.remaining -= Buffer.byteLength(JSON.stringify(entry));
    if (this.count > SOURCE_CONTROL_MAX_FILES || this.remaining < 0) {
      this.truncated = true;
      return;
    }
    list.add(entry);
  }
}

async function addStats(repo: Repository, list: FileList, cached: boolean) {
  if (!list.files.some((entry) => entry.status !== "untracked")) return;
  await repo.git(["diff", ...(cached ? ["--cached"] : []), ...DIFF, "--numstat", "-z", "--"], {
    onRecord: diffRecords(undefined, list.stats),
  });
}

export function getStatus(cwd: string, options: StatusOptions = {}): Promise<Status> {
  return withRepository<Status>(
    cwd,
    async (repo, context) => {
      if (!repo)
        return { available: false, staged: [], unstaged: [], commits: [], totalChangedCount: 0 };
      const { repoRoot, repoName, cwdRelativePath } = repo;
      const branch = emptyBranch();
      const staged = new FileList();
      const unstaged = new FileList();
      const limit = new FileLimit();
      await repo.git(STATUS, {
        onRecord: statusRecords(branch, (area, file) => {
          limit.append(area === "staged" ? staged : unstaged, file.entry);
        }),
      });
      const commitLimit = Math.min(
        SOURCE_CONTROL_MAX_COMMITS,
        Math.max(0, Math.floor(options.commitLimit ?? 30)),
      );
      const includeWorktrees = Boolean(options.includeStats || commitLimit > 0);
      const [commits, worktreeEntries] = await Promise.all([
        history(repo, branch.oid, commitLimit),
        includeWorktrees
          ? context?.worktrees
            ? Promise.resolve(context.worktrees)
            : listWorktrees(repo).catch(() => undefined)
          : Promise.resolve(undefined),
        options.includeStats && addStats(repo, staged, true),
        options.includeStats && addStats(repo, unstaged, false),
      ]);
      const worktrees = worktreeEntries ? formatWorktrees(worktreeEntries) : undefined;
      return {
        available: true,
        repoRoot: repoRoot.split(sep).join("/"),
        repoName,
        cwdRelativePath,
        branch,
        ...(worktrees ? { worktrees } : {}),
        staged: staged.files,
        unstaged: unstaged.files,
        totalChangedCount: limit.count,
        truncatedFiles: limit.truncated,
        commits,
      };
    },
    options.worktreePath,
  );
}

function requireRepo(repo?: Repository): Repository {
  if (!repo)
    throw new SourceControlError(ControlErrorCode.PATH_NOT_FOUND, "Git repository unavailable");
  return repo;
}

export async function getCommitFiles(cwd: string, oid: string, worktreePath?: string) {
  GitCommitOidSchema.parse(oid);
  return withRepository(
    cwd,
    async (found) => {
      const repo = requireRepo(found);
      const commit = await commitDetail(repo, oid);
      const list = new FileList();
      const limit = new FileLimit();
      await repo.git(
        [...commitDiff(commit), "--find-copies-harder", "--raw", "--numstat", "-z", "--"],
        {
          onRecord: diffRecords(({ entry }) => limit.append(list, entry), list.stats),
        },
      );
      return { commit, files: list.files, truncatedFiles: limit.truncated };
    },
    worktreePath,
  );
}

async function findChange(repo: Repository, req: DiffRequest, args: string[]): Promise<Change> {
  const { target, path, oldPath, status } = req;
  let change: Change | undefined;
  if (target.kind === "unstaged") {
    // The client status is only a hint. Require an exact status entry before
    // reading a file, so ignored files, .git and directory pathspecs cannot be
    // passed off as untracked files.
    await repo.git([...STATUS, "--", path], {
      onRecord: statusRecords(emptyBranch(), (area, file) => {
        if (area === "unstaged" && file.entry.path === path) change = file;
      }),
    });
  } else {
    const lookup = async (paths: string[]) => {
      const copies = oldPath || status === "copied" || (target.kind === "commit" && !paths.length);
      let result: Change | undefined;
      await repo.git(
        [...args, ...(copies ? ["--find-copies-harder"] : []), "--raw", "-z", "--", ...paths],
        {
          onRecord: diffRecords((file) => {
            if (file.entry.path === path) result = file;
          }),
        },
      );
      return result;
    };
    // A pathspec containing only the destination hides a rename's source.
    // Consult the full change list only when the caller omitted the old path.
    if (oldPath) change = await lookup([oldPath, path]);
    else if (status === "renamed" || status === "copied") change = await lookup([]);
    else {
      change = await lookup([path]);
      if (!status && change?.entry.status === "added") change = await lookup([]);
    }
  }
  if (!change)
    throw new SourceControlError(ControlErrorCode.PATH_NOT_FOUND, "Git change unavailable");
  return change;
}

export async function getDiff(cwd: string, req: DiffRequest): Promise<SourceControlFileDiff> {
  const target = SourceControlDiffTargetSchema.parse(req.target);
  const { path, oldPath, status } = req;
  SourceControlRepoPathSchema.parse(path);
  if (oldPath !== undefined) SourceControlRepoPathSchema.parse(oldPath);
  if (status !== undefined) SourceControlFileStatusSchema.parse(status);
  return withRepository(
    cwd,
    async (found) => {
      const repo = requireRepo(found);
      const args =
        target.kind === "commit"
          ? commitDiff(await commitDetail(repo, target.oid))
          : ["diff", ...(target.kind === "staged" ? ["--cached"] : []), ...DIFF];
      const file = await findChange(repo, { target, path, oldPath, status }, args);
      const patch = () => {
        const options = ["--patch", "--unified=3"];
        // A copy's source can have its own edits. Compare the selected blobs
        // directly so the response can never include an unrelated second patch.
        if (file.entry.oldPath && file.oldOid && file.newOid) {
          return repo.git(
            ["diff", ...DIFF, ...options, file.oldOid, file.newOid, "--"],
            patchLimit,
          );
        }
        // Even a literal pathspec selects descendants. When a file becomes a
        // directory (or vice versa), exclude the other side's child patches.
        if (file.entry.status === "deleted") options.push("--diff-filter=D");
        if (file.entry.status === "added") options.push("--diff-filter=A");
        if (file.entry.status === "conflicted") options.push("--ours");
        return repo.git([...args, ...options, "--", file.entry.path], patchLimit);
      };
      return fileDiff(repo, file, target.kind === "unstaged", patch);
    },
    req.worktreePath,
  );
}

const patchLimit = { maxBytes: SOURCE_CONTROL_MAX_PATCH_BYTES + 1, allowPartial: true };
