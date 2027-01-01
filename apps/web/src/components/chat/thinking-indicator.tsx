import type { ReactNode } from "react";

// Agent 正在思考的单行柔和扫光（text clip 仅用于短单行文字，避免方框遮字）。
export function ThinkingIndicator({ turnControl }: { turnControl?: ReactNode }) {
  return (
    <div
      className="dev-chat-rail-inset py-2 dev-msg-enter-assistant"
      data-slot="thinking-indicator"
      role="status"
      aria-label="Agent 正在思考"
    >
      <div className="dev-message-rail mx-auto flex w-full justify-start">
        <div className="flex w-fit items-center gap-2 py-1 text-[13.5px] font-medium">
          <span className="dev-thinking-shimmer" aria-hidden="true">
            正在思考
          </span>
          {turnControl ? (
            <span data-slot="thinking-turn-control" className="ml-1 flex items-center pl-1">
              {turnControl}
            </span>
          ) : null}
        </div>
      </div>
    </div>
  );
}
