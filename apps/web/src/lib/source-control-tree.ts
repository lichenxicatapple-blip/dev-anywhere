import type { SourceControlFileEntry } from "@dev-anywhere/shared";

export type FileTreeRow =
  | { kind: "folder"; depth: number; name: string; path: string }
  | { kind: "file"; depth: number; name: string; directory: string; file: SourceControlFileEntry };

interface Directory {
  folders: Map<string, Directory>;
  files: Extract<FileTreeRow, { kind: "file" }>[];
}

const collator = new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" });
function compare(a: string, b: string) {
  return collator.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);
}

export function buildFileRows(
  files: SourceControlFileEntry[],
  view: "tree" | "list",
): FileTreeRow[] {
  const root: Directory = { folders: new Map(), files: [] };
  for (const file of files) {
    const parts = file.path.split("/");
    const name = parts.pop()!;
    let node = root;
    if (view === "tree") {
      for (const part of parts) {
        let next = node.folders.get(part);
        if (!next) {
          next = { folders: new Map(), files: [] };
          node.folders.set(part, next);
        }
        node = next;
      }
    }
    node.files.push({ kind: "file", file, name, directory: parts.join("/"), depth: 0 });
  }

  const rows: FileTreeRow[] = [];
  function visit(node: Directory, prefix: string, depth: number) {
    for (const folder of [...node.folders.keys()].sort(compare)) {
      let name = folder;
      let current = node.folders.get(folder)!;
      while (current.files.length === 0 && current.folders.size === 1) {
        const [part, child] = current.folders.entries().next().value!;
        name += "/" + part;
        current = child;
      }
      const path = prefix + name;
      rows.push({ kind: "folder", depth, name, path });
      visit(current, path + "/", depth + 1);
    }
    node.files.sort((a, b) => compare(a.name, b.name) || compare(a.directory, b.directory));
    for (const row of node.files) rows.push({ ...row, depth });
  }
  visit(root, "", 0);
  return rows;
}
