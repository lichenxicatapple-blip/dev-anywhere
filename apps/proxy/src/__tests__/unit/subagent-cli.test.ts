import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSubagentCommand } from "#src/subagent.js";
import { buildProxyProfilePaths } from "#src/common/paths.js";
import { requestSubagent } from "#src/common/service-control.js";

vi.mock("#src/common/service-control.js", () => ({ requestSubagent: vi.fn() }));

const identity = {
  DEV_ANYWHERE_DELEGATE_SESSION: "root",
  DEV_ANYWHERE_DELEGATE_PROOF: "z".repeat(43),
  DEV_ANYWHERE_DELEGATE_SOCKET: "/test/child.sock",
};
const exitCode = process.exitCode;
async function run(...args: string[]) {
  const lines = vi.spyOn(console, "log").mockReturnValue();
  const root = new Command().option("--profile <name>");
  const cmd = createSubagentCommand().exitOverride();
  for (const child of cmd.commands) child.exitOverride();
  await root
    .addCommand(cmd)
    .parseAsync(args, { from: "user" })
    .catch((error: unknown) => {
      if (!(error instanceof Error) || error.name !== "CommanderError") throw error;
    });
  expect(lines).toHaveBeenCalledTimes(1);
  const raw = String(lines.mock.calls[0][0]);
  expect(raw).not.toContain(identity.DEV_ANYWHERE_DELEGATE_PROOF);
  expect(raw).not.toContain("\n");
  return JSON.parse(raw) as Record<string, unknown>;
}

beforeEach(() => {
  vi.stubEnv("DEV_ANYWHERE_DELEGATE_CONTEXT", undefined);
  for (const [key, value] of Object.entries(identity)) vi.stubEnv(key, value);
  vi.mocked(requestSubagent).mockImplementation(async (_, input) => ({
    requestId: input.requestId,
    status: "ready",
  }));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  process.exitCode = exitCode;
});
describe("subagent command", () => {
  it.each([
    ["--profile", "qa", "subagent", "create"],
    ["subagent", "--profile", "qa", "create"],
    ["subagent", "create", "--profile", "qa"],
  ])("routes explicit profiles through %s %s %s %s", async (...args) => {
    expect(
      await run(
        ...args,
        "--provider",
        "antigravity",
        "--cwd",
        "/project",
        "--proxy",
        "B",
        "--name",
        "Agent",
        "--plan",
        "--request-id",
        "new1",
      ),
    ).toMatchObject({ status: "ready", requestId: "new1" });
    expect(requestSubagent).toHaveBeenCalledWith(
      buildProxyProfilePaths(homedir(), "qa").serviceControlPath,
      {
        requestId: "new1",
        sessionId: "root",
        proof: identity.DEV_ANYWHERE_DELEGATE_PROOF,
        action: {
          kind: "create",
          provider: "antigravity",
          proxyId: "B",
          cwd: "/project",
          name: "Agent",
          plan: true,
        },
      },
    );
  });
  it.each([
    { argv: ["list", "--all"], action: { kind: "list", all: true } },
    { argv: ["targets", "--proxy", "B"], action: { kind: "targets", proxyId: "B" } },
    {
      argv: ["close", "--id", "child", "--force"],
      action: { kind: "close", sessionId: "child", force: true },
    },
  ])("reuses the originating identity for $action.kind", async ({ argv, action }) => {
    const answer = await run("subagent", ...argv);
    expect(requestSubagent).toHaveBeenCalledWith(identity.DEV_ANYWHERE_DELEGATE_SOCKET, {
      requestId: answer.requestId,
      sessionId: "root",
      proof: identity.DEV_ANYWHERE_DELEGATE_PROOF,
      action,
    });
  });
  it("honors Codex context and reports lost acknowledgements with the same key", async () => {
    const dir = mkdtempSync(join(tmpdir(), "da-cli-"));
    try {
      const file = join(dir, "context.json");
      writeFileSync(file, JSON.stringify({ ...identity, DEV_ANYWHERE_DELEGATE_SESSION: "codex1" }));
      vi.stubEnv("DEV_ANYWHERE_DELEGATE_CONTEXT", file);
      vi.mocked(requestSubagent).mockResolvedValueOnce(null);
      expect(
        await run("subagent", "create", "--provider", "codex", "--request-id", "create1"),
      ).toMatchObject({
        requestId: "create1",
        code: "service_unavailable",
        retryable: true,
        error: expect.any(String),
      });
      expect(requestSubagent).toHaveBeenCalledOnce();
      expect(requestSubagent).toHaveBeenCalledWith(
        identity.DEV_ANYWHERE_DELEGATE_SOCKET,
        expect.objectContaining({ sessionId: "codex1" }),
      );
      expect(process.exitCode).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it.each([
    ["create"],
    ["create", "--provider", "unknown"],
    ["create", "--permission", "auto"],
    ["close"],
    ["list", "text"],
    ["messages"],
  ])("rejects invalid %s", async (...args) => {
    expect(await run("subagent", ...args)).toMatchObject({
      requestId: expect.any(String),
      code: "invalid_arguments",
      retryable: false,
    });
    expect(requestSubagent).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });
  it("rejects missing proof without trying any profile", async () => {
    vi.stubEnv("DEV_ANYWHERE_DELEGATE_PROOF", undefined);
    expect(await run("subagent", "targets")).toMatchObject({ code: "invalid_identity" });
    expect(requestSubagent).not.toHaveBeenCalled();
  });
  it("reports ipc_connect_denied when a sandbox blocks local socket connect", async () => {
    const denied = Object.assign(new Error("connect EPERM /tmp/service-control.sock"), {
      code: "EPERM",
    });
    vi.mocked(requestSubagent).mockRejectedValueOnce(denied);
    expect(await run("subagent", "targets")).toMatchObject({
      code: "ipc_connect_denied",
      retryable: true,
    });
    expect(process.exitCode).toBe(1);
  });
});
