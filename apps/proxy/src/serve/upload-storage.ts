import { createHash } from "node:crypto";
import { linkSync } from "node:fs";
import { opendir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import type { ControlMessage } from "@dev-anywhere/shared";
import { serviceLogger } from "../common/logger.js";
import { DATA_DIR } from "../common/paths.js";
import { unlinkIfPresent } from "../common/safe-unlink.js";

export const REMOTE_UPLOAD_DIR = join(tmpdir(), "dev-anywhere");
const SAFE_EXT_RE = /^[A-Za-z0-9]{1,6}$/;
const IMAGE_EXTENSIONS: ReadonlyMap<string, string> = new Map([
  ["image/png", "png"],
  ["image/jpeg", "jpg"],
  ["image/webp", "webp"],
  ["image/gif", "gif"],
] as const);

// Profiles can share an OS temp directory. Only the owner of the profile runtime lock
// can reclaim this prefix, and final files always have a different name.
const PARTIAL_PREFIX = ".partial-" + createHash("sha256").update(DATA_DIR).digest("hex") + "-";

function safeExtension(fileName?: string): string {
  const raw = extname(fileName ?? "")
    .slice(1)
    .toLowerCase();
  return SAFE_EXT_RE.test(raw) ? `.${raw}` : "";
}

function uploadPathFor(
  msg: Pick<ControlMessage<"remote_file_upload_stream_request">, "kind" | "mimeType" | "fileName">,
  dataDir: string,
  suffix: string,
): string {
  if (msg.kind === "clipboard_image") {
    const extension = IMAGE_EXTENSIONS.get(msg.mimeType);
    if (!extension) throw new Error("不支持这种图片格式");
    return join(dataDir, `paste-${suffix}.${extension}`);
  }
  return join(dataDir, `up-${suffix}${safeExtension(msg.fileName)}`);
}

export function stageUpload(
  transfer: Parameters<typeof uploadPathFor>[0],
  directory: string,
  suffix: string,
) {
  const path = uploadPathFor(transfer, directory, suffix);
  const partial = join(directory, PARTIAL_PREFIX + basename(path) + ".part");
  let removed = false;
  const discard = () => {
    if (removed) return;
    unlinkIfPresent(partial);
    removed = true;
  };
  return {
    path,
    partial,
    discard,
    publish() {
      linkSync(partial, path);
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
