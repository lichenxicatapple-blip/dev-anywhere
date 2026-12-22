import { EventEmitter } from "node:events";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  spawn: native.spawn,
}));

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const load = () => import("#src/serve/remote-desktop/mac-aqua-launch.js");
function processStub(status: number | null, name = "") {
  const proc = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    kill: vi.fn(() => proc.emit("close", null, "SIGKILL")),
  });
  if (status !== null)
    queueMicrotask(() => {
      proc.stdout.emit("data", Buffer.from(name));
      proc.emit("close", status);
    });
  return proc;
}
const launchOptions = () => ({
  labelPrefix: "top.vita-tools.dev-anywhere.test",
  programArguments: ["/fixture/a & <b>", "a'\"b", "--bootstrap", "/folder/record"],
  env: { PATH: "/usr/bin:/bin", HOME: "/test<&>", PRIVATE_VALUE: "must-not-appear" },
  signal: new AbortController().signal,
});

describe("on-demand per-user Aqua tasks", () => {
  beforeEach(() => {
    vi.resetModules();
    Object.defineProperty(process, "platform", { value: "darwin" });
  });
  afterEach(() => {
    Object.defineProperty(process, "platform", platform);
    native.spawn.mockReset();
  });
  it.each([
    ["  Aqua\n", 0, false],
    [" System\n", 0, true],
    ["Background", 0, true],
    ["", 0, false],
    ["System", 1, false],
  ] as const)(
    "memoizes managername %j (exit %s) once per process",
    async (domain, status, expected) => {
      native.spawn.mockImplementation(() => processStub(status, domain));
      const { needsAquaBridge } = await load();
      expect(await Promise.all([needsAquaBridge(), needsAquaBridge()])).toEqual([
        expected,
        expected,
      ]);
      expect(await needsAquaBridge()).toBe(expected);
      expect(native.spawn).toHaveBeenCalledExactlyOnceWith(
        "/bin/launchctl",
        ["managername"],
        expect.objectContaining({ timeout: 2000 }),
      );
    },
  );
  it("does not touch launchctl off macOS and tolerates a missing command", async () => {
    Object.defineProperty(process, "platform", { value: "linux" });
    const { needsAquaBridge } = await load();
    expect(await needsAquaBridge()).toBe(false);
    expect(native.spawn).not.toHaveBeenCalled();
    Object.defineProperty(process, "platform", { value: "darwin" });
    native.spawn.mockImplementation(() => {
      throw new Error("unavailable");
    });
    expect(await needsAquaBridge()).toBe(false);
  });
  it("does not cache GUI session liveness or read the user's login environment", async () => {
    const { hasAquaSession } = await load();
    native.spawn
      .mockImplementationOnce(() => processStub(113))
      .mockImplementationOnce(() => processStub(0));
    expect(await hasAquaSession(501)).toBe(false);
    expect(await hasAquaSession(501)).toBe(true);
    expect(native.spawn).toHaveBeenCalledTimes(2);
    expect(native.spawn).toHaveBeenLastCalledWith(
      "/bin/launchctl",
      ["print", "gui/501"],
      expect.objectContaining({ timeout: 2000, stdio: ["ignore", "ignore", "ignore"] }),
    );
  });

  it.skipIf(platform.value === "win32")(
    "escapes a private one-shot plist and unloads by unique label only",
    async () => {
      const { launchInAquaGui } = await load();
      const domain = "gui/" + process.getuid!();
      let file = "";
      let xml = "";
      native.spawn.mockImplementation((_binary: string, args: string[]) => {
        if (args[0] === "bootstrap") {
          file = args[2];
          expect(dirname(dirname(file))).toBe(realpathSync("/tmp"));
          expect(lstatSync(dirname(file)).mode & 0o777).toBe(0o700);
          expect(lstatSync(file).mode & 0o777).toBe(0o600);
          xml = readFileSync(file, "utf8");
        }
        return processStub(args[0] === "bootstrap" ? 0 : 113);
      });
      const job = await launchInAquaGui(launchOptions());
      expect(job.label).toMatch(/^top\.vita-tools\.dev-anywhere\.test\.[a-f0-9]{32}$/u);
      expect(native.spawn).toHaveBeenCalledWith(
        "/bin/launchctl",
        ["bootstrap", domain, file],
        expect.objectContaining({ timeout: 5000 }),
      );
      expect(existsSync(dirname(file))).toBe(false);
      expect(xml).toContain("<key>Label</key><string>" + job.label + "</string>");
      expect(xml).toContain("<key>LimitLoadToSessionType</key><string>Aqua</string>");
      expect(xml).toContain("<key>RunAtLoad</key><true/>");
      expect(xml).toContain("<key>KeepAlive</key><false/>");
      expect(xml).toContain("/fixture/a &amp; &lt;b&gt;");
      expect(xml).toContain("a&apos;&quot;b");
      expect(xml).toContain("/test&lt;&amp;&gt;");
      expect(xml).not.toContain("must-not-appear");
      expect(xml.match(/\/dev\/null/gu)).toHaveLength(2);
      await Promise.all([job.bootout(), job.bootout()]);
      expect(native.spawn).toHaveBeenCalledTimes(2);
      expect(native.spawn).toHaveBeenLastCalledWith(
        "/bin/launchctl",
        ["bootout", domain + "/" + job.label],
        expect.objectContaining({ timeout: 3000 }),
      );
    },
  );

  it.skipIf(platform.value === "win32").each(["failure", "abort", "timeout"])(
    "rolls back the file and label on bootstrap %s even if bootout fails",
    async (failure) => {
      const { launchInAquaGui } = await load();
      const cancel = new AbortController();
      const options = { ...launchOptions(), signal: cancel.signal };
      const child = processStub(failure === "failure" ? 5 : null);
      native.spawn.mockReturnValueOnce(child).mockImplementationOnce(() => processStub(5));
      const pending = launchInAquaGui(options);
      const file = native.spawn.mock.calls[0]![1][2];
      const label = readFileSync(file, "utf8").match(/<key>Label<\/key><string>([^<]+)/u)![1];
      if (failure === "abort") cancel.abort();
      if (failure === "timeout") child.emit("close", null, "SIGKILL");
      await expect(pending).rejects.toThrow("Desktop GUI launch failed");
      if (failure === "abort") expect(child.kill).toHaveBeenCalledWith("SIGKILL");
      expect(existsSync(dirname(file))).toBe(false);
      expect(native.spawn.mock.calls[1]![1]).toEqual([
        "bootout",
        "gui/" + process.getuid!() + "/" + label,
      ]);
    },
  );
  it("refuses pre-cancelled launches and invalid arguments before registration", async () => {
    const { launchInAquaGui } = await load();
    await expect(
      launchInAquaGui({ ...launchOptions(), signal: AbortSignal.abort() }),
    ).rejects.toThrow();
    await expect(
      launchInAquaGui({ ...launchOptions(), labelPrefix: "bad/label" }),
    ).rejects.toThrow();
    await expect(
      launchInAquaGui({ ...launchOptions(), programArguments: ["/x", "bad\n"] }),
    ).rejects.toThrow();
    expect(native.spawn).not.toHaveBeenCalled();
  });
});
