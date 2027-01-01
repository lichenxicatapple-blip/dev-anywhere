import { describe, it, expect, vi } from "vitest";
import type { RelayClient } from "@/services/relay-client";
import { createProxyContext } from "@/services/proxy-context";
import { ProxyStoreScope } from "./proxy-store";
import { fileKey, useSourceControlStore, type SelectedFile } from "./source-control-store";

function deferred<T>() {
  let resolve!: (result: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

type Status = Awaited<ReturnType<RelayClient["requestSourceControlStatus"]>>;
type CommitFiles = Awaited<ReturnType<RelayClient["requestSourceControlCommitFiles"]>>;
type Diff = Awaited<ReturnType<RelayClient["requestSourceControlDiff"]>>;

function status(totalChangedCount = 1): Status {
  return {
    type: "source_control_status_response",
    requestId: "status",
    sessionId: "s",
    available: true,
    totalChangedCount,
    staged: [],
    unstaged: totalChangedCount ? [item.file] : [],
    commits: [],
  };
}
const item: SelectedFile = {
  file: { path: "a.ts", status: "modified" },
  target: { kind: "unstaged" },
};

function setup(proxyId = "one") {
  const owner = new ProxyStoreScope();
  const store = createProxyContext(owner).sourceControl;
  const scope = { proxyId, bindingId: "first" };
  const relay = {
    getPreviewScope: vi.fn(() => scope),
    requestSourceControlStatus: vi
      .fn<RelayClient["requestSourceControlStatus"]>()
      .mockResolvedValue(status()),
    requestSourceControlCommitFiles: vi.fn<RelayClient["requestSourceControlCommitFiles"]>(),
    requestSourceControlDiff: vi
      .fn<RelayClient["requestSourceControlDiff"]>()
      .mockResolvedValue({ contentKind: "binary" }),
  };
  const current = vi.fn(() => true);
  store.getState().bind({ relay, scope, current });
  return {
    owner,
    relay,
    store,
    scope,
    current,
    state: store.getState,
    slice: () => store.getState().bySessionId.s,
  };
}

describe("source control store", () => {
  it("separates warm machines and same-ID sessions without projecting background writes", async () => {
    const a = setup();
    const b = setup("two");
    const c = setup("three");
    const pending = deferred<Status>();
    a.relay.requestSourceControlStatus.mockReturnValueOnce(pending.promise);
    try {
      a.owner.activate();
      const old = useSourceControlStore.getState().refresh("s");
      await a.state().refresh("other");
      b.owner.activate();
      await b.state().refresh("s");
      c.owner.activate();
      const notify = vi.fn();
      const off = useSourceControlStore.subscribe(notify);
      pending.resolve(status(7));
      await old;
      expect(notify).not.toHaveBeenCalled();
      off();
      expect(useSourceControlStore.getState().bySessionId).toEqual({});
      expect(b.slice().status?.totalChangedCount).toBe(1);
      a.owner.activate();
      expect(useSourceControlStore.getState().bySessionId.s.status?.totalChangedCount).toBe(7);
      expect(a.state().bySessionId.other.status?.totalChangedCount).toBe(1);
    } finally {
      new ProxyStoreScope().activate();
      a.owner.dispose();
      b.owner.dispose();
      c.owner.dispose();
    }
  });

  it("discards a replaced binding, an inactive relay, removed sessions and disposed slots", async () => {
    const { relay, state, scope, current, owner, slice } = setup();
    const old = state().refresh("s");
    const replacement = { ...scope, bindingId: "second" };
    relay.getPreviewScope.mockReturnValue(replacement);
    state().bind({ relay, scope: replacement, current });
    await old;
    expect(slice()).toBeUndefined();
    const request = state().refresh("s");
    current.mockReturnValue(false);
    await request;
    expect(slice().status).toBeUndefined();
    current.mockReturnValue(true);
    const removed = state().refresh("s");
    state().retainSessions(new Set(["other"]));
    await removed;
    expect(slice()).toBeUndefined();
    const disposed = state().refresh("s");
    owner.dispose();
    await disposed;
    expect(slice()).toBeUndefined();
  });

  it("ignores late probes, failures and repeated file reads, including after close", async () => {
    const { relay, state, slice } = setup();
    const probe = deferred<Status>();
    relay.requestSourceControlStatus.mockReturnValueOnce(probe.promise);
    const first = state().refresh("s");
    state().setOpen("s", true);
    expect(relay.requestSourceControlStatus.mock.calls).toEqual([
      ["s", { includeStats: false, commitLimit: 0 }],
      ["s", { includeStats: true, commitLimit: 30 }],
    ]);
    probe.resolve(status(10));
    await first;
    expect(slice().status?.totalChangedCount).toBe(1);
    const wait = deferred<Diff>();
    relay.requestSourceControlDiff.mockReturnValueOnce(wait.promise);
    const stale = state().selectFile("s", item);
    await state().selectFile("s", { ...item, target: { kind: "staged" } });
    await state().selectFile("s", item);
    wait.reject(new Error("old"));
    await stale;
    expect(slice().errors.diff).toBeUndefined();
    expect(Object.keys(slice().diffsByKey)).toHaveLength(2);
    expect(slice().diffsByKey[fileKey(item)]).toEqual({ contentKind: "binary" });
    const closed = state().selectFile("s", item);
    state().setOpen("s", false);
    await closed;
    expect(slice()).toMatchObject({ open: false, diffsByKey: {}, pending: {} });
  });

  it("invalidates commit results on selection changes, preserves the last diff after a clean refresh", async () => {
    const { relay, state, slice } = setup();
    state().setOpen("s", true);
    const late = deferred<CommitFiles>();
    const files = {
      type: "source_control_commit_files_response",
      requestId: "r",
      sessionId: "s",
      oid: "11111111",
      files: [],
    } as const;
    relay.requestSourceControlCommitFiles
      .mockReturnValueOnce(late.promise)
      .mockResolvedValueOnce({ ...files, files: [], oid: "22222222" });
    const old = state().selectCommit("s", files.oid);
    await state().selectCommit("s", "22222222");
    late.resolve({ ...files, files: [] });
    await old;
    expect(Object.keys(slice().commitFilesByOid)).toEqual(["22222222"]);
    state().setSection("s", "changes");
    await state().selectFile("s", item);
    relay.requestSourceControlStatus.mockResolvedValueOnce(status(0));
    await state().refresh("s");
    expect(slice().missing).toBe(true);
    expect(slice().diffsByKey[fileKey(item)]).toEqual({ contentKind: "binary" });
  });

  it("extends only on the same side, toggles single lines, and clears selection and gaps on navigation", async () => {
    const { state, slice } = setup();
    await state().selectFile("s", item);
    state().selectLine("s", "new", 8, false);
    state().selectLine("s", "new", 3, true);
    expect(slice().selection).toEqual({ side: "new", anchor: 8, end: 3 });
    state().selectLine("s", "old", 7, true);
    expect(slice().selection).toEqual({ side: "old", anchor: 7, end: 7 });
    state().selectLine("s", "old", 7, false);
    expect(slice().selection).toBeUndefined();
    state().selectLine("s", "old", 7, false);
    state().setExpandedGaps("s", { 1: "all" });
    await state().selectFile("s", { target: { kind: "staged" }, file: item.file });
    expect(slice().selection).toBeUndefined();
    expect(slice().expandedHunkGaps).toEqual({});
  });

  it("switches linked worktrees, keeps closed probes anchored, and preserves worktrees on error", async () => {
    const { relay, state, slice } = setup();
    const worktrees = [
      { path: "/repo", name: "repo", branch: "main", current: true },
      { path: "/repo.wt/feat", name: "feat", branch: "feat/x" },
    ];
    relay.requestSourceControlStatus
      .mockResolvedValueOnce({ ...status(2), repoRoot: "/repo", worktrees })
      .mockResolvedValueOnce({ ...status(5), repoRoot: "/repo.wt/feat", worktrees })
      .mockResolvedValueOnce({ ...status(1), repoRoot: "/repo" })
      .mockRejectedValueOnce(new Error("Worktree unavailable"))
      .mockResolvedValueOnce({ ...status(2), repoRoot: "/repo", worktrees });

    state().setOpen("s", true);
    await vi.waitFor(() => expect(slice().worktrees).toEqual(worktrees));
    await state().selectFile("s", item);
    await state().selectWorktree("s", "/repo.wt/feat");

    expect(relay.requestSourceControlStatus).toHaveBeenNthCalledWith(2, "s", {
      includeStats: true,
      commitLimit: 30,
      worktreePath: "/repo.wt/feat",
    });
    expect(slice()).toMatchObject({
      selectedWorktreePath: "/repo.wt/feat",
      selectedFile: undefined,
      defaultAvailable: true,
      defaultChangedCount: 2,
      status: { repoRoot: "/repo.wt/feat", totalChangedCount: 5 },
    });

    await state().selectCommit("s", "abcdef12");
    expect(relay.requestSourceControlCommitFiles).toHaveBeenCalledWith(
      "s",
      "abcdef12",
      "/repo.wt/feat",
    );
    await state().selectFile("s", item);
    expect(relay.requestSourceControlDiff).toHaveBeenLastCalledWith("s", {
      target: item.target,
      path: item.file.path,
      oldPath: undefined,
      status: item.file.status,
      worktreePath: "/repo.wt/feat",
    });

    // Closing keeps the selected worktree, while background probes only update the badge count.
    state().setOpen("s", false);
    await state().refresh("s");
    expect(relay.requestSourceControlStatus).toHaveBeenNthCalledWith(3, "s", {
      includeStats: false,
      commitLimit: 0,
    });
    expect(slice()).toMatchObject({
      selectedWorktreePath: "/repo.wt/feat",
      defaultChangedCount: 1,
      status: { repoRoot: "/repo.wt/feat", totalChangedCount: 5 },
    });

    state().setOpen("s", true);
    await vi.waitFor(() => expect(slice().errors.status).toBe("Worktree unavailable"));
    expect(slice().worktrees).toEqual(worktrees);

    await state().selectWorktree("s", "/repo");
    expect(relay.requestSourceControlStatus).toHaveBeenNthCalledWith(5, "s", {
      includeStats: true,
      commitLimit: 30,
    });
    expect(slice().selectedWorktreePath).toBeUndefined();
    expect(slice().errors.status).toBeUndefined();
  });
});
