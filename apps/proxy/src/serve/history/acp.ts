import {
  isTerminalToolStatus,
  mergeToolState,
  toolName,
  toolParameters,
  type AcpToolState,
} from "../../providers/acp-tool.js";
import { historyOutcome } from "./tool-outcome.js";
import { acpHistoryMessage } from "./compact.js";
import { homedir } from "node:os";
import { summarizeToolActivity, type SessionHistoryMessage } from "@dev-anywhere/shared";
import { AcpRpcError, AcpSession } from "../../providers/acp-session.js";
import { normalizeAntigravityHistoryCwd } from "../../providers/antigravity.js";
import { serviceLogger } from "../../common/logger.js";
import { asRecord } from "./files.js";
import { SAFE_SESSION_ID_PATTERN, type NativeHistorySession } from "./types.js";

type AcpHistoryProvider = "antigravity" | "grok";

export async function scanAcpHistory(
  provider: AcpHistoryProvider,
  env: NodeJS.ProcessEnv,
): Promise<NativeHistorySession[]> {
  const client = new AcpSession({
    provider,
    cwd: homedir(),
    env,
    // agy may spend several seconds opening its credential store on a cold start.
    requestTimeoutMs: 6_000,
  });
  try {
    const sessions = await client.listSessions();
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
  } catch (error) {
    if (!(error instanceof AcpRpcError && error.code === -32000)) {
      serviceLogger.debug({ provider, error: String(error) }, "ACP history unavailable");
    }
    return [];
  }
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
  const client = new AcpSession({
    provider: "antigravity",
    cwd,
    env,
    onUpdate: (params) => {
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
    },
  });
  await client.loadHistory(sessionId);
  return messages.map(acpHistoryMessage);
}
