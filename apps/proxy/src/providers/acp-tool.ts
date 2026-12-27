import { validToolCallId } from "@dev-anywhere/shared";

export interface AcpToolState {
  toolCallId: string;
  name?: string;
  title?: string;
  kind?: string;
  status?: string;
  content?: unknown[];
  locations?: unknown[];
  rawInput?: unknown;
  args?: unknown;
  rawOutput?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

export function toolName(tool: AcpToolState, fallback: string): string {
  if (tool.name) return tool.name;
  switch (tool.kind) {
    case "read":
      return "Read";
    case "edit":
      return "Edit";
    case "delete":
      return "Delete";
    case "move":
      return "Move";
    case "search":
      return "Search";
    case "execute":
      return "Bash";
    case "think":
      return "Think";
    case "fetch":
      return "Fetch";
    case "switch_mode":
      return "SwitchMode";
    default:
      return tool.title || fallback;
  }
}

export function toolParameters(tool: AcpToolState): Record<string, unknown> {
  const raw = isRecord(tool.rawInput) ? tool.rawInput : tool.args;
  const parameters: Record<string, unknown> = isRecord(raw)
    ? { ...raw }
    : tool.rawInput === undefined
      ? {}
      : { input: tool.rawInput };
  if (tool.title && !hasOwn(parameters, "title")) parameters.title = tool.title;
  if (tool.kind && !hasOwn(parameters, "kind")) parameters.kind = tool.kind;
  if (tool.locations?.length && !hasOwn(parameters, "locations")) {
    parameters.locations = tool.locations;
  }
  return parameters;
}

export function toolResult(tool: AcpToolState): unknown {
  if (tool.rawOutput !== undefined) return tool.rawOutput;
  if (tool.content !== undefined) return tool.content;
  return tool.status ?? "completed";
}

export function mergeToolState(
  previous: AcpToolState | undefined,
  update: Record<string, unknown>,
): AcpToolState | null {
  const toolCallId = validToolCallId(update.toolCallId ?? previous?.toolCallId);
  if (!toolCallId) return null;
  const next: AcpToolState = previous ? { ...previous } : { toolCallId };
  const stringFields = ["name", "title", "kind", "status"] as const;
  for (const field of stringFields) {
    if (!hasOwn(update, field)) continue;
    if (field === "status" && isTerminalToolStatus(previous?.status)) continue;
    const value = update[field];
    if (typeof value === "string" && value) next[field] = value;
    else delete next[field];
  }
  const arrayFields = ["content", "locations"] as const;
  for (const field of arrayFields) {
    if (!hasOwn(update, field)) continue;
    const value = update[field];
    if (Array.isArray(value)) next[field] = value;
    else delete next[field];
  }
  for (const field of ["rawInput", "rawOutput", "args"] as const) {
    if (!hasOwn(update, field)) continue;
    const value = update[field];
    if (value === null || value === undefined) delete next[field];
    else next[field] = value;
  }
  return next;
}

export function isTerminalToolStatus(status: unknown): boolean {
  return (
    status === "completed" || status === "failed" || status === "cancelled" || status === "canceled"
  );
}
