import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  createSpeechCapture,
  sendEnvelope,
  sendControl,
  requestVoiceConfig,
  wakeEnable,
  wakeDisable,
  playerEnqueue,
  playerResume,
  playerStop,
  setPlayerActivityHandler,
  setPlayerChunkHandler,
  emitPlayerActivity,
  emitPlayerChunk,
  voiceAudioSessionAcquire,
  voiceAudioSessionSetMode,
  voiceAudioSessionRelease,
  voicePlaybackContextGet,
  voicePlaybackContextPrepare,
  voicePlaybackContextReactivate,
} = vi.hoisted(() => {
  const activity = { handler: null as ((level: number) => void) | null };
  const playbackChunk = { handler: null as ((chunk: Uint8Array) => void) | null };
  return {
    createSpeechCapture: vi.fn(),
    sendEnvelope: vi.fn(),
    sendControl: vi.fn(),
    requestVoiceConfig: vi.fn(),
    wakeEnable: vi.fn(),
    wakeDisable: vi.fn(),
    playerEnqueue: vi.fn(),
    playerResume: vi.fn(),
    playerStop: vi.fn(),
    setPlayerActivityHandler: (next: ((level: number) => void) | null) => {
      activity.handler = next;
    },
    setPlayerChunkHandler: (next: ((chunk: Uint8Array) => void) | null) => {
      playbackChunk.handler = next;
    },
    emitPlayerActivity: (level: number) => {
      activity.handler?.(level);
    },
    emitPlayerChunk: (chunk: Uint8Array) => {
      playbackChunk.handler?.(chunk);
    },
    voiceAudioSessionAcquire: vi.fn(),
    voiceAudioSessionSetMode: vi.fn(),
    voiceAudioSessionRelease: vi.fn(),
    voicePlaybackContextGet: vi.fn(),
    voicePlaybackContextPrepare: vi.fn(),
    voicePlaybackContextReactivate: vi.fn(),
  };
});

vi.mock("@/hooks/use-relay-setup", () => ({
  relayClientRef: {
    requestVoiceConfig,
    sendEnvelope,
    sendControl,
  },
  wsManagerRef: null,
}));

vi.mock("@/hooks/use-screen-wake-lock", () => ({
  useScreenWakeLockScope: () => ({
    active: false,
    pending: false,
    supported: true,
    enable: wakeEnable,
    disable: wakeDisable,
    toggle: vi.fn(),
  }),
}));

vi.mock("@/voice/speech-capture", () => ({
  createSpeechCapture,
  resolveVoiceSpeechSource: () => ({ kind: "microphone" }),
}));

vi.mock("@/voice/browser-audio-session", () => ({
  voiceAudioSession: {
    acquire: voiceAudioSessionAcquire,
  },
}));

vi.mock("@/voice/voice-playback-context", () => ({
  voicePlaybackContext: {
    get: voicePlaybackContextGet,
    prepare: voicePlaybackContextPrepare,
    reactivateAfterCapture: voicePlaybackContextReactivate,
  },
}));

vi.mock("@/voice/pcm-stream-player", () => ({
  PcmStreamPlayer: class {
    constructor(
      _context: AudioContext,
      _sampleRate?: number,
      options?: {
        onActivityLevel?: (level: number) => void;
        onPlaybackChunk?: (chunk: Uint8Array) => void;
        onPlaybackEvent?: (event: unknown) => void;
      },
    ) {
      setPlayerActivityHandler(options?.onActivityLevel ?? null);
      setPlayerChunkHandler(options?.onPlaybackChunk ?? null);
    }

    enqueue = playerEnqueue;
    resume = playerResume;
    stop = playerStop;
    snapshot = () => ({
      contextState: "running",
      contextTime: 0,
      nextStartTime: 0,
      queuedMs: 0,
    });
  },
}));

class FakeWebSocket extends EventTarget {
  static instances: FakeWebSocket[] = [];
  static autoAsrReady = true;
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 3;

  readyState = FakeWebSocket.CONNECTING;
  binaryType: BinaryType = "blob";
  sent: Array<string | ArrayBufferLike | Blob | ArrayBufferView> = [];
  asrAttemptId: string | null = null;
  pendingAsrMessages: unknown[] = [];

  constructor(readonly url: string) {
    super();
    FakeWebSocket.instances.push(this);
  }

  send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
    if (this.readyState !== FakeWebSocket.OPEN) {
      throw new Error("WebSocket is not open");
    }
    this.sent.push(data);
    const parsed = typeof data === "string" ? JSON.parse(data) : null;
    if (FakeWebSocket.autoAsrReady && this.url.includes("/voice/asr") && parsed?.type === "start") {
      this.asrAttemptId = parsed.attemptId as string;
      queueMicrotask(() => {
        if (this.readyState === FakeWebSocket.OPEN) {
          this.emitJson({ type: "ready", attemptId: this.asrAttemptId });
          for (const payload of this.pendingAsrMessages.splice(0)) this.emitJson(payload);
        }
      });
    } else if (this.url.includes("/voice/asr") && parsed?.type === "start") {
      this.asrAttemptId = parsed.attemptId as string;
    }
  }

  open(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.dispatchEvent(new Event("open"));
  }

  close(): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.dispatchEvent(new CloseEvent("close"));
  }

  emitJson(payload: unknown): void {
    if (this.url.includes("/voice/asr") && !this.asrAttemptId) {
      this.pendingAsrMessages.push(payload);
      return;
    }
    const message =
      this.url.includes("/voice/asr") &&
      payload &&
      typeof payload === "object" &&
      !("attemptId" in payload) &&
      this.asrAttemptId
        ? { ...payload, attemptId: this.asrAttemptId }
        : payload;
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(message) }));
  }
}

function asrSocket(): FakeWebSocket {
  const socket = FakeWebSocket.instances.find((ws) => ws.url.includes("/voice/asr"));
  if (!socket) throw new Error("ASR socket was not created");
  return socket;
}

function ttsSocket(): FakeWebSocket {
  const socket = FakeWebSocket.instances.find((ws) => ws.url.includes("/voice/tts"));
  if (!socket) throw new Error("TTS socket was not created");
  return socket;
}

function socketControlTypes(socket: FakeWebSocket): string[] {
  return socket.sent
    .filter((item): item is string => typeof item === "string")
    .map((item) => JSON.parse(item).type as string);
}

interface SpeechCaptureCallbacks {
  onFrame: (frame: { pcm: Uint8Array; speechProbability: number; activityLevel: number }) => void;
  onSpeechStart: () => void;
  onSpeechEnd: () => void;
}

function speechCaptureCallbacks(callIndex = createSpeechCapture.mock.calls.length - 1) {
  const callbacks = createSpeechCapture.mock.calls[callIndex]?.[0] as
    | SpeechCaptureCallbacks
    | undefined;
  if (!callbacks) throw new Error("Speech capture callbacks were not created");
  return callbacks;
}

function emitMicFrame(callIndex = createSpeechCapture.mock.calls.length - 1): void {
  speechCaptureCallbacks(callIndex).onFrame({
    pcm: new Uint8Array([0xff, 0x7f, 0xff, 0x7f, 0x00, 0x40, 0x00, 0x40]),
    speechProbability: 0.9,
    activityLevel: 0.8,
  });
}

function emitMicSpeechChunk(callIndex = createSpeechCapture.mock.calls.length - 1): void {
  emitMicFrame(callIndex);
  speechCaptureCallbacks(callIndex).onSpeechStart();
}

async function finishMicSpeech(text: string): Promise<void> {
  const asr = asrSocket();
  speechCaptureCallbacks().onSpeechEnd();
  await waitFor(() => expect(socketControlTypes(asr).at(-1)).toBe("stop"));
  asr.emitJson({ type: "final", text });
  asr.emitJson({ type: "closed", code: 1000, reason: "done" });
}

