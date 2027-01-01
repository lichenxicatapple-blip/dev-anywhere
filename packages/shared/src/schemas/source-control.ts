import { z } from "zod";

export const SOURCE_CONTROL_MAX_FILES = 500;
export const SOURCE_CONTROL_MAX_COMMITS = 50;
export const SOURCE_CONTROL_MAX_WORKTREES = 50;
export const SOURCE_CONTROL_MAX_FULL_TEXT_BYTES = 384 * 1024;
export const SOURCE_CONTROL_MAX_FULL_TEXT_CHARS = 384 * 1024;
export const SOURCE_CONTROL_MAX_PATCH_BYTES = 512 * 1024;
export const SOURCE_CONTROL_MAX_DIFF_LINES = 3_000;
export const SOURCE_CONTROL_MAX_IMAGE_SIDE_BYTES = 1_536 * 1024;

export const GitCommitOidSchema = z.string().regex(/^[0-9a-f]{7,64}$/iu);
export type GitCommitOid = z.infer<typeof GitCommitOidSchema>;

export function isValidSourceControlRepoPath(value: string): boolean {
  if (!value || value.length > 4096) return false;
  if (value.includes("\0") || value.includes("\\")) return false;
  if (value.startsWith("/") || value.endsWith("/")) return false;
  if (/^[A-Za-z]:/u.test(value)) return false;
  const segments = value.split("/");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === "..") return false;
  }
  return true;
}

export const SourceControlRepoPathSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine(isValidSourceControlRepoPath, {
    message: "Invalid repository-relative POSIX path",
  });
export type SourceControlRepoPath = z.infer<typeof SourceControlRepoPathSchema>;

export const sourceControlFileStatusValues = [
  "modified",
  "added",
  "deleted",
  "renamed",
  "copied",
  "untracked",
  "conflicted",
  "typechange",
] as const;

export const SourceControlFileStatusSchema = z.enum(sourceControlFileStatusValues);
export type SourceControlFileStatus = z.infer<typeof SourceControlFileStatusSchema>;

export const SourceControlFileEntrySchema = z.object({
  path: SourceControlRepoPathSchema,
  oldPath: SourceControlRepoPathSchema.optional(),
  status: SourceControlFileStatusSchema,
  additions: z.number().int().nonnegative().optional(),
  deletions: z.number().int().nonnegative().optional(),
  binary: z.boolean().optional(),
  submodule: z.boolean().optional(),
});
export type SourceControlFileEntry = z.infer<typeof SourceControlFileEntrySchema>;

export const SourceControlWorktreePathSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine(
    (value) => !value.includes("\0") && (value.startsWith("/") || /^[A-Za-z]:\//u.test(value)),
    { message: "Invalid absolute POSIX worktree path" },
  );

export const SourceControlWorktreeSchema = z.object({
  path: SourceControlWorktreePathSchema,
  name: z.string().min(1).max(256),
  branch: z.string().min(1).max(256).optional(),
  detached: z.boolean().optional(),
  oid: GitCommitOidSchema.optional(),
  current: z.boolean().optional(),
});
export type SourceControlWorktree = z.infer<typeof SourceControlWorktreeSchema>;

export const SourceControlBranchInfoSchema = z.object({
  head: z.string().min(1).max(256),
  detached: z.boolean(),
  oid: GitCommitOidSchema.optional(),
  upstream: z.string().min(1).max(256).optional(),
  ahead: z.number().int().nonnegative(),
  behind: z.number().int().nonnegative(),
});
export type SourceControlBranchInfo = z.infer<typeof SourceControlBranchInfoSchema>;

export const SourceControlCommitSummarySchema = z.object({
  oid: GitCommitOidSchema,
  shortOid: z.string().min(4).max(16),
  subject: z.string().max(1024),
  authorName: z.string().max(256),
  authoredAt: z.number().int().nonnegative(),
});
export type SourceControlCommitSummary = z.infer<typeof SourceControlCommitSummarySchema>;

export const SourceControlCommitDetailSchema = SourceControlCommitSummarySchema.extend({
  body: z.string().max(16_384).optional(),
  parentOids: z.array(GitCommitOidSchema).max(16),
});
export type SourceControlCommitDetail = z.infer<typeof SourceControlCommitDetailSchema>;

export const SourceControlDiffTargetSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("staged") }),
  z.strictObject({ kind: z.literal("unstaged") }),
  z.strictObject({ kind: z.literal("commit"), oid: GitCommitOidSchema }),
]);
export type SourceControlDiffTarget = z.infer<typeof SourceControlDiffTargetSchema>;

export const SourceControlDiffLineSchema = z.object({
  type: z.enum(["context", "add", "delete"]),
  text: z.string(),
  oldLine: z.number().int().positive().optional(),
  newLine: z.number().int().positive().optional(),
  noNewlineAtEof: z.boolean().optional(),
});
export type SourceControlDiffLine = z.infer<typeof SourceControlDiffLineSchema>;

export const SourceControlDiffHunkSchema = z.object({
  header: z.string().max(512),
  oldStart: z.number().int().nonnegative(),
  oldLines: z.number().int().nonnegative(),
  newStart: z.number().int().nonnegative(),
  newLines: z.number().int().nonnegative(),
  lines: z.array(SourceControlDiffLineSchema),
});
export type SourceControlDiffHunk = z.infer<typeof SourceControlDiffHunkSchema>;

export const sourceControlImageMimeValues = [
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/svg+xml",
  "image/x-icon",
  "image/bmp",
  "image/avif",
] as const;

export const SourceControlImageMimeSchema = z.enum(sourceControlImageMimeValues);
export type SourceControlImageMime = z.infer<typeof SourceControlImageMimeSchema>;

export const SourceControlImageSideSchema = z.object({
  mimeType: SourceControlImageMimeSchema,
  byteLength: z.number().int().nonnegative(),
  base64: z
    .string()
    .max(Math.ceil((SOURCE_CONTROL_MAX_IMAGE_SIDE_BYTES * 4) / 3) + 16)
    .regex(/^[A-Za-z0-9+/]*={0,2}$/u)
    .optional(),
  oversized: z.boolean().optional(),
});
export type SourceControlImageSide = z.infer<typeof SourceControlImageSideSchema>;

export const SourceControlFileDiffSchema = z.discriminatedUnion("contentKind", [
  z.object({
    contentKind: z.literal("text"),
    hunks: z.array(SourceControlDiffHunkSchema),
    additions: z.number().int().nonnegative(),
    deletions: z.number().int().nonnegative(),
    oldText: z.string().max(SOURCE_CONTROL_MAX_FULL_TEXT_CHARS).optional(),
    newText: z.string().max(SOURCE_CONTROL_MAX_FULL_TEXT_CHARS).optional(),
    truncated: z.boolean().optional(),
    oldMode: z.string().max(16).optional(),
    newMode: z.string().max(16).optional(),
  }),
  z.object({
    contentKind: z.literal("image"),
    oldImage: SourceControlImageSideSchema.optional(),
    newImage: SourceControlImageSideSchema.optional(),
  }),
  z.object({
    contentKind: z.literal("binary"),
    oldBytes: z.number().int().nonnegative().optional(),
    newBytes: z.number().int().nonnegative().optional(),
    oldMode: z.string().max(16).optional(),
    newMode: z.string().max(16).optional(),
  }),
  z.object({
    contentKind: z.literal("submodule"),
    oldOid: GitCommitOidSchema.optional(),
    newOid: GitCommitOidSchema.optional(),
    dirty: z.boolean().optional(),
  }),
]);
export type SourceControlFileDiff = z.infer<typeof SourceControlFileDiffSchema>;
