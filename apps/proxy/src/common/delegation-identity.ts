import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { IdSchema } from "@dev-anywhere/shared";
import { z } from "zod";
import { SERVICE_CONTROL_PATH, SESSION_RUNTIME_IPC_VERSION_PATH, sessionPaths } from "./paths.js";
import { atomicWriteFileSync } from "./atomic-write.js";

const keyPath = join(dirname(SESSION_RUNTIME_IPC_VERSION_PATH), "delegation-key");
const receiptSchema = z.object({
  messageId: IdSchema,
  sourceSessionId: IdSchema,
  targetSessionId: IdSchema,
  replyProof: z.string().length(43).optional(),
});
export type Receipt = z.infer<typeof receiptSchema>;

export function loadDelegationKey(): Buffer {
  try {
    const key = readFileSync(keyPath);
    if (key.length === 32) return key;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const key = randomBytes(32);
  atomicWriteFileSync(keyPath, key, { mode: 0o600 });
  return key;
}

function sign(key: Buffer, purpose: string, text: string): string {
  return createHmac("sha256", key).update(purpose).update("\0").update(text).digest("base64url");
}

function matches(expected: string, actual: string): boolean {
  const a = Buffer.from(expected);
  const b = Buffer.from(actual);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function delegationEnvironment(sessionId?: string): NodeJS.ProcessEnv {
  const empty = {
    DEV_ANYWHERE_DELEGATE_CONTEXT: undefined,
    DEV_ANYWHERE_DELEGATE_SOCKET: undefined,
    DEV_ANYWHERE_DELEGATE_SESSION: undefined,
    DEV_ANYWHERE_DELEGATE_PROOF: undefined,
  };
  if (!sessionId) return empty;
  try {
    return {
      ...empty,
      DEV_ANYWHERE_DELEGATE_SOCKET: SERVICE_CONTROL_PATH,
      DEV_ANYWHERE_DELEGATE_SESSION: sessionId,
      DEV_ANYWHERE_DELEGATE_PROOF: sign(readFileSync(keyPath), "session", sessionId),
    };
  } catch {
    return empty;
  }
}

const delegationContextSchema = z.object({
  DEV_ANYWHERE_DELEGATE_SOCKET: z.string().min(1),
  DEV_ANYWHERE_DELEGATE_SESSION: IdSchema,
  DEV_ANYWHERE_DELEGATE_PROOF: z.string().length(43),
});

export function codexDelegationContextArg(env: NodeJS.ProcessEnv): string[] {
  const context = delegationContextSchema.safeParse(env);
  if (!context.success) return [];
  const path = join(
    sessionPaths(context.data.DEV_ANYWHERE_DELEGATE_SESSION).dir,
    "delegation.json",
  );
  atomicWriteFileSync(path, JSON.stringify(context.data), { mode: 0o600, ensureDir: true });
  return [
    "-c",
    `shell_environment_policy.set.DEV_ANYWHERE_DELEGATE_CONTEXT=${JSON.stringify(path)}`,
  ];
}

export function readDelegationEnvironment(env: NodeJS.ProcessEnv) {
  const context = env.DEV_ANYWHERE_DELEGATE_CONTEXT;
  // Older local PTYs pass the string "undefined" when the context file is unset.
  if (context && context !== "undefined") {
    return delegationContextSchema.parse(JSON.parse(readFileSync(context, "utf8")));
  }
  return delegationContextSchema.parse(env);
}

export function hasDelegationProof(key: Buffer, sessionId: string, proof: string): boolean {
  return matches(sign(key, "session", sessionId), proof);
}

export function signDelegationReceipt(key: Buffer, receipt: Receipt): string {
  const payload = Buffer.from(JSON.stringify(receipt)).toString("base64url");
  return `${payload}.${sign(key, "receipt", payload)}`;
}

export function readDelegationReceipt(key: Buffer, reference: string): Receipt {
  const [payload, signature, ...extra] = reference.split(".");
  if (
    !payload ||
    !signature ||
    extra.length ||
    !matches(sign(key, "receipt", payload), signature)
  ) {
    throw new Error("回复 ID 无效");
  }
  return receiptSchema.parse(JSON.parse(Buffer.from(payload, "base64url").toString()));
}
