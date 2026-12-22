import { useState } from "react";
import { ArrowLeft, Loader2, MonitorOff, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { toast } from "@/components/toast";

import type { DesktopSetupReason } from "@/stores/remote-desktop-store";
const guides = {
  missing_tools: ["缺少编译工具", "请在开发机终端执行", "xcode-select --install"],
  platform_unsupported: ["暂不支持这台开发机", "远程桌面目前仅支持 macOS", "请切换到 Mac 开发机"],
  unsupported: ["远程桌面不可用", "Relay 或开发机尚未支持远程桌面", "请先升级两端服务"],
  insecure: ["需要安全连接", "请使用 HTTPS 打开已鉴权的 Relay", "并确认开发机通过 WSS 连接"],
  unsupported_server: ["屏幕共享协议不兼容", "请在开发机开启 macOS 屏幕共享", "并使用系统账户验证"],
  compile_failed: ["远程桌面组件编译失败", "请检查开发机的 Command Line Tools", "更新后重新检测"],
  transport: ["无法连接开发机", "请检查网络及 Relay 部署", "连接恢复后重新检测"],
};
interface RemoteDesktopSetupCardProps {
  username: string;
  reason: DesktopSetupReason | null;
  onRecheck: () => Promise<boolean>;
  onBackToAuth?: () => void;
}

export function RemoteDesktopSetupCard({
  username,
  reason,
  onRecheck,
  onBackToAuth,
}: RemoteDesktopSetupCardProps) {
  const [checking, setChecking] = useState(false);
  const guide = reason && reason !== "setup_required" ? guides[reason] : undefined;
  async function handleRecheck() {
    if (checking) return;
    setChecking(true);
    try {
      if (await onRecheck()) toast.success("已检测到屏幕共享服务就绪");
    } finally {
      setChecking(false);
    }
  }

  return (
    <div
      className="flex h-full min-h-0 flex-1 items-center justify-center overflow-y-auto p-6"
      data-slot="remote-desktop-setup"
    >
      <div className="flex w-full max-w-[360px] flex-col items-center text-center">
        <div className="flex size-16 items-center justify-center rounded-2xl border border-border bg-card text-muted-foreground">
          <MonitorOff className="size-8 stroke-[1.6]" aria-hidden="true" />
        </div>

        <h1 className="mt-5 text-base font-semibold tracking-tight text-foreground">
          {guide?.[0] ?? "开发机未开启屏幕共享"}
        </h1>

        <p className="mt-2.5 text-sm leading-6 text-muted-foreground">
          {guide ? (
            <>
              <span className="block">{guide[1]}</span>
              <span className="block">{guide[2]}</span>
            </>
          ) : (
            <>
              <span className="block">
                前往 <span className="text-foreground">系统设置 → 通用 → 共享</span>
              </span>
              <span className="block">
                开启 <span className="text-foreground">屏幕共享</span>，并允许账户{" "}
                <span className="font-mono text-foreground">{username}</span> 访问
              </span>
              <span className="mt-2 block text-balance text-xs leading-5">
                如需直接输入中文，连入后按提示开启 隐私与安全性 → 辅助功能
              </span>
            </>
          )}
        </p>

        <Button
          type="button"
          className="mt-6"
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

        {onBackToAuth ? (
          <button
            type="button"
            onClick={onBackToAuth}
            disabled={checking}
            data-slot="remote-desktop-setup-back"
            className="mt-2 inline-flex min-h-9 items-center gap-1 rounded-md px-3 text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:text-foreground focus-visible:outline-none"
          >
            <ArrowLeft className="size-3.5" aria-hidden="true" />
            <span>返回登录</span>
          </button>
        ) : null}
      </div>
    </div>
  );
}
