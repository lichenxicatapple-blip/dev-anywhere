// JSON 模式主视图: 虚拟滚动消息列表 + 内联 ToolApprovalCard
// StatusLine / QuotePreviewBar / InputBar 由 chat.tsx 统一承载，此文件只负责消息区
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import type { SessionHistoryMessage } from "@dev-anywhere/shared";
import { EMPTY_SLICE, useChatStore, type ToolApprovalRequest } from "@/stores/chat-store";
import { useAppStore } from "@/stores/app-store";
import { useSessionStore } from "@/stores/session-store";
import { useVoicePilotStore } from "@/voice/voice-pilot-store";
import { ActivityGroupRow, MessageBubble } from "./message-bubble";
import { buildChatDisplayItems, findDisplayItemIndexByMessageId } from "./activity-group";
import { abortSessionTurn } from "./turn-abort";
import { ToolApprovalCard } from "./tool-approval-card";
import { CursorAskQuestionCard } from "./cursor-ask-question-card";
import { CursorCreatePlanCard } from "./cursor-create-plan-card";
import { CursorTodoList } from "./cursor-todo-list";
import { BackToBottom } from "./back-to-bottom";
import { ThinkingIndicator } from "./thinking-indicator";
import { StopButton } from "./send-button";
import { ChatFindBar } from "./chat-find-bar";
import { useChatFindShortcuts } from "./use-chat-find-shortcuts";
import { FOLLOW_OUTPUT_BOTTOM_THRESHOLD, useFollowOutput } from "@/hooks/use-follow-output";
import { useMediaQuery } from "@/hooks/use-media-query";
import { EmptyState } from "@/components/shell/empty-state";
import { Button } from "@/components/ui/button";
import { beginSessionRequest } from "@/services/proxy-context";
import { relayClientRef } from "@/hooks/use-relay-setup";
import { getEffectiveChatContentFontSize } from "@/lib/chat-font-size";
import { estimateChatDisplayItemHeight } from "@/lib/chat-message-size-estimate";
import { getTurnControlTarget } from "./turn-control-target";
import { isLiveVoiceTranscript } from "./chat-message-follow";
import { findChatMessageIndexes } from "@/lib/chat-message-search";
import { toast } from "@/components/toast";
import {
  appendJsonScrollTrace,
  formatJsonScrollTraceReport,
  isJsonScrollTraceEnabled,
} from "@/lib/json-scroll-trace";

interface ChatJsonViewProps {
  sessionId: string;
  findRequest?: number;
  showInlineStop?: boolean;
  onReadHistory?: () => void;
  onScrollbarWidthChange?: (width: number) => void;
}

const HISTORY_PAGE_SIZE = 50;
const HISTORY_RETRY_DELAY_MS = 1_000;
const HISTORY_LOAD_TOP_THRESHOLD = 96;
type SearchHistoryMessage = SessionHistoryMessage;

