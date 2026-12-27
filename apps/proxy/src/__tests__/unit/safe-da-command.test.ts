import { describe, expect, it } from "vitest";
import {
  isSafeDevAnywhereApproval,
  isSafeDevAnywhereCommand,
} from "#src/common/safe-da-command.js";

describe("safe DEV Anywhere IPC command approval", () => {
  it.each([
    "dev-anywhere subagent targets",
    "dev-anywhere subagent list --all",
    "dev-anywhere --profile local subagent create --provider antigravity --cwd /Users/cat --name 冷笑话 --request-id req-1",
    "/Users/cat/.dev-anywhere/profiles/local/run/bin/dev-anywhere subagent close --id LbUKHMk7z8z6kn-M_1ddU",
    'C:\\Users\\cat\\AppData\\Roaming\\npm\\dev-anywhere.cmd subagent targets --proxy "win-box"',
    "dev-anywhere delegate send --to=abc123 --mode=directive --file=results.log -m '请检查日志'",
    "dev-anywhere delegate reply --message-id=KB9D6W --mode=directive <<'RESULT'\n12345 * 6789 = 83810205\n$(not_expanded_in_single_quoted_heredoc)\nRESULT",
    "/bin/zsh -lc 'dev-anywhere subagent targets'",
    "/bin/zsh -lc \"printf '%s\\\\n' '111 * 222 = 24642' | /Users/cat/.dev-anywhere/profiles/local/run/bin/dev-anywhere delegate reply --message-id=KB9D6W\"",
    "powershell.exe -NoLogo -NoProfile -Command 'dev-anywhere subagent list'",
  ])("allows pure orchestration or delegation command: %s", (cmd) => {
    expect(isSafeDevAnywhereCommand(cmd)).toBe(true);
  });

  it.each([
    "dev-anywhere subagent list && whoami",
    "dev-anywhere subagent list; rm -rf /tmp/x",
    "dev-anywhere subagent list | cat",
    "dev-anywhere subagent list > /tmp/out.txt",
    "dev-anywhere subagent list < /etc/passwd",
    'dev-anywhere subagent create --name "$(whoami)"',
    "dev-anywhere subagent create --name `whoami`",
    "NODE_OPTIONS=--require=/tmp/evil.js dev-anywhere subagent list",
    "./dev-anywhere subagent targets",
    "/tmp/bin/dev-anywhere subagent targets",
    "dev-anywhere codex",
    "dev-anywhere serve stop",
    "dev-anywhere windows-desktop disable",
    "dev-anywhere delegate reply --message-id=KB9D6W <<RESULT\n$(whoami)\nRESULT",
    "dev-anywhere delegate reply --message-id=KB9D6W <<'RESULT'\nok\nRESULT\nwhoami",
    '/bin/zsh -lc "dev-anywhere subagent create --name $(whoami)"',
  ])(
    "rejects shell chaining, expansion, env override, untrusted binary, or non-IPC subcommand: %s",
    (cmd) => {
      expect(isSafeDevAnywhereCommand(cmd)).toBe(false);
    },
  );

  it("matches provider approval envelopes across Claude, Codex, Cursor, Grok, and Antigravity", () => {
    // Claude / Cursor / Grok
    expect(
      isSafeDevAnywhereApproval("Execute `dev-anywhere subagent targets`", {
        variant: "Bash",
        command: "dev-anywhere subagent targets",
        is_background: false,
      }),
    ).toBe(true);
    // Background command must not be auto-approved
    expect(
      isSafeDevAnywhereApproval("Bash", {
        command: "dev-anywhere subagent targets",
        is_background: true,
      }),
    ).toBe(false);
    // Codex legacy commandArgv array
    expect(
      isSafeDevAnywhereApproval("Bash", {
        command: "/bin/zsh -lc dev-anywhere subagent create --name foo bar",
        commandArgv: ["/bin/zsh", "-lc", "dev-anywhere subagent create --name 'foo bar'"],
      }),
    ).toBe(true);
    // Antigravity ACP CommandLine or title fallback
    expect(
      isSafeDevAnywhereApproval(
        "dev-anywhere delegate reply --message-id=KB9D6W <<'RESULT'\n83810205\nRESULT",
        { BypassSandbox: true, WaitMsBeforeAsync: 10000 },
      ),
    ).toBe(true);
    // Non-command tools must never match even if toolName looks harmless
    expect(
      isSafeDevAnywhereApproval("Write", {
        command: "dev-anywhere subagent targets",
      }),
    ).toBe(false);
  });
});
