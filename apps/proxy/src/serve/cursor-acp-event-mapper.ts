import {
  isTerminalToolStatus,
  mergeToolState,
  toolName,
  toolParameters,
  toolResult,
  type AcpToolState,
} from "../providers/acp-tool.js";
import { acpPromptResult } from "./acp-prompt-result.js";
import { acpCommands } from "../providers/acp-session-controls.js";
import {
  buildMessage,
  validToolCallId,
  serializeControl,
  type CommandEntry,
  type CursorSessionUi,
  type MessageEnvelope,
} from "@dev-anywhere/shared";

type MappedCursorAcpEvent =
  | { kind: "assistant_text"; text: string }
  | { kind: "envelope"; envelope: MessageEnvelope }
  | {
      kind: "control";
      raw: string;
      notifyTurnResult: boolean;
      completeAssistant?: boolean;
      providerCommands?: CommandEntry[];
    }
  | { kind: "unknown_update"; updateType: string };

const KNOWN_IGNORED_UPDATES = new Set([
  "config_option_update",
  "current_mode_update",
  "plan",
  "plan_removed",
  "plan_update",
  "session_info_update",
  "usage_update",
  "user_message_chunk",
]);
const COMPLETED_TOOL_ID_LIMIT = 512;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function contentText(content: unknown): string {
  if (!isRecord(content) || content.type !== "text") return "";
  return typeof content.text === "string" ? content.text : "";
}

function eventParams(event: Record<string, unknown>): Record<string, unknown> {
  return isRecord(event.params) ? event.params : {};
}

function cursorTodos(
  value: unknown,
): NonNullable<Extract<CursorSessionUi, { kind: "todos" }>["todos"]> {
  if (!Array.isArray(value)) return [];
  return value.flatMap((candidate) => {
    if (
      !isRecord(candidate) ||
      typeof candidate.id !== "string" ||
      typeof candidate.content !== "string"
    ) {
      return [];
    }
    const status =
      candidate.status === "pending" ||
      candidate.status === "in_progress" ||
      candidate.status === "completed" ||
      candidate.status === "cancelled"
        ? candidate.status
        : "pending";
    return [{ id: candidate.id, content: candidate.content, status }];
  });
}

function uiControl(sessionId: string, payload: CursorSessionUi): MappedCursorAcpEvent {
  return {
    kind: "control",
    raw: serializeControl({
      type: "cursor_session_ui",
      sessionId,
      payload,
    }),
    notifyTurnResult: false,
    completeAssistant: false,
  };
}

/** Maps Cursor ACP notifications into the existing JSON-chat wire protocol. */
export class CursorAcpEventMapper {
  private readonly toolsBySession = new Map<string, Map<string, AcpToolState>>();
  private readonly completedToolIdsBySession = new Map<string, Set<string>>();

  clearSession(sessionId: string): void {
    this.toolsBySession.delete(sessionId);
    this.completedToolIdsBySession.delete(sessionId);
  }

  clear(): void {
    this.toolsBySession.clear();
    this.completedToolIdsBySession.clear();
  }

  finishTurn(sessionId: string): void {
    this.toolsBySession.delete(sessionId);
  }

