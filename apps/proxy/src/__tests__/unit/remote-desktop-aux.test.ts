import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installUnicodeAux } from "#src/serve/remote-desktop/mac-aux-app.js";
import * as gui from "#src/serve/remote-desktop/mac-aqua-launch.js";
import { launchUnicodeAux } from "#src/serve/remote-desktop/mac-aux-channel.js";

const name = "DEV Anywhere Aux.app";
const app = "/fixture/" + name;
const bundle = "top.vita-tools.dev-anywhere.aux";
const source = "desktop-unicode-input.swift";
const template = "DEV-Anywhere-Aux.plist";
const icon = "DEV-Anywhere-Aux.icns";
const iconPath = "Contents/Resources/AppIcon.icns";
const noncePattern = /^[a-f0-9]{64}$/u;

describe.skipIf(process.platform === "win32")("Mac desktop input application", () => {
  let dir: string, root: string, assets: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "aux-suite-"));
    root = join(dir, "root");
    assets = join(dir, "assets");
    await mkdir(assets);
    await writeFile(join(assets, source), "fixture");
    await writeFile(join(assets, icon), Buffer.from([0x69, 0x63, 0x6e, 0x73, 0, 0xff]));
    await writeFile(join(assets, template), "__BUILD__\n__BUILD_KEY__");
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  });

  function toolchain() {
    let trusted = true;
    const run = vi.fn(async (bin: string, args: string[]) => {
      let stdout = "",
        stderr = "";
      const file = args.at(-1)!;
      if (bin === "/usr/bin/swiftc") {
        await writeFile(file, "local");
      } else if (bin === "/usr/bin/ditto") {
        const content = join(file, name, "Contents");
        await mkdir(join(content, "MacOS"), { recursive: true });
        const data = await readFile(args[2]!, "utf8");
        await writeFile(join(content, "Info.plist"), data + "\nuniversal");
        await writeFile(join(content, "MacOS", "desktop-unicode-input"), "developer");
      } else if (bin === "/usr/bin/plutil") {
        const [CFBundleVersion, DAInputBuildKey] = (await readFile(file, "utf8")).split("\n");
        stdout = JSON.stringify({
          CFBundleVersion,
          DAInputBuildKey,
          CFBundleIdentifier: bundle,
          LSUIElement: true,
          CFBundleExecutable: "desktop-unicode-input",
        });
      } else if (bin === "/usr/bin/codesign") {
        if (args.includes("--sign")) {
          expect(await readFile(join(file, iconPath))).toEqual(await readFile(join(assets, icon)));
        }
        const isFormal =
          (await readFile(join(file, "Contents/MacOS/desktop-unicode-input"), "utf8")) ===
          "developer";
        if (args[0] === "-d") stderr = isFormal ? "TeamIdentifier=4R235Q4LZQ" : "Signature=adhoc\n";
        if (args.includes("--verify")) {
          expect(args).toEqual(expect.arrayContaining(["--deep", "--strict"]));
          const requirement = args.find((a) => a.startsWith("-R="));
          expect(requirement).toContain(bundle);
          if (isFormal) {
            expect(requirement).toContain("4R235Q4LZQ");
            expect(requirement).toContain("anchor apple generic");
            expect(requirement).toContain("1.2.840.113635.100.6.1.13");
            if (!trusted) throw new Error("untrusted");
          }
        }
      } else throw new Error("unexpected binary");
      return { stdout, stderr };
    });
    const archive = join(assets, "DEV-Anywhere-Aux.app.zip");
    const manifest = join(assets, "DEV-Anywhere-Aux.manifest.json");
    const pack = async (build: number) => {
      const sha256 = createHash("sha256").update(String(build)).digest("hex");
      await writeFile(archive, String(build));
      await writeFile(manifest, JSON.stringify({ build, sha256, signed: true }));
    };
    const install = () => installUnicodeAux(new AbortController().signal, { assets, root, run });
    return {
      run,
      pack,
      install,
      archive,
      manifest,
      untrust: () => {
        trusted = false;
      },
    };
  }
  it("serializes profiles, reuses a stable app independently of RFB and atomically swaps updates", async () => {
    const { install, run } = toolchain();
    const path = join(root, name);
    expect(await Promise.all([install(), install()])).toEqual([path, path]);
    const first = (await lstat(path)).ino;
    await writeFile(join(assets, "rfb-vt-bridge.swift"), "unrelated");
    expect(await install()).toBe(path);
    expect((await lstat(path)).ino).toBe(first);
    expect(run.mock.calls.filter(([bin]) => bin === "/usr/bin/swiftc")).toHaveLength(1);
    await writeFile(join(assets, source), "changed");
    await install();
    expect((await lstat(path)).ino).not.toBe(first);
    expect(run.mock.calls.filter(([bin]) => bin === "/usr/bin/swiftc")).toHaveLength(2);
  });
  it("rebuilds the local app only when the icon bytes change", async () => {
    const { install, run } = toolchain();
    const installed = await install();
    const original = await readFile(join(assets, icon));
    const bundled = join(installed, iconPath);
    expect(await readFile(bundled)).toEqual(original);
    await writeFile(join(assets, icon), original);
    await install();
    expect(run.mock.calls.filter(([bin]) => bin === "/usr/bin/swiftc")).toHaveLength(1);
    const replacement = Buffer.concat([original, Buffer.from([0x01])]);
    await writeFile(join(assets, icon), replacement);
    await install();
    expect(await readFile(bundled)).toEqual(replacement);
    expect(run.mock.calls.filter(([bin]) => bin === "/usr/bin/swiftc")).toHaveLength(2);
  });
  it("respects the explicit per-test DEV_ANYWHERE_DIR instead of the user's Library", async () => {
    const { run } = toolchain();
    vi.stubEnv("DEV_ANYWHERE_DIR", dir);
    const installed = await installUnicodeAux(new AbortController().signal, { assets, run });
    expect(installed).toBe(join(dir, "macos", name));
  });
  it("promotes signed packages once, rejecting old versions and keeping the signed app without a zip", async () => {
    const { install, run, pack, archive, manifest } = toolchain();
    await install();
    run.mockClear();
    await pack(47);
    const app = await install();
    const first = (await lstat(app)).ino;
    await install();
    await pack(46);
    await install();
    await rm(archive);
    await rm(manifest);
    await install();
    expect((await lstat(app)).ino).toBe(first);
    await pack(48);
    await install();
    expect((await lstat(app)).ino).not.toBe(first);
    expect(run.mock.calls.some(([bin]) => bin === "/usr/bin/swiftc")).toBe(false);
  });
  it("atomically repairs an incomplete install only after verifying its signed replacement", async () => {
    const { install, pack, archive, run } = toolchain();
    await pack(42);
    const installed = await install();
    const original = (await lstat(installed)).ino;
    const binary = join(installed, "Contents/MacOS/desktop-unicode-input");
    await rm(binary);
    await writeFile(archive, "corrupt");
    await expect(install()).rejects.toThrow("digest");
    expect((await lstat(installed)).ino).toBe(original);
    await pack(42);
    expect(await install()).toBe(installed);
    expect((await lstat(installed)).ino).not.toBe(original);
    expect(await readFile(binary, "utf8")).toBe("developer");
    expect(run.mock.calls.some(([bin]) => bin === "/usr/bin/swiftc")).toBe(false);
  });
  it.each(["symlink", "file"])(
    "refuses to replace an install path occupied by a %s",
    async (kind) => {
      const { install, pack, run } = toolchain();
      await pack(42);
      await mkdir(root);
      const target = join(root, name);
      if (kind === "symlink") await symlink(assets, target);
      else await writeFile(target, "keep");
      await expect(install()).rejects.toThrow("Invalid input bundle directory");
      expect(run).not.toHaveBeenCalled();
      if (kind === "symlink") expect((await lstat(target)).isSymbolicLink()).toBe(true);
      else expect(await readFile(target, "utf8")).toBe("keep");
    },
  );
  it("does not silently downgrade a partial, corrupt or untrusted package", async () => {
    const { install, run, pack, manifest, archive, untrust } = toolchain();
    await pack(1);
    await rm(manifest);
    await expect(install()).rejects.toThrow("Incomplete");
    await pack(2);
    await writeFile(archive, "changed");
    await expect(install()).rejects.toThrow("digest");
    await pack(3);
    untrust();
    await expect(install()).rejects.toThrow("untrusted");
    expect(run.mock.calls.some(([bin]) => bin === "/usr/bin/swiftc")).toBe(false);
    expect(existsSync(join(root, name))).toBe(false);
  });
});

