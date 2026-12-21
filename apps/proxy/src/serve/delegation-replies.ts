import { createHash, randomInt } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  readDelegationReceipt,
  signDelegationReceipt,
  type Receipt,
} from "../common/delegation-identity.js";

const replyIdPattern = /^[A-Z0-9]{6}$/i;
const isFsError = (error: unknown, code: string): boolean =>
  (error as NodeJS.ErrnoException).code === code;

export class DelegationReplies {
  constructor(
    private readonly key: Buffer,
    private readonly directory: string,
  ) {}

  store(receipt: Receipt): string {
    const reference = signDelegationReceipt(this.key, receipt);
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    for (;;) {
      const code = randomInt(36 ** 6)
        .toString(36)
        .toUpperCase()
        .padStart(6, "0");
      const directory = join(this.directory, code);
      try {
        mkdirSync(directory, { mode: 0o700 });
      } catch (error) {
        if (isFsError(error, "EEXIST")) continue;
        throw error;
      }
      writeFileSync(join(directory, "receipt"), reference, { flag: "wx", mode: 0o600 });
      return code;
    }
  }

  // Only used for a freshly allocated local code after definite non-delivery.
  discardUnused(code: string): void {
    if (!replyIdPattern.test(code)) return;
    const directory = join(this.directory, code);
    unlinkSync(join(directory, "receipt"));
    rmdirSync(directory);
  }

  resolve(reference: string): Receipt {
    if (!replyIdPattern.test(reference)) return readDelegationReceipt(this.key, reference);
    const directory = join(this.directory, reference.toUpperCase());
    const files = list(directory);
    if (files.length === 0) throw new Error("本机找不到这个回复编号");
    if (files.length > 1) throw new Error("这个旧回复编号有多个匹配，请让原发送方重新发消息");
    return readDelegationReceipt(this.key, readFileSync(join(directory, files[0]), "utf8"));
  }

  importLegacy(dataDir: string): void {
    for (const sessionId of list(dataDir)) {
      if (!/^[A-Za-z0-9_-]+$/.test(sessionId)) continue;
      const legacy = join(dataDir, sessionId, "delegation-replies");
      for (const code of list(legacy)) {
        if (!replyIdPattern.test(code)) continue;
        const reference = readFileSync(join(legacy, code), "utf8");
        try {
          if (readDelegationReceipt(this.key, reference).targetSessionId !== sessionId) continue;
        } catch {
          continue;
        }
        const directory = join(this.directory, code.toUpperCase());
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        const digest = createHash("sha256").update(reference).digest("hex");
        try {
          writeFileSync(join(directory, digest), reference, { flag: "wx", mode: 0o600 });
        } catch (error) {
          if (!isFsError(error, "EEXIST")) throw error;
        }
      }
    }
  }
}

function list(directory: string): string[] {
  try {
    return readdirSync(directory);
  } catch (error) {
    if (isFsError(error, "ENOENT") || isFsError(error, "ENOTDIR")) return [];
    throw error;
  }
}
