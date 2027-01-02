import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VoiceCopilotAction, VoiceRealtimeServerMessage } from "@dev-anywhere/shared";
import type { connectRealtimeVoice } from "@/voice/voice-realtime-transport";
import type { createSpeechCapture } from "@/voice/speech-capture";

const mock = vi.hoisted(() => ({
  connect: vi.fn<typeof connectRealtimeVoice>(),
  capture: vi.fn<typeof createSpeechCapture>(),
  start: vi.fn(),
  pause: vi.fn(),
  stop: vi.fn(),
  send: vi.fn(),
  close: vi.fn(),
  acquire: vi.fn(),
  release: vi.fn(),
  prepare: vi.fn(),
  wake: vi.fn(),
  unlock: vi.fn(),
  play: vi.fn(),
  cue: vi.fn(),
  silence: vi.fn(),
  resume: vi.fn(),
  resumeCapture: vi.fn(),
  recover: vi.fn(),
  unavailable: vi.fn(),
  mediaClose: vi.fn(),
  mediaPause: vi.fn(),
  mediaStart: vi.fn(),
  queuedMs: 0,
  envelope: vi.fn(),
  control: vi.fn(),
  info: vi.fn(),
}));
vi.mock("@/hooks/use-relay-setup", () => ({
  relayClientRef: {
    sendEnvelope: mock.envelope,
    sendControl: mock.control,
    requestSessionResources: () => new Promise(() => {}),
    requestAgentStatuses: async () => [],
  },
  wsManagerRef: null,
}));
vi.mock("./chat-json-view", () => ({
  ChatJsonView: () => (
    <div>
      消息正文<button>消息操作</button>
      <span contentEditable suppressContentEditableWarning>
        可编辑区域
      </span>
    </div>
  ),
}));
vi.mock("@/components/session/history-list", () => ({ HistoryList: () => null }));
vi.mock("@/components/preview/preview-list", () => ({ PreviewList: () => null }));
vi.mock("@/hooks/use-screen-wake-lock", () => ({
  useScreenWakeLockScope: () => ({ active: false, pending: false, supported: true }),
}));
vi.mock("@/components/toast", () => ({
  toast: { info: mock.info, warning: vi.fn(), error: vi.fn() },
}));
vi.mock("@/lib/screen-wake-lock-manager", () => ({
  screenWakeLockManager: { enable: mock.wake, disable: mock.unlock },
}));
vi.mock("@/voice/voice-background-keepalive", () => ({ startVoiceBackground: mock.mediaStart }));
vi.mock("@/voice/speech-capture", () => ({ createSpeechCapture: mock.capture }));
vi.mock("@/voice/browser-audio-session", () => ({ voiceAudioSession: { acquire: mock.acquire } }));
vi.mock("@/voice/voice-playback-context", () => ({
  voicePlaybackContext: { prepare: mock.prepare },
}));
vi.mock("@/voice/pcm-stream-player", () => ({
  PcmStreamPlayer: class {
    enqueue = mock.play;
    playDispatchCue = mock.cue;
    stop = mock.silence;
    resume = mock.resume;
    snapshot() {
      return { queuedMs: mock.queuedMs };
    }
  },
}));
vi.mock("@/voice/voice-realtime-transport", () => ({ connectRealtimeVoice: mock.connect }));

import { useChatStore, type ToolApprovalRequest } from "@/stores/chat-store";
import { useSessionStore } from "@/stores/session-store";
import { useVoicePilotStore } from "@/voice/voice-pilot-store";
import { ChatPage } from "@/pages/chat";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SessionList } from "@/components/session/session-list";
import { STORAGE_KEYS } from "@/lib/storage-keys";
import { MemoryRouter, Routes, Route, useLocation, useNavigate } from "react-router";
import { useAppStore } from "@/stores/app-store";
import { VoicePilotController } from "./voice-pilot-controller";
import { VoicePilotStage } from "./voice-pilot-stage";
import { InputBar } from "./input-bar";

const pilot = () => useVoicePilotStore.getState().bySessionId.s1;
const chat = useChatStore.getState;
const events = () => mock.connect.mock.calls[0][0];
const capture = () => mock.capture.mock.calls[0][0];
const slot = (name: string) =>
  document.querySelector<HTMLElement>(`[data-slot="voice-pilot-${name}"]`)!;
const emit = (message: VoiceRealtimeServerMessage) => act(() => events().onMessage(message));
const action = (action: VoiceCopilotAction, replyId?: string) =>
  emit({ type: "copilot_action", action, replyId });
const speech = () => emit({ type: "user_speech_started", interrupted: true });
const frame = { pcm: new Uint8Array(640), activityLevel: 0.3 };
const dispatch = { kind: "dispatch", text: "检查重连", rawTranscript: "检查前方转弯重连" } as const;
const ready = { type: "ready", dialogId: "dialog", speaker: "S_demo" } as const;
const approve = (optionIndex?: number) =>
  action({ kind: "resolve_approval", decision: "approve", optionIndex });
const deny = () => action({ kind: "resolve_approval", decision: "deny" });
const advance = (ms: number) => act(() => vi.advanceTimersByTime(ms));
const showApproval = (fields: Partial<ToolApprovalRequest> = {}) => {
  const request: ToolApprovalRequest = {
    status: "pending",
    toolName: "Bash",
    requestId: "request",
    input: { command: "pnpm test" },
    ...fields,
  };
  act(() => chat().addApprovalRequest("s1", request));
  return request;
};
const question = {
  id: "q",
  prompt: "存在哪里？",
  options: [
    { id: "cloud", label: "云端" },
    { id: "local", label: "本地" },
  ],
};

function TestRoute() {
  const { pathname, search } = useLocation();
  const navigate = useNavigate();
  const id = pathname.split("/")[2];
  const expanded = useVoicePilotStore((s) => s.bySessionId[id]?.viewMode === "expanded");
  return (
    <>
      <output data-testid="path">
        {pathname}
        {search}
      </output>
      {["/sessions", "/chat/s1", "/chat/s2", "/chat/tty?mode=pty", "/preview/device/d1"].map(
        (path) => (
          <button key={path} onClick={() => void navigate(path)}>
            {path}
          </button>
        ),
      )}
      {pathname.startsWith("/chat/") &&
        !search.includes("pty") &&
        (expanded ? <VoicePilotStage sessionId={id} /> : <InputBar sessionId={id} />)}
    </>
  );
}
function mount(grace?: number) {
  return render(
    <MemoryRouter initialEntries={["/chat/s1"]}>
      <VoicePilotController dispatchGraceMs={grace}>
        <TestRoute />
      </VoicePilotController>
    </MemoryRouter>,
  );
}
function clickStart() {
  fireEvent.click(screen.getByRole("button", { name: "开启实时语音" }));
}
async function start(grace?: number) {
  const view = mount(grace);
  await act(async () => clickStart());
  emit(ready);
  return view;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  mock.queuedMs = 0;
  mock.connect.mockReturnValue({ send: mock.send, close: mock.close });
  mock.send.mockReturnValue(true);
  mock.envelope.mockReturnValue(true);
  mock.control.mockReturnValue(true);
  mock.resume.mockResolvedValue(undefined);
  mock.acquire.mockReturnValue({ release: mock.release });
  mock.mediaStart.mockReturnValue({
    close: mock.mediaClose,
    setPaused: mock.mediaPause,
    setTitle: vi.fn(),
    restore: vi.fn(),
  });
  mock.recover.mockResolvedValue(undefined);
  mock.resumeCapture.mockResolvedValue(undefined);
  mock.unavailable.mockReturnValue(false);
  mock.capture.mockResolvedValue({
    source: "microphone",
    processor: "worklet",
    start: mock.start,
    setPaused: mock.pause,
    resumeContext: mock.resumeCapture,
    microphoneUnavailable: mock.unavailable,
    recoverMicrophone: mock.recover,
    stop: mock.stop,
  });
  mock.prepare.mockResolvedValue({});
  mock.wake.mockResolvedValue(undefined);
  mock.unlock.mockResolvedValue(undefined);
  useVoicePilotStore.getState().resetAll();
  useAppStore.setState({ selectedProxyId: "machine-a" });
  useSessionStore.setState({
    voiceAutoStartBySessionKey: {},
    sessions: [
      {
        sessionId: "s1",
        name: "测试会话",
        kind: "agent",
        mode: "json",
        provider: "claude",
        state: "idle",
        cwd: "/project",
        lastActive: Date.now(),
      },
    ],
    agentStatusBySessionId: {},
    ptyStateBySessionId: {},
  });
  useChatStore.setState({ bySessionId: {} });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("per-visit Voice Pilot activation", () => {
  function open(initial: string, enabled = true) {
    useAppStore.setState({ proxyListLoaded: true, connected: true, proxyOnline: true });
    const session = useSessionStore.getState().sessions[0]!;
    useSessionStore.setState({
      sessions: [session, { ...session, sessionId: "s2", name: "第二会话" }],
      sessionListLoaded: true,
      voiceAutoStartBySessionKey: enabled ? { "machine-a:s1": true } : {},
    });
    render(
      <MemoryRouter initialEntries={[initial]}>
        <TooltipProvider>
          <VoicePilotController>
            <SessionList layout="sidebar" />
            <Routes>
              <Route path="/chat/:id" element={<ChatPage />} />
              <Route path="/sessions" element={null} />
            </Routes>
          </VoicePilotController>
        </TooltipProvider>
      </MemoryRouter>,
    );
  }

  const row = (name: string) => screen.getByRole("button", { name: new RegExp(name) });
  const stop = () => fireEvent.click(screen.getByRole("button", { name: "结束语音" }));

  afterEach(() => {
    localStorage.removeItem(STORAGE_KEYS.voicePilotAutoStartSessions);
  });

  it("starts inside the row click before navigation, stays expanded, and does not restart after hangup", async () => {
    open("/sessions");
    const first = row("测试会话");
    await act(async () => {
      fireEvent.click(first);
      expect(mock.capture).toHaveBeenCalledOnce();
    });
    expect(slot("stage")).toBeVisible();
    expect(slot("floating")).toBeNull();
    stop();
    fireEvent.click(first);
    fireEvent.click(screen.getByText("消息正文"));
    expect(mock.capture).toHaveBeenCalledOnce();
    fireEvent.click(row("第二会话"));
    await act(async () => {
      fireEvent.click(row("测试会话"));
    });
    expect(mock.capture).toHaveBeenCalledTimes(2);
  });

  it("consumes an occupied visit without taking over or retrying when the owner stops", async () => {
    open("/chat/s2");
    await act(async () => clickStart());
    fireEvent.click(row("测试会话"));
    expect(mock.info).toHaveBeenCalledWith(expect.stringContaining("第二会话"));
    expect(useVoicePilotStore.getState().activeSessionId).toBe("s2");
    expect(slot("floating")).toBeVisible();
    stop();
    fireEvent.click(screen.getByText("消息正文"));
    expect(mock.capture).toHaveBeenCalledOnce();
    expect(mock.info).toHaveBeenCalledOnce();
    fireEvent.click(row("第二会话"));
    await act(async () => {
      fireEvent.click(row("测试会话"));
    });
    expect(useVoicePilotStore.getState().activeSessionId).toBe("s1");
    expect(mock.capture).toHaveBeenCalledTimes(2);
  });

  it("reports an existing owner on navigation without a row gesture", async () => {
    useAppStore.setState({ connected: true, proxyOnline: true });
    const session = useSessionStore.getState().sessions[0]!;
    useSessionStore.setState({
      sessions: [session, { ...session, sessionId: "s2" }],
      voiceAutoStartBySessionKey: { "machine-a:s2": true },
    });
    await start();
    fireEvent.click(screen.getByText("/chat/s2"));
    expect(mock.info).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("测试会话"));
    expect(mock.capture).toHaveBeenCalledOnce();
    expect(useVoicePilotStore.getState().activeSessionId).toBe("s1");
  });

  it("waits for a suitable chat gesture after URL restoration and ignores action buttons", async () => {
    open("/chat/s1");
    expect(mock.capture).not.toHaveBeenCalled();
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    try {
      fireEvent.click(screen.getByText("消息正文"));
    } finally {
      hidden.mockRestore();
    }
    fireEvent.click(screen.getByText("消息操作"));
    const input = document.querySelector("textarea")!;
    fireEvent.click(input);
    fireEvent.click(screen.getByText("可编辑区域"));
    expect(input).toBeInTheDocument();
    expect(mock.capture).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(screen.getByText("消息正文"));
    });
    expect(mock.capture).toHaveBeenCalledOnce();
    stop();
    fireEvent.click(screen.getByText("消息正文"));
    expect(mock.capture).toHaveBeenCalledOnce();
  });

  it("does not rearm when the first gesture was the manual voice button", async () => {
    open("/chat/s1");
    await act(async () => clickStart());
    stop();
    fireEvent.click(screen.getByText("消息正文"));
    expect(mock.capture).toHaveBeenCalledOnce();
  });

  it("starts immediately when checked and persists only that proxy/session", async () => {
    open("/chat/s1", false);
    fireEvent.keyDown(document.querySelector('[data-slot="chat-overflow-trigger"]')!, {
      key: "Enter",
    });
    const item = screen.getByRole("menuitemcheckbox", { name: "自动开启 Voice Pilot" });
    expect(item).toHaveAttribute("aria-checked", "false");
    expect(item.querySelector(".lucide-headphones")).not.toBeNull();
    expect(item.previousElementSibling).toHaveAttribute(
      "data-slot",
      "chat-menu-screen-wake-lock-item",
    );
    await act(async () => {
      fireEvent.click(item);
      expect(mock.capture).toHaveBeenCalledOnce();
    });
    expect(localStorage.getItem(STORAGE_KEYS.voicePilotAutoStartSessions)).toBe(
      '{"machine-a:s1":true}',
    );
    fireEvent.keyDown(document.querySelector('[data-slot="chat-overflow-trigger"]')!, {
      key: "Enter",
    });
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "自动开启 Voice Pilot" }));
    expect(localStorage.getItem(STORAGE_KEYS.voicePilotAutoStartSessions)).toBeNull();
    expect(useVoicePilotStore.getState().activeSessionId).toBe("s1");
  });
});

