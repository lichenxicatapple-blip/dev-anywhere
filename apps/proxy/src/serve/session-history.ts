import { readdir, lstat, access, open, readFile } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import {
  redactToolText,
  summarizeToolActivity,
  validToolCallId,
  type ProviderId,
  type SessionHistoryMessage,
} from "@dev-anywhere/shared";
import { collectJsonlFiles, collectFilesNamed } from "./history/files.js";
import { acpHistoryMessage, COMPACT_HISTORY_MARKER } from "./history/compact.js";
import { historyOutcome, type HistoryOutcome } from "./history/tool-outcome.js";
import { readAntigravityMessages } from "./history/acp.js";
import { readCursorConversationRecords } from "./history/cursor.js";
import { readGrokHistoryMessages } from "./history/grok.js";
import { claudeProjectsDir, codexSessionsDir, kimiSessionsDir } from "./history/paths.js";
import { readCodexSessionId } from "./history/codex.js";
import {
  normalizeHistoryTitle,
  isClaudeContinuationSummary,
  isCodexInjectedContextBlock,
} from "./history/title.js";
import { SAFE_SESSION_ID_PATTERN } from "./history/types.js";

async function readKimiSessionState(filePath: string): Promise<Record<string, unknown> | null> {
  try {
    return asRecord(JSON.parse(await readFile(filePath, "utf8")));
  } catch {
    return null;
  }
}

type WithoutCursor<T> = T extends unknown ? Omit<T, "cursor"> : never;
type SessionMessage = SessionHistoryMessage;
type UnpositionedSessionMessage = WithoutCursor<SessionHistoryMessage>;
interface ExtractedMessage {
  kind: "message";
  message: UnpositionedSessionMessage;
  codex?: {
    source: "response_item" | "event_msg";
    id?: string;
    turnId?: string;
    phase?: string;
    skillInput?: string;
  };
}
type ExtractedHistoryItem =
  | ExtractedMessage
  | { kind: "tool-result"; toolId: string; outcome: HistoryOutcome }
  | { kind: "turn-end"; status: "done" | "error" };

interface SessionMessagesPage {
  messages: SessionMessage[];
  hasMore: boolean;
  nextBefore?: string;
}

interface SessionMessagesPageOptions {
  limit?: number;
  before?: string;
  cwd?: string;
  providerEnv?: NodeJS.ProcessEnv;
}

const DEFAULT_HISTORY_PAGE_LIMIT = 50;
const MAX_HISTORY_PAGE_LIMIT = 200;
const HISTORY_READ_CHUNK_BYTES = 64 * 1024;
const HISTORY_CURSOR_PREFIX = "b:";
const CURSOR_INDEX_PREFIX = "i:";
const ANSI_ESCAPE_PATTERN = new RegExp(`${String.fromCharCode(27)}\\[[0-?]*[ -/]*[@-~]`, "g");

function normalizeHistoryPageLimit(limit: unknown): number {
  if (typeof limit !== "number" || !Number.isFinite(limit)) return DEFAULT_HISTORY_PAGE_LIMIT;
  return Math.max(1, Math.min(MAX_HISTORY_PAGE_LIMIT, Math.floor(limit)));
}

function encodeHistoryCursor(offset: number, itemIndex = 0): string {
  const base = `${HISTORY_CURSOR_PREFIX}${Math.max(0, Math.floor(offset))}`;
  return itemIndex > 0 ? `${base}:${itemIndex}` : base;
}

function encodeCursorIndexCursor(index: number): string {
  return `${CURSOR_INDEX_PREFIX}${Math.max(0, Math.floor(index))}`;
}

function decodeCursorIndexCursor(cursor: string | undefined, length: number): number {
  if (!cursor || !cursor.startsWith(CURSOR_INDEX_PREFIX)) return length;
  const parsed = Number(cursor.slice(CURSOR_INDEX_PREFIX.length));
  if (!Number.isInteger(parsed) || parsed < 0) return length;
  return Math.min(parsed, length);
}

function decodeHistoryCursor(cursor: string | undefined, fileSize: number): number {
  if (!cursor) return fileSize;
  const raw = cursor.startsWith(HISTORY_CURSOR_PREFIX)
    ? cursor.slice(HISTORY_CURSOR_PREFIX.length)
    : cursor;
  const parsed = Number(raw.match(/^\d+/u)?.[0]);
  if (!Number.isInteger(parsed) || parsed < 0) return fileSize;
  return Math.min(parsed, fileSize);
}

async function findClaudeSessionFile(claudeSessionId: string): Promise<string | null> {
  if (!SAFE_SESSION_ID_PATTERN.test(claudeSessionId)) return null;

  let projectDirs: string[];
  try {
    projectDirs = await readdir(claudeProjectsDir());
  } catch {
    return null;
  }

  for (const encodedDir of projectDirs) {
    const filePath = join(claudeProjectsDir(), encodedDir, `${claudeSessionId}.jsonl`);
    try {
      await access(filePath);
      return filePath;
    } catch {
      continue;
    }
  }

  return null;
}

async function findCodexSessionFile(codexSessionId: string): Promise<string | null> {
  if (!SAFE_SESSION_ID_PATTERN.test(codexSessionId)) return null;

  const files = await collectJsonlFiles(codexSessionsDir());
  const filenameMatch = files.find((filePath) => filePath.endsWith(`${codexSessionId}.jsonl`));
  if (filenameMatch) return filenameMatch;

  for (const filePath of files) {
    try {
      const id = await readCodexSessionId(filePath);
      if (id === codexSessionId) return filePath;
    } catch {
      continue;
    }
  }

  return null;
}

async function findSessionFile(sessionId: string, provider?: ProviderId): Promise<string | null> {
  if (provider === "cursor" || provider === "antigravity" || provider === "grok") return null;
  if (provider === "claude") return findClaudeSessionFile(sessionId);
  if (provider === "codex") return findCodexSessionFile(sessionId);
  if (provider === "kimi") return findKimiSessionFile(sessionId);
  return (await findClaudeSessionFile(sessionId)) ?? (await findCodexSessionFile(sessionId));
}

