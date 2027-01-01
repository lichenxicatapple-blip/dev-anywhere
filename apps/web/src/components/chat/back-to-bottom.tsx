// 回到底部按钮, 始终渲染: visible=false 时 opacity:0 + pointer-events:none
// 真正卸载会让 transition-out 没机会跑。用 inert 替代 aria-hidden + tabIndex:
// 自动 blur 掉 stale focus + 对 AT 隐藏 + 阻止 tab/click。
import { ArrowDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

interface BackToBottomProps {
  visible: boolean;
  hasNewMessages?: boolean;
  placement?: "top" | "bottom";
  onClick: () => void;
  className?: string;
}

export function BackToBottom({
  visible,
  hasNewMessages,
  placement = "top",
  onClick,
  className,
}: BackToBottomProps) {
  const label = hasNewMessages ? "回到最新" : "回到底部";
  return (
    <Button
      size="icon"
      variant="ghost"
      onClick={onClick}
      aria-label={label}
      title={label}
      inert={!visible}
      data-slot="back-to-bottom"
      data-placement={placement}
      data-visible={visible ? "true" : "false"}
      className={cn(
        "dev-back-to-bottom absolute z-20 size-11 rounded-full text-foreground active:scale-[0.95] md:size-9",
        placement === "top" && "dev-chat-rail-floating-right top-4",
        visible ? "opacity-100 pointer-events-auto" : "opacity-0 pointer-events-none",
        className,
      )}
    >
      <ArrowDown className="size-4" aria-hidden="true" />
      <span
        aria-hidden="true"
        data-slot="back-to-bottom-new-indicator"
        className={cn(
          "absolute right-1 top-1 size-2 rounded-full bg-primary",
          "transition-[opacity,transform,visibility] duration-[var(--duration-micro)] ease-[var(--ease-out)] motion-reduce:transition-[opacity,visibility]",
          hasNewMessages
            ? "visible opacity-100 scale-100"
            : "invisible opacity-0 scale-90 motion-reduce:scale-100",
        )}
      />
    </Button>
  );
}