describe.skipIf(process.platform === "win32")("LaunchServices private bootstrap", () => {
  it.each(["ready", "cancel", "late"] as const)(
    "loads open(1) in Aqua and removes just that temporary job on %s",
    async (scenario) => {
      const controller = new AbortController();
      const bootout = vi.fn(async () => {});
      const task = { label: "test", bootout };
      const mode = vi.spyOn(gui, "needsAquaBridge").mockResolvedValue(true);
      let path = "";
      let peer: Socket | undefined;
      let complete: () => void = () => {};
      const launcher = vi
        .spyOn(gui, "launchInAquaGui")
        .mockImplementation(async ({ programArguments, signal, env }) => {
          path = programArguments.at(-1)!;
          expect(programArguments).toEqual([
            "/usr/bin/open",
            "-g",
            "-n",
            app,
            "--args",
            "--bootstrap",
            path,
          ]);
          expect(Object.keys(env).sort()).toEqual(["HOME", "PATH"]);
          if (scenario === "late") {
            await new Promise<void>((resolve) => {
              complete = resolve;
            });
            expect(signal.aborted).toBe(true);
          } else if (scenario === "ready") {
            const boot = JSON.parse(await readFile(path, "utf8"));
            peer = connect(boot.socketPath);
            peer.write(boot.nonce + "\n");
          }
          return task;
        });
      let socket: Socket | undefined;
      try {
        const result = launchUnicodeAux(app, controller.signal);
        if (scenario === "ready") {
          socket = await result;
          expect((await once(peer!, "data"))[0].toString()).toBe("ready\n");
          peer!.write("still-alive\n");
          const bytes = once(socket, "data");
          socket.resume();
          expect((await bytes)[0].toString()).toBe("still-alive\n");
        } else {
          await vi.waitFor(() => expect(launcher).toHaveBeenCalledOnce());
          controller.abort();
          await expect(result).rejects.toThrow("Input channel unavailable");
          complete();
        }
        await vi.waitFor(() => expect(bootout).toHaveBeenCalledOnce());
        expect(existsSync(dirname(path))).toBe(false);
      } finally {
        controller.abort();
        complete();
        socket?.destroy();
        peer?.destroy();
        launcher.mockRestore();
        mode.mockRestore();
      }
    },
  );
  it("closes a partial helper handshake and unloads its GUI job after five seconds", async () => {
    const controller = new AbortController();
    const bootout = vi.fn(async () => {});
    const mode = vi.spyOn(gui, "needsAquaBridge").mockResolvedValue(true);
    let started!: (path: string) => void;
    const listening = new Promise<string>((resolve) => {
      started = resolve;
    });
    const launcher = vi
      .spyOn(gui, "launchInAquaGui")
      .mockImplementation(async ({ programArguments }) => {
        started(programArguments.at(-1)!);
        return { label: "test", bootout };
      });
    let peer: Socket | undefined;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const unavailable = expect(launchUnicodeAux(app, controller.signal)).rejects.toThrow(
        "Input channel unavailable",
      );
      const path = await listening;
      const { socketPath, nonce } = JSON.parse(await readFile(path, "utf8"));
      peer = connect(socketPath);
      await once(peer, "connect");
      const closed = once(peer, "close");
      peer.write(nonce.substring(0, 32));
      await vi.advanceTimersByTimeAsync(4999);
      expect(bootout).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await unavailable;
      await closed;
      expect(bootout).toHaveBeenCalledOnce();
      expect(existsSync(dirname(path))).toBe(false);
    } finally {
      controller.abort();
      peer?.destroy();
      launcher.mockRestore();
      mode.mockRestore();
      vi.useRealTimers();
    }
  });
  it("authenticates a single peer without passing a nonce on the command line", async () => {
    let peer: Socket | undefined;
    let args: string[] = [],
      bin = "",
      path = "",
      nonce = "";
    const socket = await launchUnicodeAux(app, new AbortController().signal, async (tool, argv) => {
      args = argv;
      bin = tool;
      path = argv.at(-1)!;
      const boot = JSON.parse(await readFile(path, "utf8"));
      nonce = boot.nonce;
      expect(boot.parentPid).toBe(process.pid);
      expect(Buffer.byteLength(boot.socketPath)).toBeLessThan(100);
      for (const file of [path, boot.socketPath, dirname(path)]) {
        expect((await lstat(file)).mode & 0o777).toBe(file === dirname(path) ? 0o700 : 0o600);
      }
      await rm(path);
      const wrong = connect(boot.socketPath);
      wrong.write("z".repeat(64) + "\n");
      await once(wrong, "close");
      peer = connect(boot.socketPath);
      peer.write(nonce.slice(0, 7));
      peer.write(nonce.slice(7) + "\n");
    });
    try {
      expect(bin).toBe("/usr/bin/open");
      expect(args).toEqual(["-g", "-n", app, "--args", "--bootstrap", path]);
      expect(dirname(dirname(path))).toBe(await realpath("/tmp"));
      expect(nonce).toMatch(noncePattern);
      expect(args.join(" ")).not.toContain(nonce);
      expect(existsSync(dirname(path))).toBe(false);
      expect((await once(peer!, "data"))[0].toString()).toBe("ready\n");
    } finally {
      socket.destroy();
      peer?.destroy();
    }
  });
  it.each(["cancel", "error"])(
    "removes the file, listener and partial handshakes on launch %s",
    async (kind) => {
      let path = "";
      const controller = new AbortController();
      const result = launchUnicodeAux(app, controller.signal, async (_, argv) => {
        path = argv.at(-1)!;
        if (kind === "error") throw new Error("untrusted error");
        controller.abort();
      });
      await expect(result).rejects.toThrow("Input channel unavailable");
      expect(path).not.toBe("");
      expect(existsSync(dirname(path))).toBe(false);
    },
  );
});