async function findKimiSessionFile(kimiSessionId: string): Promise<string | null> {
  if (!SAFE_SESSION_ID_PATTERN.test(kimiSessionId)) return null;
  const stateFiles = await collectFilesNamed(kimiSessionsDir(), "state.json");
  for (const stateFile of stateFiles) {
    const state = await readKimiSessionState(stateFile);
    if (state?.id !== kimiSessionId) continue;
    const wireFile = join(stateFile.slice(0, -"state.json".length), "agents", "main", "wire.jsonl");
    try {
      const wireStat = await lstat(wireFile);
      if (wireStat.isSymbolicLink() || !wireStat.isFile()) continue;
      return wireFile;
    } catch {
      continue;
    }
  }
  return null;
}

function historyTimestamp(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string") return undefined;
  const timestamp = new Date(value).getTime();
  return Number.isFinite(timestamp) ? timestamp : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseToolInput(value: unknown): Record<string, unknown> {
  const direct = asRecord(value);
  if (direct) return direct;
  if (typeof value !== "string") return {};
  try {
    return asRecord(JSON.parse(value)) ?? {};
  } catch {
    return {};
  }
}

function normalizeHistoryToolName(name: string): string {
  switch (name) {
    case "exec_command":
    case "shell":
    case "shell_command":
      return "Bash";
    case "apply_patch":
      return "Patch";
    case "read_file":
      return "Read";
    case "write_file":
      return "Write";
    case "search_query":
      return "WebSearch";
    case "view_image":
      return "ViewImage";
    case "update_plan":
      return "TodoWrite";
    case "web__run":
      return "Web";
    default:
      return name;
  }
}

interface NormalizedHistoryToolCall {
  toolName: string;
  parameters: Record<string, unknown>;
}

function decodeJavascriptStringLiteral(
  source: string,
  options?: { allowInterpolation?: boolean },
): string | null {
  const quote = source[0];
  if ((quote !== '"' && quote !== "'" && quote !== "`") || source.at(-1) !== quote) return null;

  let result = "";
  for (let index = 1; index < source.length - 1; index += 1) {
    const character = source[index];
    if (
      quote === "`" &&
      !options?.allowInterpolation &&
      character === "$" &&
      source[index + 1] === "{"
    ) {
      return null;
    }
    if (character !== "\\") {
      result += character;
      continue;
    }
    index += 1;
    if (index >= source.length - 1) return null;
    const escaped = source[index];
    switch (escaped) {
      case "n":
        result += "\n";
        break;
      case "r":
        result += "\r";
        break;
      case "t":
        result += "\t";
        break;
      case "b":
        result += "\b";
        break;
      case "f":
        result += "\f";
        break;
      case "v":
        result += "\v";
        break;
      case "0":
        result += "\0";
        break;
      case "\n":
        break;
      case "\r":
        if (source[index + 1] === "\n") index += 1;
        break;
      default:
        result += escaped;
        break;
    }
  }
  return result;
}

function findJavascriptStringLiteralEnd(source: string, start: number): number | null {
  const quote = source[start];
  if (quote !== '"' && quote !== "'" && quote !== "`") return null;
  let escaped = false;
  for (let index = start + 1; index < source.length; index += 1) {
    const character = source[index];
    if (escaped) {
      escaped = false;
    } else if (character === "\\") {
      escaped = true;
    } else if (character === quote) {
      return index + 1;
    }
  }
  return null;
}

function findJavascriptValueEnd(source: string, start: number): number {
  const stack: string[] = [];
  let quote = "";
  let escaped = false;

  for (let index = start; index < source.length; index += 1) {
    const character = source[index];
    if (quote) {
      if (escaped) {
        escaped = false;
      } else if (character === "\\") {
        escaped = true;
      } else if (character === quote) {
        quote = "";
      }
      continue;
    }
    if (character === '"' || character === "'" || character === "`") {
      quote = character;
      continue;
    }
    if (character === "{" || character === "[" || character === "(") {
      stack.push(character);
      continue;
    }
    if (character === "}" || character === "]" || character === ")") {
      if (stack.length === 0) return index;
      stack.pop();
      continue;
    }
    if ((character === "," || character === ";") && stack.length === 0) return index;
  }
  return source.length;
}

function parseJavascriptPrimitive(source: string): unknown {
  const value = source.trim();
  const stringValue = decodeJavascriptStringLiteral(value);
  if (stringValue !== null) return stringValue;
  if (value.startsWith("[")) {
    const arrayValue = parseJavascriptArrayLiteral(value, 0);
    if (arrayValue) return arrayValue;
  }
  if (value.startsWith("{")) {
    const objectValue = parseJavascriptObjectLiteral(value, 0);
    if (objectValue) return objectValue;
  }
  if (value === "true") return true;
  if (value === "false") return false;
  if (value === "null") return null;
  if (/^-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/iu.test(value)) return Number(value);
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

function parseJavascriptArrayLiteral(source: string, start: number): unknown[] | null {
  let index = start;
  while (/\s/u.test(source[index] ?? "")) index += 1;
  if (source[index] !== "[") return null;
  index += 1;
  const result: unknown[] = [];

  while (index < source.length) {
    while (/[\s,]/u.test(source[index] ?? "")) index += 1;
    if (source[index] === "]") return result;
    const valueEnd = findJavascriptValueEnd(source, index);
    result.push(parseJavascriptPrimitive(source.slice(index, valueEnd)));
    index = valueEnd;
    if (source[index] === "]") return result;
    if (source[index] !== ",") return null;
    index += 1;
  }
  return null;
}

function parseJavascriptObjectLiteral(
  source: string,
  start: number,
): Record<string, unknown> | null {
  let index = start;
  while (/\s/u.test(source[index] ?? "")) index += 1;
  if (source[index] !== "{") return null;
  index += 1;
  const result: Record<string, unknown> = {};

  while (index < source.length) {
    while (/[\s,]/u.test(source[index] ?? "")) index += 1;
    if (source[index] === "}") return result;

    let key: string;
    if (source[index] === '"' || source[index] === "'") {
      const keyEnd = findJavascriptStringLiteralEnd(source, index);
      if (keyEnd === null) return null;
      const decodedKey = decodeJavascriptStringLiteral(source.slice(index, keyEnd));
      if (decodedKey === null) return null;
      key = decodedKey;
      index = keyEnd;
    } else {
      const keyMatch = source.slice(index).match(/^[$A-Z_a-z][$\w]*/u);
      if (!keyMatch) return null;
      key = keyMatch[0];
      index += key.length;
    }
    while (/\s/u.test(source[index] ?? "")) index += 1;
    if (source[index] === "," || source[index] === "}") {
      result[key] = undefined;
      if (source[index] === "}") return result;
      index += 1;
      continue;
    }
    if (source[index] !== ":") return null;
    index += 1;
    while (/\s/u.test(source[index] ?? "")) index += 1;
    const valueEnd = findJavascriptValueEnd(source, index);
    result[key] = parseJavascriptPrimitive(source.slice(index, valueEnd));
    index = valueEnd;
    if (source[index] === "}") return result;
    if (source[index] !== ",") return null;
    index += 1;
  }
  return null;
}

function resolveJavascriptVariable(input: string, variableName: string): unknown {
  if (!/^[$A-Z_a-z][$\w]*$/u.test(variableName)) return undefined;
  const assignment = new RegExp(`\\b(?:const|let|var)\\s+${variableName}\\s*=\\s*`, "u").exec(
    input,
  );
  if (assignment?.index === undefined) return undefined;
  const valueStart = assignment.index + assignment[0].length;
  const valueEnd =
    findJavascriptStringLiteralEnd(input, valueStart) ?? findJavascriptValueEnd(input, valueStart);
  return parseJavascriptPrimitive(input.slice(valueStart, valueEnd));
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function batchCommands(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (Array.isArray(item)) {
      const command = item.find((entry, index) => index > 0 && typeof entry === "string");
      return typeof command === "string" ? [command] : [];
    }
    const record = asRecord(item);
    const command = record && (record.command ?? record.cmd);
    return typeof command === "string" ? [command] : [];
  });
}

function findJavascriptToolCall(
  source: string,
): { toolName: string; argumentsStart: number } | null {
  let quote = "";
  let escaped = false;

  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    if (quote) {
      if (escaped) {
        escaped = false;
      } else if (character === "\\") {
        escaped = true;
      } else if (character === quote) {
        quote = "";
      }
      continue;
    }
    if (character === '"' || character === "'" || character === "`") {
      quote = character;
      continue;
    }
    if (source.startsWith("//", index)) {
      const newline = source.indexOf("\n", index + 2);
      if (newline < 0) return null;
      index = newline;
      continue;
    }
    if (source.startsWith("/*", index)) {
      const commentEnd = source.indexOf("*/", index + 2);
      if (commentEnd < 0) return null;
      index = commentEnd + 1;
      continue;
    }
    if (!source.startsWith("tools.", index)) continue;
    const nameStart = index + "tools.".length;
    const nameMatch = source.slice(nameStart).match(/^[$A-Z_a-z][$\w]*/u);
    if (!nameMatch) continue;
    let argumentsStart = nameStart + nameMatch[0].length;
    while (/\s/u.test(source[argumentsStart] ?? "")) argumentsStart += 1;
    if (source[argumentsStart] !== "(") continue;
    return { toolName: nameMatch[0], argumentsStart: argumentsStart + 1 };
  }
  return null;
}

