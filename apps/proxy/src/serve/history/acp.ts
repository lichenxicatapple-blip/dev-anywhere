import {
  isTerminalToolStatus,
  mergeToolState,
  toolName,
  toolParameters,
  type AcpToolState,
} from "../../providers/acp-tool.js";
import { historyOutcome } from "./tool-outcome.js";
import { acpHistoryMessage } from "./compact.js";
import { hash } from "node:crypto";
import { homedir } from "node:os";
import { summarizeToolActivity, type SessionHistoryMessage } from "@dev-anywhere/shared";
import { AcpRpcError, AcpSession, type AcpSessionOptions } from "../../providers/acp-session.js";
import { normalizeAntigravityHistoryCwd } from "../../providers/antigravity.js";
import { serviceLogger } from "../../common/logger.js";
import { asRecord } from "./files.js";
import { SAFE_SESSION_ID_PATTERN, type NativeHistorySession } from "./types.js";

type AcpHistoryProvider = "antigravity" | "grok";
type HistorySnapshot = { key: string; records: NativeHistorySession[] };

const SCAN_BUDGET_MS = 7_500;
const REQUEST_TIMEOUT_MS = 25_000;
const IDLE_TIMEOUT_MS = 5 * 60_000;
const clients = new Map<string, AcpHistoryClient>();
const stopping = new Set<Promise<void>>();

// Keep at most one snapshot per provider after idle eviction, without holding
// onto the child or its environment until the next cold start.
const idleSnapshots = new Map<AcpHistoryProvider, HistorySnapshot>();

class AcpHistoryClient {
  private session?: AcpSession;
  private onUpdate?: AcpSessionOptions["onUpdate"];
  private loadQueue = Promise.resolve();
  private activeOps = 0;
  private idleTimer?: NodeJS.Timeout;
  private refresh?: Promise<NativeHistorySession[]>;
  private snapshot: NativeHistorySession[] = [];

  constructor(
    private readonly key: string,
    private readonly provider: AcpHistoryProvider,
    private readonly env: NodeJS.ProcessEnv,
  ) {
    const cached = idleSnapshots.get(provider);
    if (cached?.key === key) {
      this.snapshot = cached.records;
      idleSnapshots.delete(provider);
    }
  }

  private createSession(): AcpSession {
    const session = new AcpSession({
      provider: this.provider,
      cwd: homedir(),
      env: this.env,
      requestTimeoutMs: REQUEST_TIMEOUT_MS,
      reuseHistoryProcess: true,
      onUpdate: (params) => {
        if (this.session === session) this.onUpdate?.(params);
      },
      onExit: () => {
        if (this.session === session) this.session = undefined;
      },
    });
    return session;
  }

  private scheduleIdleIfDone(): void {
    if (this.activeOps === 0 && clients.get(this.key) === this) {
      this.idleTimer = setTimeout(() => {
        if (this.snapshot.length) {
          idleSnapshots.set(this.provider, { key: this.key, records: this.snapshot });
        }
        this.close();
      }, IDLE_TIMEOUT_MS).unref();
    }
  }

  private async runList(): Promise<unknown[]> {
    clearTimeout(this.idleTimer);
    this.activeOps += 1;
    await Promise.resolve();
    try {
      if (clients.get(this.key) !== this) throw new Error("ACP history client closed");
      const session = (this.session ??= this.createSession());
      return await session.listSessions();
    } catch (error) {
      if (error instanceof AcpRpcError && error.code === -32000) this.snapshot = [];
      this.stopSession();
      throw error;
    } finally {
      this.activeOps -= 1;
      this.scheduleIdleIfDone();
    }
  }

  // session/load replays updates without an RPC id. Keep one collector active
  // at a time, while allowing foreground loads to run alongside a slow session/list.
  query<T>(options: {
    request: (session: AcpSession) => Promise<T>;
    onUpdate?: AcpSessionOptions["onUpdate"];
  }): Promise<T> {
    clearTimeout(this.idleTimer);
    this.activeOps += 1;
    const result = this.loadQueue.then(async () => {
      if (clients.get(this.key) !== this) throw new Error("ACP history client closed");
      const session = (this.session ??= this.createSession());
      this.onUpdate = options.onUpdate;
      try {
        return await options.request(session);
      } catch (error) {
        if (error instanceof AcpRpcError && error.code === -32000) this.snapshot = [];
        // A timed-out load can still emit updates. Never reuse that transport.
        this.stopSession();
        throw error;
      } finally {
        this.onUpdate = undefined;
      }
    });
    const finished = () => {
      this.activeOps -= 1;
      if (this.loadQueue === tail) this.scheduleIdleIfDone();
    };
    const tail = result.then(finished, finished);
    this.loadQueue = tail;
    return result;
  }

  async scan(): Promise<NativeHistorySession[]> {
    const provider = this.provider;
    this.refresh ??= this.runList()
      .then((sessions) => {
        this.snapshot = historyRecords(provider, sessions);
        return this.snapshot;
      })
      .catch((error) => {
        if (!(error instanceof AcpRpcError && error.code === -32000)) {
          serviceLogger.debug({ provider, error: String(error) }, "ACP history unavailable");
        }
        return this.snapshot;
      })
      .finally(() => {
        this.refresh = undefined;
      });

    // The Web catalog request has a 10s deadline shared by all providers.
    // Bound only this wait, leaving the refresh alive for subsequent requests.
    let timer: NodeJS.Timeout | undefined;
    const fallback = new Promise<NativeHistorySession[]>((resolve) => {
      timer = setTimeout(() => {
        serviceLogger.info(
          { provider, cachedCount: this.snapshot.length, budgetMs: SCAN_BUDGET_MS },
          "ACP history scan continuing in background, returning cached sessions",
        );
        resolve(this.snapshot);
      }, SCAN_BUDGET_MS).unref();
    });
    try {
      return await Promise.race([this.refresh, fallback]);
    } finally {
      clearTimeout(timer);
    }
  }

