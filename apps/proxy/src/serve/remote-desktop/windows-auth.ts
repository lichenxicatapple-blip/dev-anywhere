import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { z } from "zod";
import { DesktopError } from "./adapter.js";

// The parameters belong to the file format. Never take a memory or CPU
// budget from disk or from a remote request.
const accessKey = z.strictObject({
  algorithm: z.literal("scrypt"),
  salt: z.string().regex(/^[0-9a-f]{32}$/u),
  hash: z.string().regex(/^[0-9a-f]{64}$/u),
});
const format = z.strictObject({
  version: z.literal(1),
  enabled: z.boolean(),
  password: accessKey.nullable(),
});
export type WindowsAccess = z.infer<typeof format>;

function derive(password: string, salt: Buffer) {
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(
      password,
      salt,
      32,
      { N: 131072, r: 8, p: 1, maxmem: 192 * 1024 * 1024 },
      (error, result) => {
        if (error) reject(error);
        else resolve(result);
      },
    );
  });
}

export async function hashAccessPassword(
  password: string,
): Promise<NonNullable<WindowsAccess["password"]>> {
  if (!password.trim() || password.length > 256 || /[\r\n\0\p{Cs}]/u.test(password)) {
    throw new Error("访问口令须为非空单行文本，最多 256 个字符");
  }
  const salt = randomBytes(16);
  const key = await derive(password, salt);
  try {
    return { algorithm: "scrypt", salt: salt.toString("hex"), hash: key.toString("hex") };
  } finally {
    key.fill(0);
  }
}

export async function verifyAccessPassword(password: string, access: WindowsAccess) {
  if (
    !access.enabled ||
    !access.password ||
    !password ||
    password.length > 256 ||
    /\p{Cs}/u.test(password)
  )
    return false;
  const key = await derive(password, Buffer.from(access.password.salt, "hex"));
  try {
    return timingSafeEqual(key, Buffer.from(access.password.hash, "hex"));
  } finally {
    key.fill(0);
  }
}

export async function readWindowsAccess(path: string): Promise<WindowsAccess> {
  try {
    const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!info) return { version: 1, enabled: true, password: null };
    if (!info.isFile() || info.nlink !== 1 || info.size > 4096) throw new Error();
    return format.parse(JSON.parse(await readFile(path, "utf8")));
  } catch {
    // Do not silently enable another sign-in path on damaged or unreadable policy.
    throw new DesktopError("setup_required");
  }
}

export function sameAccess(previous: WindowsAccess, next: WindowsAccess, independent: boolean) {
  return (
    next.enabled &&
    (!independent ||
      (previous.password?.salt === next.password?.salt &&
        previous.password?.hash === next.password?.hash))
  );
}