function decodeCodexExecInput(input: string): NormalizedHistoryToolCall | null {
  const call = findJavascriptToolCall(input);
  if (!call) return null;
  const { argumentsStart, toolName: nestedToolName } = call;
  const argumentEnd = findJavascriptValueEnd(input, argumentsStart);
  const argument = input.slice(argumentsStart, argumentEnd).trim();
  let parameters = parseJavascriptObjectLiteral(input, argumentsStart);
  if (!parameters && /^[$A-Z_a-z][$\w]*$/u.test(argument)) {
    parameters = asRecord(resolveJavascriptVariable(input, argument));
  }

  if (nestedToolName === "apply_patch") {
    let content = typeof parameters?.content === "string" ? parameters.content : "";
    if (!content) {
      const direct = decodeJavascriptStringLiteral(argument, { allowInterpolation: true });
      if (typeof direct === "string") content = direct;
    }
    if (!content && /^[$A-Z_a-z][$\w]*$/u.test(argument)) {
      const assignment = new RegExp(`\\b(?:const|let|var)\\s+${argument}\\s*=\\s*`, "u").exec(
        input,
      );
      if (assignment?.index !== undefined) {
        const valueStart = assignment.index + assignment[0].length;
        const valueEnd =
          findJavascriptStringLiteralEnd(input, valueStart) ??
          findJavascriptValueEnd(input, valueStart);
        const value = parseJavascriptPrimitive(input.slice(valueStart, valueEnd));
        if (typeof value === "string") content = value;
      }
    }
    if (!content) return { toolName: "Patch", parameters: {} };
    const paths = Array.from(
      content.matchAll(/^\*\*\* (?:Add|Delete|Update) File: (.+)$/gmu),
      (match) => match[1],
    );
    return {
      toolName: "Patch",
      parameters: {
        content,
        ...(paths.length ? { file_path: paths[0], paths } : {}),
      },
    };
  }

  if (nestedToolName === "exec_command" && !parameters) {
    const commands = batchCommands(resolveJavascriptVariable(input, "cmds"));
    if (commands.length > 0) return { toolName: "BashBatch", parameters: { commands } };
    return { toolName: "Bash", parameters: {} };
  }

  if (!parameters) {
    return { toolName: normalizeHistoryToolName(nestedToolName), parameters: {} };
  }

  if (nestedToolName === "exec_command") {
    const command = typeof parameters.cmd === "string" ? parameters.cmd : "";
    if (!command) {
      const commands = batchCommands(resolveJavascriptVariable(input, "cmds"));
      if (commands.length > 0) return { toolName: "BashBatch", parameters: { commands } };
      return { toolName: "Bash", parameters: {} };
    }
    const normalized: Record<string, unknown> = { ...parameters, command };
    delete normalized.cmd;
    return { toolName: "Bash", parameters: normalized };
  }

  if (nestedToolName === "write_stdin") {
    const chars = typeof parameters.chars === "string" ? parameters.chars : "";
    return {
      toolName: chars ? "ProcessInput" : "ProcessWait",
      parameters: chars ? { ...parameters, input: chars } : parameters,
    };
  }

  if (nestedToolName === "view_image" && typeof parameters.path !== "string") {
    const paths = stringArray(resolveJavascriptVariable(input, "paths"));
    if (paths.length > 0) return { toolName: "ViewImageBatch", parameters: { paths } };
  }

  if (nestedToolName === "update_plan" && parameters.plan === undefined) {
    const plan = resolveJavascriptVariable(input, "plan");
    return {
      toolName: "TodoWrite",
      parameters: plan === undefined ? {} : { plan },
    };
  }

  return { toolName: normalizeHistoryToolName(nestedToolName), parameters };
}

