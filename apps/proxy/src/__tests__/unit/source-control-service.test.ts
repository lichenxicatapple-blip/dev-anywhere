import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ControlErrorCode,
  RELAY_JSON_MESSAGE_MAX_BYTES,
  SOURCE_CONTROL_MAX_COMMITS,
  SOURCE_CONTROL_MAX_DIFF_LINES,
  SOURCE_CONTROL_MAX_FILES,
  SOURCE_CONTROL_MAX_FULL_TEXT_BYTES,
  SOURCE_CONTROL_MAX_IMAGE_SIDE_BYTES,
  SOURCE_CONTROL_MAX_PATCH_BYTES,
  SourceControlFileDiffSchema,
  type SourceControlDiffTarget,
} from "@dev-anywhere/shared";
import {
  getCommitFiles,
  getDiff,
  getStatus,
} from "#src/serve/source-control/source-control-service.js";
import { readWorktreeFile, withRepository } from "#src/serve/source-control/git-runner.js";
import { gitIn, isolateGit } from "../source-control-fixture.js";

const staged = { kind: "staged" } as const;
const unstaged = { kind: "unstaged" } as const;
const at = (oid: string) => ({ kind: "commit", oid }) as const;
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2YQAAAAASUVORK5CYII=",
  "base64",
);
let root: string;
let repo: string;

