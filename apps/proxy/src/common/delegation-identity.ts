import { createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { IdSchema } from "@dev-anywhere/shared";
import { z } from "zod";
import { SERVICE_CONTROL_PATH, SESSION_RUNTIME_IPC_VERSION_PATH, sessionPaths } from "./paths.js";
import { atomicWriteFileSync } from "./atomic-write.js";

const keyPath = join(dirname(SESSION_RUNTIME_IPC_VERSION_PATH), "delegation-key");
const replyDirectory = "delegation-replies";
const replyIdPattern = /^[a-z0-9]{6}$/i;
const receiptSchema = z.object({
  messageId: IdSchema,
  sourceSessionId: IdSchema,
  targetSessionId: IdSchema,
});
type Receipt = z.infer<typeof receiptSchema>;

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
    DEV_ANYWHERE_DELEGATE_SOCKET: undefined,
    DEV_ANYWHERE_DELEGATE_SESSION: undefined,
    DEV_ANYWHERE_DELEGATE_PROOF: undefined,
  };
  if (!sessionId) return empty;
  try {
    return {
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

export function codexDelegationContextArg(sessionId?: string): string[] {
  const context = delegationContextSchema.safeParse(delegationEnvironment(sessionId));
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
  return delegationContextSchema.parse(context ? JSON.parse(readFileSync(context, "utf8")) : env);
}

export function hasDelegationProof(key: Buffer, sessionId: string, proof: string): boolean {
  return matches(sign(key, "session", sessionId), proof);
}

export function signDelegationReceipt(key: Buffer, receipt: Receipt): string {
  const payload = Buffer.from(JSON.stringify(receipt)).toString("base64url");
  return `${payload}.${sign(key, "receipt", payload)}`;
}

export function readDelegationReceipt(key: Buffer, reference: string, sessionId: string): Receipt {
  const [payload, signature, ...extra] = reference.split(".");
  if (
    !payload ||
    !signature ||
    extra.length ||
    !matches(sign(key, "receipt", payload), signature)
  ) {
    throw new Error("回复 ID 无效");
  }
  const result = receiptSchema.parse(JSON.parse(Buffer.from(payload, "base64url").toString()));
  if (result.targetSessionId !== sessionId) throw new Error("这条消息不属于当前会话");
  return result;
}

export function storeDelegationReplyId(key: Buffer, receipt: Receipt, sessionDir: string): string {
  const directory = join(sessionDir, replyDirectory);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const reference = signDelegationReceipt(key, receipt);
  while (true) {
    const id = randomInt(36 ** 6)
      .toString(36)
      .toUpperCase()
      .padStart(6, "0");
    try {
      // Never replace a reply ID that a previous delivery may already have shown to the Agent.
      writeFileSync(join(directory, id), reference, { flag: "wx", mode: 0o600 });
      return id;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
}

export function resolveDelegationReply(
  key: Buffer,
  reference: string,
  sessionId: string,
  sessionDir: string,
): Receipt {
  if (replyIdPattern.test(reference)) {
    try {
      reference = readFileSync(join(sessionDir, replyDirectory, reference.toUpperCase()), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new Error("当前会话找不到这个回复编号", { cause: error });
      }
      throw error;
    }
  }
  return readDelegationReceipt(key, reference, sessionId);
}
