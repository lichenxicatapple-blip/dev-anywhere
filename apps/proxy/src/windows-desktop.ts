import { Command, Option } from "commander";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { PROFILE_NAME, WINDOWS_DESKTOP_AUTH_PATH } from "./common/paths.js";
import type {
  ServiceInstallOutcome,
  WindowsDesktopTool,
} from "./serve/remote-desktop/windows-tool.js";
import type { WindowsAccess } from "./serve/remote-desktop/windows-auth.js";

type Operation = "enable" | "disable" | "status" | "password";
type Options = {
  password?: boolean;
  passwordStdin?: boolean;
  stdin?: boolean;
  clear?: boolean;
  status?: boolean;
  json?: boolean;
};
type ToolPort = Pick<WindowsDesktopTool, "save" | "status" | "dispose"> & {
  installService?: (access: WindowsAccess) => Promise<ServiceInstallOutcome>;
  syncServiceAuth?: (
    access: WindowsAccess,
  ) => Promise<"synced" | "not_installed" | "cancelled" | "locked">;
  uninstallService?: () => Promise<"uninstalled" | "not_installed" | "cancelled" | "locked">;
};
type IO = {
  platform: NodeJS.Platform;
  path: string;
  tool: ToolPort;
  read: (stdin: boolean, keep: boolean) => Promise<string>;
  print: (line: string) => void;
};

class CommandError extends Error {}

async function readDesktopPassword(stdin: boolean, keep: boolean) {
  if (stdin) {
    if (process.stdin.isTTY) throw new CommandError("请通过管道传入单行访问口令");
    const chunks: Buffer[] = [];
    let length = 0;
    try {
      for await (const chunk of process.stdin) {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        chunks.push(bytes);
        length += bytes.length;
        if (length > 1026) throw new CommandError("访问口令过长");
      }
      const input = Buffer.concat(chunks);
      try {
        const line = new TextDecoder("utf-8", { fatal: true }).decode(input).replace(/\r?\n$/u, "");
        if (!line || /[\n\r]/u.test(line)) throw new CommandError("请通过管道传入单行访问口令");
        return line;
      } finally {
        input.fill(0);
      }
    } finally {
      for (const chunk of chunks) chunk.fill(0);
    }
  }
  if (!process.stdin.isTTY)
    throw new CommandError("请在交互式终端输入访问口令，或使用标准输入选项");
  // Readline manages raw mode and editing. Its entire echo stream goes to
  // a sink so prompt redraws and pasted text cannot reveal the password.
  const masked = new Writable({
    write(_data, _encoding, next) {
      next();
    },
  });
  const rl = createInterface({
    input: process.stdin,
    output: masked,
    terminal: true,
    historySize: 0,
  });
  const abort = new AbortController();
  rl.on("SIGINT", () => abort.abort());
  rl.on("close", () => abort.abort());
  const ask = async (prompt: string) => {
    process.stderr.write(prompt);
    try {
      return await rl.question("", { signal: abort.signal });
    } catch {
      throw new CommandError("已取消输入");
    } finally {
      process.stderr.write("\n");
    }
  };
  try {
    const first = await ask(keep ? "输入新访问口令，回车保留原口令 " : "输入访问口令 ");
    if (!first && keep) return "";
    if (first !== (await ask("再次输入访问口令 "))) throw new CommandError("两次输入的口令不一致");
    return first;
  } finally {
    rl.close();
    masked.end();
  }
}

