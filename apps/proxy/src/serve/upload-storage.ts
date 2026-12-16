import { createHash } from "node:crypto";
import { linkSync, mkdirSync, rmdirSync } from "node:fs";
import { opendir, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import type { FileUpload } from "@dev-anywhere/shared";
import { serviceLogger } from "../common/logger.js";
import { DATA_DIR } from "../common/paths.js";
import { unlinkIfPresent } from "../common/safe-unlink.js";

export const REMOTE_UPLOAD_DIR = join(tmpdir(), "dev-anywhere");
const MAX_NAME_BYTES = 240;
const DEVICE_NAME = /^(?:con|prn|aux|nul|(?:com|lpt)[1-9¹²³])(?:\.|$)/iu;
const IMAGE_EXTENSIONS: ReadonlyMap<string, string> = new Map([
  ["image/png", "png"],
  ["image/jpeg", "jpg"],
  ["image/webp", "webp"],
  ["image/gif", "gif"],
] as const);

// Profiles can share an OS temp directory. Only the owner of the profile runtime lock
// can reclaim this prefix, and final files always have a different name.
const PARTIAL_PREFIX = ".partial-" + createHash("sha256").update(DATA_DIR).digest("hex") + "-";

function limitFileName(name: string): string {
  if (Buffer.byteLength(name) <= MAX_NAME_BYTES) return name;
  // Preserve compound extensions such as .tar.gz and .d.ts. Reserve at least
  // one complete Unicode code point for the stem, even for a giant extension.
  const suffix = name.match(/(?:\.[\p{L}\p{N}_-]{1,16}){2}$/u)?.[0] ?? extname(name);
  const extension = Buffer.byteLength(suffix) <= MAX_NAME_BYTES - 4 ? suffix : "";
  let remaining = MAX_NAME_BYTES - Buffer.byteLength(extension);
  let stem = "";
  for (const point of name) {
    remaining -= Buffer.byteLength(point);
    if (remaining < 0) break;
    stem += point;
  }
  return stem.replace(/\.$/u, "_") + extension;
}

/** A single portable path component that can also be pasted as an @path token. */
export function safeFileName(raw = ""): string {
  const normalized = raw
    .normalize("NFC")
    .replace(/[^\p{L}\p{N}._-]+/gu, "_")
    .replace(/^\.+|\.+$/gu, "_")
    .replace(/\.{2,}/gu, "_.");
  const name = limitFileName(normalized || "file");
  // Check after truncation, which can turn a valid stem into e.g. COM1.
  return DEVICE_NAME.test(name) ? limitFileName("_" + name) : name;
}

export function stageUpload(
  transfer: Pick<FileUpload, "mimeType" | "fileName"> & { kind: FileUpload["kind"] | "delegate" },
  directory: string,
  suffix: string,
) {
  const purpose = { clipboard_image: "paste", file: "up", delegate: "delegate" }[transfer.kind];
  const id = `${purpose}-${suffix}`;
  const partial = join(directory, PARTIAL_PREFIX + id + ".part");
  const folder = purpose === "paste" ? undefined : join(directory, id);
  let path: string;
  if (folder) {
    path = join(folder, safeFileName(transfer.fileName));
  } else {
    const extension = IMAGE_EXTENSIONS.get(transfer.mimeType);
    if (!extension) throw new Error("不支持这种图片格式");
    path = join(directory, `${id}.${extension}`);
  }
  let removed = false;
  const discard = () => {
    if (removed) return;
    unlinkIfPresent(partial);
    removed = true;
  };
  return {
    folder,
    path,
    partial,
    discard,
    publish() {
      // Exclusive mkdir prevents publishing into a substituted directory or
      // creating a second file under the same upload ID with a different name.
      if (folder) mkdirSync(folder, { mode: 0o700 });
      try {
        linkSync(partial, path);
      } catch (error) {
        if (folder) rmdirSync(folder);
        throw error;
      }
      try {
        discard();
      } catch (err) {
        // The final file already exists. Retain its receipt and reclaim the extra link at startup.
        serviceLogger.warn({ err, partial }, "Failed to unlink committed upload staging file");
      }
      return path;
    },
  };
}

/** Called after acquiring the profile's exclusive runtime lock, before accepting uploads. */
export async function recoverInterruptedUploads(directory = REMOTE_UPLOAD_DIR): Promise<void> {
  try {
    for await (const entry of await opendir(directory)) {
      if (entry.isFile() && entry.name.startsWith(PARTIAL_PREFIX) && entry.name.endsWith(".part")) {
        try {
          // Shutdown between mkdir and link can leave an empty directory. Never
          // descend into it: a successful link makes rmdir fail harmlessly.
          const id = entry.name.slice(PARTIAL_PREFIX.length, -".part".length);
          if (/^(?:up|delegate)-[\w-]+$/u.test(id)) {
            await rmdir(join(directory, id)).catch(() => {});
          }
          unlinkIfPresent(join(directory, entry.name));
        } catch (err) {
          serviceLogger.warn({ err, name: entry.name }, "Failed to recover interrupted upload");
        }
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      serviceLogger.warn({ err, directory }, "Failed to inspect interrupted uploads");
    }
  }
}