const git = (...args: string[]) => gitIn(repo, ...args);
function write(name: string, content: string | Buffer) {
  const file = join(repo, name);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
  return file;
}
function commit(subject: string, body?: string) {
  git("add", "-A", "--", ".");
  git("commit", "-qm", subject, ...(body ? ["-m", body] : []));
  return git("rev-parse", "HEAD");
}
async function diff(target: SourceControlDiffTarget, path: string, oldPath?: string) {
  const result = await getDiff(repo, { target, path, oldPath });
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(RELAY_JSON_MESSAGE_MAX_BYTES);
  return SourceControlFileDiffSchema.parse(result);
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "da-source-control-")));
  repo = join(root, "仓库 with spaces");
  isolateGit(root);
  gitIn(root, "init", "-q", "-b", "main", repo);
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("session repository and Git history", () => {
  it("reports unavailable quietly for a non-repository, missing cwd or missing Git", async () => {
    const unavailable = {
      available: false,
      staged: [],
      unstaged: [],
      totalChangedCount: 0,
      commits: [],
    };
    expect(await getStatus(root)).toEqual(unavailable);
    expect(await getStatus(join(root, "absent"))).toEqual(unavailable);
    vi.stubEnv("PATH", root);
    expect(await getStatus(repo)).toEqual(unavailable);
  });

  it("supports unborn HEAD, an empty staged file and untracked Unicode text", async () => {
    const path = "空 格/新 文件.txt";
    write(path, "第一行\n最后");
    write("staged", "initial\n");
    write("empty", "");
    git("add", "--", "staged", "empty");
    const result = await getStatus(repo, { includeStats: true });
    expect(result).toMatchObject({
      available: true,
      repoRoot: repo.split(sep).join("/"),
      repoName: "仓库 with spaces",
      cwdRelativePath: "",
      branch: { head: "main", detached: false, ahead: 0, behind: 0 },
      totalChangedCount: 3,
      commits: [],
      staged: [
        { path: "empty", status: "added", additions: 0, deletions: 0 },
        { path: "staged", status: "added", additions: 1, deletions: 0 },
      ],
      unstaged: [{ path, status: "untracked" }],
    });
    expect(result.branch?.oid).toBeUndefined();
    expect(await diff(staged, "staged")).toMatchObject({
      contentKind: "text",
      oldText: "",
      newText: "initial\n",
      additions: 1,
      newMode: "100644",
    });
    expect(await diff(staged, "empty")).toMatchObject({ oldText: "", newText: "", hunks: [] });
    expect(await getDiff(repo, { target: unstaged, path, status: "untracked" })).toMatchObject({
      contentKind: "text",
      oldText: "",
      newText: "第一行\n最后",
      additions: 2,
      hunks: [
        {
          lines: [
            { newLine: 1, text: "第一行" },
            { newLine: 2, text: "最后", noNewlineAtEof: true },
          ],
        },
      ],
    });
  });

  it("resolves a subdirectory and a detached linked worktree without leaking the launcher's Git context", async () => {
    write("src/目录/file", "main");
    const head = commit("root");
    const tree = join(root, "other tree");
    git("worktree", "add", "-q", "--detach", tree, head);
    writeFileSync(join(tree, "src/目录/file"), "changed");
    vi.stubEnv("GIT_DIR", join(repo, ".git"));
    vi.stubEnv("GIT_WORK_TREE", repo);
    vi.stubEnv("GIT_INDEX_FILE", join(root, "bogus-index"));
    const cwd = join(tree, "src/目录");
    expect(await getStatus(cwd)).toMatchObject({
      repoRoot: tree.split(sep).join("/"),
      repoName: "other tree",
      cwdRelativePath: "src/目录",
      branch: { detached: true, oid: head },
      unstaged: [{ path: "src/目录/file", status: "modified" }],
    });
    expect(await getDiff(cwd, { target: unstaged, path: "src/目录/file" })).toMatchObject({
      oldText: "main",
      newText: "changed",
    });
    expect((await getStatus(join(repo, "src"))).totalChangedCount).toBe(0);
  });

  it("separates HEAD, index and working tree, including stats, without refreshing the index", async () => {
    write("file", "original\n");
    commit("root");
    write("file", "staged\nextra\n");
    git("add", "--", "file");
    write("file", "staged\nchanged\n");
    const index = join(repo, ".git/index");
    const before = { bytes: readFileSync(index), time: statSync(index).mtimeMs };
    const lock = write(".git/index.lock", "reserved by another operation");
    const result = await getStatus(repo, { includeStats: true, commitLimit: 0 });
    expect(result).toMatchObject({
      staged: [{ path: "file", status: "modified", additions: 2, deletions: 1, binary: false }],
      unstaged: [{ path: "file", status: "modified", additions: 1, deletions: 1, binary: false }],
      commits: [],
    });
    expect((await getStatus(repo)).staged[0]).not.toHaveProperty("additions");
    expect(await diff(staged, "file")).toMatchObject({
      oldText: "original\n",
      newText: "staged\nextra\n",
      additions: 2,
      deletions: 1,
    });
    expect(await diff(unstaged, "file")).toMatchObject({
      oldText: "staged\nextra\n",
      newText: "staged\nchanged\n",
      additions: 1,
      deletions: 1,
    });
    expect(readFileSync(lock, "utf8")).toBe("reserved by another operation");
    expect(readFileSync(index)).toEqual(before.bytes);
    expect(statSync(index).mtimeMs).toBe(before.time);
  });

  it("truncates Git metadata without splitting surrogate pairs", async () => {
    const subject = "s".repeat(1023);
    const body = "b".repeat(16_381) + "🦉";
    write("file", "content");
    const oid = commit(subject + "🦉", body + "𠮷");
    expect((await getStatus(repo)).commits[0].subject).toBe(subject);
    expect((await getCommitFiles(repo, oid)).commit).toMatchObject({ subject, body });
  });

  it("uses the empty tree for a root commit, then only the first parent of a merge", async () => {
    write("base", "start\n");
    const first = commit("root title", "body\nsecond line");
    const rootFiles = await getCommitFiles(repo, first.slice(0, 9));
    expect(rootFiles).toMatchObject({
      commit: {
        oid: first,
        parentOids: [],
        subject: "root title",
        body: "body\nsecond line",
        authorName: "测试 Author",
        authoredAt: 1767225600000,
      },
      files: [{ path: "base", status: "added", additions: 1, deletions: 0 }],
    });
    expect(await diff(at(first), "base")).toMatchObject({
      oldText: "",
      newText: "start\n",
      additions: 1,
    });
    git("checkout", "-qb", "side");
    write("base", "side change\n");
    const side = commit("side\u001fsubject\u001e");
    expect((await getCommitFiles(repo, side)).files).toMatchObject([
      { status: "modified", additions: 1, deletions: 1 },
    ]);
    expect(await diff(at(side), "base")).toMatchObject({
      oldText: "start\n",
      newText: "side change\n",
    });
    git("checkout", "-q", "main");
    write("only-main", "main\n");
    const main = commit("main change");
    git("branch", "--set-upstream-to=side", "main");
    expect((await getStatus(repo)).branch).toMatchObject({
      upstream: "side",
      ahead: 1,
      behind: 1,
      head: "main",
      oid: main,
    });
    git("merge", "-q", "--no-ff", "-m", "merge", "side");
    const merge = git("rev-parse", "HEAD");
    const merged = await getCommitFiles(repo, merge);
    expect(merged.commit.parentOids).toEqual([main, side]);
    expect(merged.files).toMatchObject([
      { path: "base", status: "modified", additions: 1, deletions: 1 },
    ]);
    expect(await diff(at(merge), "base")).toMatchObject({
      oldText: "start\n",
      newText: "side change\n",
    });
    await expect(diff(at(merge), "only-main")).rejects.toMatchObject({
      code: ControlErrorCode.PATH_NOT_FOUND,
    });
    const { commits } = await getStatus(repo);
    expect(commits).toHaveLength(4);
    expect(commits[0]).toMatchObject({ oid: merge, subject: "merge" });
    expect(commits.find((c) => c.oid === side)?.subject).toBe("side\u001fsubject\u001e");
    expect((await getStatus(repo, { commitLimit: 1 })).commits).toHaveLength(1);
  });
});

