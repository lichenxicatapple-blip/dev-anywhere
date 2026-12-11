import { TriangleAlert } from "lucide-react";
import { providerLabel, type SessionProvider } from "@/lib/session-provider";

interface BypassPermissionWarningProps {
  provider: SessionProvider | null;
}

export function BypassPermissionWarning({ provider }: BypassPermissionWarningProps) {
  const isGrok = provider === "grok";
  const label = provider ? providerLabel(provider) : "Agent";
  return (
    <div className="grid min-w-0 gap-4" data-slot="bypass-permission-warning" role="alert">
      <div className="flex min-w-0 items-start gap-3 text-sm">
        <TriangleAlert className="mt-0.5 size-5 shrink-0 text-destructive" aria-hidden="true" />
        <div className="grid min-w-0 gap-2">
          <p className="font-medium text-foreground">
            {isGrok ? "Grok Build 将自动批准工具调用。" : `${label} 将不再请求工具审批。`}
          </p>
          <p className="text-muted-foreground">
            {isGrok
              ? "Grok Build 可以直接执行命令、修改或删除文件。CLI 的拒绝规则和沙箱仍然有效。"
              : "Agent 可以直接执行命令、修改或删除文件，并可能绕过部分沙箱保护。"}
          </p>
        </div>
      </div>
    </div>
  );
}
