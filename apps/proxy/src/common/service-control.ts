import { setLocalIpcEndpointPermissions } from "./local-ipc-endpoint.js";
import { connect, createServer, type Socket } from "node:net";
import { z } from "zod";
import {
  SubagentActionSchema,
  SubagentPermissionSchema,
  SubagentCloseReasonSchema,
  providerValues,
  SubagentSnapshotSchema,
  DELEGATION_IDLE_MS,
  DelegationModeSchema,
  DelegationResultSchema,
  DelegationTextSchema,
  IdSchema,
} from "@dev-anywhere/shared";

const CONTROL_VERSION = 1;
const REQUEST_LIMIT = 16 * 1024;
const DELEGATION_REQUEST_LIMIT = 256 * 1024;
const RESPONSE_LIMIT = 1024 * 1024;
const REQUEST_TIMEOUT_MS = 5_000;
// Allow the per-target inactivity timer to report an authoritative outcome
// before either end of the local IPC pipe stops waiting for its final line.
const DELEGATION_SERVER_IDLE_MS = DELEGATION_IDLE_MS + 2_000;
const DELEGATION_CLIENT_IDLE_MS = DELEGATION_SERVER_IDLE_MS + 2_000;
const CONNECTION_LIMIT = 64;

// Service management is independent of the terminal/session wire protocol. Session details are
// observational only; adding a session state must not prevent stopping the service.
const serviceInfoSchema = z.object({
  config: z.object({
    profile: z.string().optional(),
    version: z.string(),
    autoUpdate: z.boolean(),
    relayName: z.string(),
    relayNameSource: z.enum(["cli", "profile", "env"]),
    relayUrl: z.string().optional(),
    relayUrlSource: z.enum(["env", "file", "none"]),
    hookPort: z.number(),
    hookPortSource: z.enum(["env", "file", "default"]),
  }),
  relay: z
    .object({
      connected: z.boolean(),
      proxyId: z.string(),
      reconnectAttempt: z.number(),
      queueDepth: z.number(),
      authBlocked: z.boolean().optional(),
    })
    .nullable(),
  sessions: z.array(
    z.object({
      id: z.string(),
      mode: z.enum(["pty", "json"]),
      terminalConnected: z.boolean().optional(),
      state: z.string(),
      createdAt: z.string(),
      name: z.string().optional(),
      hasWorker: z.boolean(),
    }),
  ),
});

const serviceStatusSchema = z
  .object({
    pid: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    instanceId: z.string().min(1).max(128),
    profile: z.string().min(1).max(64),
    version: z.string().min(1).max(128),
    state: z.enum(["ready", "stopping"]),
    info: z.unknown().optional(),
  })
  .transform(({ info, ...status }) => {
    const details = serviceInfoSchema.safeParse(info);
    return { ...status, ...(details.success ? { info: details.data } : {}) };
  });

export type ServiceStatus = z.infer<typeof serviceStatusSchema>;
type ServiceControlAction = "status" | "stop";

const content = {
  mode: DelegationModeSchema,
  text: DelegationTextSchema,
  files: z.array(
    z
      .string()
      .min(1)
      .regex(/^[^\p{Cc}\p{Zl}\p{Zp}]+$/u),
  ),
};
const delegationInputSchema = z
  .union([
    z
      .object({
        ...content,
        sessionId: IdSchema,
        proof: z.string().length(43),
        destination: z
          .object({ kind: z.literal("targets"), ids: z.array(IdSchema).min(1) })
          .strict(),
      })
      .strict(),
    z
      .object({
        ...content,
        destination: z
          .object({ kind: z.literal("reply"), reference: z.string().min(1).max(2_048) })
          .strict(),
      })
      .strict(),
  ])
  .refine((input) => !!input.text || input.files.length > 0);
export type DelegationInput = z.infer<typeof delegationInputSchema>;
type DelegationResult = z.infer<typeof DelegationResultSchema>;

const progressSchema = z.union([
  z.object({ targetSessionId: IdSchema, phase: z.enum(["prepared", "committing"]) }).strict(),
  z
    .object({
      targetSessionId: IdSchema,
      phase: z.enum(["written", "published", "hashing"]),
      index: z.number().int().nonnegative().safe(),
      offset: z.number().int().nonnegative().safe(),
    })
    .strict(),
  z.strictObject({
    targetSessionId: IdSchema,
    phase: z.literal("throttled"),
    index: z.number().int().nonnegative().safe(),
    waitedMs: z.number().int().positive().safe(),
  }),
]);
export type DelegationProgress = z.infer<typeof progressSchema>;
export interface DelegationContext {
  signal: AbortSignal;
  progress(update: DelegationProgress): void;
}

