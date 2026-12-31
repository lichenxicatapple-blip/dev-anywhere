import { exec } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CURSOR_PROVIDER } from "#src/providers/cursor.js";
import { HookRegistry } from "#src/serve/hook-registry.js";
import { HookServer, type AuthenticatedHookEvent } from "#src/serve/hook-server.js";
import { PermissionBroker } from "#src/serve/permission-broker.js";

const fixture = vi.hoisted(() => ({ root: "" }));
vi.mock("#src/common/paths.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#src/common/paths.js")>();
  return { ...actual, sessionPaths: (id: string) => actual.buildSessionPaths(fixture.root, id) };
});

const events = {
  sessionStart: "SessionStart",
  beforeSubmitPrompt: "UserPromptSubmit",
  preToolUse: "PreToolUse",
  postToolUse: "PostToolUse",
  postToolUseFailure: "PostToolUseFailure",
  stop: "Stop",
};

function run(command: string, cwd: string, env: NodeJS.ProcessEnv, input: string) {
  return new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    const child = exec(command, { cwd, env, timeout: 5000 }, (error, stdout, stderr) => {
      if (error) reject(error);
      else resolve({ stdout, stderr });
    });
    child.stdin!.end(input);
  });
}

describe("Cursor session plugin", () => {
  let cwd: string;
  beforeEach(() => {
    fixture.root = mkdtempSync(join(tmpdir(), "cursor's $PWD & project-"));
    cwd = join(fixture.root, "repository");
    mkdirSync(cwd);
  });
  afterEach(() => rmSync(fixture.root, { recursive: true, force: true }));

  it("quotes Windows executable and script paths but leaves the final event unquoted", () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    const execPath = Object.getOwnPropertyDescriptor(process, "execPath")!;
    const node = "C:\\Program Files\\nodejs\\node.exe";
    const hook = {
      provider: "cursor",
      sessionId: "win32",
      token: "secret",
      marker: "marker",
      hookUrl: "http://127.0.0.1:1/hook",
    } as const;
    try {
      Object.defineProperty(process, "platform", { value: "win32" });
      Object.defineProperty(process, "execPath", { value: node });
      const { args } = CURSOR_PROVIDER.buildTerminalCommand(
        { args: [], hook },
        { CURSOR_BIN: "cursor-agent.exe" },
      );
      const hooksDir = join(args[1], "hooks");
      const { hooks } = JSON.parse(readFileSync(join(hooksDir, "hooks.json"), "utf8"));
      const script = join(hooksDir, "forward.mjs");
      for (const [name, event] of Object.entries(events)) {
        expect(hooks[name][0].command).toBe('"' + node + '" "' + script + '" ' + event);
      }
    } finally {
      Object.defineProperty(process, "platform", platform);
      Object.defineProperty(process, "execPath", execPath);
    }
  });

  it("installs six session-only commands and forwards authenticated neutral events through the shell", async () => {
    const registry = new HookRegistry();
    const received: AuthenticatedHookEvent[] = [];
    const server = new HookServer({
      port: 0,
      registry,
      permissionBroker: new PermissionBroker(),
      onEvent: (event) => received.push(event),
    });
    await server.start();
    try {
      const hook = {
        ...registry.registerSession("cursor-session", "cursor"),
        hookUrl: "http://127.0.0.1:" + server.getListeningPort() + "/hook",
      };
      const env = { ...process.env, CURSOR_BIN: process.execPath };
      const args = ["--resume", "native", "--", "a prompt"];
      const local = CURSOR_PROVIDER.buildTerminalCommand({ args, cwd, hook }, env);
      const dir = join(fixture.root, hook.sessionId, "cursor-pty-plugin");
      expect(local.args).toEqual(["--resume", "native", "--plugin-dir", dir, "--", "a prompt"]);
      expect(local.env).toMatchObject({
        DEV_ANYWHERE_SESSION_ID: hook.sessionId,
        DEV_ANYWHERE_PROVIDER: "cursor",
        DEV_ANYWHERE_HOOK_TOKEN: hook.token,
        DEV_ANYWHERE_HOOK_MARKER: hook.marker,
        DEV_ANYWHERE_HOOK_URL: hook.hookUrl,
      });
      const hosted = CURSOR_PROVIDER.buildTerminalCommand(
        { args, cwd, hook, permissionMode: "auto" },
        env,
      );
      expect(hosted.args).toEqual([
        "--resume",
        "native",
        "--trust",
        "--auto-review",
        "--plugin-dir",
        dir,
        "--",
        "a prompt",
      ]);
      expect(args).toEqual(["--resume", "native", "--", "a prompt"]);
      expect(CURSOR_PROVIDER.buildJsonCommand({ cwd, hook }, env)).toEqual({
        command: process.execPath,
        args: ["acp"],
        env,
      });
      expect(readdirSync(cwd)).toEqual([]);
      const manifest = readFileSync(join(dir, ".cursor-plugin", "plugin.json"), "utf8");
      expect(JSON.parse(manifest)).toEqual({
        name: "dev-anywhere-hooks",
        version: "1.0.0",
        description: "DEV Anywhere lifecycle hooks",
      });
      const hooksPath = join(dir, "hooks");
      const script = readFileSync(join(hooksPath, "forward.mjs"), "utf8");
      const config = readFileSync(join(hooksPath, "hooks.json"), "utf8");
      expect(manifest + script + config).not.toContain(hook.token);
      const { version, hooks } = JSON.parse(config);
      expect(version).toBe(1);
      expect(Object.keys(hooks).sort()).toEqual(Object.keys(events).sort());
      const payload = {
        request_id: "cursor-1",
        tool_name: "Shell",
        tool_input: { command: "echo 你好" },
      };
      for (const [name, event] of Object.entries(events)) {
        expect(hooks[name]).toEqual([{ type: "command", command: expect.any(String), timeout: 5 }]);
        const command = hooks[name][0].command;
        expect(command).toContain("forward.mjs");
        expect(command.endsWith(" " + event)).toBe(true);
        expect(await run(command, cwd, local.env, JSON.stringify(payload))).toEqual({
          stdout: "{}",
          stderr: "",
        });
        expect(received.at(-1)).toEqual({
          sessionId: hook.sessionId,
          provider: "cursor",
          event,
          requestId: "cursor-1",
          payload,
        });
      }
      const stop = hooks.stop[0].command;
      expect(await run(stop, cwd, local.env, "bad json")).toEqual({ stdout: "{}", stderr: "" });
      expect(
        await run(stop, cwd, { ...local.env, DEV_ANYWHERE_HOOK_TOKEN: "wrong" }, "{}"),
      ).toEqual({ stdout: "{}", stderr: "" });
      await server.close();
      expect(await run(stop, cwd, local.env, "{}")).toEqual({ stdout: "{}", stderr: "" });
      expect(received).toHaveLength(6);
      expect(readdirSync(cwd)).toEqual([]);
    } finally {
      await server.close();
    }
  });
});