describe("one-click duplex session and stage", () => {
  it("prepares every activation-sensitive resource in the button click without waiting for a config lookup", async () => {
    mount();
    expect(screen.getByRole("button", { name: "开启实时语音" })).toHaveAttribute(
      "data-slot",
      "input-voice-pilot-button",
    );
    clickStart();
    expect(mock.wake).toHaveBeenCalledWith("voice-pilot:s1");
    expect(mock.acquire).toHaveBeenCalledWith("capture");
    expect(mock.prepare).toHaveBeenCalledOnce();
    expect(mock.capture).toHaveBeenCalledOnce();
    expect(events()).toMatchObject({ sessionId: "s1", sessionTitle: "测试会话" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(slot("stage")).toHaveTextContent("连接中");
    expect(mock.start).not.toHaveBeenCalled();
    await act(async () => {
      events().onMessage(ready);
    });
    expect(slot("stage")).toHaveTextContent("正在聆听");
    expect(slot("stage")).toHaveAttribute("data-dock-mode", "pad");
    expect(mock.start).toHaveBeenCalledOnce();
    expect(useVoicePilotStore.getState().configured).toBe(true);
    expect(mock.release).not.toHaveBeenCalled();
    fireEvent.click(slot("stop"));
    expect(slot("stage")).toBeNull();
    expect(mock.release).toHaveBeenCalledOnce();
    expect(mock.unlock).toHaveBeenCalledWith("voice-pilot:s1");
    expect(mock.stop).toHaveBeenCalledOnce();
    expect(mock.close).toHaveBeenCalledOnce();
    expect(mock.envelope).not.toHaveBeenCalled();
  });

  it("directs unconfigured users to settings without activating hardware", () => {
    useVoicePilotStore.getState().setConfigured(false);
    mount();
    clickStart();
    expect(mock.info).toHaveBeenCalledWith(expect.stringContaining("设置 → Voice Pilot"));
    expect(mock.capture).not.toHaveBeenCalled();
    expect(mock.connect).not.toHaveBeenCalled();
  });

  it("sends PCM while replying, shows only the dictation and interrupts queued audio immediately", async () => {
    await start();
    speech();
    emit({ type: "user_transcript", text: "测试", final: false });
    expect(slot("user-transcript")).toHaveTextContent("测试");
    expect(pilot().userTranscriptFinal).toBe(false);
    emit({ type: "user_transcript", text: "测试重连", final: true });
    emit({ type: "user_speech_ended" });
    expect(pilot().userTranscriptFinal).toBe(true);
    emit({ type: "assistant_text", text: "我来检查", delta: "我来检查", final: false });
    expect(slot("stage")).not.toHaveTextContent("我来检查");
    emit({ type: "tts_started" });
    expect(mock.send).toHaveBeenCalledWith(
      expect.objectContaining({ type: "session_context", ttsPlaying: true }),
    );
    expect(slot("primary-toggle")).toHaveTextContent("正在播报");
    act(() => {
      events().onAudio(frame.pcm);
      capture().onFrame(frame);
    });
    expect(mock.play).toHaveBeenCalledWith(frame.pcm);
    expect(mock.send).toHaveBeenCalledWith(frame.pcm);
    mock.silence.mockClear();
    speech();
    expect(mock.silence).toHaveBeenCalledOnce();
    expect(pilot().phase).toBe("listening");
    act(() => events().onAudio(frame.pcm));
    expect(mock.play).toHaveBeenCalledOnce();
    act(() => capture().onFrame(frame));
    expect(pilot().waveform.length).toBeGreaterThan(0);
    expect(mock.capture).toHaveBeenCalledOnce();
  });

  it("keeps the previous clause across an incomplete classification and a second breath", async () => {
    await start();
    emit({ type: "user_speech_started", questionId: "q1", interrupted: false });
    emit({
      type: "user_transcript",
      questionId: "q1",
      text: "我刚看了 DeepSeek V3 的技术报告",
      final: true,
    });
    emit({ type: "user_speech_ended", questionId: "q1" });
    emit({ type: "copilot_action", questionId: "q1", action: { kind: "chat" } });
    emit({ type: "copilot_action", questionId: "q1", replyId: "r1", action: { kind: "chat" } });
    expect(pilot().silentHold).toBe(true);
    expect(slot("assistant-transcript")).toBeNull();
    // User continues speaking after a brief breath; previous clause stays visible and joins smoothly.
    emit({ type: "user_speech_started", questionId: "q2", interrupted: true });
    expect(slot("user-transcript")).toHaveTextContent("我刚看了 DeepSeek V3 的技术报告");
    emit({ type: "user_transcript", questionId: "q2", text: "帮我找一下官方链接", final: true });
    expect(slot("user-transcript")).toHaveTextContent(
      "我刚看了 DeepSeek V3 的技术报告，帮我找一下官方链接",
    );
    emit({ type: "user_speech_ended", questionId: "q2" });
    emit({ type: "copilot_action", questionId: "q2", action: { kind: "chat" } });
    expect(slot("assistant-transcript")).toBeNull();
    emit({ type: "tts_started", replyId: "r2" });
    expect(pilot().userTranscript).toBe("我刚看了 DeepSeek V3 的技术报告，帮我找一下官方链接");
  });

  it("keeps a new reply playing when a superseded reply ends late", async () => {
    await start();
    emit({ type: "tts_started", replyId: "prior" });
    speech();
    emit({ type: "tts_started", replyId: "new" });
    emit({ type: "tts_finished", replyId: "prior" });
    expect(pilot().phase).toBe("speaking");
    act(() => events().onAudio(frame.pcm));
    expect(mock.play).toHaveBeenCalledWith(frame.pcm);
    emit({ type: "tts_finished", replyId: "new" });
    expect(pilot().phase).toBe("listening");
  });

  it("waits for scheduled playback to drain without changing audio routes", async () => {
    await start();
    mock.send.mockClear();
    mock.queuedMs = 200;
    emit({ type: "tts_started" });
    emit({ type: "tts_finished" });
    advance(199);
    expect(pilot().phase).toBe("speaking");
    expect(mock.send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ type: "session_context", ttsPlaying: true }),
    );
    advance(1);
    expect(mock.send).toHaveBeenCalledTimes(2);
    expect(mock.send).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: "session_context", ttsPlaying: false }),
    );
    expect(pilot().phase).toBe("listening");
    expect(mock.acquire).toHaveBeenCalledOnce();
    expect(mock.release).not.toHaveBeenCalled();
  });

  it("toggles from the whole target or floating capsule and restores listening without a second microphone", async () => {
    await start();
    fireEvent.click(slot("waveform"));
    expect(slot("primary-toggle")).toHaveTextContent("已静音");
    expect(mock.pause).toHaveBeenLastCalledWith(true);
    expect(mock.send).toHaveBeenCalledWith({ type: "pause" });
    act(() => {
      capture().onFrame(frame);
      events().onAudio(frame.pcm);
    });
    expect(mock.send).not.toHaveBeenCalledWith(frame.pcm);
    expect(mock.play).not.toHaveBeenCalled();
    fireEvent.click(slot("minimize"));
    expect(slot("stage")).toBeNull();
    expect(slot("floating")).toHaveTextContent("已静音");
    fireEvent.click(screen.getByRole("button", { name: "取消静音" }));
    expect(mock.pause).toHaveBeenLastCalledWith(false);
    expect(mock.send).toHaveBeenCalledWith({ type: "resume" });
    emit(ready);
    emit({ type: "assistant_text", text: "最新回复", delta: "回复", final: true });
    expect(slot("floating")).toHaveTextContent("正在聆听");
    expect(slot("floating")).not.toHaveTextContent("最新回复");
    fireEvent.click(slot("expand"));
    expect(slot("stage")).not.toHaveTextContent("最新回复");
    expect(slot("primary-toggle")).toHaveTextContent("正在聆听");
    expect(mock.capture).toHaveBeenCalledOnce();
    expect(mock.release).not.toHaveBeenCalled();
    fireEvent.click(slot("minimize"));
    fireEvent.click(screen.getByRole("button", { name: "结束语音" }));
    expect(mock.stop).toHaveBeenCalledOnce();
    expect(slot("floating")).toBeNull();
  });

  it.each(["listening", "paused"])("ends quietly on an idle timeout while %s", async (phase) => {
    await start();
    if (phase === "paused") fireEvent.click(slot("primary-toggle"));
    expect(pilot().phase).toBe(phase);
    emit({ type: "session_ended", reason: "idle_timeout", idleMinutes: 15 });
    act(() => {
      events().onError("迟到的断连");
      events().onMessage(ready);
      capture().onFrame(frame);
    });
    advance(60_000);
    expect(useVoicePilotStore.getState().activeSessionId).toBeNull();
    expect(pilot()).toBeUndefined();
    expect(slot("stage")).toBeNull();
    expect(mock.info).toHaveBeenCalledExactlyOnceWith(
      "超过 15 分钟未检测到语音，已自动退出 Voice Pilot",
      { duration: 4000 },
    );
    expect(mock.connect).toHaveBeenCalledOnce();
    expect(mock.close).toHaveBeenCalledOnce();
    expect(mock.stop).toHaveBeenCalledOnce();
    expect(mock.mediaClose).toHaveBeenCalledOnce();
    expect(mock.release).toHaveBeenCalledOnce();
    expect(mock.unlock).toHaveBeenCalledExactlyOnceWith("voice-pilot:s1");
    expect(mock.send).not.toHaveBeenCalledWith(frame.pcm);
    expect(mock.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: "start" }));
    expect(mock.cue).not.toHaveBeenCalled();
    expect(mock.play).not.toHaveBeenCalled();
  });

  it("only retains the finalized draft when pausing mid-sentence", async () => {
    await start();
    speech();
    emit({ type: "user_transcript", text: "保留", final: true });
    action({ kind: "chat" });
    speech();
    emit({ type: "user_transcript", text: "未完", final: false });
    fireEvent.click(slot("primary-toggle"));
    expect(pilot()).toMatchObject({ phase: "paused", userTranscript: "保留", silentHold: true });
    fireEvent.click(slot("primary-toggle"));
    emit(ready);
    action({ kind: "chat" });
    expect(pilot().userTranscript).toBe("保留");
    speech();
    emit({ type: "user_transcript", text: "继续", final: false });
    expect(pilot().userTranscript).toBe("保留，继续");
  });

  it("resends context once on resume without interrupting a readout on the new ASR ready", async () => {
    await start();
    fireEvent.click(slot("primary-toggle"));
    mock.send.mockClear();
    fireEvent.click(slot("primary-toggle"));
    expect(mock.send.mock.calls.map(([message]) => message.type)).toEqual([
      "resume",
      "session_context",
    ]);
    emit({ type: "tts_started", replyId: "readout" });
    emit(ready);
    expect(pilot().phase).toBe("speaking");
    expect(mock.send).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: "session_context", ttsPlaying: true }),
    );
  });

  it("stays alive on visibility changes and releases the device on pagehide", async () => {
    await start();
    fireEvent(document, new Event("visibilitychange"));
    expect(mock.stop).not.toHaveBeenCalled();
    fireEvent(window, new Event("pagehide"));
    expect(mock.stop).toHaveBeenCalledOnce();
    expect(mock.close).toHaveBeenCalledOnce();
    expect(pilot()).toBeUndefined();
  });

  it("repairs a track after focus and reuses the dialogue on a gesture-only recovery", async () => {
    mock.wake.mockRejectedValueOnce(new Error("unavailable"));
    await start();
    mock.unavailable.mockReturnValue(true);
    mock.recover.mockRejectedValueOnce(new DOMException("gesture", "NotAllowedError"));
    act(() => capture().onEnded());
    fireEvent(window, new Event("focus"));
    advance(399);
    expect(mock.recover).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(mock.recover).toHaveBeenCalledOnce();
    expect(pilot().phase).toBe("error");
    expect(slot("stage")).toHaveTextContent("返回前台后请轻触恢复麦克风");
    expect(mock.close).not.toHaveBeenCalled();
    mock.recover.mockImplementationOnce(async () => {
      mock.unavailable.mockReturnValue(false);
    });
    await act(async () => fireEvent.click(slot("primary-toggle")));
    expect(mock.recover).toHaveBeenCalledTimes(2);
    expect(pilot().phase).toBe("listening");
    expect(mock.capture).toHaveBeenCalledOnce();
    expect(mock.connect).toHaveBeenCalledOnce();
    expect(mock.release).not.toHaveBeenCalled();
  });

  it("displays connection errors and releases resources even before capture resolves", async () => {
    mock.capture.mockRejectedValueOnce(new DOMException("denied", "NotAllowedError"));
    mount();
    await act(async () => clickStart());
    expect(pilot().phase).toBe("error");
    expect(slot("stage")).toHaveTextContent("麦克风权限未开启");
    expect(mock.release).toHaveBeenCalledOnce();
    expect(mock.close).toHaveBeenCalledOnce();
  });

  it("auto-reconnects on transient upstream connection_lost without closing the microphone and fails after exhausting retries", async () => {
    await start();
    emit({
      type: "error",
      errorCode: "connection_lost",
      error: "豆包实时语音连接已断开",
      recoverable: true,
    });
    expect(pilot().phase).toBe("connecting");
    expect(mock.stop).not.toHaveBeenCalled();
    expect(mock.close).not.toHaveBeenCalled();
    advance(350);
    expect(mock.send).toHaveBeenLastCalledWith({
      type: "start",
      sessionId: "s1",
      sessionTitle: "测试会话",
    });
    emit(ready);
    expect(pilot().phase).toBe("listening");
    expect(mock.capture).toHaveBeenCalledOnce();
    // After 5 seconds of stability, the retry budget resets.
    advance(5000);
    for (const delay of [350, 700]) {
      emit({
        type: "error",
        errorCode: "connection_lost",
        error: "豆包实时语音连接已断开",
        recoverable: true,
      });
      expect(pilot().phase).toBe("connecting");
      advance(delay);
    }
    emit({
      type: "error",
      errorCode: "connection_lost",
      error: "豆包实时语音连接已断开",
      recoverable: true,
    });
    expect(pilot().phase).toBe("error");
    expect(slot("stage")).toHaveTextContent("豆包实时语音连接已断开");
    expect(mock.stop).toHaveBeenCalledOnce();
  });
});

