import {
  VoiceRealtimeServerMessageSchema,
  type VoiceRealtimeClientMessage,
  type VoiceRealtimeServerMessage,
} from "@dev-anywhere/shared";
import { toVoiceWsUrl } from "./voice-ws-url";

interface TransportOptions {
  sessionId: string;
  sessionTitle?: string;
  onMessage(message: VoiceRealtimeServerMessage): void;
  onAudio(pcm: Uint8Array): void;
  onError(message: string): void;
}

// Only a handshake failure can select the legacy Nginx route. Retrying a live
// dialogue could duplicate an agent command or replay microphone data.
export function connectRealtimeVoice(options: TransportOptions) {
  let current: WebSocket | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let paused = false;
  let waitingForReady: (() => void) | undefined;

  function send(message: VoiceRealtimeClientMessage | Uint8Array): boolean {
    // A pause can precede both the browser socket opening and the first ASR ready.
    if ("type" in message && (message.type === "pause" || message.type === "resume")) {
      paused = message.type === "pause";
      if (waitingForReady) {
        clearTimeout(timer);
        if (!paused) timer = setTimeout(waitingForReady, 20000);
      }
    }
    if (!current || current.readyState !== WebSocket.OPEN) return false;
    try {
      if (message instanceof Uint8Array) {
        // Drop stale microphone frames rather than building seconds of latency.
        if (current.bufferedAmount > 32000) return false;
        current.send(message);
      } else current.send(JSON.stringify(message));
      return true;
    } catch {
      if (!stopped) options.onError("实时语音发送失败，请重试");
      return false;
    }
  }

  function close() {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    const socket = current;
    send({ type: "stop" });
    current = undefined;
    socket?.close();
  }

  function connect(path: "/voice/realtime" | "/voice/asr") {
    if (stopped) return;
    let opened = false;
    let socket: WebSocket;
    function failed() {
      if (stopped || socket !== current) return;
      clearTimeout(timer);
      current = undefined;
      socket?.close();
      if (!opened && path === "/voice/realtime") connect("/voice/asr");
      else options.onError(opened ? "实时语音连接已断开，请重试" : "无法连接实时语音服务，请重试");
    }
    try {
      socket = new WebSocket(toVoiceWsUrl(path));
    } catch {
      failed();
      return;
    }
    current = socket;
    socket.binaryType = "arraybuffer";
    timer = setTimeout(failed, 10000);
    socket.onopen = () => {
      if (socket !== current) return;
      opened = true;
      clearTimeout(timer);
      waitingForReady = failed;
      if (
        !send({ type: "start", sessionId: options.sessionId, sessionTitle: options.sessionTitle })
      )
        return;
      if (paused) send({ type: "pause" });
      else timer = setTimeout(failed, 20000);
    };
    socket.onclose = socket.onerror = failed;
    socket.onmessage = ({ data }) => {
      if (socket !== current || !opened) return;
      if (data instanceof ArrayBuffer) {
        if (data.byteLength && !(data.byteLength % 2)) options.onAudio(new Uint8Array(data));
        return;
      }
      if (typeof data !== "string") return;
      let json: unknown;
      try {
        json = JSON.parse(data);
      } catch {
        return;
      }
      const parsed = VoiceRealtimeServerMessageSchema.safeParse(json);
      if (!parsed.success) return;
      if (parsed.data.type === "ready") {
        clearTimeout(timer);
        waitingForReady = undefined;
      }
      options.onMessage(parsed.data);
    };
  }

  connect("/voice/realtime");
  return { send, close };
}
