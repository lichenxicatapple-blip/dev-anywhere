// 发送 / 排队 / 停止按钮：普通模式下在 Composer 右侧同槽位切换，
// 有排队草稿时并列显示轻量 Stop，避免用户必须删空草稿才能急停。
import { ArrowUp, Square } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

interface SendButtonProps {
  isWorking: boolean;
  canSend: boolean;
  canQueue?: boolean;
  showStop?: boolean;
  isStopping?: boolean;
  onSend: () => void;
  onQueue?: () => void;
  onStop?: () => void;
}

interface StopButtonProps {
  isStopping: boolean;
  onStop: () => void;
  className?: string;
}

const primaryCircleClass =
  "relative size-9 rounded-full bg-foreground text-background transition-[transform,opacity,background-color,color] duration-[var(--duration-micro)] ease-[var(--ease-out)] active:not-disabled:scale-[0.95] pointer-fine:hover:bg-foreground/90 disabled:bg-foreground/[0.08] disabled:text-foreground/40 disabled:opacity-100 pointer-coarse:after:absolute pointer-coarse:after:-inset-1 pointer-coarse:after:content-['']";

export function SendButton({
  isWorking,
  canSend,
  canQueue = false,
  showStop = false,
  isStopping = false,
  onSend,
  onQueue,
  onStop,
}: SendButtonProps) {
  const canSubmit = canSend || canQueue;
  const replaceWithStop = showStop && !canQueue && !!onStop;
  const showParallelStop = showStop && canQueue && !!onStop;

  if (replaceWithStop) {
    return (
      <Button
        type="button"
        size="icon"
        className={cn(
          primaryCircleClass,
          "disabled:opacity-100 disabled:bg-foreground disabled:text-background",
        )}
        onClick={onStop}
        disabled={isStopping}
        aria-busy={isStopping ? "true" : undefined}
        aria-label="停止响应"
        data-slot="stop-button"
        data-variant="stop"
      >
        {isStopping ? (
          <span
            data-testid="stop-progress-ring"
            className="pointer-events-none absolute inset-[3px] rounded-full border-2 border-transparent border-t-background motion-safe:animate-spin"
            aria-hidden="true"
          />
        ) : null}
        <Square className="size-3 fill-current" aria-hidden="true" />
      </Button>
    );
  }

  return (
    <div className="flex items-center gap-1.5">
      {showParallelStop ? (
        <Button
          type="button"
          size="icon"
          variant="secondary"
          className="relative size-9 rounded-full bg-muted text-foreground transition-[transform,opacity,background-color] duration-[var(--duration-micro)] ease-[var(--ease-out)] active:not-disabled:scale-[0.95] pointer-fine:hover:bg-accent disabled:opacity-100 pointer-coarse:after:absolute pointer-coarse:after:-inset-1 pointer-coarse:after:content-['']"
          onClick={onStop}
          disabled={isStopping}
          aria-busy={isStopping ? "true" : undefined}
          aria-label="停止响应"
          data-slot="stop-button"
          data-variant="stop"
        >
          {isStopping ? (
            <span
              data-testid="stop-progress-ring"
              className="pointer-events-none absolute inset-[3px] rounded-full border-2 border-transparent border-t-foreground motion-safe:animate-spin"
              aria-hidden="true"
            />
          ) : null}
          <Square className="size-3 fill-current" aria-hidden="true" />
        </Button>
      ) : null}
      <Button
        type="submit"
        size="icon"
        className={primaryCircleClass}
        disabled={!canSubmit}
        onClick={(e) => {
          e.preventDefault();
          if (canSend) {
            onSend();
            return;
          }
          if (canQueue) onQueue?.();
        }}
        aria-label={isWorking && canQueue ? "排队发送" : "发送"}
        data-slot="send-button"
        data-variant="send"
        data-busy-queue={isWorking && canQueue ? "true" : undefined}
      >
        <ArrowUp className="size-[18px]" strokeWidth={2.2} aria-hidden="true" />
      </Button>
    </div>
  );
}

export function StopButton({ isStopping, onStop, className }: StopButtonProps) {
  return (
    <Button
      type="button"
      size="icon-sm"
      variant="ghost"
      className={cn(
        "relative overflow-visible rounded-full border border-transparent text-destructive transition-[transform,background-color,color] duration-[var(--duration-press)] ease-[var(--ease-out)] active:not-disabled:scale-[0.94] pointer-fine:hover:bg-destructive/10 pointer-fine:hover:text-destructive disabled:opacity-100",
        isStopping ? "bg-destructive/10 text-destructive" : "",
        className,
      )}
      onClick={onStop}
      disabled={isStopping}
      aria-busy={isStopping ? "true" : undefined}
      aria-label="停止响应"
      data-slot="stop-button"
      data-variant="stop"
    >
      {isStopping ? (
        <span
          data-testid="stop-progress-ring"
          className="pointer-events-none absolute inset-[2px] rounded-full border-2 border-transparent border-t-destructive motion-safe:animate-spin"
          aria-hidden="true"
        />
      ) : null}
      <Square className="size-3 fill-current" aria-hidden="true" />
    </Button>
  );
}