describe("voice commands", () => {
  it("acknowledges a silent transfer once, after submission, without entering playback", async () => {
    await start();
    emit({ type: "user_speech_started", questionId: "q1", interrupted: false });
    emit({ type: "user_transcript", questionId: "q1", text: dispatch.text, final: true });
    expect(mock.cue).not.toHaveBeenCalled();
    expect(slot("assistant-transcript")).toBeNull();
    expect(slot("stage")).toHaveAttribute("data-dock-mode", "draft");
    action(dispatch, "r-ack");
    action(dispatch, "r-ack");
    expect(slot("stage")).toHaveAttribute("data-dock-mode", "pad");
    expect(pilot().userTranscript).toBe("");
    expect(slot("pending")).toBeNull();
    expect(mock.envelope).toHaveBeenCalledOnce();
    expect(mock.cue).toHaveBeenCalledOnce();
    expect(mock.envelope).toHaveBeenCalledBefore(mock.cue);
    expect(mock.play).not.toHaveBeenCalled();
    expect(pilot().phase).toBe("listening");
  });

  it("holds a draft for an explicit grace window, then writes a standard user bubble and envelope once", async () => {
    await start(1100);
    action(dispatch, "r1");
    expect(slot("pending")).toHaveTextContent(dispatch.text);
    action(dispatch, "r1");
    advance(1099);
    expect(mock.cue).not.toHaveBeenCalled();
    expect(mock.envelope).not.toHaveBeenCalled();
    advance(1);
    expect(mock.cue).toHaveBeenCalledOnce();
    expect(mock.envelope).toHaveBeenCalledOnce();
    const bubble = chat().bySessionId.s1.messages[0];
    expect(bubble).toMatchObject({ text: dispatch.text, role: "user", isPartial: false });
    expect(mock.envelope).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "user_input",
        sessionId: "s1",
        payload: { messageId: bubble.id, text: dispatch.text },
        source: "client",
      }),
    );
    expect(slot("pending")).toBeNull();
    expect(slot("stage")).toHaveAttribute("data-dock-mode", "pad");
    expect(screen.queryByRole("button", { name: "停止任务" })).toBeNull();
    fireEvent.click(slot("stop"));
    expect(mock.envelope).toHaveBeenCalledOnce();
  });

  it("cancels the timer on barge-in and immediately flushes only the updated instruction", async () => {
    await start(50);
    action(dispatch);
    advance(40);
    speech();
    advance(100);
    expect(mock.envelope).not.toHaveBeenCalled();
    action({ ...dispatch, text: "检查重连并补回归测试" });
    fireEvent.click(slot("send-held"));
    expect(mock.envelope.mock.calls[0][0].payload.text).toBe("检查重连并补回归测试");
    advance(100);
    expect(mock.envelope).toHaveBeenCalledOnce();
  });

  it.each(["speaking", "held", "pending", "paused"])(
    "discards a %s draft and rejects late frames",
    async (phase) => {
      await start(1100);
      emit({ type: "user_speech_started", questionId: "old", interrupted: false });
      emit({ type: "user_transcript", questionId: "old", text: "旁人", final: false });
      const cancel = slot("discard-draft");
      const send = slot("send-held");
      expect(cancel.nextElementSibling).toBe(send);
      if (phase !== "speaking") {
        emit({ type: "user_transcript", questionId: "old", text: "旁人说话", final: true });
        action({ kind: "chat" });
      }
      if (phase === "pending") action(dispatch);
      if (phase === "paused") fireEvent.click(slot("primary-toggle"));
      expect(slot("discard-draft")).toBe(cancel);
      expect(slot("send-held")).toBe(send);
      expect(cancel).toBeEnabled();
      if (phase === "paused") expect(send).toBeDisabled();
      fireEvent.click(cancel);
      expect(mock.send).toHaveBeenLastCalledWith({ type: "discard_pending" });
      expect(cancel).toBeDisabled();
      expect(cancel.isConnected).toBe(true);
      if (phase === "paused") fireEvent.click(slot("primary-toggle"));
      emit({ type: "user_transcript", questionId: "old", text: "迟到", final: true });
      emit({ type: "user_speech_ended", questionId: "old" });
      emit({ type: "copilot_action", questionId: "old", action: dispatch });
      expect(pilot()).toMatchObject({
        pendingDispatch: null,
        userTranscript: "",
        userTranscriptFinal: false,
        silentHold: false,
      });
      advance(1500);
      expect(mock.envelope).not.toHaveBeenCalled();
      expect(mock.cue).not.toHaveBeenCalled();
      emit({ type: "user_speech_started", questionId: "new", interrupted: false });
      emit({ type: "user_transcript", questionId: "new", text: "新话", final: false });
      emit({ type: "user_transcript", questionId: "old", text: "迟到", final: true });
      expect(pilot().userTranscript).toBe("新话");
      expect(slot("discard-draft")).toBe(cancel);
    },
  );

  it("keeps the send row through dictation and exit and submits the final wording without grace", async () => {
    await start(1100);
    const row = slot("stage").querySelector<HTMLButtonElement>(".dev-voice-draft .dev-voice-send")!;
    expect(row).toBeDisabled();
    expect(row).not.toHaveAttribute("data-slot");
    speech();
    emit({ type: "user_transcript", text: "检查重", final: false });
    expect(slot("send-held")).toBe(row);
    expect(row).toBeEnabled();
    expect(pilot().silentHold).toBe(false);
    fireEvent.click(row);
    expect(mock.send).toHaveBeenLastCalledWith({ type: "flush_pending" });
    expect(slot("send-held")).toBe(row);
    expect(mock.envelope).not.toHaveBeenCalled();
    emit({ type: "user_transcript", text: "检查重连逻辑", final: true });
    emit({ type: "user_speech_ended" });
    action({ kind: "chat" });
    expect(slot("send-held")).toBe(row);
    expect(mock.cue).not.toHaveBeenCalled();
    action({ kind: "dispatch", text: "检查重连逻辑", rawTranscript: "检查重连逻辑" }, "final");
    expect(mock.envelope).toHaveBeenCalledOnce();
    expect(mock.envelope.mock.calls[0][0].payload.text).toBe("检查重连逻辑");
    expect(mock.cue).toHaveBeenCalledOnce();
    expect(slot("stage").querySelector(".dev-voice-draft .dev-voice-send")).toBe(row);
    expect(row).toBeDisabled();
    expect(row).not.toHaveAttribute("data-slot");
    advance(1200);
    expect(mock.envelope).toHaveBeenCalledOnce();
  });

  it("merges an interrupted premature dispatch with the user's continued clause and supports one-tap 发送 on silent continuation wait", async () => {
    await start(50);
    // Case 1: silent continuation wait ("继续。") produces copilot_action chat with no assistant_text -> shows 发送
    emit({ type: "user_speech_started", questionId: "q1", interrupted: false });
    emit({
      type: "user_transcript",
      questionId: "q1",
      text: "最近发了 M4 模型，我很想学习那篇技术报告",
      final: true,
    });
    emit({ type: "user_speech_ended", questionId: "q1" });
    emit({ type: "copilot_action", questionId: "q1", replyId: "r1", action: { kind: "chat" } });
    expect(slot("send-held")).toHaveTextContent("发送");
    fireEvent.click(slot("send-held"));
    expect(mock.send).toHaveBeenLastCalledWith({ type: "flush_pending" });
    expect(mock.cue).not.toHaveBeenCalled();
    emit({
      type: "copilot_action",
      questionId: "q1",
      action: {
        kind: "dispatch",
        text: "最近发了 M4 模型，我很想学习那篇技术报告",
        rawTranscript: "最近发了 M4 模型，我很想学习那篇技术报告",
      },
    });
    // Flushes immediately without waiting for the 50ms grace timer!
    expect(mock.envelope).toHaveBeenCalledOnce();
    expect(mock.cue).toHaveBeenCalledOnce();
    expect(mock.envelope.mock.calls[0][0].payload.text).toBe(
      "最近发了 M4 模型，我很想学习那篇技术报告",
    );

    // Case 2: premature dispatch interrupted during grace window merges prior draft + new clause
    mock.envelope.mockClear();
    act(() => useSessionStore.getState().updateSessionState("s1", "idle", Date.now()));
    action({
      kind: "dispatch",
      text: "前半段背景铺垫",
      rawTranscript: "前半段背景铺垫",
    });
    advance(20);
    speech();
    action({
      kind: "dispatch",
      text: "帮我搜索官方技术报告链接",
      rawTranscript: "帮我搜索官方技术报告链接",
    });
    advance(50);
    expect(mock.envelope).toHaveBeenCalledOnce();
    expect(mock.envelope.mock.calls[0][0].payload.text).toBe(
      "前半段背景铺垫，帮我搜索官方技术报告链接",
    );
  });

  it("queues without sending over a working agent and preserves a keyboard draft", async () => {
    await start(30);
    act(() => {
      chat().setInputDraft("s1", "还在写");
      useSessionStore.getState().updateSessionState("s1", "working", Date.now());
    });
    action(dispatch);
    advance(30);
    expect(mock.envelope).not.toHaveBeenCalled();
    expect(chat().bySessionId.s1.messages[0]).toMatchObject({
      role: "user",
      text: dispatch.text,
      deliveryStatus: "queued",
    });
    expect(chat().bySessionId.s1.inputDraft).toBe("还在写");
    expect(mock.cue).toHaveBeenCalledOnce();
  });

  it("holds dispatch during an approval, pause or failed send and clears timers on unmount", async () => {
    const view = await start(20);
    showApproval();
    action(dispatch);
    advance(20);
    expect(mock.send).toHaveBeenCalledWith({
      type: "speak_text",
      content: expect.stringContaining("先完成"),
    });
    expect(mock.envelope).not.toHaveBeenCalled();
    act(() => chat().updateApprovalStatus("s1", "request", "approved"));
    action(dispatch);
    fireEvent.click(slot("primary-toggle"));
    expect(slot("send-held")).toBeDisabled();
    fireEvent.click(slot("send-held"));
    advance(100);
    expect(mock.envelope).not.toHaveBeenCalled();
    mock.envelope.mockReturnValueOnce(false);
    fireEvent.click(slot("primary-toggle"));
    advance(20);
    expect(mock.envelope).toHaveBeenCalledOnce();
    expect(pilot().pendingDispatch?.text).toBe(dispatch.text);
    expect(chat().bySessionId.s1.messages).toHaveLength(0);
    action(dispatch);
    view.unmount();
    advance(100);
    expect(mock.envelope).toHaveBeenCalledOnce();
    expect(useVoicePilotStore.getState().activeSessionId).toBeNull();
    expect(mock.cue).not.toHaveBeenCalled();
  });

  it("keeps a blocked draft silent until the retry actually succeeds", async () => {
    await start();
    act(() => useSessionStore.getState().updateSessionState("s1", "compacting", Date.now()));
    action(dispatch);
    expect(mock.envelope).not.toHaveBeenCalled();
    expect(mock.cue).not.toHaveBeenCalled();
    act(() => useSessionStore.getState().updateSessionState("s1", "idle", Date.now()));
    mock.envelope.mockReturnValueOnce(false);
    fireEvent.click(slot("send-held"));
    expect(mock.cue).not.toHaveBeenCalled();
    fireEvent.click(slot("send-held"));
    expect(mock.envelope).toHaveBeenCalledTimes(2);
    expect(mock.cue).toHaveBeenCalledOnce();
    expect(pilot().pendingDispatch).toBeNull();
  });

  it("does not submit a timed draft or play a cue while the voice connection is recovering", async () => {
    await start(50);
    action(dispatch);
    emit({ type: "error", error: "连接中断", errorCode: "connection_lost", recoverable: true });
    advance(70);
    expect(mock.cue).not.toHaveBeenCalled();
    expect(mock.envelope).not.toHaveBeenCalled();
    emit(ready);
    fireEvent.click(slot("send-held"));
    expect(mock.cue).toHaveBeenCalledOnce();
  });

  it("keeps an interrupted draft for explicit send when answering an approval", async () => {
    await start(20);
    action(dispatch);
    showApproval();
    speech();
    approve();
    act(() => chat().updateApprovalStatus("s1", "request", "approved"));
    fireEvent.click(slot("primary-toggle"));
    await act(async () => fireEvent.click(slot("primary-toggle")));
    speech();
    action({ kind: "ignore", transcript: "环境音" });
    advance(5000);
    expect(pilot().pendingDispatch?.text).toBe(dispatch.text);
    expect(mock.envelope).not.toHaveBeenCalled();
    fireEvent.click(slot("send-held"));
    expect(mock.envelope).toHaveBeenCalledOnce();
  });

  it("clears an ignored utterance and retains the previous draft when DDC retracts a filler", async () => {
    await start();
    speech();
    action({ kind: "ignore", transcript: "噪音" });
    expect(slot("stage")).toHaveAttribute("data-dock-mode", "pad");
    expect(slot("send-held")).toBeNull();
    speech();
    emit({ type: "user_transcript", text: "查一下连接", final: true });
    action({ kind: "chat" });
    const button = slot("send-held");
    expect(button).toHaveTextContent("发送");
    speech();
    emit({ type: "user_transcript", text: "嗯", final: false });
    expect(slot("send-held")).toBe(button);
    expect(button).toBeEnabled();
    emit({ type: "user_transcript", text: "", final: true });
    emit({ type: "user_speech_ended" });
    action({ kind: "chat" });
    expect(pilot().silentHold).toBe(true);
    expect(slot("send-held")).toBe(button);
    expect(slot("stage")).toHaveAttribute("data-dock-mode", "draft");
    expect(slot("user-transcript")).toHaveTextContent(/^查一下连接$/);
    expect(slot("stage")).not.toHaveTextContent(/环境音|嗯/);
    expect(mock.envelope).not.toHaveBeenCalled();
    expect(mock.play).not.toHaveBeenCalled();
    fireEvent.click(slot("send-held"));
    expect(mock.send).toHaveBeenLastCalledWith({ type: "flush_pending" });
    action({ kind: "dispatch", text: "查一下连接", rawTranscript: "查一下连接" });
    expect(chat().bySessionId.s1.messages[0].text).toBe("查一下连接");
    expect(slot("stage")).toHaveAttribute("data-dock-mode", "pad");
  });

  it("routes abort to the session worker and ignores a stale prior question", async () => {
    await start();
    emit({ type: "user_speech_started", questionId: "new", interrupted: true });
    emit({ type: "copilot_action", questionId: "old", action: dispatch });
    advance(2000);
    expect(mock.envelope).not.toHaveBeenCalled();
    action({ kind: "abort_agent" });
    expect(mock.control).toHaveBeenCalledWith({ type: "session_worker_abort", sessionId: "s1" });
  });

  it("only summarizes new completed turns, omits large code blocks and preserves long replies", async () => {
    chat().appendAssistantText("s1", "历史回复");
    chat().markTurnComplete("s1");
    await start();
    expect(mock.send).toHaveBeenCalledExactlyOnceWith({
      type: "session_context",
      agentBusy: false,
      pendingApproval: null,
      approvalId: null,
      ttsPlaying: false,
      playbackId: null,
      lastAssistantText: "历史回复",
    });
    mock.send.mockClear();
    const head = "第一步".repeat(133) + "🧪";
    const tail = "🧪" + "新".repeat(392) + "测试全部通过。";
    act(() =>
      chat().appendAssistantText(
        "s1",
        head +
          "修复了 `src/chat.ts`\n```ts\n" +
          "x".repeat(500) +
          "\n```\n" +
          "详细说明".repeat(1100) +
          tail +
          "  ",
      ),
    );
    expect(mock.send).toHaveBeenCalledTimes(1);
    const partial = mock.send.mock.calls[0][0];
    expect(partial).toMatchObject({ type: "speak_stream", streamId: "s-1", final: false });
    expect(partial.chunk).toContain("src/chat.ts");
    expect(partial.chunk).toContain("详细说明".repeat(1100));
    expect(partial.chunk).toContain("测试全部通过");
    expect(partial.chunk).not.toContain("x".repeat(120));
    act(() => chat().markTurnComplete("s1"));
    expect(mock.send).toHaveBeenCalledTimes(3);
    expect(mock.send).toHaveBeenNthCalledWith(2, {
      type: "session_context",
      agentBusy: false,
      pendingApproval: null,
      approvalId: null,
      ttsPlaying: false,
      playbackId: null,
      lastAssistantText: head + "\n…\n" + tail,
    });
    expect(mock.send).toHaveBeenNthCalledWith(3, {
      type: "speak_stream",
      streamId: "s-1",
      chunk: "",
      final: true,
    });
    act(() => chat().markTurnComplete("s1"));
    expect(mock.send).toHaveBeenCalledTimes(3);
  });

  it("announces approvals present at connect and reports results completed while paused on resume", async () => {
    showApproval();
    await start();
    expect(mock.send).toHaveBeenCalledWith({
      type: "agent_event",
      kind: "approval",
      content: expect.stringContaining("pnpm test"),
    });
    fireEvent.click(slot("primary-toggle"));
    act(() => {
      chat().appendAssistantText("s1", "已经完成");
      chat().markTurnComplete("s1");
    });
    expect(mock.send).not.toHaveBeenCalledWith(expect.objectContaining({ kind: "result" }));
    fireEvent.click(slot("primary-toggle"));
    expect(mock.send).toHaveBeenCalledWith({
      type: "speak_stream",
      streamId: "s-1",
      chunk: "已经完成",
      final: true,
    });
  });
});