  private stopSession(): void {
    const session = this.session;
    if (!session) return;
    this.session = undefined;
    const stopped = session
      .stop(200)
      .catch((error) => {
        serviceLogger.warn({ provider: this.provider, error: String(error) }, "ACP stop failed");
      })
      .finally(() => stopping.delete(stopped));
    stopping.add(stopped);
  }

  close(): void {
    clearTimeout(this.idleTimer);
    clients.delete(this.key);
    this.stopSession();
  }
}

function historyClient(provider: AcpHistoryProvider, env: NodeJS.ProcessEnv): AcpHistoryClient {
  // Provider env is rebuilt on each request. Include credentials and config
  // overrides in the identity without storing their raw values in map keys.
  const key = `${provider}:${hash("sha256", JSON.stringify(env, Object.keys(env).sort()))}`;
  let client = clients.get(key);
  if (!client) {
    client = new AcpHistoryClient(key, provider, { ...env });
    clients.set(key, client);
  }
  return client;
}

export async function closeAcpHistoryClients(): Promise<void> {
  for (const client of clients.values()) client.close();
  idleSnapshots.clear();
  // Also wait for idle eviction or a failed query already stopping a process.
  await Promise.all(stopping);
}

export function scanAcpHistory(
  provider: AcpHistoryProvider,
  env: NodeJS.ProcessEnv,
): Promise<NativeHistorySession[]> {
  return historyClient(provider, env).scan();
}

function historyRecords(provider: AcpHistoryProvider, sessions: unknown[]): NativeHistorySession[] {
  return sessions.flatMap((value) => {
    const session = asRecord(value);
    if (typeof session?.sessionId !== "string" || typeof session.cwd !== "string") return [];
    const updatedAt = typeof session.updatedAt === "string" ? Date.parse(session.updatedAt) : 0;
    return [
      {
        provider,
        id: session.sessionId,
        projectDir:
          provider === "antigravity" ? normalizeAntigravityHistoryCwd(session.cwd) : session.cwd,
        title: typeof session.title === "string" ? session.title : undefined,
        updatedAt,
        kind: "unknown",
        hasConversation: true,
      },
    ];
  });
}

export async function readAntigravityMessages(
  sessionId: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<SessionHistoryMessage[]> {
  if (!SAFE_SESSION_ID_PATTERN.test(sessionId)) return [];
  const messages: SessionHistoryMessage[] = [];
  const toolStates = new Map<string, AcpToolState>();
  const unfinished = new Set<number>();
  const toolMessageIndexes = new Map<string, number>();
  let chunkRole: "user" | "assistant" | undefined;
  const onUpdate: AcpSessionOptions["onUpdate"] = (params) => {
    if (params.sessionId !== sessionId) return;
    const update = asRecord(params.update);
    const type = update?.sessionUpdate;
    if (
      type === "turn_completed" ||
      type === "turn_cancelled" ||
      type === "turn_failed" ||
      (type === "user_message_chunk" && unfinished.size)
    ) {
      for (const index of unfinished) {
        const message = messages[index];
        if (message?.role === "activity") {
          message.status =
            type === "turn_failed" ||
            type === "turn_cancelled" ||
            update?.status === "failed" ||
            update?.error
              ? "error"
              : "done";
        }
      }
      unfinished.clear();
      chunkRole = undefined;
      if (type !== "user_message_chunk") return;
    }
    if (update && (type === "tool_call" || type === "tool_call_update")) {
      chunkRole = undefined;
      const tool = mergeToolState(
        typeof update.toolCallId === "string" ? toolStates.get(update.toolCallId) : undefined,
        update,
      );
      if (!tool) return;
      const index = toolMessageIndexes.get(tool.toolCallId) ?? messages.length;
      const prior = messages[index];
      const name = toolName(tool, "Antigravity Tool");
      const parameters = toolParameters(tool);
      const outcome = isTerminalToolStatus(tool.status)
        ? historyOutcome("acp", tool.status !== "completed", tool.rawOutput, tool.content)
        : { status: prior?.role === "activity" ? prior.status : ("running" as const) };
      messages[index] = {
        role: "activity",
        text: summarizeToolActivity(name, parameters),
        toolId: tool.toolCallId,
        toolName: name,
        parameters,
        ...outcome,
        ...(prior?.role === "activity" && prior.denied
          ? { status: "error", denied: true, output: undefined }
          : {}),
      };
      if (outcome.status === "running") unfinished.add(index);
      else unfinished.delete(index);
      toolMessageIndexes.set(tool.toolCallId, index);
      toolStates.set(tool.toolCallId, tool);
      return;
    }
    if (type !== "user_message_chunk" && type !== "agent_message_chunk") return;
    const content = asRecord(update?.content);
    if (content?.type !== "text" || typeof content.text !== "string" || !content.text) return;
    const role = type === "user_message_chunk" ? "user" : "assistant";
    const previous = messages.at(-1);
    if (previous?.role === role && chunkRole === role) {
      previous.text += content.text;
    } else {
      messages.push({ role, text: content.text });
    }
    chunkRole = role;
  };

  await historyClient("antigravity", env).query({
    request: (session) => session.loadHistory(sessionId, cwd),
    onUpdate,
  });
  return messages.map(acpHistoryMessage);
}