describe("literal paths, file types and Git status records", () => {
  it("does not include descendant patches when a path changes between file and directory", async () => {
    const file = write("item", "before\n");
    commit("root");
    unlinkSync(file);
    write("item/child", "unrelated\n");
    git("add", "-A", "--", ".");
    expect(await diff(staged, "item")).toMatchObject({
      additions: 0,
      deletions: 1,
      oldText: "before\n",
      newText: "",
    });
    const first = commit("directory");
    expect(await diff(at(first), "item")).toMatchObject({ additions: 0, deletions: 1 });
    renameSync(file, join(root, "old-directory"));
    write("item", "after\n");
    const second = commit("file");
    expect(await diff(at(second), "item")).toMatchObject({
      additions: 1,
      deletions: 0,
      oldText: "",
      newText: "after\n",
    });
  });

  it("matches a staged copy with its numstat without including the source file's own edit", async () => {
    write("source", "original\n");
    commit("root");
    write("copy", "original\n");
    write("source", "original\nsource-only addition\n");
    git("add", "--", "source", "copy");
    const { staged: entries } = await getStatus(repo, { includeStats: true });
    expect(entries).toContainEqual(
      expect.objectContaining({
        path: "copy",
        oldPath: "source",
        status: "copied",
        additions: 0,
        deletions: 0,
      }),
    );
    expect(entries).toContainEqual(expect.objectContaining({ path: "source", additions: 1 }));
    expect(await diff(staged, "copy", "source")).toMatchObject({
      oldText: "original\n",
      newText: "original\n",
      hunks: [],
    });
  });

  it("keeps both names and per-area stats across a rename, deletion and copy", async () => {
    const oldPath = process.platform === "win32" ? "中文 旧.txt" : ' 中文\t"旧"\n名.txt';
    const path = process.platform === "win32" ? "目录/新 名.txt" : '目录/ "新"\t名\n.txt';
    const base = "a\nb\nc\nd\ne\nf\n";
    const original = write(oldPath, base);
    const deleted = write("删除 文件", "remove\n");
    commit("root");
    mkdirSync(join(repo, "目录"));
    renameSync(original, join(repo, path));
    write(path, base + "added\n");
    unlinkSync(deleted);
    git("add", "-A", "--", ".");
    write(path, base + "added\nworking\n");
    const status = await getStatus(repo, { includeStats: true });
    expect(status.staged).toContainEqual(
      expect.objectContaining({
        path,
        oldPath,
        status: "renamed",
        additions: 1,
        deletions: 0,
      }),
    );
    expect(status.staged).toContainEqual(
      expect.objectContaining({
        path: "删除 文件",
        status: "deleted",
        additions: 0,
        deletions: 1,
      }),
    );
    expect(status.unstaged).toEqual([
      { path, status: "modified", additions: 1, deletions: 0, binary: false },
    ]);
    expect(await diff(staged, path, oldPath)).toMatchObject({
      oldText: base,
      newText: base + "added\n",
      additions: 1,
    });
    expect(await diff(unstaged, path)).toMatchObject({
      oldText: base + "added\n",
      newText: base + "added\nworking\n",
      additions: 1,
    });
    expect(await diff(staged, "删除 文件")).toMatchObject({
      oldText: "remove\n",
      newText: "",
      deletions: 1,
    });
    git("commit", "-qm", "rename");
    const renamed = git("rev-parse", "HEAD");
    expect((await getCommitFiles(repo, renamed)).files).toContainEqual(
      expect.objectContaining({
        path,
        oldPath,
        status: "renamed",
        additions: 1,
      }),
    );
    expect(await diff(at(renamed), path, oldPath)).toMatchObject({ oldText: base, additions: 1 });
    expect(await diff(at(renamed), path)).toMatchObject({ oldText: base, additions: 1 });
    expect(await diff(at(renamed), "删除 文件")).toMatchObject({ deletions: 1 });
    write("copy", base + "added\n");
    const copy = commit("copy");
    expect((await getCommitFiles(repo, copy)).files).toContainEqual(
      expect.objectContaining({
        path: "copy",
        oldPath: path,
        status: "copied",
        additions: 0,
        deletions: 0,
      }),
    );
    expect(await diff(at(copy), "copy", path)).toMatchObject({
      oldText: base + "added\n",
      newText: base + "added\n",
      hunks: [],
    });
  });

  it("only returns an exact changed file, even for paths that look like switches or pathspec magic", async () => {
    const names = [
      "--output=side-effect",
      ...(process.platform === "win32" ? [] : [":(glob)*", "*"]),
    ];
    for (const name of [...names, "unrelated"]) write(name, name + " old\n");
    commit("initial");
    for (const name of [...names, "unrelated"]) write(name, name + " new\n");
    for (const name of names) {
      expect(await diff(unstaged, name)).toMatchObject({
        oldText: name + " old\n",
        newText: name + " new\n",
        additions: 1,
      });
    }
    git("add", "-A", "--", ".");
    for (const name of names) {
      const result = await diff(staged, name);
      expect(result).toMatchObject({ additions: 1, deletions: 1, newText: name + " new\n" });
      expect(JSON.stringify(result)).not.toContain("unrelated");
    }
    expect(existsSync(join(repo, "side-effect"))).toBe(false);
  });

  it.skipIf(process.platform === "win32")(
    "respects core.fileMode and shows executable bit changes",
    async () => {
      const script = write("exec", "echo ok\n");
      chmodSync(script, 0o644);
      commit("root");
      chmodSync(script, 0o755);
      git("config", "core.fileMode", "false");
      expect((await getStatus(repo)).unstaged).toHaveLength(0);
      chmodSync(write("new-exec", "hello\n"), 0o755);
      expect(await diff(unstaged, "new-exec")).toMatchObject({ newMode: "100644" });
      git("config", "core.fileMode", "true");
      expect(await diff(unstaged, "new-exec")).toMatchObject({ newMode: "100755" });
      expect(await diff(unstaged, "exec")).toMatchObject({
        contentKind: "text",
        oldMode: "100644",
        newMode: "100755",
        hunks: [],
        additions: 0,
        deletions: 0,
      });
      git("mv", "--", "exec", "renamed");
      write("renamed", "echo ok\necho 2\n");
      git("add", "--", "renamed");
      expect(await diff(staged, "renamed", "exec")).toMatchObject({
        oldMode: "100644",
        newMode: "100755",
        additions: 1,
        deletions: 0,
      });
    },
  );

  it("returns a single conflicted worktree entry and a normal diff against our stage", async () => {
    write("conflict", "common\n");
    commit("root");
    git("checkout", "-qb", "other");
    write("conflict", "theirs\n");
    commit("other");
    git("checkout", "-q", "main");
    write("conflict", "ours\n");
    commit("ours");
    expect(() => git("merge", "--no-edit", "other")).toThrow();
    const status = await getStatus(repo, { includeStats: true });
    expect(status.staged).toEqual([]);
    expect(status.unstaged).toMatchObject([{ path: "conflict", status: "conflicted" }]);
    expect(await diff(unstaged, "conflict")).toMatchObject({
      contentKind: "text",
      oldText: "ours\n",
      newText: expect.stringContaining("<<<<<<< HEAD"),
      additions: 4,
    });
  });

  it("reports clean and dirty gitlinks and resolves a session inside the submodule", async () => {
    const upstream = join(root, "upstream");
    gitIn(root, "init", "-q", "-b", "main", upstream);
    writeFileSync(join(upstream, "sub.txt"), "initial\n");
    gitIn(upstream, "add", "--", "sub.txt");
    gitIn(upstream, "commit", "-qm", "submodule");
    const original = gitIn(upstream, "rev-parse", "HEAD");
    git("-c", "protocol.file.allow=always", "submodule", "add", "-q", "--", upstream, "module");
    const first = commit("submodule");
    expect((await getCommitFiles(repo, first)).files).toContainEqual(
      expect.objectContaining({
        path: "module",
        status: "added",
        submodule: true,
      }),
    );
    expect(await diff(at(first), "module")).toMatchObject({
      contentKind: "submodule",
      newOid: original,
    });
    write("module/sub.txt", "updated\n");
    const sub = join(repo, "module");
    expect(await getStatus(sub)).toMatchObject({
      repoRoot: sub.split(sep).join("/"),
      unstaged: [{ path: "sub.txt" }],
    });
    expect((await getStatus(repo)).unstaged).toMatchObject([{ path: "module", submodule: true }]);
    expect(await diff(unstaged, "module")).toMatchObject({
      contentKind: "submodule",
      oldOid: original,
      newOid: original,
      dirty: true,
    });
    gitIn(sub, "commit", "-qam", "new");
    const next = gitIn(sub, "rev-parse", "HEAD");
    expect(await diff(unstaged, "module")).toMatchObject({
      oldOid: original,
      newOid: next,
      dirty: false,
    });
    git("add", "--", "module");
    expect(await diff(staged, "module")).toMatchObject({ oldOid: original, newOid: next });
  }, 15_000);
});