export function ChatJsonView({
  sessionId,
  findRequest,
  showInlineStop = false,
  onScrollbarWidthChange,
  onReadHistory,
}: ChatJsonViewProps) {
  const chat = useChatStore.forScope();
  const messages = useChatStore((s) => s.bySessionId[sessionId]?.messages ?? EMPTY_SLICE.messages);
  const historyHasMore = useChatStore(
    (s) => s.bySessionId[sessionId]?.historyHasMore ?? EMPTY_SLICE.historyHasMore,
  );
  const historyNextBefore = useChatStore(
    (s) => s.bySessionId[sessionId]?.historyNextBefore ?? EMPTY_SLICE.historyNextBefore,
  );
  const historyLoading = useChatStore(
    (s) => s.bySessionId[sessionId]?.historyLoading ?? EMPTY_SLICE.historyLoading,
  );
  const historyInitialized = useChatStore(
    (s) => s.bySessionId[sessionId]?.historyInitialized ?? false,
  );
  const followLatestRequest = useChatStore(
    (s) => s.bySessionId[sessionId]?.followLatestRequest ?? EMPTY_SLICE.followLatestRequest,
  );
  const setHistoryLoading = useChatStore((s) => s.setHistoryLoading);
  const pendingApprovals = useChatStore(
    (s) => s.bySessionId[sessionId]?.pendingApprovals ?? EMPTY_SLICE.pendingApprovals,
  );
  const cursorTodos = useChatStore(
    (s) => s.bySessionId[sessionId]?.cursorTodos ?? EMPTY_SLICE.cursorTodos,
  );
  // thinking indicator 的 working 态 = session.state === "working"
  const isWorking = useSessionStore(
    (s) => s.sessions.find((x) => x.sessionId === sessionId)?.state === "working",
  );
  const connected = useAppStore((s) => s.connected);
  const proxyOnline = useAppStore((s) => s.proxyOnline);
  const chatContentFontSize = useAppStore((s) => s.chatContentFontSize);
  const forceHardwareInput = useAppStore((s) => s.inputModePreference === "hardware");
  const nativeTouchEditingSurface = useMediaQuery("(pointer: coarse), (hover: none)");
  const touchEditingSurface = nativeTouchEditingSurface && !forceHardwareInput;
  const effectiveChatContentFontSize = getEffectiveChatContentFontSize(
    chatContentFontSize,
    touchEditingSurface,
  );

  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    if (!scrollEl || !onScrollbarWidthChange) return;
    // Overlay scrollbars reserve no space; classic scrollbar widths vary by platform.
    const update = () => onScrollbarWidthChange(scrollEl.offsetWidth - scrollEl.clientWidth);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(scrollEl);
    return () => observer.disconnect();
  }, [scrollEl, onScrollbarWidthChange]);
  const [savedReadingTop] = useState(
    () => chat.getState().bySessionId[sessionId]?.readingScrollTop ?? null,
  );
  const readingTopRef = useRef(savedReadingTop);
  useLayoutEffect(
    () => () => chat.getState().setReadingScrollTop(sessionId, readingTopRef.current),
    [chat, sessionId],
  );
  const {
    isAtBottom,
    isFollowing,
    isUserInteracting,
    followIfPinned,
    scrollToBottom,
    releaseFollowLock,
  } = useFollowOutput(scrollEl, {
    initialAtBottom: savedReadingTop === null,
  });
  const [newMsgsWhileAway, setNewMsgsWhileAway] = useState(false);
  const [traceEnabled, setTraceEnabled] = useState(() => isJsonScrollTraceEnabled());
  const stopping = useChatStore((s) => s.bySessionId[sessionId]?.stopping ?? false);
  const setStopping = useChatStore((s) => s.setStopping);
  const [expandedAnchorIds, setExpandedAnchorIds] = useState<ReadonlySet<string>>(() => new Set());
  const [collapsedAnchorIds, setCollapsedAnchorIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const trackedSessionIdRef = useRef<string | null>(null);
  const knownMessageIdsRef = useRef<Set<string> | null>(null);
  const activeEnterIdsRef = useRef<Set<string>>(new Set());
  const enterTimersRef = useRef<Map<string, number>>(new Map());
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [activeFindMessageId, setActiveFindMessageId] = useState<string | null>(null);
  const [findHistoryLoading, setFindHistoryLoading] = useState(false);
  const [findHistoryFailed, setFindHistoryFailed] = useState(false);
  const findHistoryLoadGenerationRef = useRef(0);
  const findHistoryLoadingRef = useRef(false);
  const [historyErrorFor, setHistoryErrorFor] = useState<string | null>(null);
  const [historyRetry, setHistoryRetry] = useState(0);
  const preservePrependRef = useRef<{
    previousScrollHeight: number;
    previousBottomClearance: number;
  } | null>(null);
  const touchDismissRef = useRef<{
    id: number;
    x: number;
    y: number;
    time: number;
    interactive: boolean;
    moved: boolean;
  } | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const scrollContentRef = useRef<HTMLDivElement | null>(null);
  const [trayEl, setTrayEl] = useState<HTMLDivElement | null>(null);
  const readBottomClearance = useCallback(() => {
    const content = scrollContentRef.current;
    if (content) {
      const paddingBottom = Number.parseFloat(getComputedStyle(content).paddingBottom);
      if (Number.isFinite(paddingBottom) && paddingBottom > 0) return paddingBottom;
    }
    return trayEl ? Math.ceil(trayEl.getBoundingClientRect().height) : 0;
  }, [trayEl]);
  const lastTraceGeometryRef = useRef<{ scrollTop: number; scrollHeight: number } | null>(null);
  const traceJsonScrollRef = useRef<
    (event: string, extra?: Partial<Parameters<typeof appendJsonScrollTrace>[0]>) => void
  >(() => {});
  const historyStateRef = useRef({
    hasMore: historyHasMore,
    nextBefore: historyNextBefore,
    loading: historyLoading,
  });
  useEffect(() => {
    historyStateRef.current = {
      hasMore: historyHasMore,
      nextBefore: historyNextBefore,
      loading: historyLoading,
    };
  }, [historyHasMore, historyNextBefore, historyLoading]);
  useEffect(() => {
    const updateTraceEnabled = (): void => {
      setTraceEnabled(isJsonScrollTraceEnabled());
    };
    updateTraceEnabled();
    window.addEventListener("hashchange", updateTraceEnabled);
    window.addEventListener("popstate", updateTraceEnabled);
    return () => {
      window.removeEventListener("hashchange", updateTraceEnabled);
      window.removeEventListener("popstate", updateTraceEnabled);
    };
  }, []);
  useLayoutEffect(() => {
    if (isAtBottom) setNewMsgsWhileAway(false);
  }, [isAtBottom]);

  // 拉取历史消息: 必须等 WS 连接 + proxy 已绑定 (relay NOT_BOUND 会丢请求)
  // 直接 URL 进入 /chat/:id 时, 本 effect 会在 connected/proxyOnline 变 true 后重放
  useEffect(() => {
    const relay = relayClientRef;
    if (!relay || !sessionId || !connected || !proxyOnline) return;
    const { current } = beginSessionRequest(relay, sessionId, "messages");
    let cancelled = false;
    let pending = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const historySlice = chat.getState().bySessionId[sessionId];
    const isRefresh = historySlice?.historyInitialized === true;
    // 自动重试也沿用第一次请求的时间，保留等待期间收到的实时消息。
    const refreshStartedAt = Date.now();
    const loadLatest = async (canRetry: boolean) => {
      if (cancelled) return;
      traceJsonScrollRef.current(isRefresh ? "history-refresh:request" : "history-initial:request");
      let page;
      try {
        page = await relay.requestSessionMessagesPage(sessionId, { limit: HISTORY_PAGE_SIZE });
      } catch {
        if (cancelled) return;
        if (canRetry) {
          retryTimer = setTimeout(() => void loadLatest(false), HISTORY_RETRY_DELAY_MS);
          return;
        }
        pending = false;
        setHistoryErrorFor(sessionId);
        setHistoryLoading(sessionId, false);
        return;
      }
      if (!current(cancelled)) return;
      pending = false;
      if (!cancelled)
        traceJsonScrollRef.current(
          isRefresh ? "history-refresh:response" : "history-initial:response",
          {
            historyHasMore: page.hasMore,
          },
        );
      // Live output can arrive while this machine is hidden. Its latest turn
      // may already be complete before the provider persists the history.
      const talking = !cancelled && useVoicePilotStore.getState().activeSessionId === sessionId;
      const preserveLive = talking || !!historySlice?.messages.length;
      if (isRefresh && !page.messages.length && historySlice.messages.length) {
        setHistoryLoading(sessionId, false);
        return;
      }
      const latestSaved = page.messages.at(-1)?.timestamp ?? 0;
      chat.getState().loadHistoryPage(sessionId, {
        mode: isRefresh ? "refresh" : "replace",
        messages: page.messages,
        hasMore: page.hasMore,
        nextBefore: page.nextBefore,
        preserveLiveSince: preserveLive
          ? Math.min(latestSaved, refreshStartedAt)
          : refreshStartedAt,
      });
    };
    // 避免 StrictMode 在首次挂载时发出两次请求。
    queueMicrotask(() => {
      if (cancelled) return;
      pending = true;
      setHistoryErrorFor(null);
      setHistoryLoading(sessionId, true);
      void loadLatest(true);
    });
    return () => {
      cancelled = true;
      clearTimeout(retryTimer);
      if (pending && chat.getState().bySessionId[sessionId]) setHistoryLoading(sessionId, false);
    };
  }, [chat, sessionId, connected, proxyOnline, setHistoryLoading, historyRetry]);

  const loadOlderHistory = useCallback(() => {
    const relay = relayClientRef;
    const history = historyStateRef.current;
    if (!relay || !sessionId || !connected || !proxyOnline) return;
    if (!history.hasMore || !history.nextBefore || history.loading) return;
    historyStateRef.current = { ...history, loading: true };
    preservePrependRef.current = {
      previousScrollHeight: scrollEl?.scrollHeight ?? 0,
      previousBottomClearance: readBottomClearance(),
    };
    traceJsonScrollRef.current("history-prepend:request");
    setHistoryLoading(sessionId, true);
    void relay
      .requestSessionMessagesPage(sessionId, {
        limit: HISTORY_PAGE_SIZE,
        before: history.nextBefore,
      })
      .then((page) => {
        if (!chat.getState().bySessionId[sessionId]) return;
        traceJsonScrollRef.current("history-prepend:response", {
          historyHasMore: page.hasMore,
        });
        chat.getState().loadHistoryPage(sessionId, {
          mode: "prepend",
          messages: page.messages,
          hasMore: page.hasMore,
          nextBefore: page.nextBefore,
        });
      })
      .catch(() => {
        traceJsonScrollRef.current("history-prepend:error");
        preservePrependRef.current = null;
        historyStateRef.current = { ...historyStateRef.current, loading: false };
        chat.getState().setHistoryLoading(sessionId, false);
      });
  }, [chat, connected, proxyOnline, readBottomClearance, scrollEl, sessionId, setHistoryLoading]);

  const loadAllHistoryForFind = useCallback(async (): Promise<void> => {
    const relay = relayClientRef;
    const currentSlice = chat.getState().bySessionId[sessionId];
    if (!relay || !connected || !proxyOnline || !currentSlice?.historyHasMore) return;
    if (!currentSlice.historyNextBefore || findHistoryLoadingRef.current) return;

    const generation = ++findHistoryLoadGenerationRef.current;
    findHistoryLoadingRef.current = true;
    setFindHistoryLoading(true);
    setFindHistoryFailed(false);
    setHistoryLoading(sessionId, true);
    historyStateRef.current = {
      hasMore: currentSlice.historyHasMore,
      nextBefore: currentSlice.historyNextBefore,
      loading: true,
    };

    let before: string | undefined = currentSlice.historyNextBefore;
    let hasMore: boolean = currentSlice.historyHasMore;
    const seenCursors = new Set<string>();
    const collectedPages: SearchHistoryMessage[][] = [];

    try {
      while (hasMore && before) {
        if (seenCursors.has(before)) {
          throw new Error(`History pagination repeated cursor: ${before}`);
        }
        seenCursors.add(before);
        const page = await relay.requestSessionMessagesPage(sessionId, {
          limit: 200,
          before,
        });
        if (generation !== findHistoryLoadGenerationRef.current) return;
        collectedPages.push(page.messages);
        hasMore = page.hasMore;
        if (hasMore && !page.nextBefore) {
          throw new Error("History pagination omitted nextBefore while hasMore is true");
        }
        before = page.nextBefore;
      }

      if (generation !== findHistoryLoadGenerationRef.current) return;
      const collected = collectedPages.reverse().flat();
      historyStateRef.current = {
        hasMore,
        nextBefore: before ?? null,
        loading: false,
      };
      chat.getState().loadHistoryPage(sessionId, {
        mode: "prepend",
        messages: collected,
        hasMore,
        ...(before !== undefined ? { nextBefore: before } : {}),
      });
    } catch (error) {
      if (generation !== findHistoryLoadGenerationRef.current) return;
      console.error("[chat-find] failed to load complete history", { sessionId }, error);
      chat.getState().setHistoryLoading(sessionId, false);
      historyStateRef.current = { ...historyStateRef.current, loading: false };
      setFindHistoryFailed(true);
      toast.error("搜索历史消息失败");
    } finally {
      if (generation === findHistoryLoadGenerationRef.current) {
        findHistoryLoadingRef.current = false;
        setFindHistoryLoading(false);
      }
    }
  }, [chat, connected, proxyOnline, sessionId, setHistoryLoading]);

  const cancelFindHistoryLoad = useCallback((): void => {
    findHistoryLoadGenerationRef.current += 1;
    if (!findHistoryLoadingRef.current) return;
    findHistoryLoadingRef.current = false;
    setFindHistoryLoading(false);
    historyStateRef.current = { ...historyStateRef.current, loading: false };
    chat.getState().setHistoryLoading(sessionId, false);
  }, [chat, sessionId]);

  useEffect(() => {
    if (!findOpen || !findQuery || findHistoryFailed) return;
    if (!historyHasMore || historyLoading || findHistoryLoading) return;
    void loadAllHistoryForFind();
  }, [
    findHistoryFailed,
    findHistoryLoading,
    findOpen,
    findQuery,
    historyHasMore,
    historyLoading,
    loadAllHistoryForFind,
  ]);

  useEffect(() => {
    return () => {
      findHistoryLoadGenerationRef.current += 1;
      if (findHistoryLoadingRef.current) {
        chat.getState().setHistoryLoading(sessionId, false);
      }
    };
  }, [chat, sessionId]);

  const previousScrollTop = useRef(0);
  const handleMessageListScroll = useCallback(() => {
    if (!scrollEl) return;
    const { scrollTop, scrollHeight, clientHeight } = scrollEl;
    if (clientHeight > 0) {
      readingTopRef.current =
        scrollHeight - clientHeight - scrollTop > FOLLOW_OUTPUT_BOTTOM_THRESHOLD ? scrollTop : null;
      // Resizing the composer can move a pinned list. Only react to moving up away from its end.
      if (readingTopRef.current !== null && scrollTop < previousScrollTop.current)
        onReadHistory?.();
    }
    previousScrollTop.current = scrollTop;
    traceJsonScrollRef.current("scroll");
    if (scrollTop <= HISTORY_LOAD_TOP_THRESHOLD) {
      traceJsonScrollRef.current("scroll:top-threshold");
      loadOlderHistory();
    }
  }, [loadOlderHistory, onReadHistory, scrollEl]);

  const pendingApprovalQueue = useMemo(
    () => pendingApprovals.filter((a) => a.status === "pending"),
    [pendingApprovals],
  );
  const { entries: renderedApprovalEntries, hasAny: hasApprovalCards } = useExitingToolApprovals(
    sessionId,
    pendingApprovalQueue,
  );
  const pendingApprovalToolCallIds = useMemo(() => {
    const ids = new Set<string>();
    for (const approval of pendingApprovalQueue) {
      if (approval.toolCallId) ids.add(approval.toolCallId);
    }
    return ids;
  }, [pendingApprovalQueue]);

  const findMatchIndexes = useMemo(
    () => findChatMessageIndexes(messages, findQuery),
    [findQuery, messages],
  );
  const findMatchIds = useMemo(
    () => findMatchIndexes.map((index) => messages[index].id),
    [findMatchIndexes, messages],
  );
  const findMatchIdSet = useMemo(() => new Set(findMatchIds), [findMatchIds]);
  const activeFindResultIndex = activeFindMessageId
    ? findMatchIds.indexOf(activeFindMessageId)
    : -1;

  const displayItems = useMemo(
    () =>
      buildChatDisplayItems(messages, {
        pendingApprovalToolCallIds,
        findMatchIdSet,
      }),
    [findMatchIdSet, messages, pendingApprovalToolCallIds],
  );

  // Synchronously reset tracked ids when switching between already-initialized sessions,
  // and classify truly new live messages so @starting-style runs on mount frame.
  if (trackedSessionIdRef.current !== sessionId) {
    trackedSessionIdRef.current = sessionId;
    knownMessageIdsRef.current = null;
    activeEnterIdsRef.current.clear();
  }
  if (!historyInitialized) {
    knownMessageIdsRef.current = null;
    activeEnterIdsRef.current.clear();
  } else if (!knownMessageIdsRef.current) {
    knownMessageIdsRef.current = new Set(messages.map((m) => m.id));
  } else {
    const known = knownMessageIdsRef.current;
    const historyPrefix = `history-${sessionId}-`;
    for (const message of messages) {
      if (known.has(message.id)) continue;
      known.add(message.id);
      if (!message.id.startsWith(historyPrefix)) {
        activeEnterIdsRef.current.add(message.id);
      }
    }
  }

  useEffect(() => {
    const timers = enterTimersRef.current;
    for (const id of activeEnterIdsRef.current) {
      if (timers.has(id)) continue;
      timers.set(
        id,
        window.setTimeout(() => {
          activeEnterIdsRef.current.delete(id);
          timers.delete(id);
        }, 220),
      );
    }
  }, [messages]);

  useEffect(
    () => () => {
      for (const timer of enterTimersRef.current.values()) window.clearTimeout(timer);
      enterTimersRef.current.clear();
    },
    [],
  );

  const isGroupExpanded = useCallback(
    (item: (typeof displayItems)[number]): boolean => {
      if (item.kind !== "activity-group") return false;
      if (item.lockExpanded) return true;
      if (item.messages.some((message) => collapsedAnchorIds.has(message.id))) return false;
      if (item.messages.some((message) => expandedAnchorIds.has(message.id))) return true;
      return item.defaultExpanded;
    },
    [collapsedAnchorIds, expandedAnchorIds],
  );

  const latestAssistantMessageId = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i];
      if (m?.role === "assistant" && !m.isPartial && m.text.trim()) return m.id;
    }
    return null;
  }, [messages]);

  const getDisplayItemKey = useCallback(
    (index: number) => displayItems[index]?.key ?? index,
    [displayItems],
  );
  const estimateDisplayItemSize = useCallback(
    (index: number) => {
      const item = displayItems[index];
      const expanded = item ? isGroupExpanded(item) : false;
      return estimateChatDisplayItemHeight(item, expanded, {
        fontSize: effectiveChatContentFontSize,
        touchEditingSurface,
      });
    },
    [displayItems, effectiveChatContentFontSize, isGroupExpanded, touchEditingSurface],
  );

  const virtualizer = useVirtualizer({
    count: displayItems.length,
    getScrollElement: () => scrollEl,
    estimateSize: estimateDisplayItemSize,
    overscan: touchEditingSurface ? 8 : 5,
    getItemKey: getDisplayItemKey,
  });
  // Single scroll authority: never let virtualizer main-thread corrections fight
  // active touch compositor gestures, bottom-pinning, or explicit prepend preservation.
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, instance) => {
    if (isFollowing() || isUserInteracting() || preservePrependRef.current !== null) {
      return false;
    }
    return item.start < (instance.scrollOffset ?? scrollEl?.scrollTop ?? 0);
  };

  useEffect(() => {
    if (!findOpen || !findQuery || findMatchIndexes.length === 0) {
      setActiveFindMessageId(null);
      return;
    }

    setActiveFindMessageId((current) => {
      if (current && findMatchIdSet.has(current)) return current;
      const firstVirtualIndex = virtualizer.getVirtualItems()[0]?.index ?? 0;
      const firstVisibleItem = displayItems[firstVirtualIndex];
      const firstVisibleIndex =
        firstVisibleItem?.kind === "activity-group"
          ? (firstVisibleItem.messageIndexes[0] ?? 0)
          : (firstVisibleItem?.messageIndex ?? 0);
      const visibleResultPosition = findMatchIndexes.findIndex(
        (messageIndex) => messageIndex >= firstVisibleIndex,
      );
      const resultPosition = visibleResultPosition >= 0 ? visibleResultPosition : 0;
      return messages[findMatchIndexes[resultPosition]]?.id ?? null;
    });
  }, [displayItems, findMatchIdSet, findMatchIndexes, findOpen, findQuery, messages, virtualizer]);

  useLayoutEffect(() => {
    if (!activeFindMessageId) return;
    const displayIndex = findDisplayItemIndexByMessageId(displayItems, activeFindMessageId);
    if (displayIndex < 0) return;
    virtualizer.scrollToIndex(displayIndex, { align: "center", behavior: "auto" });
  }, [activeFindMessageId, displayItems, virtualizer]);

  useEffect(() => {
    if (!activeFindMessageId || !scrollEl) return;

    let frame: number | null = null;
    const centerActiveMatch = () => {
      if (frame !== null) cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        frame = null;
        const match = scrollEl.querySelector<HTMLElement>(
          '[data-slot="message-row"][data-find-active="true"]',
        );
        if (!match) return;
        const listRect = scrollEl.getBoundingClientRect();
        const matchRect = match.getBoundingClientRect();
        if (listRect.height <= 0 || matchRect.height <= 0) {
          match.scrollIntoView({ block: "center", inline: "nearest", behavior: "auto" });
          return;
        }
        const visibleHeight = Math.max(1, listRect.height - readBottomClearance());
        const matchCenterInList = matchRect.top - listRect.top + matchRect.height / 2;
        const targetScrollTop = Math.max(
          0,
          scrollEl.scrollTop + (matchCenterInList - visibleHeight / 2),
        );
        scrollEl.scrollTop = targetScrollTop;
      });
    };

    // Focusing the find input or opening a floating tray / voice dock can reduce
    // the unobstructed message area. Keep the active match centered in the visible
    // viewport above both floating overlays.
    const observer = new ResizeObserver(centerActiveMatch);
    observer.observe(scrollEl);
    if (trayEl) observer.observe(trayEl);
    if (scrollContentRef.current) observer.observe(scrollContentRef.current, { box: "border-box" });
    centerActiveMatch();

    return () => {
      observer.disconnect();
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [activeFindMessageId, readBottomClearance, scrollEl, trayEl]);

  const navigateFindResult = useCallback(
    (direction: "previous" | "next"): void => {
      if (findMatchIds.length === 0) return;
      const currentIndex = activeFindMessageId ? findMatchIds.indexOf(activeFindMessageId) : -1;
      const nextIndex =
        direction === "next"
          ? (currentIndex + 1 + findMatchIds.length) % findMatchIds.length
          : (currentIndex - 1 + findMatchIds.length) % findMatchIds.length;
      setActiveFindMessageId(findMatchIds[nextIndex]);
    },
    [activeFindMessageId, findMatchIds],
  );

  const openFind = useCallback(() => {
    setFindHistoryFailed(false);
    setFindOpen(true);
  }, []);
  const closeFind = useCallback(() => {
    cancelFindHistoryLoad();
    setFindOpen(false);
    setActiveFindMessageId(null);
  }, [cancelFindHistoryLoad]);
  const previousFindResult = useCallback(
    () => navigateFindResult("previous"),
    [navigateFindResult],
  );
  const nextFindResult = useCallback(() => navigateFindResult("next"), [navigateFindResult]);
  const findShortcuts = useChatFindShortcuts({
    open: findOpen,
    openRequest: findRequest,
    onOpen: openFind,
    onClose: closeFind,
    onPrevious: previousFindResult,
    onNext: nextFindResult,
  });

  const handleFindQueryChange = useCallback(
    (query: string): void => {
      setFindQuery(query);
      setFindHistoryFailed(false);
      if (!query) {
        cancelFindHistoryLoad();
        setActiveFindMessageId(null);
      }
    },
    [cancelFindHistoryLoad],
  );

  const traceJsonScroll = useCallback(
    (event: string, extra: Partial<Parameters<typeof appendJsonScrollTrace>[0]> = {}) => {
      if (!isJsonScrollTraceEnabled()) return;
      const node = scrollEl;
      const items = virtualizer.getVirtualItems();
      const first = items[0];
      const last = items[items.length - 1];
      const previous = lastTraceGeometryRef.current;
      const scrollTop = node?.scrollTop ?? 0;
      const scrollHeight = node?.scrollHeight ?? 0;
      const visualViewport = window.visualViewport;
      appendJsonScrollTrace({
        t: performance.now(),
        event,
        scrollTop,
        scrollHeight,
        clientHeight: node?.clientHeight ?? 0,
        innerHeight: window.innerHeight,
        visualViewportHeight: visualViewport?.height,
        visualViewportOffsetTop: visualViewport?.offsetTop,
        messageCount: messages.length,
        totalSize: virtualizer.getTotalSize(),
        firstIndex: first?.index,
        lastIndex: last?.index,
        firstStart: first?.start,
        lastEnd: last?.end,
        focus:
          document.activeElement?.getAttribute("aria-label") ??
          document.activeElement?.tagName ??
          null,
        atBottom: isFollowing(),
        historyLoading: historyStateRef.current.loading,
        historyHasMore: historyStateRef.current.hasMore,
        preservePrepend: Boolean(preservePrependRef.current),
        scrollDelta: previous ? scrollTop - previous.scrollTop : undefined,
        scrollHeightDelta: previous ? scrollHeight - previous.scrollHeight : undefined,
        ...extra,
      });
      lastTraceGeometryRef.current = { scrollTop, scrollHeight };
    },
    [isFollowing, messages.length, scrollEl, virtualizer],
  );

  useEffect(() => {
    traceJsonScrollRef.current = traceJsonScroll;
  }, [traceJsonScroll]);

  const lastMsg = messages[messages.length - 1];
  const messageCountRef = useRef(messages.length);
  useEffect(() => {
    messageCountRef.current = messages.length;
  }, [messages.length]);

  useLayoutEffect(() => {
    virtualizer.measure();
    traceJsonScrollRef.current("virtualizer:measure");
    const messageCount = messageCountRef.current;
    if (!scrollEl || messageCount === 0 || !isFollowing()) return;
    let secondRaf = 0;
    const firstRaf = requestAnimationFrame(() => {
      secondRaf = requestAnimationFrame(() => {
        followIfPinned();
      });
    });
    return () => {
      cancelAnimationFrame(firstRaf);
      cancelAnimationFrame(secondRaf);
    };
  }, [effectiveChatContentFontSize, followIfPinned, isFollowing, scrollEl, virtualizer]);

  useLayoutEffect(() => {
    const preserve = preservePrependRef.current;
    if (!scrollEl || !preserve) return;
    traceJsonScrollRef.current("prepend-preserve:start");
    let secondRaf = 0;
    const firstRaf = requestAnimationFrame(() => {
      virtualizer.measure();
      secondRaf = requestAnimationFrame(() => {
        const clearanceDelta = readBottomClearance() - preserve.previousBottomClearance;
        const delta = scrollEl.scrollHeight - preserve.previousScrollHeight - clearanceDelta;
        traceJsonScrollRef.current("prepend-preserve:apply", {
          scrollHeightDelta: delta,
        });
        if (delta > 0) scrollEl.scrollTop += delta;
        traceJsonScrollRef.current("prepend-preserve:after-scroll", {
          scrollHeightDelta: delta,
        });
        preservePrependRef.current = null;
      });
    });
    return () => {
      cancelAnimationFrame(firstRaf);
      cancelAnimationFrame(secondRaf);
    };
  }, [messages.length, readBottomClearance, scrollEl, virtualizer]);

  // Reapply the starting position while estimated rows are replaced by measured rows.
  const initialScrollDoneRef = useRef(false);
  const handledFollowLatestRequestRef = useRef(followLatestRequest);
  useEffect(() => {
    releaseFollowLock();
    initialScrollDoneRef.current = false;
    handledFollowLatestRequestRef.current =
      chat.getState().bySessionId[sessionId]?.followLatestRequest ?? 0;
    setExpandedAnchorIds(new Set());
    setCollapsedAnchorIds(new Set());
    knownMessageIdsRef.current = null;
    activeEnterIdsRef.current.clear();
    for (const timer of enterTimersRef.current.values()) window.clearTimeout(timer);
    enterTimersRef.current.clear();
    setFindOpen(false);
    setFindQuery("");
    setActiveFindMessageId(null);
    setFindHistoryLoading(false);
    setFindHistoryFailed(false);
    findHistoryLoadingRef.current = false;
  }, [chat, releaseFollowLock, sessionId]);
  useLayoutEffect(() => {
    if (!scrollEl || messages.length === 0 || initialScrollDoneRef.current) return;
    initialScrollDoneRef.current = true;
    const applyInitialPosition = (initial: boolean) => {
      if (!initial && isUserInteracting()) return;
      if (savedReadingTop !== null) {
        scrollEl.scrollTop = savedReadingTop;
      } else if (initial) {
        scrollToBottom();
      } else {
        followIfPinned();
      }
      traceJsonScrollRef.current(
        savedReadingTop === null ? "initial-pin" : "restore-reading-position",
      );
    };
    applyInitialPosition(true);
    let r2 = 0;
    const r1 = requestAnimationFrame(() => {
      applyInitialPosition(false);
      r2 = requestAnimationFrame(() => applyInitialPosition(false));
    });
    setNewMsgsWhileAway(false);
    return () => {
      cancelAnimationFrame(r1);
      cancelAnimationFrame(r2);
    };
  }, [
    followIfPinned,
    isUserInteracting,
    scrollEl,
    messages.length,
    savedReadingTop,
    scrollToBottom,
  ]);

  // 本机用户主动发送/排队是明确的“回到最新”意图。它与远端/助手新消息分开处理：
  // 后者仍尊重用户正在阅读历史的位置，前者无论发送前在哪都定位到刚发出的气泡。
  useLayoutEffect(() => {
    if (handledFollowLatestRequestRef.current === followLatestRequest) return;
    handledFollowLatestRequestRef.current = followLatestRequest;
    if (!scrollEl || messages.length === 0) return;
    traceJsonScrollRef.current("local-submit-follow-latest");
    setNewMsgsWhileAway(false);
    // Arm the follow lock once on submit; subsequent frames honor user interruption
    // instead of re-arming the lock if the user starts scrolling immediately.
    scrollToBottom({ lockUntilUserInteraction: true });
    let remainingFrames = 2;
    let raf = 0;
    const pin = () => {
      if (!followIfPinned()) return;
      remainingFrames -= 1;
      if (remainingFrames > 0) raf = requestAnimationFrame(pin);
    };
    raf = requestAnimationFrame(pin);
    return () => cancelAnimationFrame(raf);
  }, [followIfPinned, followLatestRequest, messages.length, scrollEl, scrollToBottom]);

  const restoringReadingPositionRef = useRef(savedReadingTop !== null);

  // 新消息/streaming delta 到达: 若当前在底则追随, 否则记 "有新消息" (amber)
  useLayoutEffect(() => {
    if (!initialScrollDoneRef.current || messages.length === 0) return;
    if (restoringReadingPositionRef.current) {
      restoringReadingPositionRef.current = false;
      return;
    }
    if (findOpen && findQuery) return;
    if (preservePrependRef.current) return;
    const followLiveVoiceTranscript = !isUserInteracting() && isLiveVoiceTranscript(lastMsg);
    if (followLiveVoiceTranscript) {
      traceJsonScrollRef.current("follow-voice-transcript");
      scrollToBottom();
    } else if (followIfPinned()) {
      traceJsonScrollRef.current("follow-output");
    } else {
      traceJsonScrollRef.current("new-message-while-away");
      setNewMsgsWhileAway(true);
    }
    // Follow text deltas without treating a manual scroll as a new message.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [findOpen, findQuery, messages.length, lastMsg?.text, followIfPinned, scrollToBottom]);

  const virtualTotalSize = virtualizer.getTotalSize();
  const prevTotalSizeRef = useRef<number | null>(null);
  useLayoutEffect(() => {
    const previous = prevTotalSizeRef.current;
    prevTotalSizeRef.current = virtualTotalSize;
    if (previous === null || previous === virtualTotalSize) return;
    if (!scrollEl || !initialScrollDoneRef.current || messages.length === 0) return;
    if (restoringReadingPositionRef.current || isUserInteracting()) return;
    if (findOpen && findQuery) return;
    if (preservePrependRef.current) return;
    if (followIfPinned()) traceJsonScrollRef.current("follow-total-size");
  }, [
    findOpen,
    findQuery,
    followIfPinned,
    isUserInteracting,
    messages.length,
    scrollEl,
    virtualTotalSize,
  ]);

  const hasPendingApprovals = pendingApprovalQueue.length > 0;
  const hasTray = hasPendingApprovals || hasApprovalCards || cursorTodos.length > 0;

  useLayoutEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    if (!hasTray || !trayEl) {
      stage.style.setProperty("--dev-chat-tray-clearance", "0px");
      return;
    }
    const sync = () => {
      const height = Math.ceil(trayEl.getBoundingClientRect().height);
      stage.style.setProperty("--dev-chat-tray-clearance", `${height}px`);
    };
    sync();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(sync);
    observer.observe(trayEl);
    return () => observer.disconnect();
  }, [hasTray, trayEl]);

  // Pin in the same commit that opens the floating tray and adds bottom clearance.
  // useFollowOutput observes subsequent changes in content height / viewport.
  useLayoutEffect(() => {
    if (hasTray && !preservePrependRef.current) followIfPinned();
  }, [followIfPinned, hasTray]);

  const online = connected && proxyOnline;
  const wasOnlineRef = useRef(online);

  useEffect(() => {
    const wentOffline = wasOnlineRef.current && !online;
    wasOnlineRef.current = online;
    if (stopping && (!isWorking || wentOffline)) {
      setStopping(sessionId, false);
    }
  }, [isWorking, online, sessionId, setStopping, stopping]);

  const handleStopTurn = useCallback(() => {
    abortSessionTurn(sessionId);
  }, [sessionId]);

  const toggleActivityGroup = useCallback(
    (item: (typeof displayItems)[number]) => {
      if (item.kind !== "activity-group" || item.lockExpanded) return;
      const currentlyExpanded = isGroupExpanded(item);
      if (currentlyExpanded) {
        setExpandedAnchorIds((current) => {
          const next = new Set(current);
          for (const message of item.messages) next.delete(message.id);
          return next;
        });
        setCollapsedAnchorIds((current) => {
          const next = new Set(current);
          for (const message of item.messages) next.add(message.id);
          return next;
        });
      } else {
        setCollapsedAnchorIds((current) => {
          const next = new Set(current);
          for (const message of item.messages) next.delete(message.id);
          return next;
        });
        setExpandedAnchorIds((current) => {
          const next = new Set(current);
          for (const message of item.messages) next.add(message.id);
          return next;
        });
      }
    },
    [isGroupExpanded],
  );

  const turnControlTarget = getTurnControlTarget({
    messages,
    isWorking,
    hasPendingApprovals,
  });
  // 普通 JSON 模式下 Stop 由 Composer 浮岛同槽位承载；仅语音展开态保留消息流内 Stop。
  const turnStopControl =
    showInlineStop && isWorking && !hasPendingApprovals ? (
      <StopButton isStopping={stopping} onStop={handleStopTurn} />
    ) : null;
  const showThinking = turnControlTarget.showThinking;
  const hasHistoryMessages = messages.some((message) =>
    message.id.startsWith(`history-${sessionId}-`),
  );
  const findLoading = Boolean(findQuery) && (findHistoryLoading || historyLoading);
  const historyError =
    historyErrorFor === sessionId && online ? (
      <div role="status" className="flex items-center justify-center gap-3 py-2 text-sm">
        {messages.length ? "消息刷新失败" : "消息加载失败"}
        <Button type="button" variant="outline" onClick={() => setHistoryRetry((n) => n + 1)}>
          重试
        </Button>
      </div>
    ) : null;

  if (messages.length === 0 && !hasTray) {
    return (
      <div
        className="relative h-full"
        style={{ paddingBottom: "var(--dev-composer-clearance, 0px)" }}
      >
        {historyError ? (
          <div className="grid h-full place-items-center">{historyError}</div>
        ) : !historyInitialized || historyLoading ? (
          <div
            role="status"
            className="grid h-full place-items-center text-sm text-muted-foreground"
          >
            {online ? "正在加载消息…" : "等待连接…"}
          </div>
        ) : (
          <EmptyState variant="no-messages" />
        )}
        {findOpen ? (
          <ChatFindBar
            query={findQuery}
            resultIndex={activeFindResultIndex}
            resultCount={findMatchIds.length}
            focusRequest={findShortcuts.focusRequest}
            loading={findLoading}
            onQueryChange={handleFindQueryChange}
            onPrevious={previousFindResult}
            onNext={nextFindResult}
            onClose={findShortcuts.closeFind}
          />
        ) : null}
      </div>
    );
  }

  return (
    <div className="flex flex-col h-full">
      {historyError}
      <div
        ref={stageRef}
        className="flex-1 relative min-h-0"
        data-voice-clearance={hasTray ? "tray" : "messages"}
      >
        {findOpen ? (
          <ChatFindBar
            query={findQuery}
            resultIndex={activeFindResultIndex}
            resultCount={findMatchIds.length}
            focusRequest={findShortcuts.focusRequest}
            loading={findLoading}
            onQueryChange={handleFindQueryChange}
            onPrevious={previousFindResult}
            onNext={nextFindResult}
            onClose={findShortcuts.closeFind}
          />
        ) : null}
        <div
          ref={setScrollEl}
          className="dev-render-scroll absolute inset-0 overflow-auto overscroll-contain [overflow-anchor:none]"
          style={{ overflowAnchor: "none" }}
          data-slot="message-list"
          onScroll={handleMessageListScroll}
          onPointerDown={(event) => {
            if (event.pointerType !== "touch") return;
            const target = event.target instanceof Element ? event.target : null;
            touchDismissRef.current = {
              id: event.pointerId,
              x: event.clientX,
              y: event.clientY,
              time: event.timeStamp,
              interactive: Boolean(
                target?.closest(
                  'button, a, input, textarea, select, summary, label, [role="button"], [role="link"], [contenteditable="true"], [data-slot="activity-toggle"], [data-slot="activity-group-toggle"]',
                ),
              ),
              moved: false,
            };
          }}
          onPointerMove={(event) => {
            const start = touchDismissRef.current;
            if (!start || event.pointerType !== "touch" || start.id !== event.pointerId) return;
            if (start.moved) return;
            const dx = Math.abs(event.clientX - start.x);
            const dy = Math.abs(event.clientY - start.y);
            if (dy > 10 && dy >= dx) {
              start.moved = true;
              if (!hasActiveTextSelection()) blurChatComposer();
            }
          }}
          onPointerUp={(event) => {
            const start = touchDismissRef.current;
            if (!start || event.pointerType !== "touch" || start.id !== event.pointerId) return;
            touchDismissRef.current = null;
            if (
              !start.moved &&
              !start.interactive &&
              event.timeStamp - start.time < 350 &&
              !hasActiveTextSelection()
            ) {
              blurChatComposer();
            }
          }}
          onPointerCancel={(event) => {
            if (touchDismissRef.current?.id === event.pointerId) touchDismissRef.current = null;
          }}
        >
          {scrollEl && (
            // min-h-full + flex-1 filler 让 totalSize<clientHeight 时内容贴底显示,
            // 溢出时 filler basis=0 shrink→0, virtualizer 从顶部开始正常滚动
            <div
              ref={scrollContentRef}
              className="flex flex-col min-h-full"
              style={{
                paddingBottom: hasTray
                  ? "calc(var(--dev-voice-dock-clearance, 0px) + var(--dev-chat-tray-clearance, 0px) + var(--dev-composer-clearance, 0px))"
                  : "calc(var(--dev-voice-dock-clearance, 0px) + var(--dev-composer-clearance, 0px))",
              }}
            >
              <div className="flex-1" aria-hidden />
              {(historyLoading || historyHasMore || hasHistoryMessages) && (
                <div
                  className="mx-auto flex min-h-10 w-full max-w-[var(--dev-message-rail-width)] items-center justify-center px-4 py-2 text-xs text-muted-foreground"
                  data-slot="history-scrollback-status"
                >
                  {historyLoading
                    ? "正在加载更早消息..."
                    : historyHasMore
                      ? "继续上滑加载更早消息"
                      : "已到最早记录"}
                </div>
              )}
              <div
                style={{
                  height: virtualTotalSize,
                  position: "relative",
                  width: "100%",
                }}
              >
                {virtualizer.getVirtualItems().map((vi) => {
                  const item = displayItems[vi.index];
                  if (!item) return null;
                  return (
                    <div
                      key={vi.key}
                      data-index={vi.index}
                      ref={virtualizer.measureElement}
                      style={{
                        position: "absolute",
                        top: 0,
                        left: 0,
                        width: "100%",
                        transform: `translateY(${vi.start}px)`,
                      }}
                    >
                      {item.kind === "activity-group" ? (
                        <ActivityGroupRow
                          messages={item.messages}
                          status={item.status}
                          summary={item.summary}
                          expanded={isGroupExpanded(item)}
                          lockExpanded={item.lockExpanded}
                          onToggle={() => toggleActivityGroup(item)}
                          sessionId={sessionId}
                          contentFontSize={effectiveChatContentFontSize}
                          pendingApprovalToolCallIds={pendingApprovalToolCallIds}
                          findMatchIdSet={findMatchIdSet}
                          activeFindMessageId={activeFindMessageId}
                          turnControlMessageId={turnControlTarget.messageId}
                          turnControl={turnStopControl}
                        />
                      ) : (
                        <MessageBubble
                          message={item.message}
                          sessionId={sessionId}
                          waitingApproval={
                            !!item.message.activity &&
                            !item.message.activity.receiptOnly &&
                            pendingApprovalToolCallIds.has(item.message.activity.id)
                          }
                          contentFontSize={effectiveChatContentFontSize}
                          findState={
                            item.message.id === activeFindMessageId
                              ? "active"
                              : findMatchIdSet.has(item.message.id)
                                ? "match"
                                : undefined
                          }
                          isLatestAssistant={item.message.id === latestAssistantMessageId}
                          animateEnter={activeEnterIdsRef.current.has(item.message.id)}
                          turnControl={
                            item.message.id === turnControlTarget.messageId
                              ? turnStopControl
                              : undefined
                          }
                        />
                      )}
                    </div>
                  );
                })}
              </div>
              {showThinking && <ThinkingIndicator turnControl={turnStopControl} />}
            </div>
          )}
        </div>
        <BackToBottom
          placement="bottom"
          visible={!isAtBottom}
          hasNewMessages={newMsgsWhileAway}
          onClick={() => {
            scrollToBottom();
            setNewMsgsWhileAway(false);
          }}
        />
        {traceEnabled ? <JsonScrollTraceButton /> : null}
        {hasTray && (
          <div
            ref={setTrayEl}
            data-slot="chat-tray"
            style={{
              bottom:
                "calc(var(--dev-voice-dock-clearance, 0px) + var(--dev-composer-clearance, 0px))",
              maxHeight:
                "min(55%, max(0px, calc(100% - var(--dev-voice-dock-clearance, 0px) - var(--dev-composer-clearance, 0px) - 0.75rem)))",
            }}
            className="dev-render-scroll dev-chat-rail-inset pointer-events-none absolute inset-x-0 z-10 flex flex-col gap-3 overflow-x-hidden overflow-y-auto bg-transparent pt-6 pb-4"
            aria-live="polite"
          >
            {cursorTodos.length > 0 ? (
              <div className="dev-message-rail pointer-events-auto mx-auto w-full min-w-0">
                <CursorTodoList todos={cursorTodos} />
              </div>
            ) : null}
            {pendingApprovalQueue.length > 1 && (
              <div className="dev-message-rail mx-auto w-full min-w-0">
                <span className="dev-chat-floating-card pointer-events-auto inline-flex items-center rounded-full border border-border/70 px-2.5 py-0.5 text-xs text-muted-foreground">
                  {pendingApprovalQueue.length} 个工具审批待处理
                </span>
              </div>
            )}
            {renderedApprovalEntries.map(({ approval, queuePosition, queueSize, exiting }) =>
              approval.cursorPrompt?.type === "ask_question" ? (
                <div
                  key={approval.requestId}
                  className="dev-message-rail pointer-events-auto mx-auto w-full min-w-0"
                >
                  <CursorAskQuestionCard approval={approval} sessionId={sessionId} />
                </div>
              ) : approval.cursorPrompt?.type === "create_plan" ? (
                <div
                  key={approval.requestId}
                  className="dev-message-rail pointer-events-auto mx-auto w-full min-w-0"
                >
                  <CursorCreatePlanCard approval={approval} sessionId={sessionId} />
                </div>
              ) : (
                <ToolApprovalCard
                  key={approval.requestId}
                  approval={approval}
                  sessionId={sessionId}
                  container="inline"
                  queuePosition={queuePosition}
                  queueSize={queueSize}
                  exiting={exiting}
                />
              ),
            )}
          </div>
        )}
      </div>
    </div>
  );
}

