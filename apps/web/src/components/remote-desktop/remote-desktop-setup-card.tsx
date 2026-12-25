import { useState } from "react";
import { ArrowLeft, ChevronRight, Loader2, MonitorOff, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { toast } from "@/components/toast";
import type { DesktopSetupReason } from "@/stores/remote-desktop-store";
import type { RemoteDesktopPlatform } from "@dev-anywhere/shared";

const guides = {
  desktop_login_required: ["开发机尚未登录桌面", "请先在 Mac 上登录系统账户，再连接远程桌面。"],
  missing_tools: ["缺少编译工具", "请在开发机终端执行："],
  platform_unsupported: ["暂不支持这台开发机", "请选择 macOS 或 Windows x64 开发机。"],
  unsupported: ["远程桌面不可用", "Relay 或开发机尚未支持远程桌面，请先升级两端服务。"],
  insecure: ["需要安全连接", "请使用 HTTPS 打开已鉴权的 Relay，并确认开发机通过 WSS 连接。"],
  unsupported_server: [
    "屏幕共享协议不兼容",
    "请在开发机上开启 macOS 屏幕共享，并使用系统账户验证。",
  ],
  compile_failed: ["远程桌面组件编译失败", "请检查开发机上的 Command Line Tools，更新后重新检测。"],
  transport: ["无法连接开发机", "请检查网络和 Relay 部署，连接恢复后重新检测。"],
};

const stepNumberClass =
  "mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full bg-foreground/[0.08] text-[11px] font-medium tabular-nums text-foreground/75";
const chevronClass = "mx-0.5 inline size-3.5 align-[-2px] text-muted-foreground/80";

interface RemoteDesktopSetupCardProps {
  platform: RemoteDesktopPlatform | null;
  username: string;
  reason: DesktopSetupReason | null;
  onRecheck: () => Promise<boolean>;
  onBackToAuth?: () => void;
}

export function RemoteDesktopSetupCard({
  platform,
  username,
  reason,
  onRecheck,
  onBackToAuth,
}: RemoteDesktopSetupCardProps) {
  const [checking, setChecking] = useState(false);
  const windows = platform === "win32";
  const setupWindows =
    windows && (!reason || reason === "setup_required" || reason === "desktop_login_required");
  const guide = setupWindows
    ? [
        "启用 Windows 远程桌面",
        "在已解锁的 Windows 开发机终端运行以下命令（确认一次 UAC 后即可支持锁屏解锁、UAC 控制与独立访问口令）：",
      ]
    : windows && (reason === "missing_tools" || reason === "compile_failed")
      ? ["无法启动 Windows 桌面组件", "请检查开发机上的 .NET Framework 4.8，然后重新检测。"]
      : reason && reason !== "setup_required"
        ? guides[reason]
        : undefined;
  async function handleRecheck() {
    if (checking) return;
    setChecking(true);
    try {
      if (await onRecheck())
        toast.success(windows ? "Windows 桌面已就绪" : "已检测到屏幕共享服务就绪");
    } finally {
      setChecking(false);
    }
  }

  return (
    <div
      className="flex h-full min-h-0 flex-1 items-center justify-center overflow-y-auto p-6"
      data-slot="remote-desktop-setup"
    >
      <div className="w-full max-w-[380px] space-y-4">
        <div className="rounded-xl border border-border bg-card p-6">
          <div className="flex items-center gap-3">
            <div className="flex size-10 shrink-0 items-center justify-center rounded-lg border border-border bg-background text-muted-foreground">
              <MonitorOff className="size-5 stroke-[1.75]" aria-hidden="true" />
            </div>
            <h1 className="text-base font-semibold leading-snug tracking-tight text-foreground">
              {guide?.[0] ?? "开发机未开启屏幕共享"}
            </h1>
          </div>

          {guide ? (
            <div className="mt-5 text-sm leading-6 text-foreground/75">
              <p>{guide[1]}</p>
              {(setupWindows || (!windows && reason === "missing_tools")) && (
                <pre className="mt-2.5 overflow-x-auto rounded-md border border-border bg-background px-3 py-2 font-mono text-[12.5px] leading-5 text-foreground select-all">
                  {setupWindows ? "dev-anywhere windows-desktop enable" : "xcode-select --install"}
                </pre>
              )}
            </div>
          ) : (
            <div className="mt-5">
              <ol className="space-y-3 text-sm leading-6 text-foreground/75">
                <li className="flex items-start gap-2.5">
                  <span className={stepNumberClass} aria-hidden="true">
                    1
                  </span>
                  <span>
                    打开 <span className="font-medium text-foreground">系统设置</span>
                    <ChevronRight className={chevronClass} aria-hidden="true" />
                    <span className="font-medium text-foreground">通用</span>
                    <ChevronRight className={chevronClass} aria-hidden="true" />
                    <span className="font-medium text-foreground">共享</span>
                  </span>
                </li>
                <li className="flex items-start gap-2.5">
                  <span className={stepNumberClass} aria-hidden="true">
                    2
                  </span>
                  <span className="min-w-0 [overflow-wrap:anywhere]">
                    开启 <span className="font-medium text-foreground">屏幕共享</span>，并允许
                    {username ? (
                      <>
                        账户{" "}
                        <code className="mx-0.5 inline-block rounded bg-foreground/[0.08] px-1.5 py-0.5 font-mono text-[12.5px] leading-5 text-foreground">
                          {username}
                        </code>{" "}
                      </>
                    ) : (
                      "当前账户"
                    )}
                    访问
                  </span>
                </li>
              </ol>
            </div>
          )}

          <Button
            type="button"
            className="mt-6 w-full"
            onClick={handleRecheck}
            disabled={checking}
            data-slot="remote-desktop-recheck"
          >
            {checking ? (
              <Loader2 className="size-4 animate-spin" aria-hidden="true" />
            ) : (
              <RefreshCw className="size-4" aria-hidden="true" />
            )}
            {checking ? "正在检测..." : "重新检测"}
          </Button>
        </div>

        {onBackToAuth ? (
          <button
            type="button"
            onClick={onBackToAuth}
            disabled={checking}
            data-slot="remote-desktop-setup-back"
            className="mx-auto flex min-h-9 w-fit items-center gap-1 rounded-md px-3 text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:text-foreground focus-visible:outline-none"
          >
            <ArrowLeft className="size-3.5" aria-hidden="true" />
            <span>返回登录</span>
          </button>
        ) : null}
      </div>
    </div>
  );
}