describe("bounded file content", () => {
  it("recognizes raster image headers even for short samples without a NUL byte", async () => {
    for (const [extension, signature, mimeType] of [
      ["jpg", "\xff\xd8\xff", "image/jpeg"],
      ["jpeg", "\xff\xd8\xff", "image/jpeg"],
      ["gif", "GIF89a", "image/gif"],
      ["webp", "RIFFsizeWEBP", "image/webp"],
      ["ico", "\x00\x00\x01\x00", "image/x-icon"],
      ["bmp", "BM", "image/bmp"],
      ["avif", "sizeftypavif", "image/avif"],
    ]) {
      const bytes = Buffer.from(signature, "latin1");
      const path = "asset." + extension;
      write(path, bytes);
      expect(await diff(unstaged, path)).toMatchObject({
        contentKind: "image",
        newImage: { mimeType, base64: bytes.toString("base64") },
      });
    }
  });

  it("shows added, modified and deleted images and caps each side independently", async () => {
    const path = "picture.PNG";
    const image = { mimeType: "image/png", byteLength: png.length, base64: png.toString("base64") };
    const file = write(path, png);
    const added = await diff(unstaged, path);
    expect(added).toMatchObject({ contentKind: "image", newImage: image });
    expect(added).not.toHaveProperty("oldImage", expect.anything());
    git("add", "--", path);
    expect(await diff(staged, path)).toMatchObject({ contentKind: "image", newImage: image });
    const first = commit("picture");
    expect((await getCommitFiles(repo, first)).files).toMatchObject([{ path, binary: true }]);
    expect(await diff(at(first), path)).toMatchObject({ newImage: image });
    const changed = Buffer.concat([png, Buffer.from([42])]);
    write(path, changed);
    expect((await getStatus(repo, { includeStats: true })).unstaged).toMatchObject([
      { path, binary: true },
    ]);
    expect(await diff(unstaged, path)).toMatchObject({
      contentKind: "image",
      oldImage: image,
      newImage: { base64: changed.toString("base64") },
    });
    const large = Buffer.alloc(SOURCE_CONTROL_MAX_IMAGE_SIDE_BYTES + 1);
    png.copy(large);
    write(path, large);
    const oversized = { mimeType: "image/png", byteLength: large.length, oversized: true };
    const largeDiff = await diff(unstaged, path);
    expect(largeDiff).toMatchObject({ oldImage: image, newImage: oversized });
    expect(largeDiff).not.toHaveProperty("newImage.base64");
    const second = commit("oversized");
    expect(await diff(at(second), path)).toMatchObject({ oldImage: image, newImage: oversized });
    write(path, large.subarray(0, SOURCE_CONTROL_MAX_IMAGE_SIDE_BYTES));
    const limit = await diff(unstaged, path);
    expect(limit).toMatchObject({ oldImage: oversized, newImage: { base64: expect.any(String) } });
    unlinkSync(file);
    expect(await diff(unstaged, path)).toMatchObject({ contentKind: "image", oldImage: oversized });
    const deletion = commit("deleted");
    const deleted = await diff(at(deletion), path);
    expect(deleted).toMatchObject({ contentKind: "image", oldImage: oversized });
    expect(deleted).not.toHaveProperty("newImage", expect.anything());
  });

  it("requires a matching image signature on each present side, even for -diff paths", async () => {
    write("broken.png", Buffer.from([0, 1, 2]));
    write("text.png", "plain text");
    write("valid.png", png);
    write("forced.png", "before");
    expect(await diff(unstaged, "broken.png")).toMatchObject({
      contentKind: "binary",
      newBytes: 3,
    });
    commit("mixed images");
    write("text.png", Buffer.from([0, 1, 2]));
    expect(await diff(unstaged, "text.png")).toMatchObject({
      contentKind: "binary",
      oldBytes: 10,
      newBytes: 3,
    });
    write("text.png", png);
    write("valid.png", Buffer.from([0xff, 0xfe]));
    write(".gitattributes", "*.png -diff\n");
    write("forced.png", "after");
    for (const path of ["text.png", "valid.png", "forced.png"]) {
      const result = await getDiff(repo, { target: unstaged, path });
      expect(result.contentKind).toBe("binary");
      expect(result).not.toHaveProperty("oldImage");
      expect(result).not.toHaveProperty("newImage");
    }
  });

  it("keeps SVG and malformed text images as text, and binary bytes out of JSON", async () => {
    const svg = "<svg><title>图</title></svg>";
    write("icon.svg", svg);
    write("fake.jpg", "not an image");
    write("raw", Buffer.from([1, 0, 2]));
    write("bad-utf8", Buffer.from([0xff, 0xfe]));
    write(".gitattributes", "*.forced -diff\n");
    write("marked.forced", "not for display\n");
    expect(await diff(unstaged, "icon.svg")).toMatchObject({ contentKind: "text", newText: svg });
    expect(await diff(unstaged, "fake.jpg")).toMatchObject({
      contentKind: "text",
      newText: "not an image",
    });
    expect(await diff(unstaged, "raw")).toMatchObject({ contentKind: "binary", newBytes: 3 });
    expect(await diff(unstaged, "bad-utf8")).toMatchObject({ contentKind: "binary", newBytes: 2 });
    const first = commit("assets");
    expect(await diff(at(first), "marked.forced")).toMatchObject({
      contentKind: "binary",
      newBytes: 16,
    });
    write("raw", Buffer.from([0, 1, 2, 3]));
    expect(await diff(unstaged, "raw")).toMatchObject({
      contentKind: "binary",
      oldBytes: 3,
      newBytes: 4,
    });
  });

  it("keeps both full texts together only for complete, affordable UTF-8 diffs", async () => {
    const content = "🦉".repeat(SOURCE_CONTROL_MAX_FULL_TEXT_BYTES / 4);
    write("exact", content);
    write("too-large", content + "🦉\n" + "same\n".repeat(10) + "old\n");
    write("escaped", "\u0001".repeat(200_000) + "\n" + "same\n".repeat(10) + "old\n");
    expect(await diff(unstaged, "exact")).toMatchObject({ newText: content });
    commit("large");
    for (const path of ["too-large", "escaped"]) {
      const old = readFileSync(join(repo, path), "utf8");
      write(path, old.replace("old\n", "new\n"));
      const smallPatch = await diff(unstaged, path);
      expect(smallPatch).toMatchObject({
        contentKind: "text",
        additions: 1,
        deletions: 1,
        truncated: false,
      });
      expect(smallPatch).not.toHaveProperty("oldText");
      expect(smallPatch).not.toHaveProperty("newText");
      expect(JSON.stringify(smallPatch)).not.toContain("\uFFFD");
    }
    const lines = "多字节\n".repeat(SOURCE_CONTROL_MAX_DIFF_LINES + 1);
    write("many", lines);
    write("huge", "a".repeat(4 * SOURCE_CONTROL_MAX_PATCH_BYTES));
    for (const path of ["many", "huge"]) {
      const added = await diff(unstaged, path);
      expect(added).toMatchObject({ contentKind: "text", truncated: true });
      expect(added).not.toHaveProperty("newText");
      git("add", "--", path);
      const indexed = await diff(staged, path);
      expect(indexed).toMatchObject({ contentKind: "text", truncated: true });
      expect(indexed).not.toHaveProperty("newText");
    }
  });
});

