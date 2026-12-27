import { z } from "zod";
import { providerValues, sessionModeValues } from "../constants/enums.js";
import { IdSchema } from "./id.js";
import { sessionStateValues } from "./session.js";

export const SUBAGENT_VERSIONS = [1] as const;
export const SubagentPermissionSchema = z.enum([
  "default",
  "plan",
  "auto",
  "acceptEdits",
  "bypassPermissions",
  "dontAsk",
]);
export type SubagentPermission = z.infer<typeof SubagentPermissionSchema>;

const name = z.string().trim().min(1).max(256);
const cwd = z
  .string()
  .min(1)
  .max(4096)
  .refine((value) => !value.includes("\0"));
const provider = z.enum(providerValues);

export const SubagentActionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("targets"), proxyId: IdSchema.optional() }).strict(),
  z
    .object({
      kind: z.literal("create"),
      provider,
      proxyId: IdSchema.optional(),
      cwd: cwd.optional(),
      name: name.optional(),
      plan: z.boolean(),
    })
    .strict(),
  z.object({ kind: z.literal("list"), all: z.boolean() }).strict(),
  z.object({ kind: z.literal("close"), sessionId: IdSchema, force: z.boolean() }).strict(),
]);
export type SubagentAction = z.infer<typeof SubagentActionSchema>;

// These fields identify one immutable relationship. Neither a label nor a retried
// request id alone authorizes closing a worker.
export const SubagentRelationSchema = z
  .object({
    relationId: IdSchema,
    requestId: IdSchema,
    parentSessionId: IdSchema,
    parentInstanceId: IdSchema,
    sessionId: IdSchema,
  })
  .strict();
export type SubagentRelation = z.infer<typeof SubagentRelationSchema>;

const parent = z
  .object({
    name,
    mode: z.enum(sessionModeValues),
    revision: z.number().int().nonnegative(),
  })
  .strict();

export const SubagentCloseReasonSchema = z.enum([
  "user_terminated",
  "parent_terminated",
  "closed",
  "exited",
  "start_failed",
]);
export type SubagentCloseReason = z.infer<typeof SubagentCloseReasonSchema>;

export const SubagentSnapshotSchema = z
  .object({
    relation: SubagentRelationSchema,
    revision: z.number().int().nonnegative(),
    status: z.enum(["starting", "ready", "closing", "closed"]),
    state: z.enum(sessionStateValues),
    name: name.optional(),
    approvalSince: z.number().int().nonnegative().optional(),
    closeReason: SubagentCloseReasonSchema.optional(),
  })
  .strict();
export type SubagentSnapshot = z.infer<typeof SubagentSnapshotSchema>;

export const SubagentOperationSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("targets") }).strict(),
  z
    .object({
      kind: z.literal("create"),
      relation: SubagentRelationSchema,
      parent,
      provider,
      cwd,
      name: name.optional(),
      permission: SubagentPermissionSchema,
    })
    .strict(),
  z.object({ kind: z.literal("reconcile"), relation: SubagentRelationSchema, parent }).strict(),
  z
    .object({
      kind: z.literal("close"),
      relation: SubagentRelationSchema,
      force: z.boolean(),
      reason: z.enum(["user_terminated", "parent_terminated", "closed"]),
    })
    .strict(),
  // Same-serve creation stays local. Only confirm the just-published routes.
  z
    .object({
      kind: z.literal("barrier"),
      relation: SubagentRelationSchema,
      syncSeq: z.number().int().positive(),
    })
    .strict(),
]);
export type SubagentOperation = z.infer<typeof SubagentOperationSchema>;
export const SubagentResultSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("target"),
      home: cwd,
      platform: z.string().min(1).max(64),
      providers: z.array(provider).max(6),
    })
    .strict(),
  z
    .object({
      kind: z.literal("snapshot"),
      child: SubagentSnapshotSchema,
      syncSeq: z.number().int().positive().optional(),
    })
    .strict(),
  z.object({ kind: z.literal("routed") }).strict(),
  z
    .object({
      kind: z.literal("error"),
      code: z.string().regex(/^[a-z_]{1,64}$/),
      retryable: z.boolean(),
    })
    .strict(),
]);
export type SubagentResult = z.infer<typeof SubagentResultSchema>;
export const SubagentPeerSchema = z
  .object({
    proxyId: IdSchema,
    name: z.string().max(256),
    supported: z.boolean(),
    // Not the connectionId used to authenticate the media socket.
    generation: IdSchema,
  })
  .strict();
export type SubagentPeer = z.infer<typeof SubagentPeerSchema>;
