import type { ChatMessage } from "@/stores/chat-store";
import type { ChatDisplayItem } from "@/components/chat/activity-group";

interface ChatMessageSizeEstimateOptions {
  fontSize: number;
  touchEditingSurface: boolean;
}

const USER_ARTICLE_PADDING_Y = 28;
const USER_BUBBLE_PADDING_Y = 22;
const ASSISTANT_ARTICLE_PADDING_Y = 14;
const ASSISTANT_ACTIONS_Y = 34;
const MIN_HEIGHT = 48;
const ACTIVITY_CHROME_Y = 12;
const ACTIVITY_MIN_ROW_HEIGHT = 24;

export function estimateChatDisplayItemHeight(
  item: ChatDisplayItem | undefined,
  expanded: boolean,
  options: ChatMessageSizeEstimateOptions,
): number {
  if (!item) return MIN_HEIGHT;
  if (item.kind === "message") return estimateChatMessageHeight(item.message, options);
  const headerHeight = options.touchEditingSurface ? 48 : 36;
  if (!expanded) return headerHeight;
  const childrenHeight = item.messages.reduce(
    (total, message) => total + estimateChatMessageHeight(message, options),
    0,
  );
  return headerHeight + childrenHeight + 6;
}

export function estimateChatMessageHeight(
  message: ChatMessage | undefined,
  options: ChatMessageSizeEstimateOptions,
): number {
  if (message?.role === "system") return 44;

  const fontSize = Math.max(12, options.fontSize || 16);
  const text = message?.text ?? "";

  if (message?.role === "activity") {
    const activityFontSize = Math.max(12, Math.min(fontSize, 15));
    const hasDetails = (message.activity?.details?.length ?? 0) > 0;
    const pillWidth = options.touchEditingSurface ? 270 : 760;
    const visualLineWidth = Math.max(12, pillWidth / activityFontSize);
    const visualLines = estimateVisualLines(text, visualLineWidth);
    const rowHeight = Math.max(
      hasDetails ? 24 : ACTIVITY_MIN_ROW_HEIGHT,
      Math.round(visualLines * activityFontSize * 1.35),
    );
    return ACTIVITY_CHROME_Y + rowHeight;
  }

  const bubbleWidth = estimateBubbleWidth(
    message?.role ?? "assistant",
    options.touchEditingSurface,
  );
  const visualLineWidth = Math.max(12, bubbleWidth / fontSize);
  const visualLines = estimateVisualLines(text, visualLineWidth);
  const markdownExtra = estimateMarkdownBlockExtra(text, fontSize);
  const toolExtra = (message?.toolCalls.length ?? 0) * Math.max(56, fontSize * 3.5);
  const partialExtra = message?.isPartial ? fontSize * 0.5 : 0;

  const lineHeight = fontSize * 1.75;
  const isAssistant = message?.role === "assistant";
  const estimate =
    (isAssistant
      ? ASSISTANT_ARTICLE_PADDING_Y + ASSISTANT_ACTIONS_Y
      : USER_ARTICLE_PADDING_Y + USER_BUBBLE_PADDING_Y) +
    visualLines * lineHeight +
    markdownExtra +
    toolExtra +
    partialExtra;

  return Math.max(MIN_HEIGHT, Math.round(estimate));
}

function estimateBubbleWidth(role: ChatMessage["role"], touchEditingSurface: boolean): number {
  if (touchEditingSurface) return role === "user" ? 280 : 320;
  return role === "user" ? 600 : 840;
}

function estimateVisualLines(text: string, visualLineWidth: number): number {
  const segments = text.length > 0 ? text.split("\n") : [""];
  return segments.reduce((total, segment) => {
    const width = estimateTextVisualWidth(segment);
    return total + Math.max(1, Math.ceil(width / visualLineWidth));
  }, 0);
}

function estimateTextVisualWidth(text: string): number {
  let width = 0;
  for (const char of text) {
    if (/\s/u.test(char)) {
      width += 0.35;
    } else if (/[\u2E80-\u9FFF\uF900-\uFAFF\u3000-\u303F\uFF00-\uFFEF]/u.test(char)) {
      width += 1;
    } else {
      width += 0.55;
    }
  }
  return width;
}

function estimateMarkdownBlockExtra(text: string, fontSize: number): number {
  const lines = text.split("\n");
  let extra = 0;
  let inFence = false;
  for (const line of lines) {
    if (line.trimStart().startsWith("```")) {
      inFence = !inFence;
      extra += fontSize * 0.9;
      continue;
    }
    if (inFence) extra += fontSize * 0.15;
    if (/^\s*\|.*\|\s*$/u.test(line)) extra += fontSize * 0.35;
  }
  return extra;
}