describe("read-only boundaries", () => {
  it.skipIf(process.platform === "win32")(
    "terminates a stalled Git and fixes the read-only environment",
    async () => {
      const started = join(root, "started");
      const shim = join(root, "git");
      writeFileSync(
        shim,
        [
          "#!/usr/bin/env node",
          'const fs = require("node:fs");',
          "const { GIT_OPTIONAL_LOCKS, GIT_TERMINAL_PROMPT, LC_ALL } = process.env;",
          'fs.writeFileSync("../started", JSON.stringify({ GIT_OPTIONAL_LOCKS, GIT_TERMINAL_PROMPT, LC_ALL }));',
          "setTimeout(() => process.exit(1), 5000);",
        ].join("\n"),
        { mode: 0o755 },
      );
      vi.stubEnv("PATH", root + delimiter + process.env.PATH);
      vi.stubEnv("GIT_OPTIONAL_LOCKS", "1");
      vi.stubEnv("GIT_TERMINAL_PROMPT", "1");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const pending = getStatus(repo);
        await vi.waitFor(() => expect(existsSync(started)).toBe(true), { timeout: 2000 });
        expect(JSON.parse(readFileSync(started, "utf8"))).toEqual({
          GIT_OPTIONAL_LOCKS: "0",
          GIT_TERMINAL_PROMPT: "0",
          LC_ALL: "C",
        });
        await vi.advanceTimersByTimeAsync(10_000);
        expect((await pending).available).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("rejects invalid targets, revisions, traversal and forged untracked paths", async () => {
    write(".gitignore", "private\n");
    write("private", "must not be returned");
    write("nested/child", "ok");
    for (const path of [
      "../outside",
      "/outside",
      "C:file",
      "nested\\file",
      ".git/config",
      "private",
      "nested",
    ]) {
      await expect(
        getDiff(repo, { target: unstaged, path, status: "untracked" }),
      ).rejects.toThrow();
    }
    await expect(
      getDiff(repo, { target: staged, path: "ok", oldPath: "../bad" }),
    ).rejects.toThrow();
    await expect(
      getDiff(repo, { target: { kind: "other" } as never, path: "ok" }),
    ).rejects.toThrow();
    await expect(getDiff(repo, { target: at("--output=bad"), path: "ok" })).rejects.toThrow();
    await expect(getCommitFiles(repo, "--output=bad")).rejects.toThrow();
    await expect(getCommitFiles(repo, "deadbeef")).rejects.toThrow();
    expect(existsSync(join(repo, "bad"))).toBe(false);
  });

  it.skipIf(process.platform === "win32")(
    "reads only symlink targets, never the contents of outside files or directories",
    async () => {
      const secret = "DO-NOT-READ-SECRET";
      const outside = join(root, "outside");
      mkdirSync(outside);
      const target = join(outside, "secret");
      writeFileSync(target, secret);
      const tracked = write("tracked", "original");
      commit("root");
      unlinkSync(tracked);
      symlinkSync(target, tracked);
      symlinkSync(target, join(repo, "untracked.png"));
      symlinkSync(outside, join(repo, "linked-directory"), "dir");
      write(".git/secret", secret);
      symlinkSync(join(repo, ".git"), join(repo, "linked-git"), "dir");
      symlinkSync("../missing", join(repo, "broken"));
      const changed = await diff(unstaged, "tracked");
      expect(changed).toMatchObject({
        contentKind: "text",
        oldMode: "100644",
        newMode: "120000",
        oldText: "original",
        newText: target,
      });
      expect(JSON.stringify(changed)).not.toContain(secret);
      expect(await diff(unstaged, "untracked.png")).toMatchObject({
        contentKind: "text",
        newMode: "120000",
        newText: target,
      });
      expect(await diff(unstaged, "broken")).toMatchObject({
        contentKind: "text",
        newText: "../missing",
      });
      for (const path of ["linked-directory/secret", "linked-git/secret"]) {
        await expect(
          getDiff(repo, { target: unstaged, status: "untracked", path }),
        ).rejects.toThrow();
        // Exercise the reader even when Git itself rejects the pathspec.
        await expect(
          withRepository(repo, (found) => readWorktreeFile(found!, path, 1024)),
        ).rejects.toMatchObject({ code: ControlErrorCode.INVALID_PATH });
      }
    },
  );

  it("suppresses external diff, textconv, fsmonitor and content filters for all three queries", async () => {
    write("safe", "base\n");
    write(".gitattributes", "safe diff=custom filter=custom\n");
    const head = commit("root");
    write("safe", "index\n");
    git("add", "--", "safe");
    write("safe", "worktree\n");
    const marker = join(repo, "external-tool-ran");
    const command = "echo external-tool > external-tool-ran";
    for (const key of [
      "diff.external",
      "diff.custom.command",
      "diff.custom.textconv",
      "filter.custom.clean",
      "core.fsmonitor",
    ]) {
      git("config", key, command);
    }
    git("config", "filter.custom.required", "true");
    vi.stubEnv("GIT_EXTERNAL_DIFF", command);
    expect(await getStatus(repo, { includeStats: true })).toMatchObject({
      staged: [{ path: "safe", additions: 1 }],
      unstaged: [{ path: "safe", additions: 1 }],
    });
    expect((await getCommitFiles(repo, head)).files).toContainEqual(
      expect.objectContaining({ path: "safe", additions: 1 }),
    );
    expect(await diff(at(head), "safe")).toMatchObject({ newText: "base\n", additions: 1 });
    expect(await diff(staged, "safe")).toMatchObject({ newText: "index\n", additions: 1 });
    expect(await diff(unstaged, "safe")).toMatchObject({ newText: "worktree\n", additions: 1 });
    expect(existsSync(marker)).toBe(false);
  });

  it("counts all changes after the file cap, and bounds history and concurrent queries", async () => {
    const count = SOURCE_CONTROL_MAX_FILES + 5;
    for (let i = 0; i < count; i++) write("file-" + i, "item-" + i);
    const status = await getStatus(repo);
    expect(status).toMatchObject({ totalChangedCount: count, truncatedFiles: true });
    expect(status.unstaged).toHaveLength(SOURCE_CONTROL_MAX_FILES);
    const first = commit("root");
    const initial = await getCommitFiles(repo, first);
    expect(initial.truncatedFiles).toBe(true);
    expect(initial.files).toHaveLength(SOURCE_CONTROL_MAX_FILES);
    expect(initial.files.every((entry) => entry.additions === 1)).toBe(true);
    for (let i = 0; i < SOURCE_CONTROL_MAX_COMMITS; i++)
      git("commit", "--allow-empty", "-qm", "commit-" + i);
    expect((await getStatus(repo)).commits).toHaveLength(30);
    expect((await getStatus(repo, { commitLimit: 100 })).commits).toHaveLength(
      SOURCE_CONTROL_MAX_COMMITS,
    );
    const results = await Promise.allSettled(
      Array.from({ length: 16 }, () => getStatus(repo, { commitLimit: 0 })),
    );
    expect(results.some((r) => r.status === "fulfilled" && r.value.available)).toBe(true);
    const limited = results.filter((r) => r.status === "rejected");
    expect(limited.length).toBeGreaterThan(0);
    for (const r of limited)
      expect(r.reason).toMatchObject({ code: ControlErrorCode.RATE_LIMITED });
    expect((await getStatus(repo)).available).toBe(true);
  }, 20_000);

  it("lists linked worktrees, serves queries inside them, and blocks unrelated paths", async () => {
    write("app.txt", "main-base\n");
    const mainHead = commit("main base");
    expect((await getStatus(repo, { includeStats: true })).worktrees).toBeUndefined();

    const linked = join(root, "wt-feature");
    const detached = join(root, "wt-detached");
    const unrelated = join(root, "unrelated-repo");
    git("worktree", "add", "-q", "-b", "feat/wt", linked, mainHead);
    git("worktree", "add", "-q", "--detach", detached, mainHead);
    gitIn(root, "init", "-q", "-b", "main", unrelated);

    writeFileSync(join(linked, "app.txt"), "main-base\nlinked-edit\n");
    writeFileSync(join(linked, "wt-only.txt"), "feature file\n");
    gitIn(linked, "add", "wt-only.txt");
    gitIn(linked, "commit", "-qm", "wt commit");
    const wtHead = gitIn(linked, "rev-parse", "HEAD");

    const closed = await getStatus(repo, { includeStats: false, commitLimit: 0 });
    expect(closed.worktrees).toBeUndefined();

    const full = await getStatus(repo, { includeStats: true });
    expect(full.worktrees).toHaveLength(3);
    const linkedPosix = linked.split(sep).join("/");
    const repoPosix = repo.split(sep).join("/");
    expect(full.worktrees).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: repoPosix, branch: "main", current: true }),
        expect.objectContaining({ path: linkedPosix, name: "wt-feature", branch: "feat/wt" }),
        expect.objectContaining({
          path: detached.split(sep).join("/"),
          detached: true,
          oid: mainHead,
        }),
      ]),
    );
    expect(full.worktrees?.find((w) => w.path === linkedPosix)?.current).toBeUndefined();

    const wtStatus = await getStatus(repo, { includeStats: true, worktreePath: linkedPosix });
    expect(wtStatus).toMatchObject({
      available: true,
      repoRoot: linkedPosix,
      branch: { head: "feat/wt", detached: false },
      unstaged: [{ path: "app.txt", status: "modified", additions: 1, deletions: 0 }],
    });
    expect(wtStatus.worktrees?.find((w) => w.path === repoPosix)?.current).toBe(true);
    expect(wtStatus.worktrees?.find((w) => w.path === linkedPosix)?.current).toBeUndefined();

    const wtCommit = await getCommitFiles(repo, wtHead, linkedPosix);
    expect(wtCommit.files).toContainEqual(expect.objectContaining({ path: "wt-only.txt" }));

    const wtDiff = await getDiff(repo, {
      target: unstaged,
      path: "app.txt",
      worktreePath: linkedPosix,
    });
    expect(wtDiff).toMatchObject({
      contentKind: "text",
      additions: 1,
      newText: "main-base\nlinked-edit\n",
    });

    await expect(
      getStatus(repo, { worktreePath: unrelated.split(sep).join("/") }),
    ).rejects.toMatchObject({
      code: ControlErrorCode.PATH_NOT_FOUND,
    });
    await expect(getStatus(repo, { worktreePath: "relative/wt" })).rejects.toMatchObject({
      code: ControlErrorCode.INVALID_PATH,
    });

    rmSync(detached, { recursive: true, force: true });
    await expect(
      getStatus(repo, { worktreePath: detached.split(sep).join("/") }),
    ).rejects.toMatchObject({
      code: ControlErrorCode.PATH_NOT_FOUND,
    });
  });
});
