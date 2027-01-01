// 引用预览芯片: 嵌在 Composer 浮岛顶部, 单击 X 取消引用
import { CornerUpLeft, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useChatStore } from "@/stores/chat-store";

interface QuotePreviewBarProps {
  sessionId: string;
}

export function QuotePreviewBar({ sessionId }: QuotePreviewBarProps) {
  const quote = useChatStore((s) => s.bySessionId[sessionId]?.quotedMessage ?? null);
  const setQuotedMessage = useChatStore((s) => s.setQuotedMessage);

  if (!quote) return null;

  return (
    <div
      className="dev-render-scroll mx-2.5 mt-2.5 flex max-h-24 items-start gap-2 overflow-x-hidden overflow-y-auto rounded-[14px] border border-foreground/[0.06] bg-background/75 px-3 py-2 text-xs text-muted-foreground dark:border-white/[0.07] dark:bg-[#1a1a1d]"
      data-slot="quote-preview-bar"
    >
      <CornerUpLeft
        className="mt-[3px] size-3.5 shrink-0 text-muted-foreground"
        aria-hidden="true"
      />
      <div className="min-w-0 flex-1 line-clamp-2 leading-relaxed text-foreground/85">
        {quote.text}
      </div>
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        className="shrink-0 rounded-full text-muted-foreground pointer-fine:hover:text-foreground"
        onClick={() => setQuotedMessage(sessionId, null)}
        aria-label="取消引用"
      >
        <X className="size-3.5" aria-hidden="true" />
      </Button>
    </div>
  );
}