// Both ends apply this rule. File retries, duplicate ACKs, idle heartbeats
// and backwards phase transitions cannot renew the request.
function trackProgress(input: DelegationInput) {
  const targets = input.destination.kind === "targets" ? new Set(input.destination.ids) : null;
  const latest = new Map<string, { step: number; offset: number }>();
  const waited = new Map<string, number>();
  return (event: DelegationProgress) => {
    const { targetSessionId: id, phase } = event;
    const last = latest.get(id);
    if (targets ? !targets.has(id) : !last && latest.size > 0) return false;
    if (
      "index" in event &&
      (event.index >= input.files.length ||
        ((phase === "written" || phase === "hashing") && !event.offset))
    )
      return false;
    if (event.phase === "throttled") {
      // A separate monotone counter cannot grant disk credit, skip a file
      // or keep a committed request alive on a late/duplicate notice.
      if (
        !last ||
        last.step < 2 * event.index ||
        last.step > 2 * event.index + 1 ||
        event.waitedMs <= (waited.get(id) ?? 0)
      )
        return false;
      waited.set(id, event.waitedMs);
      return true;
    }
    const step =
      phase === "hashing"
        ? event.index - input.files.length
        : "index" in event
          ? 2 * event.index + (phase === "published" ? 2 : 1)
          : phase === "prepared"
            ? 0
            : 2 * input.files.length + 1;
    const offset = "offset" in event && phase !== "published" ? event.offset : 0;
    if (last && (step < last.step || (step === last.step && offset <= last.offset))) return false;
    latest.set(id, { step, offset });
    return true;
  };
}

const subagentInput = z
  .object({
    sessionId: IdSchema,
    proof: z.string().length(43),
    requestId: IdSchema,
    action: SubagentActionSchema,
  })
  .strict();
export type SubagentInput = z.infer<typeof subagentInput>;
const childSummary = z.object({
  requestId: IdSchema,
  sessionId: IdSchema,
  proxyId: IdSchema,
  provider: z.enum(providerValues),
  mode: z.literal("json"),
  effectivePermission: SubagentPermissionSchema,
  status: z.enum(["starting", "ready", "offline_pending", "closing", "closed"]),
  state: SubagentSnapshotSchema.shape.state,
  name: z.string().optional(),
  closeReason: SubagentCloseReasonSchema.optional(),
});
const subagentReply = childSummary.partial().extend({
  requestId: IdSchema,
  error: z.string().optional(),
  code: z.string().optional(),
  retryable: z.boolean().optional(),
  children: z.array(childSummary).optional(),
  targets: z
    .array(
      z.object({
        proxyId: IdSchema,
        name: z.string(),
        current: z.boolean(),
        status: z.string(),
        platform: z.string().optional(),
        home: z.string().optional(),
        providers: z.array(z.enum(providerValues)).optional(),
      }),
    )
    .optional(),
});
export type SubagentReply = z.infer<typeof subagentReply>;

const reloadInput = z
  .object({
    relayKey: z.string().regex(/^[a-f0-9]{64}$/u),
    proxyId: IdSchema,
  })
  .strict();
type RelayAuthReload = z.infer<typeof reloadInput>;

const requestSchema = z.union([
  z
    .object({
      version: z.literal(CONTROL_VERSION),
      action: z.literal("reload_relay_auth"),
      input: reloadInput,
    })
    .strict(),
  z
    .object({
      version: z.literal(CONTROL_VERSION),
      action: z.literal("subagent"),
      input: subagentInput,
    })
    .strict(),
  z.object({ version: z.literal(CONTROL_VERSION), action: z.enum(["status", "stop"]) }),
  z
    .object({
      version: z.literal(CONTROL_VERSION),
      action: z.literal("delegate_v2"),
      input: delegationInputSchema,
    })
    .strict(),
]);
const errorSchema = z.object({ version: z.literal(CONTROL_VERSION), error: z.string() });
const responseSchema = z.union([
  z.object({ version: z.literal(CONTROL_VERSION), service: serviceStatusSchema }),
  errorSchema,
]);
const delegationResponseSchema = z.union([
  z.object({ version: z.literal(CONTROL_VERSION), progress: progressSchema }).strict(),
  z
    .object({ version: z.literal(CONTROL_VERSION), deliveries: z.array(DelegationResultSchema) })
    .strict(),
  errorSchema,
]);

