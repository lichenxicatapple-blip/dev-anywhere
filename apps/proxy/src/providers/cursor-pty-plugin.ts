import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sessionPaths } from "../common/paths.js";
import type { ProviderHookContext } from "./types.js";

const events = {
  sessionStart: "SessionStart",
  beforeSubmitPrompt: "UserPromptSubmit",
  preToolUse: "PreToolUse",
  postToolUse: "PostToolUse",
  postToolUseFailure: "PostToolUseFailure",
  stop: "Stop",
};

// Observation only. Keep credentials in the environment and leave Cursor's native
// decision unchanged even when the Proxy is restarting or stdin is malformed.
const forwarder = `import { readFileSync } from "node:fs";

try {
  const payload = JSON.parse(readFileSync(0, "utf8") || "{}");
  await fetch(process.env.DEV_ANYWHERE_HOOK_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer " + process.env.DEV_ANYWHERE_HOOK_TOKEN,
    },
    signal: AbortSignal.timeout(4000),
    body: JSON.stringify({
      sessionId: process.env.DEV_ANYWHERE_SESSION_ID,
      provider: process.env.DEV_ANYWHERE_PROVIDER,
      marker: process.env.DEV_ANYWHERE_HOOK_MARKER,
      event: process.argv[2],
      requestId: payload.request_id || payload.requestId,
      payload,
    }),
  });
} catch {}
process.stdout.write("{}", () => process.exit(0));
`;

function quote(value: string): string {
  if (process.platform === "win32") return '"' + value + '"';
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

export function writeCursorPtyPlugin(context: ProviderHookContext): string {
  const dir = join(sessionPaths(context.sessionId).dir, "cursor-pty-plugin");
  const manifestDir = join(dir, ".cursor-plugin");
  const hooksDir = join(dir, "hooks");
  mkdirSync(manifestDir, { recursive: true, mode: 0o700 });
  mkdirSync(hooksDir, { recursive: true, mode: 0o700 });
  const manifest = {
    name: "dev-anywhere-hooks",
    version: "1.0.0",
    description: "DEV Anywhere lifecycle hooks",
  };
  writeFileSync(join(manifestDir, "plugin.json"), JSON.stringify(manifest), { mode: 0o600 });
  const scriptPath = join(hooksDir, "forward.mjs");
  writeFileSync(scriptPath, forwarder, { mode: 0o600 });
  const hooks = Object.fromEntries(
    Object.entries(events).map(([name, event]) => {
      // Cursor takes one shell command. Keep the last token bare so cmd /c
      // cannot mistake quotes around the paths and event for a wrapping pair.
      if (!/^[A-Za-z]+$/.test(event)) throw new Error("Invalid Cursor hook event");
      const command = `${quote(process.execPath)} ${quote(scriptPath)} ${event}`;
      return [name, [{ type: "command", command, timeout: 5 }]];
    }),
  );
  writeFileSync(join(hooksDir, "hooks.json"), JSON.stringify({ version: 1, hooks }), {
    mode: 0o600,
  });
  return dir;
}
