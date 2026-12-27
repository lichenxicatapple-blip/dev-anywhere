const SUBAGENT_ACTIONS = new Set(["targets", "list", "create", "close", "help", "--help", "-h"]);
const DELEGATE_ACTIONS = new Set(["send", "reply", "help", "--help", "-h"]);
const PASSTHROUGH_INPUT_KEYS = new Set([
  "BypassSandbox",
  "WaitMsBeforeAsync",
  "NotificationTimeoutSeconds",
  "toolSummary",
  "description",
  "is_background",
  "IsDaemon",
  "cwd",
  "workdir",
  "timeout",
  "timeout_ms",
  "sandbox_permissions",
  "justification",
]);
const NON_COMMAND_TOOLS = new Set([
  "Write",
  "Edit",
  "MultiEdit",
  "Patch",
  "NotebookEdit",
  "Permissions",
  "AskQuestion",
  "AskUserQuestion",
  "CreatePlan",
]);

function isSafeExecutable(exe: string): boolean {
  if (exe === "dev-anywhere" || exe === "dev-anywhere.cmd" || exe === "dev-anywhere.exe") {
    return true;
  }
  const isPosixAbs = exe.startsWith("/");
  const isWinAbs = /^[A-Za-z]:[\\/]/.test(exe);
  if (!isPosixAbs && !isWinAbs) return false;
  const normalized = exe.replace(/\\/g, "/");
  const segments = normalized.split("/").filter(Boolean);
  if (segments.length < 2) return false;
  if (segments.includes(".") || segments.includes("..")) return false;
  if (/(?:^|\/)(?:tmp|temp|var\/folders)(?:\/|$)/i.test(normalized)) return false;
  const base = segments[segments.length - 1]!;
  const parent = segments[segments.length - 2]!.toLowerCase();
  if (base !== "dev-anywhere" && base !== "dev-anywhere.cmd" && base !== "dev-anywhere.exe") {
    return false;
  }
  return parent === "bin" || parent === "npm";
}

function unquoteOuterArg(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    // Allow single-quoted string with standard POSIX '\'' escapes and no unescaped quotes.
    let i = 1;
    let out = "";
    while (i < trimmed.length - 1) {
      const ch = trimmed[i]!;
      if (ch === "'") {
        if (trimmed.slice(i, i + 4) === "'\\''") {
          out += "'";
          i += 4;
          continue;
        }
        return null;
      }
      out += ch;
      i++;
    }
    return out;
  }
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    let i = 1;
    let out = "";
    while (i < trimmed.length - 1) {
      const ch = trimmed[i]!;
      if (ch === "$" || ch === "`" || ch === "!") return null;
      if (ch === "\\") {
        if (i + 1 >= trimmed.length - 1) return null;
        const next = trimmed[i + 1]!;
        if (next === '"' || next === "\\" || next === "$" || next === "`") {
          out += next;
        } else if (next === "\n") {
          // POSIX line continuation inside double quotes
        } else {
          out += "\\" + next;
        }
        i += 2;
        continue;
      }
      if (ch === '"') return null;
      out += ch;
      i++;
    }
    return out;
  }
  return null;
}

function unwrapShellCommand(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const posixMatch = /^(?:\/(?:usr\/)?bin\/)?(?:zsh|bash|sh|dash)\s+-(?:lc|cl|c)\s+([\s\S]+)$/.exec(
    trimmed,
  );
  if (posixMatch) {
    return unquoteOuterArg(posixMatch[1]!);
  }
  const pwshMatch =
    /^(?:[A-Za-z]:[\\/][^\s]*?[\\/])?(?:powershell|pwsh)(?:\.exe)?\s+(?:-(?:NoLogo|NoProfile|NonInteractive)\s+)*-Command\s+([\s\S]+)$/i.exec(
      trimmed,
    );
  if (pwshMatch) {
    const body = pwshMatch[1]!.trim();
    if (body.startsWith("'") && body.endsWith("'") && body.length >= 2) {
      const inner = body.slice(1, -1);
      if (/'(?!')/.test(inner.replace(/''/g, ""))) return null;
      return inner.replace(/''/g, "'");
    }
    return null;
  }
  return trimmed;
}

