import { lstat, mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { trashSessionHistory } from "#src/serve/history/trash.js";

const { homes, moveToTrash } = vi.hoisted(() => ({
  homes: { codex: "" },
  moveToTrash: vi.fn(),
}));

vi.mock("#src/serve/history/paths.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#src/serve/history/paths.js")>()),
  codexSessionsDir: () => homes.codex,
}));
vi.mock("trash", () => ({ default: moveToTrash }));

const fixtures: string[] = [];
afterEach(async () => {
  await Promise.all(fixtures.splice(0).map((path) => rm(path, { recursive: true, force: true })));
  moveToTrash.mockReset();
});

async function codexTranscript(path: string, id: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify({ type: "session_meta", payload: { id } }) + "\n");
}

describe("trashSessionHistory", () => {
  it("moves the matching transcript and leaves active sessions and redirected paths in place", async () => {
    const root = await mkdtemp(join(tmpdir(), "history-trash-test-"));
    fixtures.push(root);
    const codex = join(root, "codex");
    homes.codex = join(codex, "sessions");
    const ordinary = join(homes.codex, "ordinary.jsonl");
    const active = join(homes.codex, "active.jsonl");
    const redirectedDir = join(root, "other-store");
    const redirected = join(redirectedDir, "protected.jsonl");
    await codexTranscript(ordinary, "ordinary");
    await codexTranscript(active, "active");
    await codexTranscript(redirected, "redirected");
    await symlink(redirectedDir, join(codex, "archived_sessions"), "junction");
    const recovered = join(root, "recovered.jsonl");
    moveToTrash.mockImplementation(async (paths: string[]) => {
      for (const path of paths) await rename(path, recovered);
    });

    const results = await trashSessionHistory(
      ["ordinary", "active", "redirected"].map((id) => ({ provider: "codex", id })),
      { CODEX_HOME: codex },
      (session) => session.id === "active",
    );
    expect(results).toEqual([
      { provider: "codex", id: "ordinary" },
      { provider: "codex", id: "active", error: "会话正在使用，请关闭后重试" },
      { provider: "codex", id: "redirected", error: expect.stringContaining("链接") },
    ]);
    expect(moveToTrash).toHaveBeenCalledExactlyOnceWith([ordinary], { glob: false });
    await expect(lstat(ordinary)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(recovered)).resolves.toBeDefined();
    await expect(lstat(active)).resolves.toBeDefined();
    await expect(lstat(redirected)).resolves.toBeDefined();
  });
});