async function run(op: Operation, opts: Options, io: IO) {
  if (io.platform !== "win32") throw new CommandError("windows-desktop 仅适用于 Windows");
  const { readWindowsAccess, hashAccessPassword } =
    await import("./serve/remote-desktop/windows-auth.js");
  const access = await readWindowsAccess(io.path);
  const configured = access.password !== null;
  const passwordStatus = configured ? "已设置独立访问口令" : "未设置独立访问口令";
  if (op === "password" && opts.status) return io.print(passwordStatus);
  if (op === "status") {
    const snap = await io.tool.status();
    const serviceRunning = snap.service === "running";
    const effectiveEnabled = serviceRunning
      ? (snap.serviceEnabled ?? access.enabled)
      : access.enabled;
    const effectivePassword = serviceRunning ? (snap.serviceHasPassword ?? configured) : configured;
    const consoleState = serviceRunning && snap.serviceConsole ? snap.serviceConsole : snap.state;
    const labels = {
      ready: "已解锁",
      locked: "已锁定或处于安全桌面",
      inactive: "不在活动控制台",
      elevated: "已提升权限",
      unavailable: "桌面不可用",
    };
    return io.print(
      opts.json
        ? JSON.stringify({
            profile: PROFILE_NAME,
            enabled: effectiveEnabled,
            console: consoleState,
            hasAccessPassword: effectivePassword,
            service: snap.service ?? "not_installed",
            lockScreenControl: serviceRunning,
            secureDesktopControl: serviceRunning,
          })
        : [
            "远程桌面" + (effectiveEnabled ? "已启用" : "已停用"),
            "系统辅助服务：" +
              (serviceRunning
                ? "运行中（支持锁屏解锁与 UAC 控制）"
                : "未安装（仅支持当前账户的已解锁普通桌面）"),
            "当前控制台：" + labels[consoleState],
            effectivePassword ? "已设置独立访问口令" : "未设置独立访问口令",
          ].join("\n"),
    );
  }
  const update = op === "password" || (op === "enable" && opts.password !== false);
  let savedPassword = false;
  if (update) {
    if (opts.clear) {
      access.password = null;
    } else {
      const value = await io.read(
        !!(opts.stdin || opts.passwordStdin),
        configured && op === "enable",
      );
      if (value || !configured || op === "password") {
        if (!value.trim() || value.length > 256 || /[\r\n\0\p{Cs}]/u.test(value)) {
          throw new CommandError("访问口令须为非空单行文本，最多 256 个字符");
        }
        access.password = await hashAccessPassword(value);
        savedPassword = true;
      }
    }
  }
  if (op === "disable" || op === "enable") access.enabled = op === "enable";
  await io.tool.save(io.path, access);

  if (op === "password") {
    const sync = await io.tool.syncServiceAuth?.(access);
    if (sync === "cancelled") {
      throw new CommandError("用户态访问口令已更新，但已取消 UAC 确认，系统服务口令尚未同步。");
    }
    if (sync === "locked") {
      throw new CommandError(
        "用户态访问口令已更新，但当前屏幕已锁定且终端未提权，请在解锁桌面后重试以同步系统服务口令。",
      );
    }
    return io.print(opts.clear ? "已清除独立访问口令" : "已更新独立访问口令");
  }
  if (op === "disable") {
    const removed = await io.tool.uninstallService?.();
    if (removed === "cancelled") {
      throw new CommandError("已停用用户态桌面访问，但已取消 UAC 确认，系统辅助服务尚未卸载。");
    }
    if (removed === "locked") {
      throw new CommandError(
        "已停用用户态桌面访问，但当前屏幕已锁定且终端未提权，请在解锁桌面后再次运行以卸载系统辅助服务。",
      );
    }
    return io.print("已停用当前配置的 Windows 远程桌面访问");
  }

  const saved = savedPassword ? "访问口令已保存。" : "";
  if (io.tool.installService) {
    const installed = await io.tool.installService(access);
    if (installed.status === "installed") {
      return io.print(saved + "已启用 Windows 远程桌面系统服务（支持锁屏解锁与 UAC 控制）。");
    }
    if (installed.status === "cancelled") {
      throw new CommandError(
        saved + "已取消 UAC 确认，系统服务未安装（当前仅支持已解锁的普通桌面远控）。",
      );
    }
    throw new CommandError(
      saved +
        "检测到当前屏幕已锁定（或不在活动控制台）且终端未提权，无法在锁屏状态下确认 UAC 安装系统服务。待本地解锁屏幕后即可直接用该口令远控已解锁桌面；解锁状态下再运行一次 dev-anywhere windows-desktop enable 确认一次 UAC，后续锁屏与 UAC 即可全程远程控制。",
    );
  }
  const { state } = await io.tool.status();
  if (state !== "ready")
    throw new CommandError(
      saved +
        "检测到当前屏幕已锁定（或不在活动控制台）且终端未提权，无法在锁屏状态下确认 UAC 安装系统服务。待本地解锁屏幕后即可直接用该口令远控已解锁桌面；解锁状态下再运行一次 dev-anywhere windows-desktop enable 确认一次 UAC，后续锁屏与 UAC 即可全程远程控制。",
    );
  io.print(saved + "已启用 Windows 远程桌面访问。");
}

export function createWindowsDesktopCommand(injected?: IO) {
  const group = new Command("windows-desktop")
    .description("管理 Windows 远程桌面系统辅助服务与独立访问口令")
    // Commander includes the rejected option verbatim, e.g. --password=...
    .configureOutput({
      outputError: (message, write) => {
        write(
          message.includes("=") ? "参数无效。请通过交互提示或标准输入设置访问口令。\n" : message,
        );
      },
    });
  const action = (operation: Operation) => async (options: Options) => {
    const io: IO = injected ?? {
      platform: process.platform,
      path: WINDOWS_DESKTOP_AUTH_PATH,
      read: readDesktopPassword,
      print: console.log,
      tool: new (await import("./serve/remote-desktop/windows-tool.js")).WindowsDesktopTool(),
    };
    try {
      await run(operation, options, io);
    } catch (error) {
      console.error(
        error instanceof CommandError
          ? error.message
          : "无法读取或更新 Windows 桌面配置，请检查当前用户权限与 .NET Framework 4.8",
      );
      process.exitCode = 1;
    } finally {
      io.tool.dispose();
    }
  };
  group
    .command("enable")
    .description("启用 Windows 远程桌面（安装锁屏/UAC 辅助服务并配置访问口令）")
    .option("--no-password", "跳过设置独立口令")
    .addOption(new Option("--password-stdin", "通过标准输入设置独立口令").conflicts("password"))
    .action(action("enable"));
  group
    .command("disable")
    .description("停用 Windows 远程桌面并卸载系统辅助服务")
    .action(action("disable"));
  group
    .command("status")
    .description("查看 Windows 远程桌面服务与口令状态")
    .option("--json", "输出 JSON")
    .action(action("status"));
  group
    .command("password")
    .description("管理独立访问口令")
    .addOption(new Option("--stdin", "从标准输入读取").conflicts(["clear", "status"]))
    .addOption(new Option("--clear", "清除独立访问口令").conflicts("status"))
    .option("--status", "仅查看口令配置状态")
    .action(action("password"));
  return group;
}