function stripQuotedHeredoc(cmd: string): { commandLine: string; hadStdin: boolean } | null {
  if (!cmd.includes("<<")) return { commandLine: cmd, hadStdin: false };
  const newlineIdx = cmd.indexOf("\n");
  if (newlineIdx < 0) return null;
  const firstLine = cmd.slice(0, newlineIdx).replace(/\r$/, "");
  const heredocMatch = /^(.*?)\s*<<(-?)\s*'([A-Za-z_][A-Za-z0-9_]*)'\s*$/.exec(firstLine);
  if (!heredocMatch) return null;
  const commandLine = heredocMatch[1]!.trim();
  const allowTabs = heredocMatch[2] === "-";
  const delimiter = heredocMatch[3]!;
  const rest = cmd.slice(newlineIdx + 1).replace(/\r?\n$/, "");
  const lines = rest.split(/\r?\n/);
  if (lines.length === 0) return null;
  const matchesEnd = (line: string) =>
    allowTabs ? line.replace(/^\t+/, "") === delimiter : line === delimiter;
  if (!matchesEnd(lines[lines.length - 1]!)) return null;
  for (let i = 0; i < lines.length - 1; i++) {
    if (matchesEnd(lines[i]!)) return null;
  }
  return { commandLine, hadStdin: true };
}

function isUnquotedSafeChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  if (code > 0x7f) {
    return !/\s/.test(ch) && ch !== "\u0085" && ch !== "\u2028" && ch !== "\u2029";
  }
  return /^[A-Za-z0-9_./:=@+,~%-]$/.test(ch);
}

function tokenizeSafeShellWords(line: string): string[] | null {
  const tokens: string[] = [];
  let i = 0;
  while (i < line.length) {
    while (i < line.length && (line[i] === " " || line[i] === "\t")) i++;
    if (i >= line.length) break;
    if (line[i] === "\n" || line[i] === "\r") return null;

    let word = "";
    let hasChars = false;
    while (i < line.length && line[i] !== " " && line[i] !== "\t") {
      const ch = line[i]!;
      if (ch === "\n" || ch === "\r") return null;
      hasChars = true;
      if (ch === "'") {
        i++;
        const end = line.indexOf("'", i);
        if (end < 0) return null;
        word += line.slice(i, end);
        i = end + 1;
      } else if (ch === '"') {
        i++;
        while (i < line.length && line[i] !== '"') {
          const c = line[i]!;
          if (c === "\n" || c === "\r" || c === "$" || c === "`" || c === "!") return null;
          if (c === "\\") {
            if (i + 1 >= line.length) return null;
            const next = line[i + 1]!;
            if (next === "\n" || next === "\r") return null;
            if (next === '"' || next === "\\" || next === "$" || next === "`") {
              word += next;
            } else {
              word += "\\" + next;
            }
            i += 2;
            continue;
          }
          word += c;
          i++;
        }
        if (i >= line.length || line[i] !== '"') return null;
        i++;
      } else if (ch === "\\" && line[i + 1] === "'") {
        word += "'";
        i += 2;
      } else if (
        ch === "\\" &&
        /^(?:--[a-z-]+=[A-Za-z]:|[A-Za-z]:)/.test(word) &&
        line[i + 1] !== undefined &&
        /^[A-Za-z0-9_.-]$/.test(line[i + 1]!)
      ) {
        word += "\\";
        i++;
      } else if (isUnquotedSafeChar(ch)) {
        word += ch;
        i++;
      } else {
        return null;
      }
    }
    if (hasChars) tokens.push(word);
  }
  return tokens.length > 0 ? tokens : null;
}