describe("spoken approvals", () => {
  it.each(["approve", "approve_always", "deny"] as const)(
    "reports once and resolves a normal approval with %s",
    async (decision) => {
      await start();
      const approval = showApproval();
      act(() => chat().replacePendingApprovals("s1", [{ ...approval }]));
      expect(mock.send.mock.calls.map(([msg]) => msg.type)).toEqual([
        "session_context",
        "session_context",
        "agent_event",
      ]);
      expect(mock.send.mock.calls[1][0].pendingApproval).toContain("运行命令：pnpm test");
      expect(slot("stage")).toHaveAttribute("data-dock-mode", "pill");
      expect(slot("approval")).toBeNull();
      expect(mock.send).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringContaining("pnpm test") }),
      );
      action({ kind: "resolve_approval", decision });
      action({ kind: "resolve_approval", decision });
      if (decision === "approve_always") {
        expect(mock.control).not.toHaveBeenCalled();
        expect(mock.send).toHaveBeenLastCalledWith({
          type: "speak_text",
          content: "永久授权请在屏幕上确认。",
        });
        return;
      }
      expect(mock.control.mock.calls).toEqual([
        [
          {
            type: decision === "deny" ? "tool_deny" : "tool_approve",
            sessionId: "s1",
            payload: {
              toolId: "request",
              ...(decision === "deny" ? {} : { whitelistTool: false }),
            },
          },
        ],
      ]);
    },
  );

  it("reads plan details and accepts a create_plan like a normal approval", async () => {
    await start();
    showApproval({ cursorPrompt: { type: "create_plan", name: "重连改造", plan: "先补单测" } });
    expect(mock.send).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining("先补单测") }),
    );
    approve();
    expect(mock.control).toHaveBeenCalledWith({
      type: "tool_approve",
      sessionId: "s1",
      payload: { toolId: "request", whitelistTool: false },
    });
  });

  it.each([1, 2, 3])(
    "maps option %i to the exact dynamic action, including rejection options",
    async (index) => {
      await start();
      const options = [
        { name: "允许一次", optionId: "once", kind: "allow_once" as const },
        { name: "始终允许", optionId: "always", kind: "allow_always" as const },
        { name: "拒绝", optionId: "reject", kind: "reject_once" as const },
      ];
      showApproval({ options });
      expect(mock.send).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringContaining("第2项：始终允许") }),
      );
      approve(index);
      if (index === 2) {
        expect(mock.control).not.toHaveBeenCalled();
        expect(mock.send).toHaveBeenLastCalledWith({
          type: "speak_text",
          content: "永久授权请在屏幕上确认。",
        });
        return;
      }
      expect(mock.control).toHaveBeenCalledWith({
        type: index === 3 ? "tool_deny" : "tool_approve",
        sessionId: "s1",
        payload: {
          toolId: "request",
          optionId: options[index - 1].optionId,
          ...(index === 3 ? {} : { whitelistTool: false }),
        },
      });
    },
  );

  it("never assigns an earlier spoken answer to a replacement approval", async () => {
    await start();
    showApproval();
    speech();
    act(() =>
      chat().replacePendingApprovals("s1", [
        { requestId: "different", toolName: "Write", input: {}, status: "pending" },
      ]),
    );
    approve();
    expect(mock.control).not.toHaveBeenCalled();
    expect(mock.send).toHaveBeenLastCalledWith({
      type: "speak_text",
      content: expect.stringContaining("重新确认"),
    });
  });

  it.each([undefined, 2])("maps the spoken answer %s to a Cursor option ID", async (choice) => {
    await start();
    showApproval({ cursorPrompt: { type: "ask_question", questions: [question] } });
    expect(mock.send).toHaveBeenCalledWith({
      type: "agent_event",
      kind: "approval",
      content: expect.stringContaining("第1项：云端；第2项：本地"),
    });
    approve(3);
    expect(mock.control).not.toHaveBeenCalled();
    approve(choice);
    if (choice === undefined) {
      expect(mock.control).not.toHaveBeenCalled();
      expect(mock.send).toHaveBeenLastCalledWith({
        type: "speak_text",
        content: "请说明要选第几项。",
      });
      return;
    }
    expect(mock.control).toHaveBeenCalledWith({
      type: "tool_approve",
      sessionId: "s1",
      payload: {
        toolId: "request",
        cursorAnswer: {
          type: "ask_question",
          outcome: "answered",
          answers: { q: { selectedOptionIds: ["local"] } },
        },
      },
    });
  });

  it.each([true, false])(
    "requires screen input for secret or open questions (secret=%s)",
    async (secret) => {
      await start();
      showApproval({
        cursorPrompt: {
          type: "ask_question",
          title: "仅在屏幕显示的标题",
          questions: [
            {
              ...question,
              prompt: "仅在屏幕显示的题目",
              secret,
              options: secret ? question.options : [],
            },
          ],
        },
      });
      const screenOnly = "请在屏幕上直接输入回答，或说跳过。";
      expect(mock.send).toHaveBeenCalledWith({
        type: "agent_event",
        kind: "approval",
        content: screenOnly,
      });
      approve(1);
      expect(mock.control).not.toHaveBeenCalled();
      expect(mock.send).toHaveBeenCalledWith({ type: "speak_text", content: screenOnly });
      expect(JSON.stringify(mock.send.mock.calls)).not.toMatch(/仅在屏幕显示|第1项|云端/);
      deny();
      expect(mock.control).toHaveBeenCalledWith({
        type: "tool_deny",
        sessionId: "s1",
        payload: { toolId: "request", cursorAnswer: { type: "ask_question", outcome: "skipped" } },
      });
    },
  );
  it("asks multiple questions in sequence before submitting all answers together", async () => {
    await start();
    showApproval({
      cursorPrompt: {
        type: "ask_question",
        questions: [question, { ...question, id: "backup", prompt: "备份呢？" }],
      },
    });
    approve(2);
    expect(mock.control).not.toHaveBeenCalled();
    expect(mock.send).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining("备份呢？") }),
    );
    approve(1);
    expect(mock.control.mock.calls[0][0].payload.cursorAnswer.answers).toEqual({
      q: { selectedOptionIds: ["local"] },
      backup: { selectedOptionIds: ["cloud"] },
    });
  });

  it("skips rather than implicitly selecting the first answer when denied", async () => {
    await start();
    showApproval({ cursorPrompt: { type: "ask_question", questions: [question] } });
    deny();
    expect(mock.control).toHaveBeenCalledWith({
      type: "tool_deny",
      sessionId: "s1",
      payload: { toolId: "request", cursorAnswer: { type: "ask_question", outcome: "skipped" } },
    });
  });

  it("translates missing microphone hardware into Chinese without labeling it as a network drop", async () => {
    mock.capture.mockRejectedValueOnce(
      new DOMException("Requested device not found", "NotFoundError"),
    );
    mount();
    await act(async () => clickStart());
    expect(slot("primary-toggle")).toHaveTextContent(
      "未检测到麦克风设备，请连接耳机或麦克风后重试",
    );
    expect(slot("primary-toggle")).toHaveTextContent("未能开启");
    expect(slot("primary-toggle")).not.toHaveTextContent("连接中断");
    expect(screen.getAllByRole("button", { name: "浮窗" })).toHaveLength(1);
    expect(screen.queryByRole("button", { name: /看代码/ })).toBeNull();
  });
});
describe("AppShell voice ownership", () => {
  const go = (route: string) => fireEvent.click(screen.getByRole("button", { name: route }));
  function addSecond() {
    const sessions = useSessionStore.getState();
    act(() =>
      sessions.addSession({ ...sessions.sessions[0], sessionId: "s2", name: "另一个任务" }),
    );
  }

  it("stays bound to A through the list, B, terminal, preview and a minimized visit to A", async () => {
    await start();
    addSecond();
    expect(useVoicePilotStore.getState().activeSessionId).toBe("s1");
    expect(mock.mediaStart).toHaveBeenCalledWith("测试会话", expect.any(Object));
    fireEvent.click(slot("minimize"));
    expect(screen.getByTestId("path")).toHaveTextContent("/sessions");
    expect(slot("floating")).toHaveTextContent("测试会话");
    go("/chat/s2");
    expect(slot("stage")).toBeNull();
    const other = screen.getByRole("button", { name: "开启实时语音" });
    expect(other).toHaveAttribute("data-occupied", "true");
    fireEvent.click(other);
    const notice = "正在「测试会话」中实时语音，请先结束当前语音或点击浮窗返回";
    expect(mock.info).toHaveBeenCalledWith(notice);
    expect(mock.info).toHaveBeenCalledOnce();
    act(() => {
      chat().appendAssistantText("s2", "属于另一个任务");
      chat().markTurnComplete("s2");
      chat().appendAssistantText("s1", "本次测试都已通过");
      chat().markTurnComplete("s1");
    });
    expect(mock.send.mock.calls.map(([msg]) => msg)).toEqual([
      {
        type: "session_context",
        agentBusy: false,
        pendingApproval: null,
        approvalId: null,
        ttsPlaying: false,
        playbackId: null,
        lastAssistantText: null,
      },
      {
        type: "session_context",
        agentBusy: false,
        pendingApproval: null,
        approvalId: null,
        ttsPlaying: false,
        playbackId: null,
        lastAssistantText: "本次测试都已通过",
      },
      {
        type: "speak_stream",
        streamId: "s-1",
        chunk: "本次测试都已通过",
        final: true,
      },
    ]);
    showApproval();
    expect(mock.send).toHaveBeenCalledWith({
      type: "agent_event",
      kind: "approval",
      content: expect.stringContaining("pnpm test"),
    });
    speech();
    approve();
    expect(mock.control).toHaveBeenCalledWith({
      type: "tool_approve",
      sessionId: "s1",
      payload: { toolId: "request", whitelistTool: false },
    });
    go("/chat/tty?mode=pty");
    go("/preview/device/d1");
    expect(slot("floating")).toBeVisible();
    go("/chat/s1");
    expect(slot("stage")).toBeNull();
    expect(slot("floating")).toBeVisible();
    expect(screen.getByLabelText("输入聊天消息")).toBeVisible();
    fireEvent.click(slot("expand"));
    expect(slot("stage")).toBeVisible();
    expect(slot("floating")).toBeNull();
    expect(mock.capture).toHaveBeenCalledOnce();
    expect(mock.connect).toHaveBeenCalledOnce();
    expect(mock.prepare).toHaveBeenCalledOnce();
    expect(mock.stop).not.toHaveBeenCalled();
    expect(mock.release).not.toHaveBeenCalled();
    expect(mock.close).not.toHaveBeenCalled();
  });

  it("minimizes on any route departure, and the floating body explicitly returns to A", async () => {
    await start();
    addSecond();
    go("/chat/s2");
    expect(pilot().viewMode).toBe("minimized");
    fireEvent.click(slot("primary-toggle"));
    expect(screen.getByTestId("path")).toHaveTextContent("/chat/s2");
    fireEvent.click(slot("expand"));
    expect(screen.getByTestId("path")).toHaveTextContent("/chat/s1");
    expect(pilot()).toMatchObject({ phase: "paused", viewMode: "expanded" });
    expect(mock.connect).toHaveBeenCalledOnce();
    go("/sessions");
    action({ kind: "chat" });
    fireEvent.click(slot("primary-toggle"));
    action(dispatch);
    advance(1100);
    expect(mock.envelope).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "s1" }));
  });

  it.each(["proxy", "removal", "termination", "snapshot"])(
    "releases on %s before a pending command can escape",
    async (cause) => {
      await start(1100);
      addSecond();
      go("/sessions");
      act(() => useSessionStore.getState().removeSession("s2"));
      expect(mock.stop).not.toHaveBeenCalled();
      action(dispatch);
      act(() => {
        const sessions = useSessionStore.getState();
        if (cause === "proxy") useAppStore.setState({ selectedProxyId: "machine-b" });
        if (cause === "removal") sessions.removeSession("s1");
        if (cause === "termination") sessions.updateSessionState("s1", "terminated", Date.now());
        if (cause === "snapshot") sessions.setSessions([]);
      });
      advance(2000);
      expect(mock.envelope).not.toHaveBeenCalled();
      expect(mock.close).toHaveBeenCalledOnce();
      expect(mock.stop).toHaveBeenCalledOnce();
      expect(mock.release).toHaveBeenCalledOnce();
      expect(mock.mediaClose).toHaveBeenCalledOnce();
      expect(slot("floating")).toBeNull();
      expect(useVoicePilotStore.getState().activeSessionId).toBeNull();
    },
  );

  it("does not toggle twice on repeated headphone actions and stops from the lock screen", async () => {
    await start();
    const media = mock.mediaStart.mock.calls[0][1];
    act(() => {
      media.pause();
      media.pause();
    });
    expect(pilot().phase).toBe("paused");
    expect(mock.mediaPause).toHaveBeenCalledExactlyOnceWith(true);
    act(() => {
      media.play();
      media.play();
    });
    expect(pilot().phase).toBe("listening");
    expect(mock.mediaPause).toHaveBeenCalledTimes(2);
    act(() => media.stop());
    expect(mock.close).toHaveBeenCalledOnce();
    expect(mock.mediaClose).toHaveBeenCalledOnce();
    expect(slot("stage")).toBeNull();
  });

  it("resumes contexts on foreground, waits for transient mutes and honors explicit pause", async () => {
    await start();
    mock.unavailable.mockReturnValue(true);
    fireEvent(document, new Event("visibilitychange"));
    fireEvent(window, new Event("focus"));
    expect(mock.resume).toHaveBeenCalled();
    expect(mock.resumeCapture).toHaveBeenCalled();
    mock.unavailable.mockReturnValue(false);
    await act(async () => vi.advanceTimersByTimeAsync(450));
    expect(mock.recover).not.toHaveBeenCalled();
    mock.unavailable.mockReturnValue(true);
    fireEvent(window, new Event("focus"));
    fireEvent.click(slot("primary-toggle"));
    mock.resume.mockClear();
    mock.resumeCapture.mockClear();
    fireEvent(window, new Event("focus"));
    await act(async () => vi.advanceTimersByTimeAsync(6000));
    expect(mock.resume).not.toHaveBeenCalled();
    expect(mock.resumeCapture).not.toHaveBeenCalled();
    expect(mock.recover).not.toHaveBeenCalled();
    expect(pilot().phase).toBe("paused");
  });

  it("restores automatically without a new dialogue and never claims a stuck track is listening", async () => {
    await start();
    mock.unavailable.mockReturnValue(true);
    mock.recover.mockImplementationOnce(async () => {
      mock.unavailable.mockReturnValue(false);
    });
    fireEvent(window, new Event("focus"));
    await act(async () => vi.advanceTimersByTimeAsync(400));
    expect(mock.recover).toHaveBeenCalledOnce();
    expect(mock.close).not.toHaveBeenCalled();
    expect(pilot().phase).toBe("listening");
    mock.unavailable.mockReturnValue(true);
    fireEvent(window, new Event("focus"));
    await act(async () => vi.advanceTimersByTimeAsync(820));
    expect(pilot().phase).toBe("error");
    expect(mock.release).not.toHaveBeenCalled();
    fireEvent.click(slot("stop"));
    expect(mock.release).toHaveBeenCalledOnce();
  });

  it("requires a gesture when an interrupted context never settles and ignores its late result", async () => {
    await start();
    let complete!: () => void;
    mock.resumeCapture.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        complete = resolve;
      }),
    );
    fireEvent(window, new Event("focus"));
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(pilot()).toMatchObject({ phase: "error", error: "返回前台后请轻触恢复麦克风" });
    await act(async () => complete());
    expect(pilot().phase).toBe("error");
    await act(async () => fireEvent.click(slot("primary-toggle")));
    expect(pilot().phase).toBe("listening");
    expect(mock.capture).toHaveBeenCalledOnce();
    expect(mock.connect).toHaveBeenCalledOnce();
    expect(mock.close).not.toHaveBeenCalled();
  });

  it("keeps a retry in the floating capsule on a different route", async () => {
    await start();
    go("/sessions");
    act(() => events().onError("连接中断"));
    expect(slot("floating")).toHaveTextContent("连接中断");
    await act(async () => fireEvent.click(slot("primary-toggle")));
    act(() => mock.connect.mock.calls[1][0].onMessage(ready));
    expect(screen.getByTestId("path")).toHaveTextContent("/sessions");
    expect(pilot()).toMatchObject({ phase: "listening", viewMode: "minimized" });
    expect(mock.capture).toHaveBeenCalledTimes(2);
  });
});
describe("document picture in picture", () => {
  const makeChild = () =>
    Object.assign(new EventTarget(), {
      document: document.implementation.createHTMLDocument("voice"),
      close: vi.fn(),
      closed: false,
    });
  let child: ReturnType<typeof makeChild>;
  let request: ReturnType<typeof vi.fn<() => Promise<typeof child>>>;
  const pip = (name: string) =>
    child.document.querySelector<HTMLElement>('[data-slot="voice-pilot-' + name + '"]')!;
  const openWindow = async (grace?: number) => {
    await start(grace);
    await act(async () => fireEvent.click(slot("minimize")));
  };
  beforeEach(() => {
    child = makeChild();
    request = vi.fn().mockResolvedValue(child);
    vi.stubGlobal("documentPictureInPicture", { requestWindow: request });
    vi.spyOn(window, "focus").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    document.head.querySelectorAll("[data-pip-test]").forEach((node) => node.remove());
    document.documentElement.removeAttribute("data-theme");
    document.documentElement.classList.remove("dark");
  });

  it("discards live dictation from PiP", async () => {
    await openWindow();
    speech();
    emit({ type: "user_transcript", text: "错了", final: false });
    act(() => pip("discard-draft").click());
    expect(mock.send).toHaveBeenLastCalledWith({ type: "discard_pending" });
    expect(pip("user-transcript")).toBeNull();
    expect(pip("send-held")).toBeNull();
  });

  it("shows live dictation and held clauses in PiP with no grace window, and cues only after submission", async () => {
    await openWindow();
    expect(child.document.title).toBe("DEV Anywhere 实时语音");
    expect(pip("user-transcript")).toBeNull();
    speech();
    emit({ type: "user_transcript", text: "我，我想问", final: false });
    expect(pip("user-transcript").textContent).toContain("我，我想问");
    const send = pip("send-held");
    expect(send.textContent).toContain("发送");
    expect(send.hasAttribute("disabled")).toBe(false);
    emit({ type: "user_transcript", text: "我想问", final: true });
    action({ kind: "chat" });
    expect(pip("send-held")).toBe(send);
    speech();
    emit({ type: "user_transcript", text: "检查重连", final: true });
    action({ kind: "chat" });
    expect(pip("user-transcript").textContent).toContain("我想问，检查重连");
    expect(pilot().pendingDispatch).toBeNull();
    mock.send.mockReturnValueOnce(false);
    act(() => pip("send-held").click());
    expect(pilot().silentHold).toBe(true);
    act(() => pip("send-held").click());
    expect(mock.send).toHaveBeenLastCalledWith({ type: "flush_pending" });
    expect(pip("send-held")).toBe(send);
    expect(mock.cue).not.toHaveBeenCalled();
    action({ ...dispatch, text: "我想问，检查重连", rawTranscript: "我，我想问，检查重连" });
    expect(mock.envelope).toHaveBeenCalledOnce();
    expect(mock.envelope.mock.calls[0][0].payload.text).toBe("我想问，检查重连");
    expect(mock.cue).toHaveBeenCalledOnce();
    expect(pip("user-transcript")).toBeNull();
    expect(pip("send-held")).toBeNull();
  });

  it("hides the PiP draft and send action while an approval or an error needs attention", async () => {
    await openWindow();
    speech();
    emit({ type: "user_transcript", text: "看下这个文件", final: true });
    action({ kind: "chat" });
    showApproval();
    expect(pip("user-transcript")).toBeNull();
    expect(pip("send-held")).toBeNull();
    expect(pip("pip").textContent).toContain("等待确认");
    act(() => chat().updateApprovalStatus("s1", "request", "approved"));
    expect(pip("user-transcript").textContent).toContain("看下这个文件");
    emit({ type: "error", error: "连接中断" });
    expect(pip("pip").textContent).toContain("连接中断");
    expect(pip("user-transcript")).toBeNull();
    expect(pip("send-held")).toBeNull();
    expect(mock.cue).not.toHaveBeenCalled();
  });

  it("mirrors styles and live theme, submits the active draft and shares pause and hangup", async () => {
    const style = document.createElement("style");
    style.setAttribute("data-pip-test", "");
    style.textContent = ":root{--test-ink:#777}";
    const link = document.createElement("link");
    link.setAttribute("data-pip-test", "");
    link.rel = "stylesheet";
    link.href = "/assets/test.css";
    document.head.append(style, link);
    document.documentElement.dataset.theme = "light";
    await openWindow(1100);
    expect(request).toHaveBeenCalledExactlyOnceWith({ width: 340, height: 220 });
    expect(child.document.querySelector("style[data-pip-test]")?.textContent).toBe(
      style.textContent,
    );
    expect(child.document.querySelector("link[data-pip-test]")?.getAttribute("href")).toBe(
      link.href,
    );
    expect(child.document.documentElement.dataset.theme).toBe("light");
    await act(async () => {
      document.documentElement.dataset.theme = "dark";
      document.documentElement.classList.add("dark");
    });
    expect(child.document.documentElement.dataset.theme).toBe("dark");
    expect(child.document.documentElement.classList.contains("dark")).toBe(true);
    expect(child.document.body.textContent).toContain("测试会话");
    expect(child.document.body.textContent).toContain("Agent 空闲");
    expect(slot("floating")).toBeNull();
    emit({ type: "assistant_text", text: "回复播报", delta: "播报", final: true });
    expect(child.document.body.textContent).not.toContain("回复播报");
    expect(child.document.body.textContent).toContain("正在聆听");
    act(() => pip("primary-toggle").click());
    expect(pilot().phase).toBe("paused");
    expect(pip("primary-toggle").textContent).toContain("取消静音");
    act(() => pip("primary-toggle").click());
    expect(pip("primary-toggle").textContent).toContain("静音");
    action(dispatch);
    expect(child.document.body.textContent).toContain("检查重连");
    expect(child.document.body.textContent).toContain("正在聆听");
    expect(pip("flush-now").textContent).toBe("发送");
    act(() => pip("flush-now").click());
    advance(1200);
    expect(mock.envelope).toHaveBeenCalledOnce();
    expect(child.document.body.textContent).toContain("Agent 执行中");
    expect(mock.cue).toHaveBeenCalledOnce();
    showApproval();
    expect(child.document.body.textContent).toContain("等待确认");
    act(() => pip("stop").click());
    expect(child.close).toHaveBeenCalledOnce();
    expect(mock.stop).toHaveBeenCalledOnce();
    expect(child.document.body.textContent).toBe("");
    await act(async () => {
      document.documentElement.dataset.theme = "light";
    });
    expect(child.document.documentElement.dataset.theme).toBe("dark");
  });

  it("returns directly to the active session stage on native Back-to-Tab close and re-opens PiP from 浮窗", async () => {
    await openWindow();
    expect(screen.getByTestId("path")).toHaveTextContent("/sessions");
    expect(slot("floating")).toBeNull();
    expect(slot("pip-toggle")).toBeNull();
    act(() => {
      child.dispatchEvent(new Event("pagehide"));
    });
    expect(window.focus).toHaveBeenCalledOnce();
    expect(screen.getByTestId("path")).toHaveTextContent("/chat/s1");
    expect(slot("stage")).toBeVisible();
    expect(slot("floating")).toBeNull();
    expect(mock.close).not.toHaveBeenCalled();
    expect(child.close).not.toHaveBeenCalled();
    child = makeChild();
    request.mockResolvedValue(child);
    await act(async () => fireEvent.click(slot("minimize")));
    expect(child.document.body.textContent).toContain("测试会话");
    expect(slot("floating")).toBeNull();
    act(() => pip("expand").click());
    expect(child.close).toHaveBeenCalledOnce();
    expect(window.focus).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId("path")).toHaveTextContent("/chat/s1");
    expect(slot("stage")).toBeVisible();
    expect(mock.capture).toHaveBeenCalledOnce();
    expect(mock.stop).not.toHaveBeenCalled();
  });

  it("expands back into the active session without ending voice and stops the PiP window on pagehide", async () => {
    await openWindow();
    act(() => pip("expand").click());
    expect(window.focus).toHaveBeenCalledOnce();
    expect(child.close).toHaveBeenCalledOnce();
    expect(slot("stage")).toBeVisible();
    expect(mock.close).not.toHaveBeenCalled();
    child = makeChild();
    request.mockResolvedValue(child);
    await act(async () => fireEvent.click(slot("minimize")));
    fireEvent(window, new Event("pagehide"));
    expect(child.close).toHaveBeenCalledOnce();
    expect(mock.stop).toHaveBeenCalledOnce();
  });

  it("falls back silently to the webpage capsule when PiP is rejected and closes a late grant on stop", async () => {
    request.mockRejectedValueOnce(new DOMException("denied", "NotAllowedError"));
    await openWindow();
    expect(slot("floating")).toBeVisible();
    expect(mock.stop).not.toHaveBeenCalled();
    fireEvent.click(slot("expand"));
    let grant!: (value: typeof child) => void;
    request.mockReturnValueOnce(
      new Promise((resolve) => {
        grant = resolve;
      }),
    );
    fireEvent.click(slot("minimize"));
    fireEvent.click(slot("stop"));
    await act(async () => {
      grant(child);
    });
    expect(child.close).toHaveBeenCalledOnce();
    expect(child.document.body.textContent).toBe("");
    vi.stubGlobal("documentPictureInPicture", undefined);
    fireEvent.click(screen.getByRole("button", { name: "/chat/s1" }));
    await act(async () => clickStart());
    fireEvent.click(slot("minimize"));
    expect(slot("floating")).toBeVisible();
    expect(slot("pip-toggle")).toBeNull();
  });
});

