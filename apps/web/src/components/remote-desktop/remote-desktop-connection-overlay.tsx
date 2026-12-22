import { useEffect, useState } from "react";
import { Loader2, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";

export function RemoteDesktopConnectionOverlay({
  attempt,
  delayed,
  onRetry,
  onDisconnect,
}: {
  attempt: number;
  delayed: boolean;
  onRetry: () => void;
  onDisconnect: () => void;
}) {
  const [elapsed, setElapsed] = useState(false);
  useEffect(() => {
    if (!delayed) return;
    const timer = setTimeout(() => setElapsed(true), 300);
    return () => clearTimeout(timer);
  }, [delayed]);
  if (delayed && !elapsed) return null;
  const reconnecting = attempt > 0;
  return (
    <div
      className="absolute inset-0 z-30 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[2px] md:p-6"
      data-slot="remote-desktop-reconnecting-overlay"
    >
      <div className="w-full max-w-[260px] space-y-3 rounded-xl border border-border bg-card/95 p-4 text-center shadow-xl md:max-w-xs md:space-y-3.5 md:p-5">
        <div className="mx-auto flex size-5 items-center justify-center rounded-full text-primary md:size-10 md:bg-muted">
          <Loader2 className="size-5 animate-spin" aria-hidden="true" />
        </div>
        <div role="status" className="space-y-1">
          <p className="text-sm font-medium text-foreground">
            {reconnecting ? "正在重新连接" : "正在连接远程桌面"}
          </p>
          {reconnecting ? (
            <p className="text-xs tabular-nums text-muted-foreground">第 {attempt} 次尝试</p>
          ) : null}
        </div>
        <div className="flex items-center justify-center gap-2">
          {reconnecting ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={onRetry}
              data-slot="remote-desktop-reconnect-now"
            >
              <RefreshCw className="size-3.5" aria-hidden="true" />
              立即重试
            </Button>
          ) : null}
          <Button
            type="button"
            size="sm"
            variant={reconnecting ? "ghost" : "outline"}
            onClick={onDisconnect}
          >
            {reconnecting ? "断开" : "取消"}
          </Button>
        </div>
      </div>
    </div>
  );
}
