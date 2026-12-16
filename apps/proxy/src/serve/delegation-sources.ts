import { constants, fstatSync, lstatSync, type Stats } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { basename } from "node:path";
import type { DelegationFile } from "@dev-anywhere/shared";
import { delegationAttachmentPath } from "../common/delegation-attachment.js";
import { safeFileName } from "./upload-storage.js";

/** A single pinned handle per source file. Concurrent targets always use
 * positional reads; only the manifest may cross the control connection. */
export class DelegationSource {
  readonly manifest: DelegationFile;
  private constructor(
    readonly path: string,
    private readonly handle: FileHandle,
    private readonly version: Stats,
  ) {
    this.manifest = {
      fileName: safeFileName(basename(path)),
      size: version.size,
      mtimeMs: version.mtimeMs,
    };
  }

  static async open(path: string) {
    const absolute = delegationAttachmentPath(path);
    const handle = await open(absolute, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const file = new DelegationSource(absolute, handle, await handle.stat());
      file.verify();
      return file;
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  verify(): void {
    const { dev, ino, size, mtimeMs } = this.version;
    for (const current of [fstatSync(this.handle.fd), lstatSync(this.path)]) {
      if (
        !current.isFile() ||
        current.dev !== dev ||
        current.ino !== ino ||
        current.size !== size ||
        current.mtimeMs !== mtimeMs
      )
        throw new Error("委派源文件已变化");
    }
  }

  async read(offset: number, length: number): Promise<Uint8Array> {
    const buffer = Buffer.allocUnsafe(length);
    const { bytesRead } = await this.handle.read(buffer, 0, length, offset);
    if (!bytesRead) throw new Error("委派源文件已截断");
    return buffer.subarray(0, bytesRead);
  }

  close() {
    return this.handle.close();
  }
}