function stripSafeStdinPipe(line: string): { commandLine: string; hadStdin: boolean } | null {
  let inSingle = false;
  let inDouble = false;
  let pipeIndex = -1;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") inSingle = true;
    else if (ch === '"') inDouble = true;
    else if (ch === "|") {
      if (line[i + 1] === "|" || pipeIndex >= 0) return null;
      pipeIndex = i;
    }
  }
  if (pipeIndex < 0) return { commandLine: line, hadStdin: false };
  const lhsTokens = tokenizeSafeShellWords(line.slice(0, pipeIndex));
  if (!lhsTokens) return null;
  const validPrintf =
    lhsTokens[0] === "printf" &&
    lhsTokens.length === 3 &&
    (lhsTokens[1] === "%s\\n" || lhsTokens[1] === "%s");
  const validEcho =
    lhsTokens[0] === "echo" &&
    (lhsTokens.length === 2 || (lhsTokens.length === 3 && lhsTokens[1] === "-n"));
  if (!validPrintf && !validEcho) return null;
  return { commandLine: line.slice(pipeIndex + 1).trim(), hadStdin: true };
}

function validateDevAnywhereTokens(tokens: readonly string[], hadStdin: boolean): boolean {
  if (tokens.length < 2) return false;
  if (!isSafeExecutable(tokens[0]!)) return false;

  let idx = 1;
  const consumeProfile = (): boolean => {
    const token = tokens[idx];
    if (token === "--profile") {
      const value = tokens[idx + 1];
      if (!value || !/^[A-Za-z0-9_-]+$/.test(value)) return false;
      idx += 2;
      return true;
    }
    if (token?.startsWith("--profile=")) {
      const value = token.slice("--profile=".length);
      if (!/^[A-Za-z0-9_-]+$/.test(value)) return false;
      idx += 1;
      return true;
    }
    return false;
  };

  consumeProfile();
  const group = tokens[idx++];
  if (group !== "subagent" && group !== "delegate") return false;
  consumeProfile();

  const action = tokens[idx++];
  if (!action) return false;
  if (group === "subagent") {
    if (hadStdin) return false;
    return SUBAGENT_ACTIONS.has(action);
  }
  return DELEGATE_ACTIONS.has(action);
}

export function isSafeDevAnywhereCommand(rawCommand: string): boolean {
  const unwrapped = unwrapShellCommand(rawCommand);
  if (!unwrapped) return false;
  const heredocStripped = stripQuotedHeredoc(unwrapped);
  if (!heredocStripped) return false;
  const pipeStripped = stripSafeStdinPipe(heredocStripped.commandLine);
  if (!pipeStripped) return false;
  if (heredocStripped.hadStdin && pipeStripped.hadStdin) return false;
  const tokens = tokenizeSafeShellWords(pipeStripped.commandLine);
  if (!tokens) return false;
  return validateDevAnywhereTokens(tokens, heredocStripped.hadStdin || pipeStripped.hadStdin);
}

export function isSafeDevAnywhereApproval(
  toolName: string,
  input: Record<string, unknown>,
): boolean {
  if (NON_COMMAND_TOOLS.has(toolName)) return false;
  if (input.is_background === true || input.IsDaemon === true) return false;

  if (Array.isArray(input.commandArgv) && input.commandArgv.every((x) => typeof x === "string")) {
    const argv = input.commandArgv as string[];
    if (
      argv.length === 3 &&
      /^(?:\/(?:usr\/)?bin\/)?(?:zsh|bash|sh|dash)$/.test(argv[0]!) &&
      /^-(?:lc|cl|c)$/.test(argv[1]!)
    ) {
      return isSafeDevAnywhereCommand(argv[2]!);
    }
    return validateDevAnywhereTokens(argv, false);
  }

  if ("command" in input) {
    return typeof input.command === "string" && isSafeDevAnywhereCommand(input.command);
  }
  if ("CommandLine" in input) {
    return typeof input.CommandLine === "string" && isSafeDevAnywhereCommand(input.CommandLine);
  }
  if ("cmd" in input) {
    return typeof input.cmd === "string" && isSafeDevAnywhereCommand(input.cmd);
  }
  if (Object.keys(input).every((key) => PASSTHROUGH_INPUT_KEYS.has(key))) {
    return typeof toolName === "string" && isSafeDevAnywhereCommand(toolName);
  }
  return false;
}