const APPROVAL_EXIT_MS = 120;

type ApprovalRenderEntry = {
  approval: ToolApprovalRequest;
  queuePosition: number;
  queueSize: number;
  exiting: boolean;
};

function sameApprovalQueue(prev: ToolApprovalRequest[], next: ToolApprovalRequest[]): boolean {
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i += 1) {
    if (prev[i] !== next[i]) return false;
  }
  return true;
}

// 审批卡片移除时保留原节点 120ms 播退出淡出（切会话立即清空，不跨会话残留）
function useExitingToolApprovals(
  sessionId: string,
  pendingApprovalQueue: ToolApprovalRequest[],
): { entries: ApprovalRenderEntry[]; hasAny: boolean } {
  const [state, setState] = useState<{
    sessionId: string;
    prev: ToolApprovalRequest[];
    exiting: ApprovalRenderEntry[];
  }>(() => ({ sessionId, prev: pendingApprovalQueue, exiting: [] }));
  const timersRef = useRef<Map<string, number>>(new Map());

  if (state.sessionId !== sessionId) {
    setState({ sessionId, prev: pendingApprovalQueue, exiting: [] });
  } else if (!sameApprovalQueue(state.prev, pendingApprovalQueue)) {
    const currentIds = new Set(pendingApprovalQueue.map((a) => a.requestId));
    const keptExiting = state.exiting.filter((e) => !currentIds.has(e.approval.requestId));
    const exitingIds = new Set(keptExiting.map((e) => e.approval.requestId));
    const newlyExiting: ApprovalRenderEntry[] = [];
    for (let i = 0; i < state.prev.length; i += 1) {
      const prev = state.prev[i];
      if (
        !prev.cursorPrompt &&
        !currentIds.has(prev.requestId) &&
        !exitingIds.has(prev.requestId)
      ) {
        newlyExiting.push({
          approval: prev,
          queuePosition: i + 1,
          queueSize: state.prev.length,
          exiting: true,
        });
      }
    }
    setState({
      sessionId,
      prev: pendingApprovalQueue,
      exiting: newlyExiting.length ? [...keptExiting, ...newlyExiting] : keptExiting,
    });
  }

  useEffect(() => {
    const timers = timersRef.current;
    const activeExitIds = new Set(state.exiting.map((e) => e.approval.requestId));
    for (const [id, timer] of timers) {
      if (!activeExitIds.has(id)) {
        window.clearTimeout(timer);
        timers.delete(id);
      }
    }
    for (const entry of state.exiting) {
      const id = entry.approval.requestId;
      if (timers.has(id)) continue;
      timers.set(
        id,
        window.setTimeout(() => {
          timers.delete(id);
          setState((cur) =>
            cur.sessionId === state.sessionId
              ? {
                  ...cur,
                  exiting: cur.exiting.filter((item) => item.approval.requestId !== id),
                }
              : cur,
          );
        }, APPROVAL_EXIT_MS),
      );
    }
  }, [state.exiting, state.sessionId]);

  useEffect(
    () => () => {
      for (const timer of timersRef.current.values()) window.clearTimeout(timer);
      timersRef.current.clear();
    },
    [],
  );

  const exitingForSession = state.sessionId === sessionId ? state.exiting : [];
  const activeIds = new Set(pendingApprovalQueue.map((a) => a.requestId));
  const entries: ApprovalRenderEntry[] = [
    ...pendingApprovalQueue.map((approval, index) => ({
      approval,
      queuePosition: index + 1,
      queueSize: pendingApprovalQueue.length,
      exiting: false,
    })),
    ...exitingForSession.filter((e) => !activeIds.has(e.approval.requestId)),
  ];
  return { entries, hasAny: entries.length > 0 };
}

function hasActiveTextSelection(): boolean {
  const selection = window.getSelection();
  return Boolean(selection && !selection.isCollapsed);
}

function blurChatComposer(): void {
  const active = document.activeElement;
  if (active instanceof HTMLTextAreaElement && active.closest('[data-slot="input-card"]')) {
    active.blur();
  }
}

function JsonScrollTraceButton() {
  const [copied, setCopied] = useState(false);

  async function handleClick(): Promise<void> {
    const text = formatJsonScrollTraceReport();
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    } catch {
      window.prompt("Copy JSON scroll trace", text);
    }
  }

  return (
    <button
      type="button"
      className="absolute left-3 bottom-3 z-30 rounded border border-[#4A4A4A] bg-[#1E1E1E]/90 px-2 py-1 text-[11px] text-[#C8C8C8]"
      onClick={handleClick}
      data-slot="json-scroll-trace-copy"
    >
      {copied ? "Copied" : "Trace"}
    </button>
  );
}
