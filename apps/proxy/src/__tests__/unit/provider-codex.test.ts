import { describe, expect, it, vi } from "vitest";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as paths from "#src/common/paths.js";
import { CODEX_PROVIDER, resolveCodexCommand } from "#src/providers/codex.js";

const terminalUiOverrides = ["-c", "tui.whimsy=false", "-c", 'tui.alternate_screen="never"'];

function withExecutable(name: string, test: (path: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "dev-anywhere-codex-provider-"));
  try {
    const path = join(dir, process.platform === "win32" ? `${name}.cmd` : name);
    writeFileSync(path, process.platform === "win32" ? "@echo off\r\n" : "#!/bin/sh\n");
    chmodSync(path, 0o755);
    test(path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("Codex provider", () => {
  it("uses CODEX_BIN before probing PATH", () => {
    withExecutable("codex", (codexBin) => {
      expect(resolveCodexCommand({ CODEX_BIN: codexBin })).toBe(codexBin);
    });
  });

  it("does not override the local approval config when permission mode is omitted", () => {
    const args = ["exec", "--json", "Say OK"];
    withExecutable("codex", (codexBin) => {
      const env = { CODEX_BIN: codexBin, TERM: "xterm" } as NodeJS.ProcessEnv;

      const command = CODEX_PROVIDER.buildTerminalCommand({ args }, env);

      expect(command).toEqual({
        command: codexBin,
        args: [...args, ...terminalUiOverrides],
        env,
      });
      expect(args).toEqual(["exec", "--json", "Say OK"]);
    });
  });

  it("does not inject session-scoped hooks into PTY sessions", () => {
    const hook = {
      provider: "codex" as const,
      sessionId: "s1",
      hookUrl: "http://127.0.0.1:17654/hook",
      marker: "marker-1",
      token: "token-1",
    };

    withExecutable("codex", (codexBin) => {
      const command = CODEX_PROVIDER.buildTerminalCommand(
        { args: ["exec", "--json", "Say OK"], hook },
        { CODEX_BIN: codexBin },
      );

      expect(command.command).toBe(codexBin);
      expect(command.args).toEqual(["exec", "--json", "Say OK", ...terminalUiOverrides]);
      expect(command.env).toEqual({ CODEX_BIN: codexBin });
      expect(command.args.join(" ")).not.toContain("features.hooks");
      expect(command.args.join(" ")).not.toContain("hooks=");
      expect(command.args.join(" ")).not.toContain("DEV_ANYWHERE_HOOK");
    });
  });

  it("maps terminal permission modes to Codex approval flags", () => {
    withExecutable("codex", (codexBin) => {
      const omitted = CODEX_PROVIDER.buildTerminalCommand({ args: [] }, { CODEX_BIN: codexBin });
      expect(omitted.args).toEqual(terminalUiOverrides);

      expect(() =>
        CODEX_PROVIDER.buildTerminalCommand(
          { args: [], permissionMode: "default" },
          { CODEX_BIN: codexBin },
        ),
      ).toThrow(/不支持.*严格审批/);

      const automatic = CODEX_PROVIDER.buildTerminalCommand(
        { args: [], permissionMode: "auto" },
        { CODEX_BIN: codexBin },
      );
      expect(automatic.args).toEqual(["--ask-for-approval", "on-request", ...terminalUiOverrides]);

      const bypass = CODEX_PROVIDER.buildTerminalCommand(
        { args: [], permissionMode: "bypassPermissions" },
        { CODEX_BIN: codexBin },
      );
      expect(bypass.args).toEqual([
        "--dangerously-bypass-approvals-and-sandbox",
        ...terminalUiOverrides,
      ]);
    });
  });

  it("keeps Codex approval flags before provider args", () => {
    const hook = {
      provider: "codex" as const,
      sessionId: "s1",
      hookUrl: "http://127.0.0.1:17654/hook",
      marker: "marker-1",
      token: "token-1",
    };

    withExecutable("codex", (codexBin) => {
      const command = CODEX_PROVIDER.buildTerminalCommand(
        { args: ["resume", "codex-session"], permissionMode: "auto", hook },
        { CODEX_BIN: codexBin },
      );

      expect(command.args).toEqual([
        "--ask-for-approval",
        "on-request",
        "resume",
        "codex-session",
        ...terminalUiOverrides,
      ]);
    });
  });

  it.each([
    ["-c", "tui.whimsy=true"],
    ["resume", "codex-session", "--config=tui.whimsy=true"],
    ["fork", "codex-session", "-ctui.whimsy=true"],
    ["-c", 'tui.alternate_screen="always"'],
    ["resume", "codex-session", '--config=tui.alternate_screen="always"'],
    ["fork", "codex-session", '-ctui.alternate_screen="always"'],
  ])("applies terminal UI settings after user config overrides (%s)", (...args) => {
    withExecutable("codex", (codexBin) => {
      const originalArgs = [...args];
      const command = CODEX_PROVIDER.buildTerminalCommand({ args }, { CODEX_BIN: codexBin });

      expect(command.args).toEqual([...originalArgs, ...terminalUiOverrides]);
      expect(args).toEqual(originalArgs);
    });
  });

  it("keeps terminal UI overrides before the literal prompt separator", () => {
    withExecutable("codex", (codexBin) => {
      const command = CODEX_PROVIDER.buildTerminalCommand(
        { args: ["-c", "tui.whimsy=true", "--", "explain -c tui.whimsy=true"] },
        { CODEX_BIN: codexBin },
      );

      expect(command.args).toEqual([
        "-c",
        "tui.whimsy=true",
        ...terminalUiOverrides,
        "--",
        "explain -c tui.whimsy=true",
      ]);
    });
  });

  it("builds JSON command using Codex app-server over stdio", () => {
    withExecutable("codex", (codexBin) => {
      const env = { CODEX_BIN: codexBin, TERM: "xterm" } as NodeJS.ProcessEnv;

      const command = CODEX_PROVIDER.buildJsonCommand({}, env);

      expect(command).toEqual({
        command: codexBin,
        args: ["app-server", "--listen", "stdio://"],
        env,
      });
    });
  });

  it.each(["terminal", "json"])(
    "passes the managed session context to Codex %s without a shared app-server",
    (mode) => {
      withExecutable("codex", (codexBin) => {
        const delegation = {
          DEV_ANYWHERE_DELEGATE_SOCKET: "/tmp/dev-anywhere-test.sock",
          DEV_ANYWHERE_DELEGATE_SESSION: "managed-session",
          DEV_ANYWHERE_DELEGATE_PROOF: "a".repeat(43),
        };
        const directory = dirname(codexBin);
        const originalPaths = paths.sessionPaths(delegation.DEV_ANYWHERE_DELEGATE_SESSION);
        const sessionPaths = vi.spyOn(paths, "sessionPaths").mockReturnValue({
          ...originalPaths,
          dir: directory,
        });
        try {
          const env = { CODEX_BIN: codexBin, ...delegation };
          const command =
            mode === "terminal"
              ? CODEX_PROVIDER.buildTerminalCommand({ args: ["--", "Prompt"] }, env)
              : CODEX_PROVIDER.buildJsonCommand({}, env);
          const contextPath = join(directory, "delegation.json");
          const contextArg = `shell_environment_policy.set.DEV_ANYWHERE_DELEGATE_CONTEXT=${JSON.stringify(contextPath)}`;

          expect(command.args.slice(-4)).toEqual(
            mode === "terminal"
              ? ["-c", contextArg, "--", "Prompt"]
              : ["--listen", "stdio://", "-c", contextArg],
          );
          expect(JSON.parse(readFileSync(contextPath, "utf8"))).toEqual(delegation);
        } finally {
          sessionPaths.mockRestore();
        }
      });
    },
  );
});
