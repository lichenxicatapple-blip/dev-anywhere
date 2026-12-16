import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { localIpcEndpointPath } from "#src/common/paths.js";
import { startServiceControl, type DelegationInput } from "#src/common/service-control.js";
import { createDelegateCommand } from "#src/delegate.js";

const paths = vi.hoisted(() => ({ socket: "" }));
vi.mock("#src/common/paths.js", async (original) => ({
  ...(await original<typeof import("#src/common/paths.js")>()),
  get SERVICE_CONTROL_PATH() {
    return paths.socket;
  },
}));

describe("delegate CLI", () => {
  let directory: string;
  let server: Awaited<ReturnType<typeof startServiceControl>>;
  const exitCode = process.exitCode;
  const delegate = vi.fn(async (_input: DelegationInput) => [
    { targetSessionId: "a", status: "delivered" as const },
  ]);
  const output = vi.fn();
  const error = vi.fn();

  beforeEach(async () => {
    vi.clearAllMocks();
    directory = realpathSync(mkdtempSync(join(tmpdir(), "da-cli-")));
    paths.socket = localIpcEndpointPath(join(directory, "service.sock"));
    server = await startServiceControl({
      socketPath: paths.socket,
      delegate,
      onStop: vi.fn(),
      getStatus: () => {
        throw new Error("unexpected status request");
      },
    });
    vi.spyOn(console, "log").mockImplementation(output);
    vi.spyOn(console, "error").mockImplementation(error);
    for (const key of ["CONTEXT", "SOCKET", "SESSION", "PROOF"])
      vi.stubEnv("DEV_ANYWHERE_DELEGATE_" + key, undefined);
  });
  afterEach(() => {
    server.close();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    process.exitCode = exitCode;
    rmSync(directory, { recursive: true, force: true });
  });

  async function run(body: string | null, ...args: string[]) {
    const input = Object.assign(Readable.from(body === null ? [] : [body]), {
      isTTY: body === null,
    });
    vi.spyOn(process, "stdin", "get").mockReturnValue(input as unknown as typeof process.stdin);
    await createDelegateCommand().parseAsync(args, { from: "user" });
  }

  it("sends multiple files to all named sessions with caller-relative paths and explicit mode", async () => {
    vi.stubEnv("DEV_ANYWHERE_DELEGATE_SOCKET", paths.socket);
    vi.stubEnv("DEV_ANYWHERE_DELEGATE_SESSION", "sender");
    vi.stubEnv("DEV_ANYWHERE_DELEGATE_PROOF", "a".repeat(43));
    const a = join(directory, "第一 file.txt");
    const b = join(directory, "second.bin");
    writeFileSync(a, "a");
    writeFileSync(b, Buffer.of(0, 255));
    await run(
      "任务\n",
      "send",
      "--to=a",
      "--to=b",
      "--file",
      relative(process.cwd(), a),
      "--mode=directive",
      "--file=" + b,
    );
    expect(error).not.toHaveBeenCalled();
    expect(delegate.mock.calls[0]?.[0]).toMatchObject({
      destination: { kind: "targets", ids: ["a", "b"] },
      sessionId: "sender",
      mode: "directive",
      text: "任务",
      files: [a, b],
    });
    expect(JSON.parse(output.mock.calls[0]![0])).toEqual({
      deliveries: [{ targetSessionId: "a", status: "delivered" }],
    });
  });

  it.each([null, ""])(
    "allows file-only reply without a session environment (stdin %j)",
    async (body) => {
      const path = join(directory, "test.mp3");
      writeFileSync(path, "");
      await run(body, "reply", "--message-id=ABC123", "--file=" + relative(process.cwd(), path));
      expect(error).not.toHaveBeenCalled();
      expect(delegate.mock.calls[0]?.[0]).toEqual({
        destination: { kind: "reply", reference: "ABC123" },
        mode: "collaborative",
        text: "",
        files: [path],
      });
    },
  );

  it("prefers an explicitly selected reply profile to inherited credentials", async () => {
    vi.stubEnv("DEV_ANYWHERE_DELEGATE_SOCKET", join(directory, "wrong.sock"));
    vi.stubEnv("DEV_ANYWHERE_DELEGATE_SESSION", "sender");
    vi.stubEnv("DEV_ANYWHERE_DELEGATE_PROOF", "b".repeat(43));
    await run("reply", "reply", "--profile=test", "--message-id=ABC123");
    expect(delegate).toHaveBeenCalledOnce();
    expect(error).not.toHaveBeenCalled();
  });

  it.each(["", " ", "a".repeat(32769), "\u001b[31m"])(
    "rejects invalid text-only body %#",
    async (body) => {
      await run(body, "reply", "--message-id=ABC123");
      expect(error).toHaveBeenCalledOnce();
      expect(delegate).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    },
  );
  it("preserves an exact maximum-length body and both reply attachments", async () => {
    const files = ["first.patch", "收据.txt"].map((name) => join(directory, name));
    for (const path of files) writeFileSync(path, "content");
    const body = "字".repeat(32_768);
    await run(
      body,
      "reply",
      "--message-id=ABC123",
      "--mode",
      "directive",
      "--file",
      files[0],
      "--file",
      files[1],
    );
    expect(delegate.mock.calls[0]?.[0]).toEqual({
      destination: { kind: "reply", reference: "ABC123" },
      mode: "directive",
      text: body,
      files,
    });
  });

  it("rejects control characters in an attachment path", async () => {
    const path = join(directory, "bad\nheader.mp3");
    await run("body", "reply", "--message-id=ABC123", "--file", path);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("控制字符"));
    expect(delegate).not.toHaveBeenCalled();
  });

  it("rejects directories before sending a local request", async () => {
    await run("text", "reply", "--message-id=ABC123", "--file", directory);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("普通文件"));
    expect(delegate).not.toHaveBeenCalled();
  });
});