/** A missing endpoint is different from an unresponsive or incompatible service. */
export function requestServiceControl(
  socketPath: string,
  action: ServiceControlAction,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<ServiceStatus | null> {
  return requestControl(socketPath, { version: CONTROL_VERSION, action }, timeoutMs, (value) => {
    const parsed = responseSchema.parse(value);
    return "error" in parsed ? parsed : { value: parsed.service };
  });
}

export function requestRelayAuthReload(
  socketPath: string,
  input: RelayAuthReload,
): Promise<boolean | null> {
  return requestControl(
    socketPath,
    {
      version: CONTROL_VERSION,
      action: "reload_relay_auth",
      input: reloadInput.parse(input),
    },
    REQUEST_TIMEOUT_MS,
    (data) => {
      const response = z
        .union([
          z.object({ version: z.literal(CONTROL_VERSION), reloaded: z.boolean() }),
          errorSchema,
        ])
        .parse(data);
      return "error" in response ? response : { value: response.reloaded };
    },
  );
}

export function requestSubagent(socketPath: string, input: SubagentInput) {
  return requestControl<SubagentReply>(
    socketPath,
    { version: CONTROL_VERSION, action: "subagent", input: subagentInput.parse(input) },
    47_000,
    (data) => {
      const response = z
        .object({ version: z.literal(CONTROL_VERSION), result: subagentReply })
        .parse(data);
      if (response.result.requestId !== input.requestId) throw new Error("Mismatched request");
      return { value: response.result };
    },
  );
}

export function requestDelegation(
  socketPath: string,
  input: DelegationInput,
): Promise<DelegationResult[] | null> {
  const advanced = trackProgress(input);
  return requestControl<DelegationResult[]>(
    socketPath,
    { version: CONTROL_VERSION, action: "delegate_v2", input: delegationInputSchema.parse(input) },
    DELEGATION_CLIENT_IDLE_MS,
    (value) => {
      const parsed = delegationResponseSchema.parse(value);
      if ("progress" in parsed) return { renew: advanced(parsed.progress) };
      return "error" in parsed ? parsed : { value: parsed.deliveries };
    },
  );
}

function requestControl<T>(
  socketPath: string,
  request: z.infer<typeof requestSchema>,
  timeoutMs: number,
  parse: (value: unknown) => { error: string } | { value: T } | { renew: boolean },
): Promise<T | null> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return Promise.reject(new TypeError("Invalid service control timeout"));
  }
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath);
    let settled = false;
    let received = Buffer.alloc(0);
    const finish = (error: Error | null, result: T | null = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve(result);
    };
    const timer = setTimeout(
      () => finish(new Error(`Service control ${request.action} timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );
    socket.once("connect", () => {
      const line = `${JSON.stringify(request)}\n`;
      if (request.action === "delegate_v2" && Buffer.byteLength(line) > DELEGATION_REQUEST_LIMIT)
        return finish(new Error("协作消息和附件路径超过本机请求大小限制"));
      socket.write(line);
    });
    socket.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ECONNREFUSED") finish(null);
      else finish(error);
    });
    socket.once("close", () => finish(new Error("Service control closed without a response")));
    socket.on("data", (chunk: Buffer) => {
      if (settled) return;
      received = Buffer.concat([received, chunk]);
      try {
        while (!settled) {
          const newline = received.indexOf(10);
          if (newline > RESPONSE_LIMIT || (newline < 0 && received.length > RESPONSE_LIMIT))
            return finish(new Error("Service control response exceeds the size limit"));
          if (newline < 0) return;
          const response = parse(JSON.parse(received.subarray(0, newline).toString("utf8")));
          received = received.subarray(newline + 1);
          if ("renew" in response) {
            if (response.renew) timer.refresh();
            continue;
          }
          if (received.toString("utf8").trim())
            throw new Error("Unexpected additional service control response");
          if ("error" in response) finish(new Error(response.error));
          else finish(null, response.value);
        }
      } catch (error) {
        finish(new Error("Invalid service control response", { cause: error }));
      }
    });
  });
}

interface ServiceControlServerOptions {
  socketPath: string;
  getStatus(): ServiceStatus;
  onStop(): void;
  onReloadRelayAuth?(input: RelayAuthReload): boolean;
  subagent?(input: SubagentInput): Promise<SubagentReply>;
  delegate?(input: DelegationInput, context: DelegationContext): Promise<DelegationResult[]>;
}

export async function startServiceControl(
  options: ServiceControlServerOptions,
): Promise<{ close(): void }> {
  const sockets = new Set<Socket>();
  let stopping = false;
  let stopDispatched = false;
  const requestLimit = options.delegate ? DELEGATION_REQUEST_LIMIT : REQUEST_LIMIT;
  const server = createServer((socket) => {
    if (sockets.size >= CONNECTION_LIMIT) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    let received = Buffer.alloc(0);
    let handled = false;
    let timer = setTimeout(() => socket.destroy(), REQUEST_TIMEOUT_MS);
    socket.on("error", () => socket.destroy());
    socket.once("close", () => {
      clearTimeout(timer);
      sockets.delete(socket);
    });
    const respond = (response: unknown, afterWrite?: () => void) => {
      const data = `${JSON.stringify(response)}\n`;
      if (Buffer.byteLength(data) > RESPONSE_LIMIT) {
        socket.end(
          `${JSON.stringify({ version: CONTROL_VERSION, error: "Service status exceeds the size limit" })}\n`,
        );
        return;
      }
      socket.end(data, () => afterWrite?.());
    };
    socket.on("data", (chunk: Buffer) => {
      if (handled) return;
      if (received.length + chunk.length > requestLimit) {
        handled = true;
        socket.destroy();
        return;
      }
      received = Buffer.concat([received, chunk]);
      const newline = received.indexOf(10);
      if (newline < 0) return;
      handled = true;
      try {
        if (
          received
            .subarray(newline + 1)
            .toString("utf8")
            .trim()
        ) {
          throw new Error("Only one service control command is permitted");
        }
        const request = requestSchema.parse(
          JSON.parse(received.subarray(0, newline).toString("utf8")),
        );
        if (request.action === "reload_relay_auth") {
          const reloaded = !stopping && !!options.onReloadRelayAuth?.(request.input);
          respond({ version: CONTROL_VERSION, reloaded });
          return;
        }
        if (request.action === "subagent") {
          const failed = () =>
            respond({
              version: CONTROL_VERSION,
              result: {
                error: "子会话服务暂不可用",
                code: "service_unavailable",
                requestId: request.input.requestId,
                retryable: true,
              },
            });
          if (stopping || !options.subagent) return failed();
          clearTimeout(timer);
          timer = setTimeout(() => socket.destroy(), 46_000);
          void options
            .subagent(request.input)
            .then((result) => respond({ version: CONTROL_VERSION, result }), failed);
          return;
        }
        if (request.action === "delegate_v2") {
          if (stopping || !options.delegate) {
            respond({ version: CONTROL_VERSION, error: "会话协作暂不可用" });
            return;
          }
          clearTimeout(timer);
          const controller = new AbortController();
          const advanced = trackProgress(request.input);
          timer = setTimeout(() => socket.destroy(), DELEGATION_SERVER_IDLE_MS);
          socket.once("close", () => controller.abort());
          void options
            .delegate(request.input, {
              signal: controller.signal,
              progress(update) {
                if (!socket.writable || !advanced(update)) return;
                // An abandoned reader must not accumulate an unbounded queue of progress lines.
                if (socket.writableLength > RESPONSE_LIMIT) {
                  socket.destroy();
                  return;
                }
                timer.refresh();
                socket.write(`${JSON.stringify({ version: CONTROL_VERSION, progress: update })}\n`);
              },
            })
            .then(
              (deliveries) => respond({ version: CONTROL_VERSION, deliveries }),
              (error: unknown) =>
                respond({
                  version: CONTROL_VERSION,
                  error: error instanceof Error ? error.message : "发送失败",
                }),
            );
          return;
        }
        const observed = options.getStatus();
        const status = serviceStatusSchema.parse(
          request.action === "stop" ? { ...observed, info: undefined } : observed,
        );
        if (request.action === "stop") stopping = true;
        respond(
          {
            version: CONTROL_VERSION,
            service: { ...status, state: stopping ? "stopping" : status.state },
          },
          request.action === "stop"
            ? () => {
                if (stopDispatched) return;
                stopDispatched = true;
                options.onStop();
              }
            : undefined,
        );
      } catch {
        respond({ version: CONTROL_VERSION, error: "Invalid service control request or status" });
      }
    });
  });
  const close = () => {
    server.close();
    for (const socket of sockets) socket.destroy();
  };
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server.once("error", onError);
    server.listen(options.socketPath, () => {
      try {
        setLocalIpcEndpointPermissions(options.socketPath);
        server.off("error", onError);
        resolve();
      } catch (error) {
        close();
        reject(error);
      }
    });
  });
  return { close };
}
