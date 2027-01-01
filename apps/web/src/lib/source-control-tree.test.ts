import { describe, expect, it } from "vitest";
import type { SourceControlFileEntry } from "@dev-anywhere/shared";
import { buildFileRows } from "./source-control-tree";

function file(path: string): SourceControlFileEntry {
  return { path, status: "modified" };
}

describe("source control file rows", () => {
  it("compresses only single-child directories, stopping at files and forks", () => {
    const files = [
      "apps/web/src/pages/a.ts",
      "apps/web/src/pages/x/y/b.ts",
      "apps/web/src/lib/c.ts",
    ].map(file);
    const rows = buildFileRows(files, "tree");
    expect(rows.map((row) => [row.depth, row.name])).toEqual([
      [0, "apps/web/src"],
      [1, "lib"],
      [2, "c.ts"],
      [1, "pages"],
      [2, "x/y"],
      [3, "b.ts"],
      [2, "a.ts"],
    ]);
    expect(rows[4]).toMatchObject({ kind: "folder", path: "apps/web/src/pages/x/y" });
    expect(buildFileRows([files[0]], "tree")[0].name).toBe("apps/web/src/pages");
  });

  it("puts directories first and sorts siblings naturally without mutating the input", () => {
    const paths = ["Z/file10", "A.ts", "b/last", "Z/file2", "Z/file1", "a.ts"];
    const files = paths.map(file);
    expect(buildFileRows(files, "tree").map((row) => row.name)).toEqual([
      "b",
      "last",
      "Z",
      "file1",
      "file2",
      "file10",
      "A.ts",
      "a.ts",
    ]);
    expect(files.map((f) => f.path)).toEqual(paths);
    expect(buildFileRows([], "list")).toEqual([]);
  });

  it("keeps duplicate basenames, Chinese names and rename metadata in a flat list", () => {
    const renamed: SourceControlFileEntry = {
      path: "中文目录/新 名.ts",
      oldPath: "旧 名.ts",
      status: "renamed",
    };
    const files = [file("b/file"), renamed, file("a/file"), file("README")];
    const flat = buildFileRows(files, "list");
    expect(flat.every((row) => row.kind === "file" && row.depth === 0)).toBe(true);
    expect(flat.filter((row) => row.name === "file")).toMatchObject([
      { directory: "a" },
      { directory: "b" },
    ]);
    expect(flat.find((row) => row.name === "README")).toMatchObject({ directory: "" });
    expect(flat.find((row) => row.name === "新 名.ts")).toMatchObject({
      directory: "中文目录",
      file: renamed,
    });
    expect(buildFileRows([renamed], "tree")[1]).toMatchObject({ depth: 1, file: renamed });
  });
});