describe("in-place voice dock", () => {
  function stream(revision: number, text: string) {
    act(() =>
      chat().upsertAssistantSnapshot("s1", {
        turnId: "answer",
        revision,
        text,
        status: "streaming",
      }),
    );
  }

  it("keeps the same shell from dictation to waiting, reading, playback and native approval", async () => {
    await start(100);
    const shell = slot("stage");
    const expectMode = (mode: string) => {
      expect(slot("stage")).toBe(shell);
      expect(shell).toHaveAttribute("data-dock-mode", mode);
      expect(shell.querySelectorAll("[data-view]:not([inert])")).toHaveLength(1);
      expect(shell.querySelectorAll('[data-slot="voice-pilot-primary-toggle"]')).toHaveLength(1);
    };
    expectMode("pad");
    expect(slot("primary-toggle")).toHaveAccessibleDescription("正在聆听");
    fireEvent.click(screen.getByRole("button", { name: "收起语音面板" }));
    expectMode("pill");
    speech();
    emit({ type: "user_transcript", text: "查一下", final: false });
    expectMode("draft");
    const send = slot("send-held");
    expect(send).toBeEnabled();
    action(dispatch);
    expect(slot("user-transcript")).toHaveTextContent(dispatch.text);
    expect(slot("send-held")).toBe(send);
    expect(slot("send-held")).toHaveTextContent(/^发送$/);
    fireEvent.click(slot("send-held"));
    expectMode("pad");
    act(() => chat().recordThinkingActivity("s1"));
    stream(1, "  ");
    expectMode("pad");
    stream(2, "这是正文");
    expectMode("pill");
    fireEvent.click(screen.getByRole("button", { name: "展开语音面板" }));
    stream(3, "这是正文的第二段");
    expectMode("pad");
    emit({ type: "tts_started" });
    expectMode("pill");
    expect(slot("primary-toggle")).toHaveTextContent("正在播报");
    expect(slot("primary-toggle")).toHaveAccessibleDescription("正在播报");
    fireEvent.click(screen.getByRole("button", { name: "展开语音面板" }));
    expectMode("pad");
    showApproval();
    expectMode("pill");
    expect(screen.getByRole("button", { name: "展开语音面板" })).toBeDisabled();
    expect(shell).not.toHaveTextContent("pnpm test");
    speech();
    emit({ type: "user_transcript", text: "允许", final: true });
    expectMode("pill");
    approve();
    act(() => chat().updateApprovalStatus("s1", "request", "approved"));
    expectMode("pill");
    expect(pilot().userTranscript).toBe("");
    expect(mock.capture).toHaveBeenCalledOnce();
    expect(mock.connect).toHaveBeenCalledOnce();
  });

  it("skips playback on dispatch and stays compact once the answer starts", async () => {
    await start();
    speech();
    emit({ type: "user_transcript", text: dispatch.text, final: true });
    action(dispatch, "transfer");
    expect(slot("stage")).toHaveAttribute("data-phase", "listening");
    expect(mock.cue).toHaveBeenCalledOnce();
    expect(slot("stage")).toHaveAttribute("data-dock-mode", "pad");
    stream(1, "已经找到原因。");
    expect(slot("stage")).toHaveAttribute("data-dock-mode", "pill");
    act(() =>
      chat().upsertAssistantSnapshot("s1", {
        turnId: "answer",
        revision: 2,
        text: "已经找到原因。",
        status: "completed",
      }),
    );
    emit({ type: "tts_started", replyId: "result" });
    emit({ type: "tts_finished", replyId: "result" });
    expect(slot("stage")).toHaveAttribute("data-dock-mode", "pill");
  });

  it("keeps the floating caption free of tool summaries and prefers errors over approvals", async () => {
    await start();
    action(dispatch);
    act(() => chat().recordThinkingActivity("s1"));
    advance(5000);
    fireEvent.click(slot("minimize"));
    const caption = () => slot("expand").querySelector(".dev-voice-secondary");
    expect(caption()).toHaveTextContent(/^正在聆听$/);
    emit({ type: "tts_started" });
    expect(caption()).toHaveTextContent(/^正在播报$/);
    showApproval();
    expect(caption()).toHaveTextContent(/^等待确认$/);
    emit({ type: "error", error: "网络连接中断" });
    expect(caption()).toHaveTextContent(/^网络连接中断$/);
    fireEvent.click(slot("expand"));
    expect(slot("stage")).toHaveAttribute("data-dock-mode", "pill");
    expect(screen.getByRole("button", { name: "重试" })).toHaveAccessibleDescription(
      "连接中断 网络连接中断",
    );
    act(() => chat().updateApprovalStatus("s1", "request", "approved"));
    expect(slot("stage")).toHaveAttribute("data-dock-mode", "pad");
    expect(screen.getByRole("button", { name: "重试" })).toHaveTextContent("连接中断");
  });

  it("clears the current utterance when replay_last supersedes chat, without wiping older drafts", async () => {
    await start();
    // Same-question replay_last after provisional chat must clear the stuck caption + silentHold.
    emit({ type: "user_speech_started", interrupted: false, questionId: "q-replay" });
    emit({ type: "user_transcript", questionId: "q-replay", text: "重新播报。", final: true });
    emit({ type: "copilot_action", questionId: "q-replay", action: { kind: "chat" } });
    expect(pilot()?.userTranscript).toBe("重新播报。");
    expect(pilot()?.silentHold).toBe(true);
    emit({ type: "copilot_action", questionId: "q-replay", action: { kind: "replay_last" } });
    expect(pilot()?.userTranscript).toBe("");
    expect(pilot()?.silentHold).toBe(false);

    // A prior held draft must stay intact when a new utterance resolves to replay_last.
    emit({ type: "user_speech_started", interrupted: false, questionId: "q-draft" });
    emit({ type: "user_transcript", questionId: "q-draft", text: "先帮我看看", final: true });
    emit({ type: "copilot_action", questionId: "q-draft", action: { kind: "chat" } });
    emit({ type: "user_speech_started", interrupted: false, questionId: "q-replay-2" });
    emit({ type: "user_transcript", questionId: "q-replay-2", text: "再念一遍", final: true });
    emit({ type: "copilot_action", questionId: "q-replay-2", action: { kind: "chat" } });
    emit({ type: "copilot_action", questionId: "q-replay-2", action: { kind: "replay_last" } });
    expect(pilot()?.userTranscript).toBe("先帮我看看");
    expect(pilot()?.silentHold).toBe(true);
  });

  it("falls back to the latest completed reply on replay_last and speaks a hint when none exists", async () => {
    await start();
    emit({ type: "copilot_action", questionId: "q-empty", action: { kind: "replay_last" } });
    expect(mock.send).toHaveBeenLastCalledWith({
      type: "speak_text",
      content: "还没有可重播的回复。",
    });
    expect(pilot()?.canReplayLast).toBe(false);

    act(() =>
      chat().upsertAssistantSnapshot("s1", {
        turnId: "hist-1",
        revision: 1,
        text: "昨天已经修好了。",
        status: "completed",
      }),
    );
    mock.send.mockClear();
    emit({ type: "copilot_action", questionId: "q-hist", action: { kind: "replay_last" } });
    expect(mock.send).toHaveBeenLastCalledWith({
      type: "speak_text",
      content: "昨天已经修好了。",
    });
    emit({ type: "tts_started", replyId: "r-hist" });
    act(() => events().onAudio(new Uint8Array([1, 0, 2, 0])));
    expect(pilot()?.canReplayLast).toBe(true);
  });

  it("blocks swapped deferred approvalId and replays active stream text without reopening the stream", async () => {
    await start();
    showApproval({ requestId: "req-b" });
    emit({ type: "user_speech_started", interrupted: false, questionId: "q-prior" });
    mock.control.mockClear();
    // Stale approvalId from card A must never approve card B, even with a different questionId.
    emit({
      type: "copilot_action",
      questionId: "q-deferred",
      action: { kind: "resolve_approval", decision: "approve", approvalId: "req-a:0" },
    });
    expect(mock.control).not.toHaveBeenCalled();

    // Matching approvalId passes straight through even if another utterance held currentQuestion.
    emit({
      type: "copilot_action",
      questionId: "q-deferred-2",
      action: { kind: "resolve_approval", decision: "approve", approvalId: "req-b:0" },
    });
    expect(mock.control).toHaveBeenCalledOnce();

    // Active stream replay speaks stream's spoken chunks and suppresses subsequent chunks of that stream.
    mock.send.mockClear();
    act(() => chat().appendAssistantText("s1", "第一句。"));
    emit({ type: "tts_started", replyId: "r-stream" });
    act(() => events().onAudio(new Uint8Array([1, 0, 2, 0])));
    mock.send.mockClear();
    emit({ type: "copilot_action", questionId: "q-r", action: { kind: "replay_last" } });
    expect(mock.send).toHaveBeenCalledWith({ type: "speak_text", content: "第一句。" });
    mock.send.mockClear();
    act(() => chat().appendAssistantText("s1", "第二句。"));
    expect(mock.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: "speak_stream" }));

    // A non-deferred utterance keeps its local target even if Relay echoes the new card's approvalId.
    showApproval({ requestId: "req-c" });
    emit({ type: "user_speech_started", interrupted: false, questionId: "q-local" });
    showApproval({ requestId: "req-d" });
    mock.control.mockClear();
    emit({
      type: "copilot_action",
      questionId: "q-local",
      action: { kind: "resolve_approval", decision: "approve", approvalId: "req-d:0" },
    });
    expect(mock.control).not.toHaveBeenCalled();

    // After a newer non-stream reply plays, replay_last reads that reply instead of a closed old stream.
    act(() => {
      chat().upsertAssistantSnapshot("s1", {
        turnId: "final-b",
        revision: 1,
        text: "本轮执行失败。",
        status: "completed",
      });
      chat().markTurnComplete("s1");
    });
    emit({ type: "tts_started", replyId: "r-final-b" });
    act(() => events().onAudio(new Uint8Array([3, 0, 4, 0])));
    mock.send.mockClear();
    emit({ type: "copilot_action", questionId: "q-r2", action: { kind: "replay_last" } });
    expect(mock.send).toHaveBeenCalledWith({ type: "speak_text", content: "本轮执行失败。" });
  });
});
