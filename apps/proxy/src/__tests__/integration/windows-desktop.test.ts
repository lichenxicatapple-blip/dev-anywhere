import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { connect as connectSocket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NativeReader } from "#src/serve/remote-desktop/native-reader.js";
import {
  compileWindowsDesktop,
  WindowsDesktopTool,
  windowsDesktopServiceIdentity,
} from "#src/serve/remote-desktop/windows-tool.js";
import { hashAccessPassword } from "#src/serve/remote-desktop/windows-auth.js";

const run = promisify(execFile);
const windows = process.platform === "win32" && process.arch === "x64";

async function runPowerShell(lines: string[], extraEnv: Record<string, string> = {}) {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$env:PSModulePath = $PSHOME + '\\Modules'",
    "$ProgressPreference = 'SilentlyContinue'",
    "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)",
    "try {",
    ...lines.map((line) => "  " + line),
    "} catch {",
    "  [Console]::Error.WriteLine($_.ToString())",
    "  exit 1",
    "}",
  ].join("\n");
  try {
    await run(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-EncodedCommand",
        Buffer.from(script, "utf16le").toString("base64"),
      ],
      {
        windowsHide: true,
        timeout: 25000,
        env: { ...process.env, ...extraEnv },
      },
    );
  } catch (err) {
    const detail = err as { stderr?: string; stdout?: string; message?: string };
    throw new Error(
      `PowerShell check failed: ${(detail.stderr || detail.stdout || detail.message || String(err)).trim()}`,
      { cause: err },
    );
  }
}

function requestPipeLine(pipePath: string, payload: object): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const socket = connectSocket(pipePath);
    let data = "";
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("Pipe request timed out"));
    }, 5000);
    socket.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    socket.on("connect", () => {
      socket.write(JSON.stringify(payload) + "\n");
    });
    socket.on("data", (chunk: Buffer) => {
      data += chunk.toString("utf8");
      const nl = data.indexOf("\n");
      if (nl >= 0) {
        clearTimeout(timer);
        socket.destroy();
        resolve(JSON.parse(data.slice(0, nl)) as Record<string, unknown>);
      }
    });
  });
}

