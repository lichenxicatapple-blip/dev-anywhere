import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";

const hook = new URL("../../../scripts/postinstall.cjs", import.meta.url);
const script = readFileSync(hook, "utf8");

describe("cross-platform package installation", () => {
  it.each(["win32", "linux"])("does not execute POSIX setup on %s", (platform) => {
    const require = vi.fn();
    runInNewContext(script, { process: { platform, env: {} }, require });
    expect(require).not.toHaveBeenCalled();
  });

  it("adds executable permission only to macOS spawn helpers", () => {
    const chmodSync = vi.fn();
    const fs = {
      readdirSync: () => ["darwin-arm64", "darwin-x64", "win32-x64", "linux-x64"],
      statSync: () => ({ mode: 0o644 }),
      chmodSync,
    };
    const require = Object.assign((name: string) => (name === "node:fs" ? fs : path.posix), {
      resolve: () => "/package/node-pty/package.json",
    });
    runInNewContext(script, { process: { platform: "darwin", env: {} }, require, console });
    expect(chmodSync.mock.calls).toEqual([
      ["/package/node-pty/prebuilds/darwin-arm64/spawn-helper", 0o755],
      ["/package/node-pty/prebuilds/darwin-x64/spawn-helper", 0o755],
    ]);
  });

  it("skips chmod when macOS spawn helpers are already executable", () => {
    const chmodSync = vi.fn();
    const fs = {
      readdirSync: () => ["darwin-arm64", "darwin-x64"],
      statSync: () => ({ mode: 0o100755 }),
      chmodSync,
    };
    const require = Object.assign((name: string) => (name === "node:fs" ? fs : path.posix), {
      resolve: () => "/package/node-pty/package.json",
    });
    runInNewContext(script, { process: { platform: "darwin", env: {} }, require, console });
    expect(chmodSync).not.toHaveBeenCalled();
  });
});

describe("bundled delegation skill", () => {
  const temporaryRoots: string[] = [];
  const skill =
    "---\nname: da-delegate\ndescription: Delegate an Agent task.\n---\n\nInitial instructions.\n";

  afterEach(() => {
    for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  function fixture() {
    const root = mkdtempSync(path.join(tmpdir(), "da-postinstall-"));
    temporaryRoots.push(root);
    const home = path.join(root, "home");
    const scripts = path.join(root, "scripts");
    const bundledDirectory = path.join(root, "dist", "skills", "da-delegate");
    mkdirSync(scripts);
    mkdirSync(home);
    mkdirSync(bundledDirectory, { recursive: true });
    copyFileSync(hook, path.join(scripts, "postinstall.cjs"));
    copyFileSync(
      new URL("./install-delegation-skill.cjs", hook),
      path.join(scripts, "install-delegation-skill.cjs"),
    );
    const bundled = path.join(bundledDirectory, "SKILL.md");
    writeFileSync(bundled, skill);
    const other = path.join(root, "dist", "skills", "da-subagent", "SKILL.md");
    mkdirSync(path.dirname(other), { recursive: true });
    writeFileSync(other, skill.replace("da-delegate", "da-subagent"));
    const installed = (...directory: string[]) =>
      path.join(home, ...directory, "skills", "da-delegate", "SKILL.md");

    function postinstall(env: NodeJS.ProcessEnv = {}) {
      execFileSync(process.execPath, [path.join(scripts, "postinstall.cjs")], {
        env: {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          CLAUDE_CONFIG_DIR: "",
          CURSOR_CONFIG_DIR: "",
          npm_config_global: "true",
          ...env,
        },
        stdio: "pipe",
      });
    }

    return { home, bundled, other, installed, postinstall };
  }

  it("updates both managed stamps independently and protects locally edited copies", () => {
    const { other, installed, postinstall } = fixture();
    postinstall();
    const first = installed(".agents").replace("da-delegate", "da-subagent");
    const edited = installed(".claude").replace("da-delegate", "da-subagent");
    expect(readFileSync(first, "utf8")).toContain("DEV Anywhere da-subagent sha256:");
    expect(readFileSync(installed(".agents"), "utf8")).toContain(
      "DEV Anywhere da-delegate sha256:",
    );
    writeFileSync(edited, "custom");
    writeFileSync(other, "New subagent policy");
    postinstall();
    expect(readFileSync(first, "utf8")).toContain("New subagent policy");
    expect(readFileSync(edited, "utf8")).toBe("custom");
  });
  it("installs for each agent and replaces the managed copy on upgrade", () => {
    const { bundled, installed, postinstall } = fixture();
    const destinations = [
      installed(".agents"),
      installed(".claude"),
      installed(".cursor"),
      installed(".gemini", "antigravity-cli"),
    ];

    postinstall();
    for (const destination of destinations)
      expect(readFileSync(destination, "utf8")).toContain(skill);

    const updated = skill.replace("Initial instructions.", "Updated instructions.");
    writeFileSync(bundled, updated);
    postinstall();
    for (const destination of destinations) {
      expect(readFileSync(destination, "utf8")).toContain(updated);
    }
  });

  it("leaves user-maintained content in place while updating other agents", () => {
    const { bundled, installed, postinstall } = fixture();
    const manual = installed(".agents");
    mkdirSync(path.dirname(manual), { recursive: true });
    writeFileSync(manual, "User-installed skill\n");
    postinstall();
    const edited = installed(".claude");
    const editedContent = readFileSync(edited, "utf8").replace("Initial", "User-edited");
    writeFileSync(edited, editedContent);
    writeFileSync(bundled, skill.replace("Initial", "Updated"));

    postinstall();

    expect(readFileSync(manual, "utf8")).toBe("User-installed skill\n");
    expect(readFileSync(edited, "utf8")).toBe(editedContent);
    expect(readFileSync(installed(".cursor"), "utf8")).toContain("Updated instructions.");
  });

  it("uses the configured Claude and Cursor data directories", () => {
    const { home, installed, postinstall } = fixture();
    postinstall({
      CLAUDE_CONFIG_DIR: path.join(home, "claude-profile"),
      CURSOR_CONFIG_DIR: "~/cursor-profile",
    });
    expect(existsSync(installed("claude-profile"))).toBe(true);
    expect(existsSync(installed("cursor-profile"))).toBe(true);
    expect(existsSync(installed(".claude"))).toBe(false);
    expect(existsSync(installed(".cursor"))).toBe(false);
  });

  it("keeps dependency installation in a checkout from writing user skills", () => {
    const { installed, postinstall } = fixture();
    postinstall({ npm_config_global: "" });
    expect(existsSync(installed(".agents"))).toBe(false);
  });
});
