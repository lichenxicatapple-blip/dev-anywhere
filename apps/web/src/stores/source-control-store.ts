import type {
  PreviewScope,
  SourceControlFileDiff,
  SourceControlFileEntry,
  SourceControlDiffTarget,
  SourceControlWorktree,
} from "@dev-anywhere/shared";
import type { RelayClient } from "@/services/relay-client";
import { samePreviewScope } from "@/services/preview-scope";
import type { DiffSide, ExpandedGaps, LineRange } from "@/lib/source-control-diff";
import { createProxyStore } from "./proxy-store";

type Client = Pick<
  RelayClient,
  | "getPreviewScope"
  | "requestSourceControlStatus"
  | "requestSourceControlCommitFiles"
  | "requestSourceControlDiff"
>;
type Status = Awaited<ReturnType<Client["requestSourceControlStatus"]>>;
type CommitFiles = Awaited<ReturnType<Client["requestSourceControlCommitFiles"]>>;
type RequestKind = "status" | "commit" | "diff";
interface Binding {
  relay: Client;
  scope: PreviewScope;
  current: () => boolean;
}
export interface SelectedFile {
  target: SourceControlDiffTarget;
  file: SourceControlFileEntry;
}
export function fileKey({ target, file }: SelectedFile) {
  return JSON.stringify([
    target.kind,
    target.kind === "commit" && target.oid,
    file.path,
    file.oldPath,
    file.status,
  ]);
}

export interface SourceControlSession {
  open: boolean;
  section: "changes" | "commits";
  status?: Status;
  worktrees?: SourceControlWorktree[];
  selectedWorktreePath?: string;
  defaultAvailable?: boolean;
  defaultChangedCount?: number;
  commitFilesByOid: Record<string, CommitFiles>;
  diffsByKey: Record<string, SourceControlFileDiff>;
  selectedFile?: SelectedFile;
  selectedCommitOid?: string;
  missing?: boolean;
  selection?: LineRange;
  expandedHunkGaps: ExpandedGaps;
  pending: Partial<Record<RequestKind, symbol>>;
  errors: Partial<Record<RequestKind, string>>;
}
interface Layout {
  width?: number;
  treeWidth: number;
  maximized: boolean;
  view: "tree" | "list";
  layout: "auto" | "split" | "unified";
  wrap: boolean;
}
interface SourceControlState {
  bySessionId: Record<string, SourceControlSession>;
  binding?: Binding;
  preferences: Layout;
  bind: (binding: Binding) => void;
  cancel: (id: string) => void;
  retainSessions: (activeIds: Set<string>) => void;
  configure: (options: Partial<Layout>) => void;
  setOpen: (id: string, open: boolean) => void;
  refresh: (id: string) => Promise<void>;
  selectWorktree: (id: string, worktreePath?: string) => Promise<void>;
  setSection: (id: string, section: SourceControlSession["section"]) => void;
  selectCommit: (id: string, oid?: string) => Promise<void>;
  selectFile: (id: string, item?: SelectedFile) => Promise<void>;
  selectLine: (id: string, side: DiffSide, line: number, extend: boolean) => void;
  setExpandedGaps: (id: string, gaps: ExpandedGaps) => void;
}

const noFile = {
  selectedFile: undefined,
  missing: false,
  selection: undefined,
  expandedHunkGaps: {},
};
export const EMPTY_SOURCE_CONTROL: SourceControlSession = {
  open: false,
  section: "changes",
  commitFilesByOid: {},
  diffsByKey: {},
  ...noFile,
  pending: {},
  errors: {},
};

// Full-text and image sides can be large. Only retain a few recently read
// files per open session, and drop them as soon as the panel closes.
function remember<T>(cache: Record<string, T>, key: string, value: T, limit: number) {
  return Object.fromEntries([
    ...Object.entries(cache)
      .filter(([id]) => id !== key)
      .slice(1 - limit),
    [key, value],
  ]);
}

function active(binding?: Binding): binding is Binding {
  const scope = binding?.relay.getPreviewScope();
  return !!binding && !!scope && samePreviewScope(scope, binding.scope) && binding.current();
}