function speechCaptureResult(stop = vi.fn().mockResolvedValue(undefined)) {
  return {
    source: "microphone" as const,
    start: vi.fn().mockResolvedValue(undefined),
    stop,
  };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

async function waitForListeningReady(): Promise<void> {
  await waitFor(() => expect(createSpeechCapture).toHaveBeenCalledTimes(1));
  await waitFor(() =>
    expect(useVoicePilotStore.getState().bySessionId.s1?.phase).toBe("listening"),
  );
}

import { VoicePilotController } from "./voice-pilot-controller";
import { EMPTY_SLICE, useChatStore } from "@/stores/chat-store";
import { useSessionStore } from "@/stores/session-store";
import {
  clearVoicePilotDiagnostics,
  getVoicePilotDiagnostics,
} from "@/voice/voice-pilot-diagnostics";
import { useAppStore } from "@/stores/app-store";
import { useVoicePilotStore } from "@/voice/voice-pilot-store";

describe("VoicePilotController", () => {
  beforeEach(() => {
    cleanup();
    FakeWebSocket.instances = [];
    FakeWebSocket.autoAsrReady = true;
    vi.stubGlobal("WebSocket", FakeWebSocket);
    vi.stubGlobal(
      "AudioContext",
      class {
        currentTime = 0;
      },
    );
    createSpeechCapture.mockReset();
    createSpeechCapture.mockImplementation(async () => speechCaptureResult());
    sendEnvelope.mockReset();
    sendEnvelope.mockReturnValue(true);
    sendControl.mockReset();
    requestVoiceConfig.mockReset();
    requestVoiceConfig.mockResolvedValue({
      config: {
        provider: "aliyun-bailian",
        configured: true,
        region: "cn",
        asrModel: "qwen3-asr-flash-realtime",
        ttsModel: "qwen-audio-3.1-tts-plus",
        ttsVoice: "longanlingxin_v3.1",
      },
    });
    wakeEnable.mockReset();
    wakeEnable.mockResolvedValue(undefined);
    wakeDisable.mockReset();
    wakeDisable.mockResolvedValue(undefined);
    playerEnqueue.mockReset();
    playerEnqueue.mockReturnValue(0);
    playerResume.mockReset();
    playerResume.mockResolvedValue(undefined);
    playerStop.mockReset();
    setPlayerActivityHandler(null);
    setPlayerChunkHandler(null);
    voiceAudioSessionAcquire.mockReset();
    voiceAudioSessionSetMode.mockReset();
    voiceAudioSessionRelease.mockReset();
    voicePlaybackContextGet.mockReset();
    voicePlaybackContextGet.mockReturnValue({});
    voicePlaybackContextPrepare.mockReset();
    voicePlaybackContextPrepare.mockResolvedValue({});
    voicePlaybackContextReactivate.mockReset();
    voicePlaybackContextReactivate.mockResolvedValue({});
    voiceAudioSessionAcquire.mockReturnValue({
      setMode: voiceAudioSessionSetMode,
      release: voiceAudioSessionRelease,
    });
    clearVoicePilotDiagnostics();
    useVoicePilotStore.getState().resetAll();
    useAppStore.setState({ voiceSpeakerLock: false });
    useChatStore.setState({ bySessionId: { s1: { ...EMPTY_SLICE, inputDraft: "typed draft" } } });
    useSessionStore.setState({
      sessions: [
        {
          sessionId: "s1",
          kind: "agent",
          mode: "json",
          provider: "claude",
          state: "idle",
          cwd: "/tmp/project",
          lastActive: 1,
        },
      ],
      agentStatusBySessionId: {},
      ptyStateBySessionId: {},
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("pauses through the ASR fallback without a local worker and resumes by button", async () => {
    vi.stubGlobal("Worker", undefined);
    useVoicePilotStore.getState().enable("s1");
    render(<VoicePilotController sessionId="s1" turnIdleMs={1} />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    asrSocket().open();
    ttsSocket().open();
    await waitForListeningReady();
    emitMicSpeechChunk();
    await finishMicSpeech("暂停语音助手。");
    await waitFor(() =>
      expect(useVoicePilotStore.getState().bySessionId.s1).toMatchObject({
        phase: "standby",
        wakeStatus: "unavailable",
        enabled: true,
      }),
    );
    expect(asrSocket().readyState).toBe(FakeWebSocket.CLOSED);
    expect(ttsSocket().readyState).toBe(FakeWebSocket.CLOSED);
    expect(createSpeechCapture).toHaveBeenCalledTimes(1);
    act(() => {
      useChatStore.getState().appendAssistantText("s1", "这段话不应补播。");
      useChatStore.getState().markTurnComplete("s1");
    });
    act(() => useVoicePilotStore.getState().requestResume("s1"));
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(4));
    for (const socket of FakeWebSocket.instances.slice(2)) socket.open();
    await waitFor(() =>
      expect(useVoicePilotStore.getState().bySessionId.s1?.phase).toBe("listening"),
    );
    expect(createSpeechCapture).toHaveBeenCalledTimes(2);
    expect(sendEnvelope).not.toHaveBeenCalled();
    expect(FakeWebSocket.instances.slice(2).flatMap(socketControlTypes)).not.toContain("speak");
  });

  it.each(["reply", "approval"])(
    "interrupts %s playback locally and only accepts a fresh wake hit from standby",
    async (kind) => {
      const worker = {
        postMessage: vi.fn(),
        terminate: vi.fn(),
        onmessage: null as ((e: { data: unknown }) => void) | null,
      };
      vi.stubGlobal(
        "Worker",
        class {
          constructor() {
            return worker;
          }
        },
      );
      const emit = (data: unknown) => act(() => worker.onmessage?.({ data }));
      const lastMode = () =>
        worker.postMessage.mock.calls
          .map(([msg]) => msg)
          .filter((msg) => msg.type === "listen")
          .at(-1);
      useVoicePilotStore.getState().enable("s1");
      render(<VoicePilotController sessionId="s1" />);
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
      emit({ type: "ready" });
      asrSocket().open();
      ttsSocket().open();
      await waitForListeningReady();
      act(() => {
        if (kind === "approval") {
          useChatStore.getState().addApprovalRequest("s1", {
            requestId: "toolu_1",
            toolName: "Bash",
            input: { command: "pnpm test" },
            status: "pending",
          });
          return;
        }
        useChatStore.getState().appendAssistantText("s1", "我正在播报一条消息。");
        useChatStore.getState().markTurnComplete("s1");
      });
      await waitFor(() => expect(socketControlTypes(ttsSocket())).toContain("speak"));
      await waitFor(() => expect(createSpeechCapture).toHaveBeenCalledTimes(2));
      const pause = lastMode();
      expect(pause.command).toBe("pause");
      emit({ ...pause, type: "hit" });
      await waitFor(() =>
        expect(useVoicePilotStore.getState().bySessionId.s1).toMatchObject({
          phase: "standby",
          wakeStatus: "ready",
        }),
      );
      expect(playerStop).toHaveBeenCalled();
      expect(asrSocket().readyState).toBe(FakeWebSocket.CLOSED);
      expect(ttsSocket().readyState).toBe(FakeWebSocket.CLOSED);
      const resume = lastMode();
      expect(resume.command).toBe("resume");
      emit({ ...resume, type: "hit", generation: pause.generation });
      expect(FakeWebSocket.instances).toHaveLength(2);
      expect(useVoicePilotStore.getState().bySessionId.s1?.phase).toBe("standby");
      speechCaptureCallbacks().onFrame({
        pcm: new Uint8Array(3200),
        speechProbability: 1,
        activityLevel: 1,
      });
      expect(worker.postMessage.mock.calls.at(-1)?.[0]).toMatchObject({
        type: "audio",
        generation: resume.generation,
      });
      emit({ ...resume, type: "hit" });
      await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(4));
      for (const socket of FakeWebSocket.instances.slice(2)) socket.open();
      if (kind === "approval") {
        await waitFor(() =>
          expect(useVoicePilotStore.getState().bySessionId.s1?.phase).toBe("approval"),
        );
        await waitFor(() =>
          expect(FakeWebSocket.instances.slice(2).flatMap(socketControlTypes)).toContain("speak"),
        );
      }
      expect(sendEnvelope).not.toHaveBeenCalled();
      expect(sendControl).not.toHaveBeenCalled();
    },
  );

  it("stays disconnected if the chat is remounted during standby", async () => {
    useVoicePilotStore.getState().enable("s1");
    const view = render(<VoicePilotController sessionId="s1" />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    asrSocket().open();
    ttsSocket().open();
    await waitForListeningReady();
    act(() => useVoicePilotStore.getState().requestPause("s1"));
    expect(useVoicePilotStore.getState().bySessionId.s1?.phase).toBe("standby");
    view.unmount();
    render(<VoicePilotController sessionId="s1" />);
    await act(flushMicrotasks);
    expect(useVoicePilotStore.getState().bySessionId.s1?.phase).toBe("suspended");
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(sendEnvelope).not.toHaveBeenCalled();
  });

  it("sends exactly one separate close notice without touching the typed draft", async () => {
    useVoicePilotStore.getState().enable("s1");
    render(<VoicePilotController sessionId="s1" />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    asrSocket().open();
    ttsSocket().open();
    await waitForListeningReady();
    expect(sendEnvelope).not.toHaveBeenCalled();
    act(() => useVoicePilotStore.getState().disable("s1"));
    act(() => useVoicePilotStore.getState().disable("s1"));
    await waitFor(() => expect(sendEnvelope).toHaveBeenCalledTimes(1));
    const notice = sendEnvelope.mock.calls[0]?.[0];
    expect(notice).toMatchObject({ type: "user_input", sessionId: "s1", source: "client" });
    expect(notice.payload.messageId).toMatch(/^s1-voice-close-/);
    expect(notice.payload.text).toContain("已经关闭");
    expect(notice.payload.text).toContain("恢复正常");
    expect(useChatStore.getState().bySessionId.s1?.inputDraft).toBe("typed draft");
  });

  it("waits for a busy agent to finish before sending a close notice", async () => {
    useVoicePilotStore.getState().enable("s1");
    render(<VoicePilotController sessionId="s1" />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    asrSocket().open();
    ttsSocket().open();
    await waitForListeningReady();
    act(() => useSessionStore.getState().updateSessionState("s1", "working"));
    act(() => useVoicePilotStore.getState().disable("s1"));
    expect(sendEnvelope).not.toHaveBeenCalled();
    act(() => useSessionStore.getState().updateSessionState("s1", "idle"));
    await waitFor(() => expect(sendEnvelope).toHaveBeenCalledTimes(1));
    expect(sendEnvelope.mock.calls[0]?.[0].payload.text).toContain("已经关闭");
  });

  it("opens ASR/TTS sockets and enables wake lock when Voice Pilot starts", async () => {
    const capture = speechCaptureResult();
    createSpeechCapture.mockResolvedValueOnce(capture);
    useVoicePilotStore.getState().enable("s1");

    const view = render(<VoicePilotController sessionId="s1" turnIdleMs={1} />);

    await waitFor(() => expect(requestVoiceConfig).toHaveBeenCalledTimes(1));
    expect(wakeEnable).toHaveBeenCalledTimes(1);
    expect(asrSocket().url).toContain("/voice/asr");
    expect(ttsSocket().url).toContain("/voice/tts");
    asrSocket().open();
    ttsSocket().open();
    await waitForListeningReady();
    expect(asrSocket().sent).toHaveLength(0);

    emitMicSpeechChunk();
    await waitFor(() => expect(socketControlTypes(asrSocket())).toContain("start"));
    expect(JSON.parse(asrSocket().sent[0] as string)).toMatchObject({
      type: "start",
      sessionId: "s1",
      sampleRate: 16000,
      encoding: "mulaw",
    });
    expect(createSpeechCapture).toHaveBeenCalledTimes(1);
    await waitFor(() =>
      expect(useVoicePilotStore.getState().bySessionId.s1?.phase).toBe("listening"),
    );
    expect(voiceAudioSessionAcquire).toHaveBeenCalledWith("capture");
    expect(voiceAudioSessionSetMode.mock.calls.slice(0, 2)).toEqual([["playback"], ["capture"]]);
    expect(playerEnqueue.mock.invocationCallOrder[0]).toBeLessThan(
      capture.start.mock.invocationCallOrder[0],
    );

    view.unmount();
    await waitFor(() => expect(voiceAudioSessionRelease).toHaveBeenCalledTimes(1));
  });

  it("releases voice resources in the background and resumes only after an explicit request", async () => {
    const firstStop = vi.fn().mockResolvedValue(undefined);
    const secondStop = vi.fn().mockResolvedValue(undefined);
    createSpeechCapture
      .mockResolvedValueOnce(speechCaptureResult(firstStop))
      .mockResolvedValueOnce(speechCaptureResult(secondStop));
    useVoicePilotStore.getState().enable("s1");

    render(<VoicePilotController sessionId="s1" turnIdleMs={1} />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    asrSocket().open();
    ttsSocket().open();
    await waitForListeningReady();

    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "hidden",
    });
    document.dispatchEvent(new Event("visibilitychange"));

    await waitFor(() =>
      expect(useVoicePilotStore.getState().bySessionId.s1?.phase).toBe("suspended"),
    );
    expect(firstStop).toHaveBeenCalledTimes(1);
    expect(playerStop).toHaveBeenCalled();
    expect(wakeDisable).toHaveBeenCalled();

    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
    document.dispatchEvent(new Event("visibilitychange"));
    await flushMicrotasks();
    expect(createSpeechCapture).toHaveBeenCalledTimes(1);
    expect(useVoicePilotStore.getState().bySessionId.s1?.phase).toBe("suspended");

    act(() => {
      useVoicePilotStore.getState().requestResume("s1");
    });
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(4));
    FakeWebSocket.instances[2]?.open();
    FakeWebSocket.instances[3]?.open();
    await waitFor(() => expect(createSpeechCapture).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(useVoicePilotStore.getState().bySessionId.s1?.phase).toBe("listening"),
    );
    expect(sendEnvelope).not.toHaveBeenCalled();
  });

  it("does not create voice sockets when config returns after the page was hidden", async () => {
    let resolveConfig:
      | ((value: Awaited<ReturnType<typeof requestVoiceConfig>>) => void)
      | undefined;
    requestVoiceConfig.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveConfig = resolve;
      }),
    );
    useVoicePilotStore.getState().enable("s1");

    render(<VoicePilotController sessionId="s1" turnIdleMs={1} />);
    await waitFor(() => expect(requestVoiceConfig).toHaveBeenCalledTimes(1));

    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "hidden",
    });
    window.dispatchEvent(new PageTransitionEvent("pagehide"));
    await waitFor(() =>
      expect(useVoicePilotStore.getState().bySessionId.s1?.phase).toBe("suspended"),
    );

    resolveConfig?.({
      config: {
        provider: "aliyun-bailian",
        configured: true,
        region: "cn",
        asrModel: "qwen3-asr-flash-realtime",
        ttsModel: "qwen-audio-3.1-tts-plus",
        ttsVoice: "longanlingxin_v3.1",
      },
    });
    await flushMicrotasks();

    expect(FakeWebSocket.instances).toHaveLength(0);
    expect(createSpeechCapture).not.toHaveBeenCalled();
    expect(useVoicePilotStore.getState().bySessionId.s1?.phase).toBe("suspended");

    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
  });

  it("keeps silence local and flushes speech only after the ASR provider is ready", async () => {
    FakeWebSocket.autoAsrReady = false;
    useVoicePilotStore.getState().enable("s1");

    render(<VoicePilotController sessionId="s1" turnIdleMs={1} />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    const asr = asrSocket();
    asr.open();
    ttsSocket().open();
    await waitForListeningReady();

    emitMicFrame(0);
    expect(socketControlTypes(asr)).toEqual([]);
    expect(asr.sent.filter((item) => item instanceof Uint8Array)).toHaveLength(0);
    speechCaptureCallbacks(0).onSpeechStart();
    emitMicFrame(0);
    await waitFor(() => expect(socketControlTypes(asr)).toEqual(["start"]));
    expect(asr.sent.filter((item) => item instanceof Uint8Array)).toHaveLength(0);

    asr.emitJson({ type: "ready" });
    await waitFor(() =>
      expect(asr.sent.filter((item) => item instanceof Uint8Array).length).toBeGreaterThanOrEqual(
        2,
      ),
    );
    expect(playerResume).toHaveBeenCalledTimes(1);
    expect(useVoicePilotStore.getState().bySessionId.s1?.waveform.length).toBeGreaterThan(0);
  });

  it("rearms the speech pipeline after an empty ASR attempt without replacing capture", async () => {
    const firstStop = vi.fn().mockResolvedValue(undefined);
    createSpeechCapture.mockResolvedValueOnce(speechCaptureResult(firstStop));
    useVoicePilotStore.getState().enable("s1");

    render(<VoicePilotController sessionId="s1" turnIdleMs={1} />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    const asr = asrSocket();
    asr.open();
    ttsSocket().open();
    await waitForListeningReady();

    emitMicSpeechChunk(0);
    speechCaptureCallbacks(0).onSpeechEnd();
    await waitFor(() => expect(socketControlTypes(asr)).toEqual(["start", "stop"]));
    asr.emitJson({ type: "closed", code: 1000, reason: "empty" });

    await waitFor(() =>
      expect(
        getVoicePilotDiagnostics().some((entry) => entry.event === "rearmed-after-empty-attempt"),
      ).toBe(true),
    );
    expect(firstStop).not.toHaveBeenCalled();
    expect(createSpeechCapture).toHaveBeenCalledTimes(1);
    expect(useVoicePilotStore.getState().bySessionId.s1).toMatchObject({
      enabled: true,
      phase: "listening",
      error: null,
    });

    emitMicSpeechChunk(0);
    await waitFor(() => expect(socketControlTypes(asr)).toEqual(["start", "stop", "start"]));
  });

  it.each(["before", "after"])("keeps resumed speech %s the previous ASR closes", async (when) => {
    useVoicePilotStore.getState().enable("s1");
    render(<VoicePilotController sessionId="s1" turnIdleMs={3000} />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    const asr = asrSocket();
    asr.open();
    ttsSocket().open();
    await waitForListeningReady();

    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      emitMicSpeechChunk(0);
      await vi.advanceTimersByTimeAsync(50);
      speechCaptureCallbacks(0).onSpeechEnd();
      expect(socketControlTypes(asr)).toEqual(["start", "stop"]);
      asr.emitJson({ type: "partial", text: "查一下订单" });
      if (when === "before") emitMicSpeechChunk(0);
      await vi.advanceTimersByTimeAsync(400);
      asr.emitJson({ type: "final", text: "查一下订单。" });
      asr.emitJson({ type: "closed", code: 1000, reason: "done" });
      if (when === "after") {
        await vi.advanceTimersByTimeAsync(2500);
        emitMicSpeechChunk(0);
      }
      await vi.advanceTimersByTimeAsync(3200);
      expect(sendEnvelope).not.toHaveBeenCalled();
      expect(socketControlTypes(asr)).toEqual(["start", "stop", "start"]);
      expect(asr.sent.filter((item) => item instanceof Uint8Array)).toHaveLength(2);
      speechCaptureCallbacks(0).onSpeechEnd();
      asr.emitJson({ type: "final", text: "先别改代码。" });
      asr.emitJson({ type: "closed", code: 1000, reason: "done" });
      await vi.advanceTimersByTimeAsync(4000);
      expect(sendEnvelope).toHaveBeenCalledTimes(1);
      expect(sendEnvelope.mock.calls[0]?.[0]).toMatchObject({
        payload: { text: "查一下订单。\n先别改代码。" },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits for a late transcript after stop instead of submitting the partial", async () => {
    useVoicePilotStore.getState().enable("s1");
    render(<VoicePilotController sessionId="s1" turnIdleMs={3000} />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    const asr = asrSocket();
    asr.open();
    ttsSocket().open();
    await waitForListeningReady();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      emitMicSpeechChunk(0);
      await vi.advanceTimersByTimeAsync(50);
      asr.emitJson({ type: "partial", text: "帮我改" });
      speechCaptureCallbacks(0).onSpeechEnd();
      await vi.advanceTimersByTimeAsync(3200);
      expect(sendEnvelope).not.toHaveBeenCalled();
      asr.emitJson({ type: "final", text: "帮我改文档。" });
      asr.emitJson({ type: "closed", code: 1000, reason: "done" });
      await vi.advanceTimersByTimeAsync(4000);
      expect(sendEnvelope).toHaveBeenCalledTimes(1);
      expect(sendEnvelope.mock.calls[0]?.[0]).toMatchObject({ payload: { text: "帮我改文档。" } });
    } finally {
      vi.useRealTimers();
    }
  });

  it("drives the Voice Pilot activity meter from microphone and speech PCM", async () => {
    useVoicePilotStore.getState().enable("s1");

    render(<VoicePilotController sessionId="s1" turnIdleMs={1} />);

    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    asrSocket().open();
    ttsSocket().open();
    await waitForListeningReady();

    emitMicFrame(0);
    await waitFor(() =>
      expect(useVoicePilotStore.getState().bySessionId.s1?.activityLevel).toBeGreaterThan(0),
    );

    ttsSocket().dispatchEvent(
      new MessageEvent("message", { data: new Uint8Array([0xff, 0x7f, 0x00, 0x40]).buffer }),
    );
    emitPlayerActivity(0.42);
    await waitFor(() =>
      expect(useVoicePilotStore.getState().bySessionId.s1?.activityLevel).toBeGreaterThan(0),
    );

    ttsSocket().emitJson({ type: "finished" });
    await waitFor(() =>
      expect(useVoicePilotStore.getState().bySessionId.s1?.activityLevel).toBe(0),
    );
  });

  it("adds speech waveform data only when its PCM chunk reaches playback", async () => {
    useVoicePilotStore.getState().enable("s1");
    render(<VoicePilotController sessionId="s1" turnIdleMs={1} />);

    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    asrSocket().open();
    ttsSocket().open();
    await waitForListeningReady();
    useVoicePilotStore.getState().clearWaveform("s1");
    const chunk = new Uint8Array([0xff, 0x7f, 0x00, 0x40]);

    ttsSocket().dispatchEvent(new MessageEvent("message", { data: chunk.buffer }));
    expect(useVoicePilotStore.getState().bySessionId.s1?.waveform).toEqual([]);

    emitPlayerChunk(chunk);
    expect(useVoicePilotStore.getState().bySessionId.s1?.waveform.length).toBeGreaterThan(0);
  });

  it("returns to listening after a transient ASR failure without user interaction", async () => {
    const stopCapture = vi.fn();
    createSpeechCapture.mockResolvedValueOnce(speechCaptureResult(stopCapture));
    useVoicePilotStore.getState().enable("s1");

    render(<VoicePilotController sessionId="s1" turnIdleMs={1} />);

    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    asrSocket().open();
    ttsSocket().open();
    await waitForListeningReady();

    emitMicSpeechChunk();
    asrSocket().emitJson({ type: "error", error: "ASR disconnected" });

    await waitFor(() => expect(createSpeechCapture).toHaveBeenCalledTimes(2), { timeout: 2000 });
    expect(stopCapture).toHaveBeenCalledTimes(1);
    expect(useVoicePilotStore.getState().bySessionId.s1).toMatchObject({
      phase: "listening",
      error: null,
    });
    emitMicSpeechChunk();
    await finishMicSpeech("继续检查");
    await waitFor(() => expect(sendEnvelope).toHaveBeenCalledTimes(1));
  });

  it("preserves recognized text through a transient error and still waits for idle", async () => {
    useVoicePilotStore.getState().enable("s1");
    render(<VoicePilotController sessionId="s1" turnIdleMs={400} />);

    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    const asr = asrSocket();
    asr.open();
    ttsSocket().open();
    await waitForListeningReady();
    emitMicSpeechChunk();
    await waitFor(() => expect(socketControlTypes(asr)).toContain("start"));
    asr.emitJson({ type: "partial", text: "请检查项目状态" });
    asr.emitJson({ type: "error", error: "ASR disconnected" });

    expect(sendEnvelope).not.toHaveBeenCalled();
    await waitFor(() => expect(sendEnvelope).toHaveBeenCalledTimes(1));
    expect(sendEnvelope.mock.calls[0]?.[0]).toMatchObject({
      type: "user_input",
      payload: { text: "请检查项目状态" },
    });
    expect(useVoicePilotStore.getState().bySessionId.s1).toMatchObject({
      phase: "waiting",
      error: null,
    });
  });

  it("ignores late startup failures after Voice Pilot is disabled", async () => {
    const rejectWakeLock: Array<(error: Error) => void> = [];
    wakeEnable.mockReturnValueOnce(
      new Promise<undefined>((_resolve, reject) => {
        rejectWakeLock.push(reject);
      }),
    );
    useVoicePilotStore.getState().enable("s1");

    render(<VoicePilotController sessionId="s1" turnIdleMs={1} />);

    await waitFor(() => expect(wakeEnable).toHaveBeenCalledTimes(1));
    act(() => {
      useVoicePilotStore.getState().disable("s1");
    });
    rejectWakeLock[0]?.(new Error("wake lock failed late"));

    await waitFor(() =>
      expect(useVoicePilotStore.getState().bySessionId.s1).toMatchObject({
        enabled: false,
        phase: "idle",
        error: null,
      }),
    );
  });

  it("starts a fresh ASR session after each spoken reply so a second utterance is captured", async () => {
    const firstStop = vi.fn();
    const secondStop = vi.fn();
    createSpeechCapture
      .mockResolvedValueOnce(speechCaptureResult(firstStop))
      .mockResolvedValueOnce(speechCaptureResult(secondStop));
    useVoicePilotStore.getState().enable("s1");

    render(<VoicePilotController sessionId="s1" turnIdleMs={1} />);

    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    const asr = asrSocket();
    const tts = ttsSocket();
    asr.open();
    tts.open();
    await waitForListeningReady();
    emitMicSpeechChunk();
    await finishMicSpeech("第一轮");

    await waitFor(() => expect(sendEnvelope).toHaveBeenCalledTimes(1));
    expect(firstStop).toHaveBeenCalledTimes(1);
    expect(socketControlTypes(asr)).toEqual(["start", "stop"]);

    useChatStore.getState().appendAssistantText("s1", "收到。");
    useChatStore.getState().markTurnComplete("s1");
    act(() => {
      useSessionStore.getState().updateSessionState("s1", "idle");
    });
    await waitFor(() =>
      expect(
        tts.sent.some((item) => typeof item === "string" && JSON.parse(item).type === "speak"),
      ).toBe(true),
    );

    tts.emitJson({ type: "finished" });

    await waitFor(() =>
      expect(useVoicePilotStore.getState().bySessionId.s1?.phase).toBe("listening"),
    );
    expect(createSpeechCapture).toHaveBeenCalledTimes(2);
    expect(socketControlTypes(asr)).toEqual(["start", "stop"]);

    const binaryMessageCount = asr.sent.filter((item) => item instanceof Uint8Array).length;
    emitMicSpeechChunk();
    await waitFor(() =>
      expect(asr.sent.filter((item) => item instanceof Uint8Array).length).toBeGreaterThan(
        binaryMessageCount,
      ),
    );
    expect(socketControlTypes(asr)).toEqual(["start", "stop", "start"]);
  });

  it("does not resume microphone capture while the agent session is still working", async () => {
    createSpeechCapture
      .mockResolvedValueOnce(speechCaptureResult(vi.fn()))
      .mockResolvedValueOnce(speechCaptureResult(vi.fn()));
    useVoicePilotStore.getState().enable("s1");

    render(<VoicePilotController sessionId="s1" turnIdleMs={1} />);

    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    const asr = asrSocket();
    const tts = ttsSocket();
    asr.open();
    tts.open();
    await waitForListeningReady();
    emitMicSpeechChunk();
    await finishMicSpeech("查一下项目状态");
    await waitFor(() => expect(sendEnvelope).toHaveBeenCalledTimes(1));
    expect(useSessionStore.getState().sessions[0]?.state).toBe("working");

    useChatStore.getState().appendAssistantText("s1", "我先检查一下。");
    useChatStore.getState().markTurnComplete("s1");
    await waitFor(() => {
      const speaks = tts.sent
        .map((item) => (typeof item === "string" ? JSON.parse(item) : null))
        .filter((item) => item?.type === "speak");
      expect(speaks[0]?.text).toBe("我先检查一下。");
    });

    tts.emitJson({ type: "finished" });
    await waitFor(() =>
      expect(useVoicePilotStore.getState().bySessionId.s1?.phase).toBe("waiting"),
    );
    expect(createSpeechCapture).toHaveBeenCalledTimes(1);

    act(() => {
      useSessionStore.getState().updateSessionState("s1", "idle");
    });
    await waitFor(() => expect(createSpeechCapture).toHaveBeenCalledTimes(2));
  });

  it("waits when agent status is thinking even if the session state has not flipped yet", async () => {
    const firstStop = vi.fn();
    const secondStop = vi.fn();
    createSpeechCapture
      .mockResolvedValueOnce(speechCaptureResult(firstStop))
      .mockResolvedValueOnce(speechCaptureResult(secondStop));
    useVoicePilotStore.getState().enable("s1");

    render(<VoicePilotController sessionId="s1" turnIdleMs={1} />);

    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    asrSocket().open();
    ttsSocket().open();
    await waitForListeningReady();
    await waitFor(() =>
      expect(useVoicePilotStore.getState().bySessionId.s1?.phase).toBe("listening"),
    );

    act(() => {
      useSessionStore.getState().setAgentStatus("s1", {
        provider: "claude",
        phase: "thinking",
        seq: 1,
        updatedAt: 100,
      });
    });

    await waitFor(() => {
      expect(useVoicePilotStore.getState().bySessionId.s1?.phase).toBe("waiting");
      expect(firstStop).toHaveBeenCalled();
    });
    expect(createSpeechCapture).toHaveBeenCalledTimes(1);

    act(() => {
      useSessionStore.getState().setAgentStatus("s1", {
        provider: "claude",
        phase: "idle",
        seq: 2,
        updatedAt: 110,
      });
    });
    await flushMicrotasks();
    expect(useVoicePilotStore.getState().bySessionId.s1?.phase).toBe("waiting");
    expect(createSpeechCapture).toHaveBeenCalledTimes(1);

    act(() => {
      useChatStore.getState().markTurnComplete("s1");
    });
    await waitFor(() => {
      expect(useVoicePilotStore.getState().bySessionId.s1?.phase).toBe("listening");
      expect(createSpeechCapture).toHaveBeenCalledTimes(2);
    });
  });

  it("sends final ASR text as JSON input without touching the typed draft", async () => {
    useVoicePilotStore.getState().enable("s1");
    render(<VoicePilotController sessionId="s1" turnIdleMs={1} />);

    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    asrSocket().open();
    ttsSocket().open();
    await waitForListeningReady();
    emitMicSpeechChunk();
    await finishMicSpeech("请实现语音助手");

    await waitFor(() => expect(sendEnvelope).toHaveBeenCalledTimes(1));
    expect(sendEnvelope.mock.calls[0][0]).toMatchObject({
      type: "user_input",
      sessionId: "s1",
      payload: { text: "请实现语音助手" },
      source: "client",
    });
    expect(useChatStore.getState().bySessionId.s1?.inputDraft).toBe("typed draft");
  });

  it("does not submit an ASR final immediately; submission waits for the turn buffer", async () => {
    useVoicePilotStore.getState().enable("s1");
    render(<VoicePilotController sessionId="s1" turnIdleMs={1} />);

    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    const asr = asrSocket();
    asr.open();
    ttsSocket().open();
    await waitForListeningReady();
    emitMicSpeechChunk();
    await finishMicSpeech("嗯。");

    expect(sendEnvelope).not.toHaveBeenCalled();
    await waitFor(() => expect(sendEnvelope).toHaveBeenCalledTimes(1));
    expect(sendEnvelope.mock.calls[0]?.[0]).toMatchObject({
      type: "user_input",
      sessionId: "s1",
      payload: { text: "嗯。" },
    });
  });

  it("accepts provider text without applying a second local volume threshold", async () => {
    useVoicePilotStore.getState().enable("s1");
    render(<VoicePilotController sessionId="s1" turnIdleMs={1} />);

    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    asrSocket().open();
    ttsSocket().open();
    await waitForListeningReady();

    speechCaptureCallbacks().onSpeechStart();
    await finishMicSpeech("请继续");

    await waitFor(() => expect(sendEnvelope).toHaveBeenCalledTimes(1));
    expect(sendEnvelope.mock.calls[0]?.[0]).toMatchObject({
      payload: { text: "请继续" },
    });
  });

  it("plays a local earcon before sending recognized speech to the agent", async () => {
    useVoicePilotStore.getState().enable("s1");
    render(<VoicePilotController sessionId="s1" turnIdleMs={1} />);

    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    asrSocket().open();
    ttsSocket().open();
    await waitForListeningReady();
    emitMicSpeechChunk();
    await finishMicSpeech("执行下一步");

    await waitFor(() => expect(sendEnvelope).toHaveBeenCalledTimes(1));
    expect(playerEnqueue).toHaveBeenCalled();
    expect(playerEnqueue.mock.invocationCallOrder[0]).toBeLessThan(
      sendEnvelope.mock.invocationCallOrder[0],
    );
  });

  it("waits for microphone teardown before reactivating playback", async () => {
    const finishStop: Array<() => void> = [];
    const stop = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishStop.push(resolve);
        }),
    );
    createSpeechCapture.mockResolvedValueOnce(speechCaptureResult(stop));
    useVoicePilotStore.getState().enable("s1");
    render(<VoicePilotController sessionId="s1" turnIdleMs={1} />);

    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    asrSocket().open();
    ttsSocket().open();
    await waitForListeningReady();
    playerEnqueue.mockClear();
    voicePlaybackContextReactivate.mockClear();

    emitMicSpeechChunk();
    await finishMicSpeech("执行下一步");
    await waitFor(() => expect(stop).toHaveBeenCalledTimes(1));

    expect(voicePlaybackContextReactivate).not.toHaveBeenCalled();
    expect(playerEnqueue).not.toHaveBeenCalled();

    finishStop[0]?.();
    await waitFor(() => expect(voicePlaybackContextReactivate).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(playerEnqueue).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(sendEnvelope).toHaveBeenCalledTimes(1));
  });

  it("speaks completed assistant prose through TTS", async () => {
    useVoicePilotStore.getState().enable("s1");
    render(<VoicePilotController sessionId="s1" turnIdleMs={1} />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    asrSocket().open();
    ttsSocket().open();
    await waitForListeningReady();

    useChatStore.getState().appendAssistantText("s1", "可以，我来处理。");
    useChatStore.getState().markTurnComplete("s1");

    await waitFor(() => {
      const sent = ttsSocket().sent.map((item) =>
        typeof item === "string" ? JSON.parse(item) : null,
      );
      expect(sent).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: "speak", text: "可以，我来处理。" }),
        ]),
      );
    });
    expect(useVoicePilotStore.getState().bySessionId.s1?.lastSpokenText).toBe("可以，我来处理。");
  });

  it("does not speak URLs from completed assistant messages", async () => {
    useVoicePilotStore.getState().enable("s1");
    render(<VoicePilotController sessionId="s1" turnIdleMs={1} />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    asrSocket().open();
    ttsSocket().open();
    await waitForListeningReady();

    useChatStore
      .getState()
      .appendAssistantText(
        "s1",
        "来源：[国务院通知](https://www.gov.cn/zhengce/content/2025-11/04/content_7047098.htm)",
      );
    useChatStore.getState().markTurnComplete("s1");

    await waitFor(() => {
      const sent = ttsSocket().sent.map((item) =>
        typeof item === "string" ? JSON.parse(item) : null,
      );
      expect(sent).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: "speak", text: "来源：国务院通知" }),
        ]),
      );
    });
    expect(useVoicePilotStore.getState().bySessionId.s1?.lastSpokenText).toBe("来源：国务院通知");
  });

  it("waits for queued TTS playback before resuming microphone capture", async () => {
    useVoicePilotStore.getState().enable("s1");
    render(<VoicePilotController sessionId="s1" turnIdleMs={1} />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    asrSocket().open();
    const tts = ttsSocket();
    tts.open();
    await waitForListeningReady();

    useChatStore.getState().appendAssistantText("s1", "我会继续处理。");
    useChatStore.getState().markTurnComplete("s1");
    await waitFor(() => {
      const sent = tts.sent.map((item) => (typeof item === "string" ? JSON.parse(item) : null));
      expect(sent).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: "speak", text: "我会继续处理。" }),
        ]),
      );
    });

    playerEnqueue.mockReturnValueOnce(30);
    tts.dispatchEvent(
      new MessageEvent("message", { data: new Uint8Array([0xff, 0x7f, 0x00, 0x40]).buffer }),
    );
    tts.emitJson({ type: "finished" });
    await Promise.resolve();

    expect(createSpeechCapture).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(createSpeechCapture).toHaveBeenCalledTimes(2));
  });

  it("retries a transient TTS failure once without resubmitting user input", async () => {
    useVoicePilotStore.getState().enable("s1");
    render(<VoicePilotController sessionId="s1" turnIdleMs={1} />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    asrSocket().open();
    ttsSocket().open();
    await waitForListeningReady();

    useChatStore.getState().appendAssistantText("s1", "第二句回复。");
    useChatStore.getState().markTurnComplete("s1");
    await waitFor(() => {
      const sent = ttsSocket().sent.map((item) =>
        typeof item === "string" ? JSON.parse(item) : null,
      );
      expect(sent).toEqual(
        expect.arrayContaining([expect.objectContaining({ type: "speak", text: "第二句回复。" })]),
      );
    });

    ttsSocket().emitJson({
      type: "error",
      errorCode: "provider_closed",
      error: "Voice TTS provider closed before finishing",
    });

    await waitFor(() => expect(socketControlTypes(ttsSocket())).toEqual(["speak", "speak"]), {
      timeout: 2000,
    });
    ttsSocket().emitJson({ type: "finished" });
    await waitFor(() => expect(createSpeechCapture).toHaveBeenCalledTimes(2));
    expect(useVoicePilotStore.getState().bySessionId.s1?.error).toBeNull();
    expect(sendEnvelope).not.toHaveBeenCalled();
  });

  it("skips punctuation, preserves short words and recovers after TTS rejects one character", async () => {
    useVoicePilotStore.getState().enable("s1");
    render(<VoicePilotController sessionId="s1" turnIdleMs={1} />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    asrSocket().open();
    ttsSocket().open();
    await waitForListeningReady();
    act(() => {
      useChatStore.getState().appendAssistantText("s1", "。");
      useChatStore.getState().markTurnComplete("s1");
    });
    expect(socketControlTypes(ttsSocket())).toEqual([]);
    act(() => {
      useChatStore.getState().appendAssistantText("s1", "好");
      useChatStore.getState().markTurnComplete("s1");
    });
    await waitFor(() => expect(socketControlTypes(ttsSocket())).toEqual(["speak"]));
    ttsSocket().emitJson({ type: "error", error: "Qwen 语音合成失败 HTTP 400 InvalidParameter" });
    await waitFor(() => expect(createSpeechCapture).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(useVoicePilotStore.getState().bySessionId.s1).toMatchObject({
        phase: "listening",
        error: null,
        lastSpokenText: "好",
      }),
    );
    expect(socketControlTypes(ttsSocket())).toEqual(["speak"]);
    expect(sendEnvelope).not.toHaveBeenCalled();
  });

  it("does not duplicate played audio and never repeats a failed user request", async () => {
    useVoicePilotStore.getState().enable("s1");
    render(<VoicePilotController sessionId="s1" turnIdleMs={1} />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    asrSocket().open();
    const tts = ttsSocket();
    tts.open();
    await waitForListeningReady();
    act(() => {
      useChatStore.getState().appendAssistantText("s1", "查到了两条订单。");
      useChatStore.getState().markTurnComplete("s1");
    });
    await waitFor(() => expect(socketControlTypes(tts)).toEqual(["speak"]));
    tts.dispatchEvent(new MessageEvent("message", { data: new Uint8Array([1, 2]).buffer }));
    tts.emitJson({ type: "error", errorCode: "provider_closed" });
    await waitFor(() => expect(createSpeechCapture).toHaveBeenCalledTimes(2));
    expect(
      getVoicePilotDiagnostics().some(
        (entry) =>
          entry.event === "earcon-starting" && entry.details?.kind === "playback-interrupted",
      ),
    ).toBe(true);
    expect(socketControlTypes(tts)).toEqual(["speak"]);
    expect(sendEnvelope).not.toHaveBeenCalled();
  });

  it("reconnects an idle playback socket without interrupting the microphone", async () => {
    useVoicePilotStore.getState().enable("s1");
    render(<VoicePilotController sessionId="s1" turnIdleMs={1} />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    asrSocket().open();
    const old = ttsSocket();
    old.open();
    await waitForListeningReady();
    old.close();
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(3));
    const fresh = FakeWebSocket.instances[2]!;
    fresh.open();
    old.emitJson({ type: "error", error: "late error" });
    expect(createSpeechCapture).toHaveBeenCalledTimes(1);
    expect(useVoicePilotStore.getState().bySessionId.s1?.phase).toBe("listening");
    act(() => {
      useChatStore.getState().appendAssistantText("s1", "可以继续。");
      useChatStore.getState().markTurnComplete("s1");
    });
    await waitFor(() => expect(socketControlTypes(fresh)).toEqual(["speak"]));
  });

  it("ignores idle TTS provider close notifications after finished speech", async () => {
    useVoicePilotStore.getState().enable("s1");
    render(<VoicePilotController sessionId="s1" turnIdleMs={1} />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    asrSocket().open();
    ttsSocket().open();
    await waitForListeningReady();

    useChatStore.getState().appendAssistantText("s1", "第二句回复。");
    useChatStore.getState().markTurnComplete("s1");
    await waitFor(() => {
      const sent = ttsSocket().sent.map((item) =>
        typeof item === "string" ? JSON.parse(item) : null,
      );
      expect(sent).toEqual(
        expect.arrayContaining([expect.objectContaining({ type: "speak", text: "第二句回复。" })]),
      );
    });

    ttsSocket().emitJson({ type: "finished" });
    ttsSocket().emitJson({ type: "closed", code: 1000, reason: "Bye" });

    await waitFor(() =>
      expect(useVoicePilotStore.getState().bySessionId.s1).toMatchObject({
        enabled: true,
        error: null,
      }),
    );
  });

  it("does not speak the last historical assistant message when enabled", async () => {
    useChatStore.getState().appendAssistantText("s1", "这是打开前的历史回复。");
    useChatStore.getState().markTurnComplete("s1");
    useVoicePilotStore.getState().enable("s1");

    render(<VoicePilotController sessionId="s1" turnIdleMs={1} />);

    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    asrSocket().open();
    ttsSocket().open();
    await Promise.resolve();

    expect(
      ttsSocket()
        .sent.filter((item): item is string => typeof item === "string")
        .map((item) => JSON.parse(item)),
    ).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "speak", text: "这是打开前的历史回复。" }),
      ]),
    );
    await waitForListeningReady();

    useChatStore.getState().appendAssistantText("s1", "这是打开后的新回复。");
    useChatStore.getState().markTurnComplete("s1");

    await waitFor(() => {
      const sent = ttsSocket().sent.map((item) =>
        typeof item === "string" ? JSON.parse(item) : null,
      );
      expect(sent).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: "speak", text: "这是打开后的新回复。" }),
        ]),
      );
    });
  });

  it("waits for the ASR socket before resuming capture after early speech playback", async () => {
    useVoicePilotStore.getState().enable("s1");
    render(<VoicePilotController sessionId="s1" turnIdleMs={1} />);

    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    ttsSocket().open();

    useChatStore.getState().appendAssistantText("s1", "启动期间的新回复。");
    useChatStore.getState().markTurnComplete("s1");
    await waitFor(() => {
      const sent = ttsSocket().sent.map((item) =>
        typeof item === "string" ? JSON.parse(item) : null,
      );
      expect(sent).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: "speak", text: "启动期间的新回复。" }),
        ]),
      );
    });

    ttsSocket().emitJson({ type: "finished" });
    await flushMicrotasks();
    expect(useVoicePilotStore.getState().bySessionId.s1?.phase).not.toBe("error");
    expect(useVoicePilotStore.getState().bySessionId.s1?.error).toBeNull();
    expect(createSpeechCapture).not.toHaveBeenCalled();

    asrSocket().open();

    await waitForListeningReady();
    expect(useVoicePilotStore.getState().bySessionId.s1?.phase).toBe("listening");
  });

  it("queues assistant speech until the TTS socket is open", async () => {
    useVoicePilotStore.getState().enable("s1");
    render(<VoicePilotController sessionId="s1" turnIdleMs={1} />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    asrSocket().open();

    useChatStore.getState().appendAssistantText("s1", "第一句回复。");
    useChatStore.getState().markTurnComplete("s1");

    await waitFor(() =>
      expect(useVoicePilotStore.getState().bySessionId.s1?.lastSpokenText).toBe("第一句回复。"),
    );
    expect(ttsSocket().sent).toHaveLength(0);
    ttsSocket().open();

    await waitFor(() => {
      const sent = ttsSocket().sent.map((item) =>
        typeof item === "string" ? JSON.parse(item) : null,
      );
      expect(sent).toEqual(
        expect.arrayContaining([expect.objectContaining({ type: "speak", text: "第一句回复。" })]),
      );
    });
  });

  it("requests the next sentence while the previous audio is still playing", async () => {
    useVoicePilotStore.getState().enable("s1");
    render(<VoicePilotController sessionId="s1" turnIdleMs={1} />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    asrSocket().open();
    const tts = ttsSocket();
    tts.open();
    await waitForListeningReady();
    act(() => useChatStore.getState().appendAssistantText("s1", "这里有两件事。"));
    await waitFor(() => expect(tts.sent).toHaveLength(1));
    playerEnqueue.mockReturnValueOnce(2000);
    tts.dispatchEvent(new MessageEvent("message", { data: new Uint8Array([1, 2, 3, 4]).buffer }));
    tts.emitJson({ type: "finished" });
    act(() => useChatStore.getState().appendAssistantText("s1", "先说第一件。"));
    await waitFor(() => expect(tts.sent).toHaveLength(2), { timeout: 300 });
    expect(JSON.parse(String(tts.sent[1])).text).toBe("先说第一件。");
    expect(createSpeechCapture).toHaveBeenCalledTimes(1);
  });

  it("starts a complete sentence before message completion and never reads it twice", async () => {
    useVoicePilotStore.getState().enable("s1");
    render(<VoicePilotController sessionId="s1" turnIdleMs={1} />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    asrSocket().open();
    ttsSocket().open();
    await waitForListeningReady();
    const speech = () => ttsSocket().sent.map((item) => JSON.parse(String(item)).text);
    act(() => useChatStore.getState().appendAssistantText("s1", "先看结果。接下来"));
    await waitFor(() => expect(speech()).toEqual(["先看结果。"]));
    act(() => useChatStore.getState().appendAssistantText("s1", "继续检查。"));
    act(() => useChatStore.getState().markTurnComplete("s1"));
    await flushMicrotasks();
    ttsSocket().emitJson({ type: "finished" });
    await waitFor(() => expect(speech()).toEqual(["先看结果。", "接下来继续检查。"]));
    expect(useVoicePilotStore.getState().bySessionId.s1?.lastSpokenText).toBe(
      "先看结果。接下来继续检查。",
    );
  });

  it("keeps original prose around code and tables without a summary request", async () => {
    useVoicePilotStore.getState().enable("s1");
    render(<VoicePilotController sessionId="s1" turnIdleMs={1} />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    asrSocket().open();
    ttsSocket().open();
    await waitForListeningReady();
    act(() => {
      useChatStore
        .getState()
        .appendAssistantText(
          "s1",
          "修好了。\n~~~js\nthrow Error()\n~~~\n|a|b|\n|---|---|\n|1|2|\n请试试。",
        );
      useChatStore.getState().markTurnComplete("s1");
    });
    await waitFor(() => expect(ttsSocket().sent).toHaveLength(1));
    expect(JSON.parse(String(ttsSocket().sent[0])).text).toBe("修好了。请试试。");
  });

  it("describes pending approval details locally once and asks for short approval commands", async () => {
    useVoicePilotStore.getState().enable("s1");
    render(<VoicePilotController sessionId="s1" turnIdleMs={1} />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    asrSocket().open();
    ttsSocket().open();
    await waitForListeningReady();

    useChatStore.getState().addApprovalRequest("s1", {
      requestId: "toolu_1",
      toolName: "Bash",
      input: { command: "pnpm test" },
      status: "pending",
    });

    await waitFor(() => {
      expect(useVoicePilotStore.getState().bySessionId.s1).toMatchObject({
        phase: "approval",
        approvalRequestId: "toolu_1",
      });
      const sent = ttsSocket().sent.map((item) =>
        typeof item === "string" ? JSON.parse(item) : null,
      );
      expect(sent).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: "speak",
            text: "需要审批：工具 Bash 请求执行命令。请说允许、始终允许或拒绝。",
          }),
        ]),
      );
      expect(
        sent.filter((item) => item?.type === "speak" && String(item.text).includes("审批")),
      ).toHaveLength(1);
      expect(
        sent.some((item) => item?.type === "speak" && String(item.text).includes("批准这次")),
      ).toBe(false);
    });

    ttsSocket().emitJson({ type: "finished" });

    await waitFor(() => {
      expect(createSpeechCapture).toHaveBeenCalledTimes(2);
      expect(useVoicePilotStore.getState().bySessionId.s1).toMatchObject({
        phase: "approval",
        approvalRequestId: "toolu_1",
      });
    });
  });

  it("announces multiple pending approvals one at a time with queue context", async () => {
    useVoicePilotStore.getState().enable("s1");
    render(<VoicePilotController sessionId="s1" turnIdleMs={1} />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    asrSocket().open();
    ttsSocket().open();
    await waitForListeningReady();

    act(() => {
      useChatStore.getState().addApprovalRequest("s1", {
        requestId: "toolu_1",
        toolName: "WebSearch",
        input: { query: "recent operating systems papers" },
        status: "pending",
      });
      useChatStore.getState().addApprovalRequest("s1", {
        requestId: "toolu_2",
        toolName: "Read",
        input: { file_path: "/tmp/package.json" },
        status: "pending",
      });
    });

    await waitFor(() => {
      const speaks = ttsSocket()
        .sent.map((item) => (typeof item === "string" ? JSON.parse(item) : null))
        .filter((item) => item?.type === "speak");
      expect(speaks[0]?.text).toBe(
        "有 2 个工具审批待处理。第 1 个，共 2 个。需要审批：工具 WebSearch 请求搜索：recent operating systems papers。请说允许、始终允许或拒绝。",
      );
    });

    act(() => {
      useChatStore.getState().updateApprovalStatus("s1", "toolu_1", "approved");
    });

    ttsSocket().emitJson({ type: "finished" });

    await waitFor(() => {
      const speaks = ttsSocket()
        .sent.map((item) => (typeof item === "string" ? JSON.parse(item) : null))
        .filter((item) => item?.type === "speak");
      expect(speaks.map((item) => item.text)).toContain(
        "需要审批：工具 Read 请求操作 tmp/package.json。请说允许、始终允许或拒绝。",
      );
    });
  });

  it("speaks newly visible assistant text before announcing a simultaneous approval", async () => {
    useVoicePilotStore.getState().enable("s1");
    render(<VoicePilotController sessionId="s1" turnIdleMs={1} />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    asrSocket().open();
    ttsSocket().open();
    await waitForListeningReady();

    const assistantText = "我直接用网络搜索查最近几年顶会的 OS 论文与思潮。";
    act(() => {
      useChatStore.getState().appendAssistantText("s1", assistantText);
      useChatStore.getState().markTurnComplete("s1");
      useChatStore.getState().addApprovalRequest("s1", {
        requestId: "toolu_1",
        toolName: "mcp__serper__web_search",
        input: { query: "SOSP 2025 accepted papers operating systems", num: 10 },
        status: "pending",
      });
    });

    await waitFor(() => {
      const speaks = ttsSocket()
        .sent.map((item) => (typeof item === "string" ? JSON.parse(item) : null))
        .filter((item) => item?.type === "speak");
      expect(speaks[0]?.text).toBe(assistantText);
      expect(speaks).toHaveLength(1);
    });

    ttsSocket().emitJson({ type: "finished" });

    await waitFor(() => {
      const speaks = ttsSocket()
        .sent.map((item) => (typeof item === "string" ? JSON.parse(item) : null))
        .filter((item) => item?.type === "speak");
      expect(speaks[1]?.text).toBe(
        "需要审批：工具 mcpserperwebsearch 请求搜索：SOSP 2025 accepted papers operating systems，最多返回 10 条。请说允许、始终允许或拒绝。",
      );
    });
  });

  it("speaks in-progress assistant text before announcing approval when Claude requests a tool before Stop", async () => {
    useVoicePilotStore.getState().enable("s1");
    render(<VoicePilotController sessionId="s1" turnIdleMs={1} />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    asrSocket().open();
    ttsSocket().open();
    await waitForListeningReady();

    const assistantText = "我用网络搜索查一下近年操作系统领域的论文和研究方向。";
    act(() => {
      useChatStore.getState().appendAssistantText("s1", assistantText);
      useChatStore.getState().addApprovalRequest("s1", {
        requestId: "toolu_1",
        toolName: "WebSearch",
        input: { query: "recent operating systems papers research directions" },
        status: "pending",
      });
    });

    await waitFor(() => {
      const speaks = ttsSocket()
        .sent.map((item) => (typeof item === "string" ? JSON.parse(item) : null))
        .filter((item) => item?.type === "speak");
      expect(speaks[0]?.text).toBe(assistantText);
      expect(speaks).toHaveLength(1);
    });

    ttsSocket().emitJson({ type: "finished" });

    await waitFor(() => {
      const speaks = ttsSocket()
        .sent.map((item) => (typeof item === "string" ? JSON.parse(item) : null))
        .filter((item) => item?.type === "speak");
      expect(speaks[1]?.text).toBe(
        "需要审批：工具 WebSearch 请求搜索：recent operating systems papers research directions。请说允许、始终允许或拒绝。",
      );
    });

    act(() => {
      useChatStore.getState().markTurnComplete("s1");
    });
    await flushMicrotasks();
    const speaks = ttsSocket()
      .sent.map((item) => (typeof item === "string" ? JSON.parse(item) : null))
      .filter((item) => item?.type === "speak");
    expect(speaks.map((item) => item.text)).toEqual([
      assistantText,
      "需要审批：工具 WebSearch 请求搜索：recent operating systems papers research directions。请说允许、始终允许或拒绝。",
    ]);
  });

  it("approves pending tools with the short approval voice command after the prompt finishes", async () => {
    useVoicePilotStore.getState().enable("s1");
    render(<VoicePilotController sessionId="s1" turnIdleMs={1} />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    asrSocket().open();
    ttsSocket().open();
    await waitForListeningReady();
    useChatStore.getState().addApprovalRequest("s1", {
      requestId: "toolu_1",
      toolName: "Bash",
      input: { command: "pnpm test" },
      status: "pending",
    });
    await waitFor(() =>
      expect(useVoicePilotStore.getState().bySessionId.s1?.phase).toBe("approval"),
    );

    emitMicSpeechChunk();
    // Capture was stopped for the approval prompt. A stale mic callback cannot approve.
    expect(socketControlTypes(asrSocket())).toEqual([]);

    await waitFor(() => expect(sendEnvelope).not.toHaveBeenCalled());
    expect(sendControl).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(
        ttsSocket().sent.some(
          (item) =>
            typeof item === "string" &&
            JSON.parse(item).type === "speak" &&
            JSON.parse(item).text.includes("允许、始终允许或拒绝"),
        ),
      ).toBe(true),
    );
    ttsSocket().emitJson({ type: "finished" });
    await waitFor(() => expect(createSpeechCapture).toHaveBeenCalledTimes(2));

    // An incomplete transcript must not authorize an action.
    emitMicSpeechChunk();
    speechCaptureCallbacks().onSpeechEnd();
    await waitFor(() => expect(socketControlTypes(asrSocket()).at(-1)).toBe("stop"));
    asrSocket().emitJson({ type: "partial", text: "允许" });
    asrSocket().emitJson({ type: "closed", code: 1000, reason: "done" });
    expect(useChatStore.getState().bySessionId.s1?.messages.some((m) => m.isPartial)).toBe(false);
    expect(sendControl).not.toHaveBeenCalled();

    emitMicSpeechChunk();
    await waitFor(() =>
      expect(socketControlTypes(asrSocket())).toEqual(["start", "stop", "start"]),
    );
    await finishMicSpeech("允许");

    await waitFor(() =>
      expect(sendControl).toHaveBeenCalledWith({
        type: "tool_approve",
        sessionId: "s1",
        payload: { toolId: "toolu_1", whitelistTool: false },
      }),
    );
  });

  it("keeps dynamic approval options on the card instead of mapping a voice allow command", async () => {
    useVoicePilotStore.getState().enable("s1");
    render(<VoicePilotController sessionId="s1" turnIdleMs={1} />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    asrSocket().open();
    ttsSocket().open();
    await waitForListeningReady();
    act(() => {
      useChatStore.getState().addApprovalRequest("s1", {
        requestId: "toolu_dynamic",
        toolName: "AskUserQuestion",
        input: { question: "How should this continue?" },
        options: [
          { optionId: "allow-once", name: "Continue once", kind: "allow_once" },
          { optionId: "reject-once", name: "Stop now", kind: "reject_once" },
        ],
        status: "pending",
      });
    });

    await waitFor(() => {
      expect(useVoicePilotStore.getState().bySessionId.s1?.phase).toBe("approval");
      const spoken = ttsSocket()
        .sent.filter((item): item is string => typeof item === "string")
        .map((item) => JSON.parse(item));
      expect(spoken).toContainEqual(
        expect.objectContaining({
          type: "speak",
          text: "需要审批：工具 AskUserQuestion 请求执行操作。请在页面审批卡中选择一个选项。",
        }),
      );
    });

    ttsSocket().emitJson({ type: "finished" });
    await waitFor(() => expect(createSpeechCapture).toHaveBeenCalledTimes(2));

    emitMicSpeechChunk();
    await finishMicSpeech("允许");

    await waitFor(() => {
      const spoken = ttsSocket()
        .sent.filter((item): item is string => typeof item === "string")
        .map((item) => JSON.parse(item));
      expect(spoken).toContainEqual(
        expect.objectContaining({
          type: "speak",
          text: "当前审批包含多个选项，请在页面审批卡中选择。",
        }),
      );
    });
    expect(sendControl).not.toHaveBeenCalled();
    expect(useChatStore.getState().bySessionId.s1?.pendingApprovals[0]).toMatchObject({
      requestId: "toolu_dynamic",
      status: "pending",
    });
  });

  it("does not turn a voice allow into an answer for a multi-question Cursor prompt", async () => {
    useVoicePilotStore.getState().enable("s1");
    render(<VoicePilotController sessionId="s1" turnIdleMs={1} />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    asrSocket().open();
    ttsSocket().open();
    await waitForListeningReady();
    act(() => {
      useChatStore.getState().addApprovalRequest("s1", {
        requestId: "toolu_questions",
        toolName: "AskUserQuestion",
        input: { question: "How should this continue?" },
        cursorPrompt: {
          type: "ask_question",
          questions: [
            {
              id: "q1",
              prompt: "选哪个框架？",
              options: [{ id: "a", label: "React" }],
            },
            {
              id: "q2",
              prompt: "选哪个语言？",
              options: [{ id: "b", label: "TypeScript" }],
            },
          ],
        },
        status: "pending",
      });
    });

    await waitFor(() => {
      expect(useVoicePilotStore.getState().bySessionId.s1?.phase).toBe("approval");
      const spoken = ttsSocket()
        .sent.filter((item): item is string => typeof item === "string")
        .map((item) => JSON.parse(item));
      expect(spoken).toContainEqual(
        expect.objectContaining({
          type: "speak",
          text: "需要审批：工具 AskUserQuestion 请求执行操作。请在页面审批卡中选择一个选项。",
        }),
      );
    });

    ttsSocket().emitJson({ type: "finished" });
    await waitFor(() => expect(createSpeechCapture).toHaveBeenCalledTimes(2));

    emitMicSpeechChunk();
    await finishMicSpeech("允许");

    await waitFor(() => {
      const spoken = ttsSocket()
        .sent.filter((item): item is string => typeof item === "string")
        .map((item) => JSON.parse(item));
      expect(spoken).toContainEqual(
        expect.objectContaining({
          type: "speak",
          text: "当前有问题需要回答，请在页面卡片中作答。",
        }),
      );
    });
    expect(sendControl).not.toHaveBeenCalled();
    expect(useChatStore.getState().bySessionId.s1?.pendingApprovals[0]).toMatchObject({
      requestId: "toolu_questions",
      status: "pending",
    });
  });

  it("stops approval capture and waits for formal turn completion before listening again", async () => {
    const firstStop = vi.fn().mockResolvedValue(undefined);
    const approvalStop = vi.fn().mockResolvedValue(undefined);
    createSpeechCapture
      .mockResolvedValueOnce(speechCaptureResult(firstStop))
      .mockResolvedValueOnce(speechCaptureResult(approvalStop))
      .mockResolvedValue(speechCaptureResult());
    useVoicePilotStore.getState().enable("s1");
    render(<VoicePilotController sessionId="s1" turnIdleMs={1} />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    asrSocket().open();
    ttsSocket().open();
    await waitForListeningReady();
    act(() => {
      useChatStore.getState().addApprovalRequest("s1", {
        requestId: "toolu_1",
        toolName: "Bash",
        input: { command: "pnpm test" },
        status: "pending",
      });
    });
    await waitFor(() =>
      expect(useVoicePilotStore.getState().bySessionId.s1?.phase).toBe("approval"),
    );
    ttsSocket().emitJson({ type: "finished" });
    await waitFor(() => expect(createSpeechCapture).toHaveBeenCalledTimes(2));

    emitMicSpeechChunk();
    await finishMicSpeech("拒绝");

    await waitFor(() =>
      expect(sendControl).toHaveBeenCalledWith({
        type: "tool_deny",
        sessionId: "s1",
        payload: { toolId: "toolu_1" },
      }),
    );
    await waitFor(() => expect(approvalStop).toHaveBeenCalledTimes(1));
    act(() => {
      useChatStore.getState().updateApprovalStatus("s1", "toolu_1", "denied");
      useSessionStore.getState().updateSessionState("s1", "idle");
    });
    await flushMicrotasks();

    expect(useVoicePilotStore.getState().bySessionId.s1?.phase).toBe("waiting");
    expect(createSpeechCapture).toHaveBeenCalledTimes(2);

    act(() => {
      useChatStore.getState().markTurnComplete("s1");
    });
    await waitFor(() => {
      expect(useVoicePilotStore.getState().bySessionId.s1?.phase).toBe("listening");
      expect(createSpeechCapture).toHaveBeenCalledTimes(3);
    });
  });

  it("always-approves pending tools with the voice command after the prompt finishes", async () => {
    useVoicePilotStore.getState().enable("s1");
    render(<VoicePilotController sessionId="s1" turnIdleMs={1} />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    asrSocket().open();
    ttsSocket().open();
    await waitForListeningReady();
    useChatStore.getState().addApprovalRequest("s1", {
      requestId: "toolu_1",
      toolName: "Write",
      input: { file_path: "/tmp/a", content: "a" },
      status: "pending",
    });
    await waitFor(() =>
      expect(useVoicePilotStore.getState().bySessionId.s1?.phase).toBe("approval"),
    );
    ttsSocket().emitJson({ type: "finished" });
    await waitFor(() => expect(createSpeechCapture).toHaveBeenCalledTimes(2));

    emitMicSpeechChunk();
    await finishMicSpeech("始终允许");

    await waitFor(() =>
      expect(sendControl).toHaveBeenCalledWith({
        type: "tool_approve",
        sessionId: "s1",
        payload: { toolId: "toolu_1", whitelistTool: true },
      }),
    );
  });

  it("keeps approval pending and explains the valid responses after unrelated speech", async () => {
    useVoicePilotStore.getState().enable("s1");
    render(<VoicePilotController sessionId="s1" turnIdleMs={1} />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    asrSocket().open();
    ttsSocket().open();
    await waitForListeningReady();
    useChatStore.getState().addApprovalRequest("s1", {
      requestId: "toolu_1",
      toolName: "Bash",
      input: { command: "pnpm test" },
      status: "pending",
    });
    await waitFor(() =>
      expect(useVoicePilotStore.getState().bySessionId.s1?.phase).toBe("approval"),
    );
    ttsSocket().emitJson({ type: "finished" });
    await waitFor(() => expect(createSpeechCapture).toHaveBeenCalledTimes(2));

    emitMicSpeechChunk();
    await finishMicSpeech("我还没想好");

    await waitFor(() => {
      const spoken = ttsSocket()
        .sent.filter((item): item is string => typeof item === "string")
        .map((item) => JSON.parse(item));
      expect(spoken).toContainEqual(
        expect.objectContaining({
          type: "speak",
          text: "当前正在等待审批，请说允许、始终允许或拒绝。",
        }),
      );
    });
    expect(sendEnvelope).not.toHaveBeenCalled();
    expect(sendControl).not.toHaveBeenCalled();
    expect(useChatStore.getState().bySessionId.s1?.pendingApprovals[0]).toMatchObject({
      requestId: "toolu_1",
      status: "pending",
    });
  });

  it("stays waiting when an externally resolved approval clears while the agent is busy", async () => {
    const firstStop = vi.fn();
    const secondStop = vi.fn();
    const thirdStop = vi.fn();
    createSpeechCapture
      .mockResolvedValueOnce(speechCaptureResult(firstStop))
      .mockResolvedValueOnce(speechCaptureResult(secondStop))
      .mockResolvedValueOnce(speechCaptureResult(thirdStop));
    useVoicePilotStore.getState().enable("s1");
    render(<VoicePilotController sessionId="s1" turnIdleMs={1} />);
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    asrSocket().open();
    ttsSocket().open();
    await waitForListeningReady();

    act(() => {
      useChatStore.getState().addApprovalRequest("s1", {
        requestId: "toolu_1",
        toolName: "Read",
        input: { file_path: "/tmp/package.json" },
        status: "pending",
      });
    });
    await waitFor(() =>
      expect(useVoicePilotStore.getState().bySessionId.s1).toMatchObject({
        phase: "approval",
        approvalRequestId: "toolu_1",
      }),
    );
    ttsSocket().emitJson({ type: "finished" });
    await waitFor(() => expect(createSpeechCapture).toHaveBeenCalledTimes(2));

    act(() => {
      useSessionStore.getState().updateSessionState("s1", "working");
      useChatStore.getState().updateApprovalStatus("s1", "toolu_1", "approved");
    });

    await waitFor(() =>
      expect(useVoicePilotStore.getState().bySessionId.s1).toMatchObject({
        phase: "waiting",
        approvalRequestId: null,
      }),
    );
    await waitFor(() => expect(secondStop).toHaveBeenCalledTimes(1));
    expect(createSpeechCapture).toHaveBeenCalledTimes(2);

    act(() => {
      useSessionStore.getState().updateSessionState("s1", "idle");
    });

    await waitFor(() => {
      expect(useVoicePilotStore.getState().bySessionId.s1?.phase).toBe("listening");
      expect(createSpeechCapture).toHaveBeenCalledTimes(3);
    });
  });

  it("upserts a user partial bubble while ASR partial text streams", async () => {
    useVoicePilotStore.getState().enable("s1");
    render(<VoicePilotController sessionId="s1" turnIdleMs={10000} />);

    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    asrSocket().open();
    ttsSocket().open();
    await waitForListeningReady();

    emitMicSpeechChunk();
    asrSocket().emitJson({ type: "partial", text: "你好" });
    await waitFor(() => {
      const messages = useChatStore.getState().bySessionId.s1?.messages ?? [];
      const partial = messages.find((m) => m.isPartial && m.role === "user");
      expect(partial?.text).toBe("你好");
    });

    asrSocket().emitJson({ type: "partial", text: "你好世界" });
    await waitFor(() => {
      const messages = useChatStore.getState().bySessionId.s1?.messages ?? [];
      const partial = messages.find((m) => m.isPartial && m.role === "user");
      expect(partial).toMatchObject({ text: "你好世界", inputMethod: "voice" });
    });
    expect(sendEnvelope).not.toHaveBeenCalled();
  });

  it("commits the partial bubble in place when the turn submits", async () => {
    useVoicePilotStore.getState().enable("s1");
    render(<VoicePilotController sessionId="s1" turnIdleMs={50} />);

    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    asrSocket().open();
    ttsSocket().open();
    await waitForListeningReady();

    emitMicSpeechChunk();
    asrSocket().emitJson({ type: "partial", text: "请检查" });
    await flushMicrotasks();
    const partialBefore = useChatStore
      .getState()
      .bySessionId.s1?.messages.find((m) => m.isPartial && m.role === "user");
    expect(partialBefore).toBeDefined();
    const partialId = partialBefore!.id;

    await finishMicSpeech("请检查项目状态");
    await waitFor(() => expect(sendEnvelope).toHaveBeenCalledTimes(1));

    expect(sendEnvelope.mock.calls[0][0]).toMatchObject({
      type: "user_input",
      payload: { text: "请检查项目状态", messageId: partialId },
    });
    const commit = useChatStore.getState().bySessionId.s1?.messages.find((m) => m.id === partialId);
    expect(commit).toMatchObject({
      role: "user",
      isPartial: false,
      inputMethod: "voice",
      text: "请检查项目状态",
    });
    const partialAfter =
      useChatStore
        .getState()
        .bySessionId.s1?.messages.filter((m) => m.isPartial && m.role === "user") ?? [];
    expect(partialAfter).toHaveLength(0);
  });

  it("ignores late ASR partials after a voice turn has been submitted", async () => {
    useVoicePilotStore.getState().enable("s1");
    render(<VoicePilotController sessionId="s1" turnIdleMs={1} />);

    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    const asr = asrSocket();
    asr.open();
    ttsSocket().open();
    await waitForListeningReady();

    emitMicSpeechChunk();
    await finishMicSpeech("嗯。");
    await waitFor(() => expect(sendEnvelope).toHaveBeenCalledTimes(1));
    expect(useVoicePilotStore.getState().bySessionId.s1?.phase).toBe("waiting");

    asr.emitJson({ type: "partial", text: "我最近在忙着写一个操作系统。" });
    await Promise.resolve();

    const partials =
      useChatStore
        .getState()
        .bySessionId.s1?.messages.filter((m) => m.role === "user" && m.isPartial) ?? [];
    expect(partials).toHaveLength(0);
  });

  it("submits pause as ordinary agent text", async () => {
    useVoicePilotStore.getState().enable("s1");
    render(<VoicePilotController sessionId="s1" turnIdleMs={1} />);

    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    asrSocket().open();
    ttsSocket().open();
    await waitForListeningReady();

    emitMicSpeechChunk();
    await finishMicSpeech("暂停");

    await waitFor(() => expect(sendEnvelope).toHaveBeenCalledTimes(1));
    expect(sendEnvelope.mock.calls[0]?.[0]).toMatchObject({ payload: { text: "暂停" } });
  });

  it("records repeat routing, replays the last response, and does not submit agent text", async () => {
    useVoicePilotStore.getState().enable("s1");
    render(<VoicePilotController sessionId="s1" turnIdleMs={1} />);

    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    asrSocket().open();
    const tts = ttsSocket();
    tts.open();
    await waitForListeningReady();
    useVoicePilotStore.getState().setLastSpokenText("s1", "上一条回复");

    emitMicSpeechChunk();
    await finishMicSpeech("再说一遍");

    await waitFor(() =>
      expect(
        tts.sent
          .filter((item): item is string => typeof item === "string")
          .map((item) => JSON.parse(item))
          .some((item) => item.type === "speak" && item.text === "上一条回复"),
      ).toBe(true),
    );
    expect(sendEnvelope).not.toHaveBeenCalled();
    expect(getVoicePilotDiagnostics()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          scope: "runtime",
          event: "voice-command-routed",
          details: { command: "repeat" },
        }),
      ]),
    );
  });

  it("mirrors machine phase through listening → waiting → speaking → waiting → listening", async () => {
    useVoicePilotStore.getState().enable("s1");
    render(<VoicePilotController sessionId="s1" turnIdleMs={1} />);

    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    asrSocket().open();
    ttsSocket().open();
    await waitForListeningReady();
    await waitFor(() =>
      expect(useVoicePilotStore.getState().bySessionId.s1?.phase).toBe("listening"),
    );

    emitMicSpeechChunk();
    await finishMicSpeech("请检查项目状态");

    await waitFor(() =>
      expect(useVoicePilotStore.getState().bySessionId.s1?.phase).toBe("waiting"),
    );

    const beforeReplySequence = getVoicePilotDiagnostics().at(-1)?.sequence ?? 0;
    act(() => {
      useChatStore.getState().appendAssistantText("s1", "好的。");
      useChatStore.getState().markTurnComplete("s1");
    });

    await waitFor(() =>
      expect(useVoicePilotStore.getState().bySessionId.s1?.phase).toBe("speaking"),
    );
    const replyTransitions = getVoicePilotDiagnostics()
      .filter(
        (event) =>
          event.sequence > beforeReplySequence &&
          event.scope === "state-machine" &&
          event.event === "transition",
      )
      .map((event) => event.details?.input);
    expect(replyTransitions).toContain("assistantTextReady");
    expect(replyTransitions).not.toContain("agentBecameIdle");

    ttsSocket().emitJson({ type: "finished" });
    await waitFor(() =>
      expect(useVoicePilotStore.getState().bySessionId.s1?.phase).toBe("waiting"),
    );

    act(() => {
      useSessionStore.getState().updateSessionState("s1", "idle");
    });
    await waitFor(() =>
      expect(useVoicePilotStore.getState().bySessionId.s1?.phase).toBe("listening"),
    );
  });
});
