// e2e 测试专用入口: 在 dev build 下把 store/helper 挂到 window.__ccTest,
// 避免 Playwright page.evaluate 通过 vite dev-server URL 动态 import 源码
// production build 时 import.meta.env.DEV 为 false, 整个函数空跑, 不会污染线上
import { ptyEntryKey } from "@/lib/pty-keepalive-cache";
import { useAppStore } from "@/stores/app-store";
import { useChatStore, type ChatMessage } from "@/stores/chat-store";
import { useSessionStore } from "@/stores/session-store";
import { DEFAULT_VOICE_PILOT_STATE, useVoicePilotStore } from "@/voice/voice-pilot-store";
import { toast } from "@/components/toast";
import type { HistorySession } from "@dev-anywhere/shared";
import type { ILinkProvider, Terminal } from "@xterm/xterm";

// PTY xterm link provider 在真实浏览器里需要鼠标精确落到字符 cell 才会激活,
// e2e 通过此 hook 直接调 provideLinks → activate, 绕过坐标投影。
type PtyLinkKind = "image-preview" | "file-download";

interface CCTestHooks {
  chat: {
    addUserMessage: (sessionId: string, message: ChatMessage) => void;
    appendAssistantText: (sessionId: string, text: string) => void;
    markTurnComplete: (sessionId: string) => void;
    loadHistory: (
      sessionId: string,
      messages: Array<{ role: "user" | "assistant" | "system"; text: string; timestamp?: number }>,
    ) => void;
  };
  session: {
    setPtyTitle: (sessionId: string, title: string) => void;
    setHistorySessions: (sessions: HistorySession[]) => void;
  };
  voice: {
    snapshot: (sessionId: string) => {
      enabled: boolean;
      phase: string;
      error: string | null;
      activityLevel: number;
    };
  };
  pty: {
    serialize: (sessionId: string) => string;
    metrics: (sessionId: string) => {
      fontSize: number | undefined;
      cols: number;
      rows: number;
      screenWidth: number;
      screenHeight: number;
    } | null;
    getSelection: (sessionId: string) => string;
    activateLink: (
      sessionId: string,
      kind: PtyLinkKind,
      needle: string,
      modifier: "meta" | "ctrl" | "none",
    ) => { triggered: boolean; text?: string; lineNumber?: number };
  };
  toast: (message: string) => void;
}

declare global {
  interface Window {
    __ccTest?: CCTestHooks;
  }
}

class ScopedTestMap<V> extends Map<string, V> {
  constructor(private readonly resolveKey: (key: string) => string) {
    super();
  }

  override get(key: string): V | undefined {
    return super.get(key) ?? super.get(this.resolveKey(key));
  }

  override has(key: string): boolean {
    return super.has(key) || super.has(this.resolveKey(key));
  }
}