export const useSourceControlStore = createProxyStore<SourceControlState>()((set, get) => {
  function read(id: string) {
    return get().bySessionId[id] ?? EMPTY_SOURCE_CONTROL;
  }
  function patch(id: string, change: Partial<SourceControlSession>) {
    set({ bySessionId: { ...get().bySessionId, [id]: { ...read(id), ...change } } });
  }

  // Each lane has its own identity, including repeated reads of the same path.
  // The token lives in the owning vanilla store, so disposal and session removal
  // also invalidate outstanding work, even if the same ID is opened again.
  async function request<T>(
    id: string,
    kind: RequestKind,
    send: (relay: Client) => Promise<T>,
    apply: (result: T, session: SourceControlSession) => void,
  ) {
    const { binding } = get();
    if (!active(binding)) {
      if (read(id).open) patch(id, { errors: { ...read(id).errors, [kind]: "开发机未连接" } });
      return;
    }
    const token = Symbol(kind);
    const current = () =>
      get().binding === binding && active(binding) && read(id).pending[kind] === token;
    const update = (pending?: symbol, error?: string) =>
      patch(id, {
        pending: { ...read(id).pending, [kind]: pending },
        errors: { ...read(id).errors, [kind]: error },
      });
    update(token);
    try {
      const result = await send(binding.relay);
      if (!current()) return;
      update();
      apply(result, read(id));
    } catch (error) {
      if (current()) update(undefined, error instanceof Error ? error.message : "读取失败");
    }
  }

  function loadDiff(id: string, item: SelectedFile) {
    const {
      target,
      file: { path, oldPath, status },
    } = item;
    const key = fileKey(item);
    const worktreePath = read(id).selectedWorktreePath;
    return request(
      id,
      "diff",
      (relay) =>
        relay.requestSourceControlDiff(id, {
          target,
          path,
          oldPath,
          status,
          ...(worktreePath ? { worktreePath } : {}),
        }),
      (diff, s) => patch(id, { diffsByKey: remember(s.diffsByKey, key, diff, 6) }),
    );
  }

  return {
    bySessionId: {},
    preferences: { treeWidth: 256, maximized: false, view: "tree", layout: "auto", wrap: false },
    configure: (options) => set({ preferences: { ...get().preferences, ...options } }),
    bind(binding) {
      const previous = get().binding;
      const same =
        previous &&
        previous.relay === binding.relay &&
        samePreviewScope(previous.scope, binding.scope);
      set({ binding, bySessionId: same ? get().bySessionId : {} });
    },
    cancel(id) {
      if (get().bySessionId[id]) patch(id, { pending: {} });
    },
    retainSessions(activeIds) {
      const entries = Object.entries(get().bySessionId);
      if (entries.some(([id]) => !activeIds.has(id))) {
        set({ bySessionId: Object.fromEntries(entries.filter(([id]) => activeIds.has(id))) });
      }
    },
    setOpen(id, open) {
      if (open) {
        patch(id, { open: true });
        void get().refresh(id);
      } else {
        const previous = read(id);
        patch(id, {
          ...EMPTY_SOURCE_CONTROL,
          status: previous.status,
          worktrees: previous.worktrees,
          selectedWorktreePath: previous.selectedWorktreePath,
          defaultAvailable: previous.defaultAvailable,
          defaultChangedCount: previous.defaultChangedCount,
          selectedCommitOid: undefined,
        });
      }
    },
    refresh(id) {
      const current = read(id);
      const full = current.open;
      const worktreePath = full ? current.selectedWorktreePath : undefined;
      return request(
        id,
        "status",
        (relay) =>
          relay.requestSourceControlStatus(
            id,
            full
              ? {
                  includeStats: true,
                  commitLimit: 30,
                  ...(worktreePath ? { worktreePath } : {}),
                }
              : { includeStats: false, commitLimit: 0 },
          ),
        (status, s) => {
          const defaultPatch = !worktreePath
            ? {
                defaultAvailable: status.available,
                defaultChangedCount: status.available ? status.totalChangedCount : 0,
              }
            : {};
          // Background closed probes always target the session cwd so the header
          // badge stays anchored there without overwriting a selected worktree view.
          if (!full && s.selectedWorktreePath && status.available) {
            patch(id, defaultPatch);
            return;
          }
          if (!status.available || (s.status?.repoRoot && status.repoRoot !== s.status.repoRoot)) {
            patch(id, {
              ...EMPTY_SOURCE_CONTROL,
              ...defaultPatch,
              open: s.open,
              status,
              worktrees: status.available ? status.worktrees : undefined,
              selectedWorktreePath: status.available ? worktreePath : undefined,
              selectedCommitOid: undefined,
            });
            return;
          }
          patch(id, {
            ...defaultPatch,
            status,
            ...(full ? { worktrees: status.worktrees } : {}),
          });
          if (!s.open) return;
          const item = s.selectedFile;
          if (s.selectedCommitOid) {
            if (!s.commitFilesByOid[s.selectedCommitOid] && !s.pending.commit) {
              void get().selectCommit(id, s.selectedCommitOid);
            } else if (item && !s.diffsByKey[fileKey(item)] && !s.pending.diff) {
              void loadDiff(id, item);
            }
          } else if (item && item.target.kind !== "commit") {
            const file = status[item.target.kind].find((entry) => entry.path === item.file.path);
            if (!file) {
              patch(id, {
                missing: true,
                pending: { ...s.pending, diff: undefined },
                errors: { ...s.errors, diff: undefined },
              });
              return;
            }
            const next = { target: item.target, file };
            if (fileKey(next) !== fileKey(item)) void get().selectFile(id, next);
            else {
              patch(id, { selectedFile: next, missing: false });
              void loadDiff(id, next);
            }
          }
        },
      );
    },
    async selectWorktree(id, worktreePath) {
      const current = read(id);
      const matched = worktreePath
        ? current.worktrees?.find((entry) => entry.path === worktreePath)
        : undefined;
      const next = matched?.current ? undefined : worktreePath;
      if (current.selectedWorktreePath === next && !current.errors.status) return;
      patch(id, {
        ...EMPTY_SOURCE_CONTROL,
        open: current.open,
        worktrees: current.worktrees,
        selectedWorktreePath: next,
        defaultAvailable: current.defaultAvailable,
        defaultChangedCount: current.defaultChangedCount,
      });
      await get().refresh(id);
    },
    setSection(id, section) {
      const { pending, errors } = read(id);
      patch(id, {
        ...noFile,
        section,
        selectedCommitOid: undefined,
        pending: { status: pending.status },
        errors: { status: errors.status },
      });
    },
    async selectCommit(id, oid) {
      get().setSection(id, "commits");
      if (!oid) return;
      patch(id, { selectedCommitOid: oid });
      const worktreePath = read(id).selectedWorktreePath;
      await request(
        id,
        "commit",
        (relay) =>
          worktreePath
            ? relay.requestSourceControlCommitFiles(id, oid, worktreePath)
            : relay.requestSourceControlCommitFiles(id, oid),
        (files, s) => patch(id, { commitFilesByOid: remember(s.commitFilesByOid, oid, files, 12) }),
      );
    },
    async selectFile(id, item) {
      const { pending, errors } = read(id);
      const worktree = item && item.target.kind !== "commit";
      patch(id, {
        ...noFile,
        selectedFile: item,
        ...(worktree ? { section: "changes", selectedCommitOid: undefined } : {}),
        pending: { status: pending.status, commit: worktree ? undefined : pending.commit },
        errors: { status: errors.status, commit: worktree ? undefined : errors.commit },
      });
      if (item) await loadDiff(id, item);
    },
    selectLine(id, side, line, extend) {
      const { selection } = read(id);
      const anchor = extend && selection?.side === side ? selection.anchor : line;
      const clear = selection?.side === side && selection.anchor === line && selection.end === line;
      patch(id, { selection: clear ? undefined : { side, anchor, end: line } });
    },
    setExpandedGaps: (id, expandedHunkGaps) => patch(id, { expandedHunkGaps }),
  };
});