function normalizeHistoryToolParameters(
  rawToolName: string,
  input: unknown,
): Record<string, unknown> {
  const parameters = parseToolInput(input);
  const toolName = normalizeHistoryToolName(rawToolName);
  if (toolName === "Bash" && typeof parameters.command !== "string") {
    const command = typeof parameters.cmd === "string" ? parameters.cmd : undefined;
    if (command) {
      const rest = { ...parameters };
      delete rest.cmd;
      return { ...rest, command };
    }
    if (typeof input === "string" && input.trim()) {
      try {
        JSON.parse(input);
      } catch {
        return { ...parameters, command: input };
      }
    }
  }
  if (toolName === "Patch" && typeof input === "string" && !parameters.content) {
    return { ...parameters, content: input };
  }
  return parameters;
}

function decodeCodexReplScript(input: string): NormalizedHistoryToolCall | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("{")) {
    try {
      JSON.parse(trimmed);
      return null;
    } catch {
      // Not JSON — fall through to JS REPL decoding.
    }
  }

  // 1) Stored REPL helper invocations: `await eval(load("cmd2"))(\`git status ...\`)` or `load("run")("arg")`
  const helperPattern = /(?:\beval\s*\(\s*)?\bload\s*\(\s*(["'`])([^"'`]+)\1\s*\)\s*\)?\s*\(/gu;
  const helperCalls: Array<{ helper: string; arg?: string }> = [];
  for (const match of trimmed.matchAll(helperPattern)) {
    const helper = match[2]?.trim();
    if (!helper || match.index === undefined) continue;
    const argStart = match.index + match[0].length;
    const argEnd = findJavascriptValueEnd(trimmed, argStart);
    const rawArg = trimmed.slice(argStart, argEnd).trim();
    const decodedArg = decodeJavascriptStringLiteral(rawArg);
    helperCalls.push({
      helper,
      ...(typeof decodedArg === "string" && decodedArg.trim() ? { arg: decodedArg.trim() } : {}),
    });
  }
  if (
    helperCalls.length === 1 &&
    helperCalls[0]?.arg &&
    /^(?:cmd|sh|shell|bash|exec)/iu.test(helperCalls[0].helper)
  ) {
    return { toolName: "Bash", parameters: { command: helperCalls[0].arg } };
  }
  if (helperCalls.length > 0) {
    const labels = helperCalls.map(({ helper, arg }) => {
      if (!arg) return helper;
      const singleLine = arg.replace(/\s+/gu, " ").trim();
      const preview = singleLine.length <= 48 ? singleLine : `${singleLine.slice(0, 47)}…`;
      return `${helper}(${preview})`;
    });
    const summary =
      labels.length > 2
        ? `${labels.slice(0, 2).join(", ")} 等 ${labels.length} 项`
        : labels.join(", ");
    return {
      toolName: "ToolScript",
      parameters: { summary, script: redactToolText(trimmed) },
    };
  }

  // 2) Top-level `store("name", ...)` state definition in Codex JS REPL
  const storeMatch = /^\s*store\s*\(\s*(["'`])([^"'`]+)\1/u.exec(trimmed);
  if (storeMatch?.[2]) {
    return {
      toolName: "ToolScript",
      parameters: { summary: `暂存 ${storeMatch[2].trim()}`, script: redactToolText(trimmed) },
    };
  }

  // 3) Reading stored REPL results: `text([load('a'), load('b')])`
  const loadedKeys = Array.from(
    new Set(
      Array.from(trimmed.matchAll(/\bload\s*\(\s*(["'`])([^"'`]+)\1\s*\)/gu), (m) =>
        m[2]?.trim(),
      ).filter((item): item is string => Boolean(item)),
    ),
  );
  if (loadedKeys.length > 0) {
    const summary =
      loadedKeys.length > 2
        ? `读取 ${loadedKeys.slice(0, 2).join(", ")} 等 ${loadedKeys.length} 项`
        : `读取 ${loadedKeys.join(", ")}`;
    return {
      toolName: "ToolScript",
      parameters: { summary, script: redactToolText(trimmed) },
    };
  }

  if (/\btools\./u.test(trimmed)) {
    return { toolName: "ToolScript", parameters: { script: redactToolText(trimmed) } };
  }

  // 4) Any other non-JSON JS REPL expression in `exec`
  if (
    /\b(?:await|const|let|var|for|while|return|text|image|store|load|eval|Promise)\b|=>/u.test(
      trimmed,
    )
  ) {
    const firstLine = trimmed.split(/[\r\n]+/u)[0]?.trim() ?? "";
    const summary = firstLine.length <= 72 ? firstLine : `${firstLine.slice(0, 71)}…`;
    return {
      toolName: "ToolScript",
      parameters: { ...(summary ? { summary } : {}), script: redactToolText(trimmed) },
    };
  }

  return null;
}

function normalizeHistoryToolCall(rawToolName: string, input: unknown): NormalizedHistoryToolCall {
  if (rawToolName === "exec" && typeof input === "string") {
    const decoded = decodeCodexExecInput(input);
    if (decoded) return decoded;
    const repl = decodeCodexReplScript(input);
    if (repl) return repl;
  }
  const toolName = normalizeHistoryToolName(rawToolName);
  return { toolName, parameters: normalizeHistoryToolParameters(rawToolName, input) };
}

function toolUseHistoryItem(
  toolId: string,
  rawToolName: string,
  input: unknown,
  timestamp?: number,
): ExtractedHistoryItem | null {
  if (!validToolCallId(toolId) || !rawToolName) return null;
  const { toolName, parameters } = normalizeHistoryToolCall(rawToolName, input);
  return {
    kind: "message",
    message: {
      role: "activity",
      text: summarizeToolActivity(toolName, parameters),
      toolId,
      toolName,
      parameters,
      status: "running",
      ...(timestamp !== undefined ? { timestamp } : {}),
    },
  };
}

function extractClaudeContentItems(
  role: "user" | "assistant",
  content: unknown,
  timestamp?: number,
): ExtractedHistoryItem[] {
  if (typeof content === "string") {
    const payload = extractConversationString(content);
    return payload
      ? [
          {
            kind: "message",
            message: {
              role: payload.role ?? role,
              text: payload.text,
              ...(timestamp !== undefined ? { timestamp } : {}),
            },
          },
        ]
      : [];
  }
  if (!Array.isArray(content)) return [];

  const items: ExtractedHistoryItem[] = [];
  const pushTextMessage = (payload: ConversationPayload): void => {
    const messageRole = payload.role ?? role;
    const previous = items.at(-1);
    if (
      previous?.kind === "message" &&
      previous.message.role !== "activity" &&
      previous.message.role === messageRole
    ) {
      previous.message = {
        ...previous.message,
        text: `${previous.message.text}\n${payload.text}`,
      };
      return;
    }
    items.push({
      kind: "message",
      message: {
        role: messageRole,
        text: payload.text,
        ...(timestamp !== undefined ? { timestamp } : {}),
      },
    });
  };
  for (const rawBlock of content) {
    const block = asRecord(rawBlock);
    if (!block || typeof block.type !== "string") continue;
    if (block.type === "text" && typeof block.text === "string") {
      const payload = extractConversationString(block.text);
      if (payload) pushTextMessage(payload);
      continue;
    }
    if (
      role === "assistant" &&
      block.type === "tool_use" &&
      typeof block.id === "string" &&
      typeof block.name === "string"
    ) {
      const item = toolUseHistoryItem(block.id, block.name, block.input, timestamp);
      if (item) items.push(item);
      continue;
    }
    if (role === "user" && block.type === "tool_result" && typeof block.tool_use_id === "string") {
      items.push({
        kind: "tool-result",
        toolId: block.tool_use_id,
        outcome: historyOutcome("claude", block.is_error === true, block.content),
      });
    }
  }
  return items;
}

/** Ask / Plan 模式会在用户输入前拼上 <system_reminder> 提示，这不是用户写的内容。 */
function stripCursorSystemReminders(text: string): string {
  return text.replace(/<system_reminder>[\s\S]*?<\/system_reminder>/gi, "");
}

function unwrapCursorUserText(rawText: string): string | null {
  const text = stripCursorSystemReminders(rawText);
  const query = text.match(/<user_query>\s*([\s\S]*?)\s*<\/user_query>/i);
  if (query?.[1] !== undefined) {
    const unwrapped = query[1].trim();
    return unwrapped.length > 0 ? unwrapped : null;
  }
  if (
    /^<(?:user_info|timestamp|environment_context|conversation_summary)(?:[\s>:-])/i.test(
      text.trim(),
    )
  ) {
    return null;
  }
  return text.trim() ? text.trim() : null;
}

function unwrapCursorUserContent(content: unknown): unknown {
  if (typeof content === "string") return unwrapCursorUserText(content) ?? "";
  if (!Array.isArray(content)) return content;
  return content.flatMap((block) => {
    const record = asRecord(block);
    if (record?.type === "text" && typeof record.text === "string") {
      const text = unwrapCursorUserText(record.text);
      return text ? [{ ...record, text }] : [];
    }
    return [block];
  });
}

function mapCursorAssistantContent(content: unknown): unknown {
  if (!Array.isArray(content)) return content;
  return content.flatMap((block) => {
    const record = asRecord(block);
    if (!record || typeof record.type !== "string") return [];
    if (record.type === "reasoning") return [];
    if (record.type === "tool-call") {
      return [
        {
          type: "tool_use",
          id: record.toolCallId,
          name: record.toolName,
          input: record.args ?? record.input,
        },
      ];
    }
    return [block];
  });
}

function extractCursorToolResults(content: unknown): ExtractedHistoryItem[] {
  if (!Array.isArray(content)) return [];
  const items: ExtractedHistoryItem[] = [];
  for (const block of content) {
    const record = asRecord(block);
    if (record?.type !== "tool-result" || typeof record.toolCallId !== "string") continue;
    const result = record.result ?? record.output;
    items.push({
      kind: "tool-result",
      toolId: record.toolCallId,
      outcome: historyOutcome(
        "acp",
        record.isError === true ||
          record.is_error === true ||
          Boolean(record.error) ||
          asRecord(result)?.type === "error-text" ||
          record.status === "failed" ||
          record.status === "cancelled" ||
          record.status === "canceled",
        record.error ?? result,
        record.content,
      ),
    });
  }
  return items;
}

function extractCursorConversationItems(obj: unknown): ExtractedHistoryItem[] {
  const record = asRecord(obj);
  if (!record || typeof record.role !== "string") return [];
  if (record.role === "user") {
    return extractClaudeContentItems("user", unwrapCursorUserContent(record.content));
  }
  if (record.role === "assistant") {
    return extractClaudeContentItems("assistant", mapCursorAssistantContent(record.content));
  }
  if (record.role === "tool") return extractCursorToolResults(record.content);
  return [];
}

function appendHistoryItem(
  messages: SessionMessage[],
  pending: Map<string, number>,
  item: ExtractedHistoryItem,
) {
  if (item.kind === "tool-result") {
    const index = pending.get(item.toolId);
    const message = index !== undefined ? messages[index] : undefined;
    if (index !== undefined && message?.role === "activity") {
      messages[index] = { ...message, ...item.outcome };
      pending.delete(item.toolId);
    }
    return;
  }
  if (item.kind === "turn-end" || item.message.role === "user") {
    for (const index of pending.values()) {
      const tool = messages[index];
      if (tool?.role === "activity") tool.status = item.kind === "turn-end" ? item.status : "done";
    }
    pending.clear();
    if (item.kind === "turn-end") return;
  }
  if (item.message.role === "activity") pending.set(item.message.toolId, messages.length);
  messages.push(item.message);
}

function collectCursorHistoryMessages(records: unknown[]): UnpositionedSessionMessage[] {
  const messages: UnpositionedSessionMessage[] = [];
  const toolMessageIndexes = new Map<string, number>();
  for (const record of records) {
    for (const item of extractCursorConversationItems(record)) {
      appendHistoryItem(messages, toolMessageIndexes, item);
    }
  }
  return messages.map(acpHistoryMessage);
}

function pageIndexedHistoryMessages(
  messages: UnpositionedSessionMessage[],
  options: SessionMessagesPageOptions = {},
): SessionMessagesPage {
  const limit = normalizeHistoryPageLimit(options.limit);
  const positioned = messages.map((message, index) => ({
    ...message,
    cursor: encodeCursorIndexCursor(index),
  }));
  const end = decodeCursorIndexCursor(options.before, positioned.length);
  const start = Math.max(0, end - limit);
  const page = positioned.slice(start, end);
  const hasMore = start > 0;
  return {
    messages: page,
    hasMore,
    ...(hasMore ? { nextBefore: encodeCursorIndexCursor(start) } : {}),
  };
}

async function readCursorSessionMessagesPage(
  sessionId: string,
  options: SessionMessagesPageOptions = {},
): Promise<SessionMessagesPage> {
  const messages = collectCursorHistoryMessages(await readCursorConversationRecords(sessionId));
  return pageIndexedHistoryMessages(messages, options);
}

// Only our slash picker writes this placeholder alongside a structured skill.
// Leave ordinary shell variables and native Codex $skill messages untouched.
function codexSlashInput(content: unknown, text: string): string | undefined {
  if (!Array.isArray(content) || !text.startsWith("$")) return;
  const token = text.match(/^\$(\S+)/u)?.[1];
  if (
    !token ||
    !content.some((block) => {
      const skill = asRecord(block);
      return skill?.type === "skill" && skill.name === token;
    })
  )
    return;
  const elements = asRecord(content[0])?.text_elements;
  if (!Array.isArray(elements)) return;
  const first = asRecord(elements[0]);
  const range = asRecord(first?.byte_range ?? first?.byteRange);
  const original = "/" + token;
  if (
    first?.placeholder === original &&
    range?.start === 0 &&
    range.end === Buffer.byteLength(original)
  ) {
    return "/" + text.slice(1);
  }
}

function extractCodexMessage(
  payload: Record<string, unknown>,
  source: "response_item" | "event_msg",
  timestamp?: number,
  turnId?: unknown,
): ExtractedHistoryItem[] {
  const role = payload.role;
  if (role !== "user" && role !== "assistant") return [];
  const metadata = asRecord(payload.internal_chat_message_metadata_passthrough);
  const kinds = metadata?.content_item_kinds;
  const texts =
    typeof payload.content === "string"
      ? [payload.content]
      : Array.isArray(payload.content)
        ? payload.content.flatMap((value, index) => {
            // Codex also records injected SKILL.md instructions as a user response_item.
            if (
              role === "user" &&
              Array.isArray(kinds) &&
              kinds[index] === "skills.selected_skill_instructions"
            )
              return [];
            const block = asRecord(value);
            return block &&
              (block.type === "input_text" ||
                block.type === "output_text" ||
                block.type === "text" ||
                block.type === "Text") &&
              typeof block.text === "string"
              ? [block.text]
              : [];
          })
        : [];
  const text = texts
    .filter((value) => role !== "user" || !isCodexInjectedContextBlock(value))
    .map(normalizeConversationText)
    .filter(Boolean)
    .join("\n");
  if (!text) return [];
  const messageTurnId = turnId ?? metadata?.turn_id;
  const display =
    role === "user" && source === "event_msg" ? codexSlashInput(payload.content, text) : undefined;
  return [
    {
      kind: "message",
      message: { role, text: display ?? text, ...(timestamp !== undefined ? { timestamp } : {}) },
      codex: {
        source,
        ...(display ? { skillInput: text } : {}),
        ...(typeof payload.id === "string" ? { id: payload.id } : {}),
        ...(typeof messageTurnId === "string" ? { turnId: messageTurnId } : {}),
        ...(typeof payload.phase === "string" ? { phase: payload.phase } : {}),
      },
    },
  ];
}

function singleCodexMessage(items: ExtractedHistoryItem[]): ExtractedMessage | undefined {
  const item = items.length === 1 ? items[0] : undefined;
  return item?.kind === "message" && item.codex ? item : undefined;
}

const CODEX_USER_MIRROR_MAX_SKEW_MS = 1_000;

/** Only adjacent cross-source mirrors are copies, never repeated text elsewhere in a turn. */
function mergeCodexMessageCopies(
  first: ExtractedMessage | undefined,
  second: ExtractedMessage | undefined,
): ExtractedMessage | undefined {
  const a = first?.codex;
  const b = second?.codex;
  if (!first || !second || !a || !b || a.source === b.source) return undefined;
  if (
    first.message.role !== second.message.role ||
    (a.skillInput ?? first.message.text) !== (b.skillInput ?? second.message.text)
  ) {
    return undefined;
  }
  if (a.turnId && b.turnId && a.turnId !== b.turnId) return undefined;
  if (a.phase && b.phase && a.phase !== b.phase) return undefined;

  // The adjacent response_item contains only the expanded $skill text. Its timestamp can
  // differ by a millisecond from the matching UserMessage, which carries the original token.
  if (a.turnId && a.turnId === b.turnId && (a.skillInput || b.skillInput)) {
    return a.skillInput ? first : second;
  }
  const withinMirrorWindow =
    first.message.timestamp !== undefined &&
    second.message.timestamp !== undefined &&
    Math.abs(first.message.timestamp - second.message.timestamp) <= CODEX_USER_MIRROR_MAX_SKEW_MS;
  // Current UserMessage events have a different ID from their response_item copy, and
  // their rollout timestamps can drift by a few milliseconds while sharing the same turn.
  // AgentMessage copies share their message ID.
  const sameIdentity =
    (a.id && a.id === b.id) ||
    (first.message.role === "user" && a.turnId && a.turnId === b.turnId && withinMirrorWindow);
  return sameIdentity ? (a.source === "response_item" ? first : second) : undefined;
}

function extractConversationItemsFromJson(obj: unknown): ExtractedHistoryItem[] {
  if (!obj || typeof obj !== "object") return [];
  const record = obj as {
    type?: unknown;
    isMeta?: unknown;
    message?: unknown;
    timestamp?: unknown;
    payload?: unknown;
  };
  const timestamp = historyTimestamp(record.timestamp);
  const kimiTimestamp = historyTimestamp((record as { time?: unknown }).time);
  if (
    record.type === "result" ||
    record.type === "turn.completed" ||
    record.type === "turn.failed"
  ) {
    return [
      {
        kind: "turn-end",
        status: record.type === "turn.failed" || asRecord(record)?.is_error ? "error" : "done",
      },
    ];
  }
  if (record.type === "turn.prompt") {
    // `turn.prompt` is Kimi's durable user-turn record in both terminal and ACP sessions.
    // ACP also writes an adjacent `prompt.accepted` copy, so treating that transport-level
    // record as history would duplicate every ACP prompt while omitting terminal prompts.
    const input = (record as { input?: unknown }).input;
    return extractClaudeContentItems("user", input, kimiTimestamp);
  }
  if (record.type === "context.append_loop_event") {
    const event = asRecord((record as { event?: unknown }).event);
    if (!event || typeof event.type !== "string") return [];
    if (event.type === "turn.completed" || event.type === "turn.failed") {
      return [{ kind: "turn-end", status: event.type === "turn.failed" ? "error" : "done" }];
    }
    if (event.type === "content.part") {
      const part = asRecord(event.part);
      if (part?.type !== "text" || typeof part.text !== "string") return [];
      const text = normalizeConversationText(part.text);
      return text
        ? [
            {
              kind: "message",
              message: {
                role: "assistant",
                text,
                ...(kimiTimestamp !== undefined ? { timestamp: kimiTimestamp } : {}),
              },
            },
          ]
        : [];
    }
    if (
      event.type === "tool.call" &&
      typeof event.toolCallId === "string" &&
      typeof event.name === "string"
    ) {
      const item = toolUseHistoryItem(event.toolCallId, event.name, event.args, kimiTimestamp);
      return item ? [item] : [];
    }
    if (event.type === "tool.result" && typeof event.toolCallId === "string") {
      const result = asRecord(event.result);
      return [
        {
          kind: "tool-result",
          toolId: event.toolCallId,
          outcome: historyOutcome(
            "acp",
            Boolean(result?.error) ||
              result?.isError === true ||
              result?.is_error === true ||
              result?.status === "failed" ||
              result?.status === "cancelled" ||
              result?.status === "canceled",
            result?.error,
            result?.output ?? result?.content,
          ),
        },
      ];
    }
    return [];
  }
  if (record.type === "event_msg") {
    const payload = asRecord(record.payload);
    if (payload?.type === "task_complete" || payload?.type === "turn_aborted") {
      return [{ kind: "turn-end", status: payload.type === "turn_aborted" ? "error" : "done" }];
    }
    if (
      payload?.type === "exec_command_end" &&
      typeof payload.call_id === "string" &&
      typeof payload.exit_code === "number"
    ) {
      const failed = payload.exit_code !== 0;
      return [
        {
          kind: "tool-result",
          toolId: payload.call_id,
          outcome: historyOutcome("codex", failed, payload.stderr, payload.aggregated_output),
        },
      ];
    }
    if (payload?.type === "item_completed") {
      const item = asRecord(payload.item);
      if (!item || (item.type !== "UserMessage" && item.type !== "AgentMessage")) return [];
      return extractCodexMessage(
        { ...item, role: item.type === "UserMessage" ? "user" : "assistant" },
        "event_msg",
        timestamp,
        payload.turn_id,
      );
    }
    if (!payload || typeof payload.message !== "string") return [];
    const role =
      payload.type === "user_message"
        ? "user"
        : payload.type === "agent_message"
          ? "assistant"
          : null;
    if (!role) return [];
    return extractCodexMessage(
      { ...payload, role, content: payload.message },
      "event_msg",
      timestamp,
      payload.turn_id,
    );
  }
  if (record.type === "response_item") {
    const payload = asRecord(record.payload);
    if (!payload || typeof payload.type !== "string") return [];
    if (payload.type === "message") return extractCodexMessage(payload, "response_item", timestamp);
    if (payload.type === "function_call" || payload.type === "custom_tool_call") {
      const toolId =
        typeof payload.call_id === "string"
          ? payload.call_id
          : typeof payload.id === "string"
            ? payload.id
            : "";
      const toolName = typeof payload.name === "string" ? payload.name : "";
      const input = payload.arguments ?? payload.input;
      const item = toolUseHistoryItem(toolId, toolName, input, timestamp);
      return item ? [item] : [];
    }
    if (payload.type === "function_call_output" || payload.type === "custom_tool_call_output") {
      const toolId = typeof payload.call_id === "string" ? payload.call_id : "";
      const exitCode = payload.exit_code ?? payload.exitCode;
      const failed =
        payload.is_error === true ||
        payload.isError === true ||
        Boolean(payload.error) ||
        payload.status === "failed" ||
        payload.status === "declined" ||
        payload.status === "interrupted" ||
        (typeof exitCode === "number" && exitCode !== 0);
      return toolId
        ? [
            {
              kind: "tool-result",
              toolId,
              outcome: historyOutcome("codex", failed, payload.error, payload.output),
            },
          ]
        : [];
    }
    return [];
  }
  if (record.type === "user") {
    if (record.isMeta) return [];
    const message = asRecord(record.message);
    return extractClaudeContentItems("user", message?.content ?? record.message, timestamp);
  }
  if (record.type === "assistant") {
    const message = asRecord(record.message);
    const items = extractClaudeContentItems(
      "assistant",
      message?.content ?? record.message,
      timestamp,
    );
    if (message?.stop_reason === "end_turn") items.push({ kind: "turn-end", status: "done" });
    return items;
  }
  return [];
}

function splitLineSegments(
  block: Buffer,
  blockStart: number,
): Array<{ start: number; line: Buffer }> {
  const segments: Array<{ start: number; line: Buffer }> = [];
  let start = 0;
  for (let i = 0; i < block.length; i += 1) {
    if (block[i] !== 10) continue;
    segments.push({ start: blockStart + start, line: block.subarray(start, i) });
    start = i + 1;
  }
  segments.push({ start: blockStart + start, line: block.subarray(start) });
  return segments;
}

function stripCarriageReturn(line: Buffer): Buffer {
  return line.length > 0 && line[line.length - 1] === 13 ? line.subarray(0, -1) : line;
}

async function readSessionMessagesPageFromFile(
  filePath: string,
  options: SessionMessagesPageOptions = {},
): Promise<SessionMessagesPage> {
  const limit = normalizeHistoryPageLimit(options.limit);
  const file = await open(filePath, "r");
  try {
    const fileStat = await file.stat();
    const endOffset = decodeHistoryCursor(options.before, fileStat.size);
    if (endOffset <= 0) return { messages: [], hasMore: false };

    let position = endOffset;
    let carry: Buffer = Buffer.alloc(0);
    const collected: SessionMessage[] = [];
    const toolResults = new Map<string, HistoryOutcome>();
    let turnEnd: HistoryOutcome | undefined;
    let previousCodexMessage: ExtractedMessage | undefined;

    while (position > 0 && collected.length <= limit) {
      const readSize = Math.min(HISTORY_READ_CHUNK_BYTES, position);
      position -= readSize;
      const chunk = Buffer.alloc(readSize);
      await file.read(chunk, 0, readSize, position);

      const block = carry.length > 0 ? Buffer.concat([chunk, carry]) : chunk;
      const segments = splitLineSegments(block, position);
      const firstCompleteIndex = position > 0 ? 1 : 0;
      carry = position > 0 ? (segments[0]?.line ?? Buffer.alloc(0)) : Buffer.alloc(0);

      for (let i = segments.length - 1; i >= firstCompleteIndex; i -= 1) {
        const segment = segments[i];
        if (!segment) continue;
        const line = stripCarriageReturn(segment.line);
        if (line.length === 0) continue;
        try {
          const parsed = JSON.parse(line.toString("utf-8"));
          const items = extractConversationItemsFromJson(parsed);
          const codexMessage = singleCodexMessage(items);
          const merged = mergeCodexMessageCopies(previousCodexMessage, codexMessage);
          previousCodexMessage = merged ? undefined : codexMessage;
          if (merged) {
            // The existing limit+1 lookbehind completes a mirror pair before the page
            // ends. Its earliest byte cursor excludes both copies from the next page.
            collected[collected.length - 1] = {
              ...merged.message,
              cursor: encodeHistoryCursor(segment.start),
            };
            continue;
          }
          for (let itemIndex = items.length - 1; itemIndex >= 0; itemIndex -= 1) {
            const item = items[itemIndex];
            if (!item) continue;
            if (item.kind === "tool-result") {
              toolResults.set(item.toolId, item.outcome);
              continue;
            }
            if (item.kind === "turn-end") {
              turnEnd = { status: item.status };
              continue;
            }
            if (item.message.role === "user") turnEnd = { status: "done" };
            const message =
              item.message.role === "activity"
                ? { ...item.message, ...(toolResults.get(item.message.toolId) ?? turnEnd) }
                : item.message;
            collected.push({
              ...message,
              cursor: encodeHistoryCursor(segment.start, itemIndex),
            });
            if (collected.length > limit) break;
          }
          if (collected.length > limit) break;
        } catch {
          previousCodexMessage = undefined;
          /* skip malformed lines */
        }
      }
    }

    const page = collected.slice(0, limit).reverse();
    const hasMore = collected.length > limit;
    return {
      messages: page,
      hasMore,
      ...(hasMore && page[0]?.cursor ? { nextBefore: page[0].cursor } : {}),
    };
  } finally {
    await file.close();
  }
}

// 从 JSONL 文件中提取 user/assistant 对话消息用于恢复时展示历史
export async function readSessionMessages(
  sessionId: string,
  provider?: ProviderId,
): Promise<SessionMessage[]> {
  if (provider === "cursor") {
    return collectCursorHistoryMessages(await readCursorConversationRecords(sessionId));
  }
  const filePath = await findSessionFile(sessionId, provider);
  if (!filePath) return [];

  const messages: SessionMessage[] = [];
  const toolMessageIndexes = new Map<string, number>();
  let previousCodexMessage: ExtractedMessage | undefined;
  return new Promise((resolve) => {
    const rl = createInterface({
      input: createReadStream(filePath, { encoding: "utf-8" }),
      crlfDelay: Infinity,
    });

    rl.on("line", (line) => {
      if (!line.trim()) return;
      try {
        const items = extractConversationItemsFromJson(JSON.parse(line));
        const codexMessage = singleCodexMessage(items);
        const merged = mergeCodexMessageCopies(previousCodexMessage, codexMessage);
        previousCodexMessage = merged ? undefined : codexMessage;
        if (merged) {
          messages[messages.length - 1] = merged.message;
          return;
        }
        for (const item of items) {
          appendHistoryItem(messages, toolMessageIndexes, item);
        }
      } catch {
        previousCodexMessage = undefined;
        /* skip */
      }
    });

    rl.on("close", () => resolve(messages));
    rl.on("error", () => resolve(messages));
  });
}

export async function readSessionMessagesPage(
  sessionId: string,
  options: SessionMessagesPageOptions = {},
  provider?: ProviderId,
): Promise<SessionMessagesPage> {
  if (provider === "cursor") return readCursorSessionMessagesPage(sessionId, options);
  if (provider === "grok") {
    const messages = await readGrokHistoryMessages(sessionId, options.providerEnv ?? process.env);
    return pageIndexedHistoryMessages(messages, options);
  }
  if (provider === "antigravity" && options.cwd) {
    const messages = await readAntigravityMessages(
      sessionId,
      options.cwd,
      options.providerEnv ?? process.env,
    );
    return pageIndexedHistoryMessages(messages, options);
  }
  const filePath = await findSessionFile(sessionId, provider);
  if (!filePath) return { messages: [], hasMore: false };
  return readSessionMessagesPageFromFile(filePath, options);
}

function extractSlashCommand(text: string): string | null {
  const nameMatch = text.match(/<command-name>([^<]+)<\/command-name>/);
  if (!nameMatch) return null;
  const argsMatch = text.match(/<command-args>([^<]+)<\/command-args>/);
  const args = argsMatch ? argsMatch[1].trim() : "";
  return normalizeHistoryTitle(args ? `${nameMatch[1]} ${args}` : nameMatch[1]);
}

function isCommandEnvelope(text: string): boolean {
  return /<command-name>[^<]+<\/command-name>/.test(text);
}

function isLocalCommandEnvelope(text: string): boolean {
  return /<\/?local-command-(?:stdout|stderr)>/.test(text);
}

function normalizeLocalCommandText(text: string): string {
  return text
    .replace(ANSI_ESCAPE_PATTERN, "")
    .replace(/<\/?local-command-(?:stdout|stderr)>/g, "")
    .trim();
}

interface ConversationPayload {
  role?: "user" | "assistant" | "system";
  text: string;
}

function extractLocalCommandHistoryMarker(text: string): ConversationPayload | null {
  const normalized = normalizeLocalCommandText(text);
  if (!normalized) return null;
  if (text.includes("<local-command-stdout>") && /\bCompacted\b/i.test(normalized)) {
    return { role: "system", text: COMPACT_HISTORY_MARKER };
  }
  return null;
}

function extractConversationString(text: string): ConversationPayload | null {
  if (isClaudeContinuationSummary(text)) return null;
  if (isCommandEnvelope(text)) {
    const command = extractSlashCommand(text);
    return command ? { text: command } : null;
  }
  if (isLocalCommandEnvelope(text)) return extractLocalCommandHistoryMarker(text);
  const normalized = normalizeConversationText(text);
  return normalized ? { text: normalized } : null;
}

function normalizeConversationText(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  return trimmed;
}