export function installTestHooks(): void {
  if (!import.meta.env.DEV) return;
  const currentKey = (sid: string) =>
    ptyEntryKey(useAppStore.getState().selectedProxyId ?? "", sid);
  const linkKey = (sid: string, kind: PtyLinkKind): string => `${currentKey(sid)}/${kind}`;
  const ptySerializers = new ScopedTestMap<() => string>(currentKey);
  const ptyTerminals = new ScopedTestMap<Terminal>(currentKey);
  const ptyLinkProviders = new ScopedTestMap<ILinkProvider>((key) => {
    const slash = key.lastIndexOf("/");
    return slash < 0 ? currentKey(key) : `${currentKey(key.slice(0, slash))}${key.slice(slash)}`;
  });
  window.__ccTest = {
    chat: {
      addUserMessage: (sid, msg) => useChatStore.getState().addUserMessage(sid, msg),
      appendAssistantText: (sid, text) => useChatStore.getState().appendAssistantText(sid, text),
      markTurnComplete: (sid) => useChatStore.getState().markTurnComplete(sid),
      loadHistory: (sid, messages) => useChatStore.getState().loadHistory(sid, messages),
    },
    session: {
      setPtyTitle: (sid, title) => useSessionStore.getState().setPtyTitle(sid, title),
      setHistorySessions: (sessions) => useSessionStore.getState().setHistorySessions(sessions),
    },
    voice: {
      snapshot: (sid) => {
        const state = useVoicePilotStore.getState().bySessionId[sid] ?? DEFAULT_VOICE_PILOT_STATE;
        return {
          enabled: state.enabled,
          phase: state.phase,
          error: state.error,
          activityLevel: state.activityLevel,
        };
      },
    },
    pty: {
      serialize: (sid) => ptySerializers.get(currentKey(sid))?.() ?? "",
      metrics: (sid) => {
        const term = ptyTerminals.get(currentKey(sid));
        const screen = term?.element?.querySelector<HTMLElement>(".xterm-screen");
        if (!term || !screen) return null;
        return {
          fontSize: term.options.fontSize,
          cols: term.cols,
          rows: term.rows,
          screenWidth: screen.clientWidth,
          screenHeight: screen.clientHeight,
        };
      },
      // SearchAddon still uses xterm's internal highlight/selection result. Managed pointer
      // selection is intentionally not exposed through this hook.
      getSelection: (sid) => ptyTerminals.get(currentKey(sid))?.getSelection() ?? "",
      activateLink: (sid, kind, needle, modifier) => {
        const provider = ptyLinkProviders.get(linkKey(sid, kind));
        const term = ptyTerminals.get(currentKey(sid));
        if (!provider || !term) return { triggered: false };
        const buffer = term.buffer.active;
        for (let i = 0; i < buffer.length; i += 1) {
          let activated = false;
          let text: string | undefined;
          // bufferLineNumber 是 1-based, getLine(i) 是 0-based, 因此传 i+1。
          provider.provideLinks(i + 1, (links) => {
            const link = links?.find((candidate) => candidate.text === needle);
            if (!link) return;
            text = link.text;
            // 构造仅含修饰键的合成 MouseEvent: link provider 内部只读 metaKey / ctrlKey
            // 和触屏媒体查询; 其它字段 (clientX/Y / button) 与命中判定无关。
            const event = {
              metaKey: modifier === "meta",
              ctrlKey: modifier === "ctrl",
            } as unknown as MouseEvent;
            link.activate(event, link.text);
            activated = true;
          });
          if (activated) return { triggered: true, text, lineNumber: i + 1 };
        }
        return { triggered: false };
      },
    },
    toast: (msg) => {
      toast(msg);
    },
  };
  window.__ccTestPtySerializers = ptySerializers;
  window.__ccTestPtyTerminals = ptyTerminals;
  window.__ccTestPtyLinkProviders = ptyLinkProviders;
}

declare global {
  interface Window {
    __ccTestPtySerializers?: Map<string, () => string>;
    __ccTestPtyTerminals?: Map<string, Terminal>;
    __ccTestPtyLinkProviders?: Map<string, ILinkProvider>;
  }
}

export function registerPtySerializer(entryKey: string, serialize: (() => string) | null): void {
  if (!import.meta.env.DEV) return;
  const serializers = window.__ccTestPtySerializers;
  if (!serializers) return;
  if (serialize) serializers.set(entryKey, serialize);
  else serializers.delete(entryKey);
}

export function registerPtyTerminal(entryKey: string, terminal: Terminal | null): void {
  if (!import.meta.env.DEV) return;
  const terminals = window.__ccTestPtyTerminals;
  if (!terminals) return;
  if (terminal) terminals.set(entryKey, terminal);
  else terminals.delete(entryKey);
}

export function registerPtyLinkProvider(
  entryKey: string,
  kind: PtyLinkKind,
  provider: ILinkProvider | null,
): void {
  if (!import.meta.env.DEV) return;
  const providers = window.__ccTestPtyLinkProviders;
  if (!providers) return;
  const key = `${entryKey}/${kind}`;
  if (provider) providers.set(key, provider);
  else providers.delete(key);
}
