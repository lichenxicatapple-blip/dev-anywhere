import { createHash, createPublicKey, randomBytes, timingSafeEqual, verify } from "node:crypto";
import { z } from "zod";

export function secret(): string {
  return randomBytes(32).toString("base64url");
}

export function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("base64url");
}

export function matchesSecret(value: string | undefined, expected: string | undefined): boolean {
  return (
    !!value &&
    !!expected &&
    timingSafeEqual(Buffer.from(sha256(value)), Buffer.from(sha256(expected)))
  );
}

// Buffer's decoder accepts aliases, padding and trailing data. Only accept a
// canonical SPKI so a stored, revoked key cannot be re-enrolled under an alias.
function readKey(spki: string) {
  return createPublicKey({ key: Buffer.from(spki, "base64url"), type: "spki", format: "der" });
}

export function publicKey(type: "ed25519" | "x25519") {
  return z
    .string()
    .length(59)
    .refine((value) => {
      if (value.length !== 59) return false;
      try {
        const key = readKey(value);
        return (
          key.asymmetricKeyType === type &&
          key.export({ type: "spki", format: "der" }).toString("base64url") === value
        );
      } catch {
        return false;
      }
    });
}

export const signature = z.string().regex(/^[A-Za-z0-9_-]{86}$/u);
export const timestamp = z.number().int().positive();
export const label = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[^\p{Cc}\p{Zl}\p{Zp}]+$/u)
  .refine((s) => !!s.trim());

export function validSignature(key: string, text: string, value: string): boolean {
  const bytes = Buffer.from(value, "base64url");
  return (
    bytes.toString("base64url") === value &&
    verify(null, Buffer.from(text, "utf8"), readKey(key), bytes)
  );
}

export class AuthError extends Error {
  constructor(
    readonly status: number,
    code: string,
  ) {
    super(code);
  }
}