  map(sessionId: string, seq: number, event: Record<string, unknown>): MappedCursorAcpEvent[] {
    const method = typeof event.method === "string" ? event.method : "";
    const params = eventParams(event);
    const toolCallId = validToolCallId(params.toolCallId);

    if (method === "session/prompt/result" || method === "session/prompt/error") {
      this.finishTurn(sessionId);
      return acpPromptResult(sessionId, seq, "Cursor", method, params);
    }

    if (method === "cursor/update_todos") {
      const todos = cursorTodos(params.todos);
      if (todos.length === 0 && params.merge !== false) return [];
      return [
        uiControl(sessionId, {
          kind: "todos",
          ...(toolCallId ? { toolCallId } : {}),
          todos,
          merge: params.merge !== false,
        }),
      ];
    }

    if (method === "cursor/task") {
      const description =
        typeof params.description === "string" && params.description.trim()
          ? params.description
          : "Cursor Task";
      const toolId = toolCallId ?? `cursor-task-${seq}`;
      return [
        {
          kind: "envelope",
          envelope: buildMessage(
            "assistant_tool_use",
            sessionId,
            seq,
            {
              toolName: "Cursor Task",
              toolId,
              parameters: {
                description,
                ...(typeof params.prompt === "string" ? { prompt: params.prompt } : {}),
                ...(params.subagentType !== undefined ? { subagentType: params.subagentType } : {}),
                ...(typeof params.model === "string" ? { model: params.model } : {}),
                ...(typeof params.agentId === "string" ? { agentId: params.agentId } : {}),
                ...(typeof params.durationMs === "number" ? { durationMs: params.durationMs } : {}),
              },
            },
            "proxy",
          ),
        },
        uiControl(sessionId, {
          kind: "task",
          ...(toolCallId ? { toolCallId } : {}),
          description,
          ...(typeof params.prompt === "string" ? { prompt: params.prompt } : {}),
          ...(params.subagentType !== undefined ? { subagentType: params.subagentType } : {}),
          ...(typeof params.model === "string" ? { model: params.model } : {}),
          ...(typeof params.agentId === "string" ? { agentId: params.agentId } : {}),
          ...(typeof params.durationMs === "number" ? { durationMs: params.durationMs } : {}),
        }),
      ];
    }

    if (method === "cursor/generate_image") {
      const description =
        typeof params.description === "string" && params.description.trim()
          ? params.description
          : "Generated image";
      const toolId = toolCallId ?? `cursor-image-${seq}`;
      const filePath = typeof params.filePath === "string" ? params.filePath : undefined;
      return [
        {
          kind: "envelope",
          envelope: buildMessage(
            "assistant_tool_use",
            sessionId,
            seq,
            {
              toolName: "GenerateImage",
              toolId,
              parameters: {
                description,
                ...(filePath ? { filePath } : {}),
                ...(Array.isArray(params.referenceImagePaths)
                  ? { referenceImagePaths: params.referenceImagePaths }
                  : {}),
              },
            },
            "proxy",
          ),
        },
        ...(filePath
          ? [
              {
                kind: "envelope" as const,
                envelope: buildMessage(
                  "tool_result",
                  sessionId,
                  seq,
                  { toolId, result: filePath, isError: false },
                  "proxy",
                ),
              },
            ]
          : []),
        uiControl(sessionId, {
          kind: "image",
          ...(toolCallId ? { toolCallId } : {}),
          description,
          ...(filePath ? { filePath } : {}),
          ...(Array.isArray(params.referenceImagePaths)
            ? {
                referenceImagePaths: params.referenceImagePaths.filter(
                  (path): path is string => typeof path === "string",
                ),
              }
            : {}),
        }),
      ];
    }

    if (method !== "session/update") return [];
    const update = isRecord(params.update) ? params.update : null;
    if (!update) return [];
    const updateType = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";

    if (updateType === "agent_message_chunk") {
      const text = contentText(update.content);
      return text ? [{ kind: "assistant_text", text }] : [];
    }

    if (updateType === "agent_thought_chunk") {
      const text = contentText(update.content);
      return text
        ? [
            {
              kind: "envelope",
              envelope: buildMessage("thinking", sessionId, seq, { text }, "proxy"),
            },
          ]
        : [];
    }

    if (updateType === "tool_call" || updateType === "tool_call_update") {
      return this.mapToolUpdate(sessionId, seq, update, updateType === "tool_call");
    }

    if (updateType === "available_commands_update") {
      const commands = acpCommands(update, "cursor");
      return [
        {
          kind: "control",
          raw: serializeControl({
            type: "command_list_push",
            sessionId,
            commands,
          }),
          notifyTurnResult: false,
          completeAssistant: false,
          providerCommands: commands,
        },
      ];
    }

    if (KNOWN_IGNORED_UPDATES.has(updateType)) return [];
    return [{ kind: "unknown_update", updateType: updateType || "<missing>" }];
  }

  private mapToolUpdate(
    sessionId: string,
    seq: number,
    update: Record<string, unknown>,
    isInitial: boolean,
  ): MappedCursorAcpEvent[] {
    const sessionTools = this.toolsBySession.get(sessionId) ?? new Map<string, AcpToolState>();
    this.toolsBySession.set(sessionId, sessionTools);
    const toolCallId = typeof update.toolCallId === "string" ? update.toolCallId : "";
    if (!toolCallId) return [];
    const completedToolIds = this.completedToolIdsBySession.get(sessionId) ?? new Set<string>();
    this.completedToolIdsBySession.set(sessionId, completedToolIds);
    if (completedToolIds.has(toolCallId)) return [];
    const previous = sessionTools.get(toolCallId);
    const tool = mergeToolState(previous, update);
    if (!tool) return [];
    sessionTools.set(toolCallId, tool);

    const mapped: MappedCursorAcpEvent[] = [];
    const hasPresentationUpdate = ["name", "title", "kind", "rawInput", "args", "locations"].some(
      (field) => hasOwn(update, field),
    );
    if (isInitial || !previous || hasPresentationUpdate) {
      mapped.push({
        kind: "envelope",
        envelope: buildMessage(
          "assistant_tool_use",
          sessionId,
          seq,
          {
            toolName: toolName(tool, "Cursor Tool"),
            toolId: tool.toolCallId,
            parameters: toolParameters(tool),
          },
          "proxy",
        ),
      });
    }

    if (isTerminalToolStatus(tool.status)) {
      mapped.push({
        kind: "envelope",
        envelope: buildMessage(
          "tool_result",
          sessionId,
          seq,
          {
            toolId: tool.toolCallId,
            result: toolResult(tool),
            isError: tool.status !== "completed",
          },
          "proxy",
        ),
      });
      sessionTools.delete(toolCallId);
      completedToolIds.add(toolCallId);
      if (completedToolIds.size > COMPLETED_TOOL_ID_LIMIT) {
        const oldest = completedToolIds.values().next().value;
        if (oldest !== undefined) completedToolIds.delete(oldest);
      }
    }
    return mapped;
  }
}
