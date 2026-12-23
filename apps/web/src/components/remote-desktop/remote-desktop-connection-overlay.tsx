import { useEffect, useState } from "react";
import { AlertTriangle, Loader2, RefreshCw } from "lucide-react";

const primaryActionClass =
  "inline-flex h-9 shrink-0 items-center justify-center gap-1.5 rounded-lg bg-[#d4a574] px-3.5 text-[13px] font-medium text-[#1b1510] transition-[background-color,transform] duration-150 hover:bg-[#dfb689] active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#58a6ff]";

const subtleActionClass =
  "inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-lg bg-white/10 px-3 text-xs font-medium text-zinc-100 transition-[background-color,transform] duration-150 hover:bg-white/16 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#58a6ff]";

const ghostActionClass =
  "inline-flex h-8 shrink-0 items-center justify-center rounded-lg px-2.5 text-xs font-medium text-zinc-400 transition-colors duration-150 hover:bg-white/8 hover:text-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#58a6ff]";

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
      className="absolute inset-0 z-30 flex items-center justify-center bg-black/50 p-4 backdrop-blur-[2px] md:p-6"
      data-slot="remote-desktop-reconnecting-overlay"
    >
      {reconnecting ? (
        <div className="flex w-[min(360px,calc(100%-0.5rem))] flex-wrap items-center justify-between gap-x-4 gap-y-3 rounded-2xl border border-white/12 bg-[#1a1a1d]/95 px-4 py-3 text-left text-zinc-100 backdrop-blur-md sm:w-auto sm:min-w-[320px] sm:flex-nowrap">
          <div className="flex min-w-0 items-center gap-2.5">
            <Loader2 className="size-4 shrink-0 animate-spin text-[#d4a574]" aria-hidden="true" />
            <div role="status" className="min-w-0">
              <p className="text-[13px] font-medium leading-5 text-zinc-100">正在重新连接</p>
              <p className="text-xs leading-4 tabular-nums text-zinc-400">第 {attempt} 次尝试</p>
            </div>
          </div>
          <div className="ml-auto flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={onRetry}
              data-slot="remote-desktop-reconnect-now"
              className={subtleActionClass}
            >
              <RefreshCw className="size-3.5" aria-hidden="true" />
              立即重试
            </button>
            <button type="button" onClick={onDisconnect} className={ghostActionClass}>
              断开
            </button>
          </div>
        </div>
      ) : (
        <div className="inline-flex max-w-[calc(100%-0.5rem)] items-center gap-3 rounded-full border border-white/12 bg-[#1a1a1d]/95 py-2 pr-2.5 pl-4 text-zinc-100 backdrop-blur-md">
          <Loader2 className="size-4 shrink-0 animate-spin text-[#d4a574]" aria-hidden="true" />
          <span role="status" className="text-[13px] font-medium leading-5 text-zinc-100">
            正在连接远程桌面
          </span>
          <span className="h-3.5 w-px bg-white/12" aria-hidden="true" />
          <button type="button" onClick={onDisconnect} className={ghostActionClass}>
            取消
          </button>
        </div>
      )}
    </div>
  );
}

export function RemoteDesktopErrorOverlay({
  message,
  onRetry,
  onDisconnect,
}: {
  message?: string | null;
  onRetry: () => void;
  onDisconnect: () => void;
}) {
  return (
    <div
      className="absolute inset-0 z-30 flex items-center justify-center bg-black/68 p-4 backdrop-blur-[3px] md:p-6"
      data-slot="remote-desktop-error-overlay"
      role="alert"
    >
      <div className="w-[min(396px,calc(100%-0.5rem))] rounded-2xl border border-white/12 bg-[#1c1c1f]/96 p-5 text-left text-zinc-100 backdrop-blur-md">
        <div className="flex items-start gap-3">
          <div className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-xl border border-[#f44747]/25 bg-[#f44747]/12 text-[#f87171]">
            <AlertTriangle className="size-4 stroke-[1.9]" aria-hidden="true" />
          </div>
          <div className="min-w-0 flex-1 space-y-1">
            <p className="text-[15px] font-semibold leading-5 tracking-[-0.01em] text-zinc-100 text-balance">
              连接已中断
            </p>
            <p className="text-[13px] leading-[1.55] text-zinc-400 text-balance">
              {message || "无法继续接收开发机画面，请检查网络或屏幕共享状态"}
            </p>
          </div>
        </div>
        <div className="mt-5 flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onDisconnect}
            className="inline-flex h-9 shrink-0 items-center justify-center rounded-lg px-3.5 text-[13px] font-medium text-zinc-300 transition-colors duration-150 hover:bg-white/8 hover:text-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#58a6ff]"
          >
            关闭
          </button>
          <button
            type="button"
            onClick={onRetry}
            data-slot="remote-desktop-error-retry"
            className={primaryActionClass}
          >
            <RefreshCw className="size-3.5" aria-hidden="true" />
            重新连接
          </button>
        </div>
      </div>
    </div>
  );
}