describe.skipIf(!windows)("Windows x64 / Framework desktop helper", () => {
  let folder: string, exe: string;
  const signal = new AbortController();
  beforeAll(async () => {
    folder = await mkdtemp(join(tmpdir(), "da-桌面-"));
    exe = await compileWindowsDesktop(signal.signal, folder);
  }, 60000);
  afterAll(async () => {
    signal.abort();
    if (folder) await rm(folder, { recursive: true, force: true, maxRetries: 5 });
  });
  it("compiles the packaged sources once and reuses the cache", async () => {
    expect(await compileWindowsDesktop(signal.signal, folder)).toBe(exe);
    expect((await readFile(exe)).subarray(0, 2).toString()).toBe("MZ");
  });
  it("encodes 320x192 and 4K->1080p offscreen GDI patterns, verifies RFC 7914 scrypt parity, input structs and clipboard policy", async () => {
    const { stdout } = await run(exe, ["--self-test"], {
      encoding: "buffer",
      maxBuffer: 32 * 1024 * 1024,
      timeout: 35000,
      windowsHide: true,
    });
    let config = false,
      keyframes = 0,
      pframes = 0,
      done = false;
    const reader = new NativeReader();
    for (let i = 0; i < stdout.length; i += 317)
      reader.push(stdout.subarray(i, i + 317), (header, body) => {
        expect(done).toBe(false);
        if (header.type === "passed") {
          expect(header).toMatchObject({
            input: true,
            clipboardPolicy: true,
            offscreen: true,
            scrypt: true,
            uhd4k: true,
          });
          done = true;
          return;
        }
        const types: number[] = [];
        for (let n = 0; n + 4 < body.length; n++)
          if (body.readUInt32BE(n) === 1) types.push(body[n + 4] & 31);
        if (header.type === "configuration") {
          expect(config).toBe(false);
          expect(types).toEqual([7, 8]);
          config = true;
          return;
        }
        expect(header.type).toBe("frame");
        expect(header.keyframe).toBe(config);
        expect(types).not.toContain(7);
        expect(types).not.toContain(8);
        expect(types).toContain(config ? 5 : 1);
        if (config) keyframes++;
        else pframes++;
        config = false;
      });
    expect(done).toBe(true);
    expect(config).toBe(false);
    expect(keyframes).toBeGreaterThanOrEqual(2);
    expect(pframes).toBeGreaterThan(0);
  }, 40000);
  it("publishes the current user's verifier with a protected ACL across rotations", async () => {
    const tool = new WindowsDesktopTool();
    const path = join(folder, "windows-desktop-auth.json");
    // Keep compilation, policy and temporary files inside the fixture.
    tool.ensure = async () => exe;
    try {
      const password = await hashAccessPassword("test-only");
      for (const current of [password, null]) {
        await tool.save(path, { version: 1, enabled: true, password: current });
        expect(JSON.parse(await readFile(path, "utf8")).password).toEqual(current);
        await runPowerShell(
          [
            "$acl = Get-Acl -LiteralPath $env:DA_TEST_ACCESS_PATH",
            "$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
            "$rules = $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])",
            "if (!$acl.AreAccessRulesProtected -or $rules.Count -ne 1 -or $rules[0].IdentityReference.Value -ne $sid) {",
            "  throw ('Unexpected user auth file ACL count=' + $rules.Count)",
            "}",
          ],
          { DA_TEST_ACCESS_PATH: path },
        );
      }
    } finally {
      tool.dispose();
    }
  }, 30000);
  it("does not open an interactive desktop during a read-only status check", async () => {
    const tool = new WindowsDesktopTool();
    tool.ensure = async () => exe;
    try {
      const result = await tool.status();
      expect(result.username.length).toBeGreaterThan(0);
      expect(["ready", "elevated", "inactive", "locked", "unavailable"]).toContain(result.state);
    } finally {
      tool.dispose();
    }
  }, 15000);
  it("installs, authenticates against, rotates passwords on, and uninstalls a real LocalSystem SCM service", async () => {
    const profile = `ci-${randomUUID().slice(0, 12)}`;
    const tool = new WindowsDesktopTool(undefined, profile);
    const snap = await tool.status();
    if (!snap.elevated || !snap.sid) {
      tool.dispose();
      if (process.env.CI) {
        throw new Error(`Expected elevated Windows CI runner, got: ${JSON.stringify(snap)}`);
      }
      return;
    }
    const coords = windowsDesktopServiceIdentity(snap.sid, profile);
    const firstSecret = `first-${randomUUID()}`;
    const secondSecret = `second-${randomUUID()}`;
    try {
      const installed = await tool.installService({
        version: 1,
        enabled: true,
        password: await hashAccessPassword(firstSecret),
      });
      expect(installed).toEqual({ status: "installed" });

      // Verify ProgramData service directory DACL allows only SYSTEM and Administrators,
      // and verify the Named Pipe DACL grants the unelevated owner SID full Node/libuv
      // read/write rights (0x0012019F, including READ_CONTROL) without WRITE_DAC/WRITE_OWNER
      // while holding all pipe server instances so no rogue process can create another instance.
      await runPowerShell(
        [
          "$acl = Get-Acl -LiteralPath $env:DA_SVC_DIR",
          "$sids = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | ForEach-Object { $_.IdentityReference.Value } | Sort-Object -Unique)",
          "if (!$acl.AreAccessRulesProtected -or ($sids -join ',') -ne 'S-1-5-18,S-1-5-32-544') {",
          "  throw ('Unexpected DACL: ' + ($sids -join ','))",
          "}",
          "$rights = [IO.Pipes.PipeAccessRights]::ReadWrite -bor [IO.Pipes.PipeAccessRights]::ReadPermissions",
          "$client = New-Object IO.Pipes.NamedPipeClientStream('.', $env:DA_PIPE_NAME, $rights, [IO.Pipes.PipeOptions]::None, [Security.Principal.TokenImpersonationLevel]::None, [IO.HandleInheritability]::None)",
          "try {",
          "  $client.Connect(3000)",
          "  $pacl = $client.GetAccessControl()",
          "  $rule = $pacl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | Where-Object { $_.IdentityReference.Value -eq $env:DA_OWNER_SID -and $_.AccessControlType -eq [Security.AccessControl.AccessControlType]::Allow } | Select-Object -First 1",
          "  if (!$rule) { throw 'Missing owner pipe ACE' }",
          "  $mask = [int]$rule.PipeAccessRights",
          "  if (($mask -band 0x0012019F) -ne 0x0012019F) { throw ('Owner pipe ACE missing libuv GENERIC_READ|GENERIC_WRITE bits: ' + $mask) }",
          "  if (($mask -band 0x000D0000) -ne 0) { throw ('Owner pipe ACE must not grant DELETE/WRITE_DAC/WRITE_OWNER: ' + $mask) }",
          "} finally {",
          "  $client.Dispose()",
          "}",
          "$squatted = $false",
          "try {",
          "  $s = New-Object IO.Pipes.NamedPipeServerStream($env:DA_PIPE_NAME, [IO.Pipes.PipeDirection]::InOut, 4)",
          "  $s.Dispose()",
          "  $squatted = $true",
          "} catch {}",
          "if ($squatted) { throw 'Expected all pipe server instances to be held by LocalSystem service' }",
        ],
        {
          DA_SVC_DIR: coords.dir,
          DA_PIPE_NAME: coords.pipeName,
          DA_OWNER_SID: snap.sid,
        },
      );

      // Probe over the ACL-protected Named Pipe.
      const probed = await tool.probeService();
      expect(probed).toMatchObject({
        ok: true,
        service: "running",
        enabled: true,
        hasAccessPassword: true,
      });

      // Wrong password must fail inside the LocalSystem broker.
      expect(
        await requestPipeLine(coords.pipePath, {
          type: "self_test",
          method: "access_password",
          password: "wrong-password",
        }),
      ).toMatchObject({ type: "error", code: "auth_failed" });

      // Valid password must authenticate inside LocalSystem (NT AUTHORITY\SYSTEM).
      expect(
        await requestPipeLine(coords.pipePath, {
          type: "self_test",
          method: "access_password",
          password: firstSecret,
        }),
      ).toMatchObject({ ok: true, isSystem: true, ownerSid: snap.sid });

      // Rotate password and verify immediate revocation of old password.
      expect(
        await tool.syncServiceAuth({
          version: 1,
          enabled: true,
          password: await hashAccessPassword(secondSecret),
        }),
      ).toBe("synced");

      expect(
        await requestPipeLine(coords.pipePath, {
          type: "self_test",
          method: "access_password",
          password: firstSecret,
        }),
      ).toMatchObject({ type: "error", code: "auth_failed" });

      expect(
        await requestPipeLine(coords.pipePath, {
          type: "self_test",
          method: "access_password",
          password: secondSecret,
        }),
      ).toMatchObject({ ok: true, isSystem: true });
    } finally {
      await tool.uninstallService().catch(() => {});
      expect(await tool.probeService()).toBeNull();
      tool.dispose();
    }
  }, 60000);
});
