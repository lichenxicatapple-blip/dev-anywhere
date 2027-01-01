import { describe, expect, it } from "vitest";
import {
  isClientToProxyRelayControlType,
  isProxyToClientRelayControlType,
  isValidSourceControlRepoPath,
  RelayControlSchema,
  relayVisible,
  SourceControlRepoPathSchema,
} from "../../index.js";

describe("Source Control schemas & E2EE privacy invariants", () => {
  const controlTypes = [
    "source_control_status_request",
    "source_control_status_response",
    "source_control_commit_files_request",
    "source_control_commit_files_response",
    "source_control_diff_request",
    "source_control_diff_response",
  ] as const;

  it("keeps all source_control messages private to E2EE (never relayVisible)", () => {
    for (const type of controlTypes) {
      expect(relayVisible(type)).toBe(false);
    }
  });

  it("enforces strict client_to_proxy and proxy_to_client directions", () => {
    expect(isClientToProxyRelayControlType("source_control_status_request")).toBe(true);
    expect(isProxyToClientRelayControlType("source_control_status_request")).toBe(false);
    expect(isProxyToClientRelayControlType("source_control_status_response")).toBe(true);
    expect(isClientToProxyRelayControlType("source_control_status_response")).toBe(false);

    expect(isClientToProxyRelayControlType("source_control_commit_files_request")).toBe(true);
    expect(isProxyToClientRelayControlType("source_control_commit_files_response")).toBe(true);

    expect(isClientToProxyRelayControlType("source_control_diff_request")).toBe(true);
    expect(isProxyToClientRelayControlType("source_control_diff_response")).toBe(true);
  });

  it("validates repository-relative POSIX paths and rejects traversal, backslashes, or drive roots", () => {
    expect(isValidSourceControlRepoPath("apps/web/src/pages/chat.tsx")).toBe(true);
    expect(isValidSourceControlRepoPath("中文目录/带 空格 文件.ts")).toBe(true);
    expect(isValidSourceControlRepoPath(".github/workflows/release.yml")).toBe(true);

    for (const bad of [
      "",
      "/etc/passwd",
      "../secret.txt",
      "apps/../../etc/passwd",
      "apps/./web/index.ts",
      "apps//web/index.ts",
      "apps/web/",
      "apps\\web\\index.ts",
      "C:/Users/cat/file.ts",
      "C:file.ts",
      "file\0name.ts",
    ]) {
      expect(isValidSourceControlRepoPath(bad)).toBe(false);
      expect(SourceControlRepoPathSchema.safeParse(bad).success).toBe(false);
    }
  });

  it("rejects flag injection or invalid OIDs in commit and diff requests", () => {
    expect(
      RelayControlSchema.safeParse({
        type: "source_control_commit_files_request",
        requestId: "req-1",
        sessionId: "sess-1",
        oid: "--output=/tmp/pwn",
      }).success,
    ).toBe(false);

    expect(
      RelayControlSchema.safeParse({
        type: "source_control_commit_files_request",
        requestId: "req-1",
        sessionId: "sess-1",
        oid: "73509ba87d07ca837393adb0c905edb15b1524a4",
      }).success,
    ).toBe(true);

    expect(
      RelayControlSchema.safeParse({
        type: "source_control_diff_request",
        requestId: "req-2",
        sessionId: "sess-1",
        target: { kind: "unstaged" },
        path: "apps/web/src/pages/chat.tsx",
        extraUnknownField: true,
      }).success,
    ).toBe(false);
  });

  it("parses status, commit files, and text/image/binary/submodule diff responses", () => {
    expect(
      RelayControlSchema.safeParse({
        type: "source_control_status_response",
        requestId: "req-1",
        sessionId: "sess-1",
        available: true,
        repoRoot: "/Users/cat/MyWorks/dev-anywhere",
        repoName: "dev-anywhere",
        cwdRelativePath: "",
        branch: {
          head: "feat/source-control",
          detached: false,
          oid: "73509ba8",
          upstream: "origin/main",
          ahead: 1,
          behind: 0,
        },
        staged: [
          { path: "packages/shared/src/index.ts", status: "modified", additions: 5, deletions: 0 },
        ],
        unstaged: [{ path: "apps/web/new.tsx", status: "untracked" }],
        totalChangedCount: 2,
        commits: [
          {
            oid: "73509ba87d07ca837393adb0c905edb15b1524a4",
            shortOid: "73509ba8",
            subject: "release: v0.22.5",
            authorName: "cat",
            authoredAt: 1767225600000,
          },
        ],
      }).success,
    ).toBe(true);

    expect(
      RelayControlSchema.safeParse({
        type: "source_control_diff_response",
        requestId: "req-2",
        sessionId: "sess-1",
        target: { kind: "commit", oid: "73509ba8" },
        path: "logo.png",
        status: "modified",
        diff: {
          contentKind: "image",
          oldImage: { mimeType: "image/png", byteLength: 4, base64: "AQIDBA==" },
          newImage: { mimeType: "image/png", byteLength: 4_000_000, oversized: true },
        },
      }).success,
    ).toBe(true);
  });

  it("accepts absolute worktreePath and worktrees metadata while rejecting relative or NUL paths", () => {
    expect(
      RelayControlSchema.safeParse({
        type: "source_control_status_request",
        requestId: "req-wt",
        sessionId: "sess-1",
        worktreePath: "/repo.wt/feat-a",
      }).success,
    ).toBe(true);
    expect(
      RelayControlSchema.safeParse({
        type: "source_control_diff_request",
        requestId: "req-wt-win",
        sessionId: "sess-1",
        target: { kind: "unstaged" },
        path: "src/a.ts",
        worktreePath: "C:/repo.wt/feat-a",
      }).success,
    ).toBe(true);
    for (const bad of ["relative/path", "../other", "/repo\0bad", "C:\\repo\\a"]) {
      expect(
        RelayControlSchema.safeParse({
          type: "source_control_status_request",
          requestId: "req-bad",
          sessionId: "sess-1",
          worktreePath: bad,
        }).success,
      ).toBe(false);
    }
    expect(
      RelayControlSchema.safeParse({
        type: "source_control_status_response",
        requestId: "req-wt",
        sessionId: "sess-1",
        available: true,
        staged: [],
        unstaged: [],
        totalChangedCount: 0,
        commits: [],
        worktrees: [
          {
            path: "/repo",
            name: "repo",
            branch: "main",
            oid: "73509ba8",
            current: true,
          },
          {
            path: "/repo.wt/feat-a",
            name: "feat-a",
            detached: true,
            oid: "abcdef12",
          },
        ],
      }).success,
    ).toBe(true);
  });
});
