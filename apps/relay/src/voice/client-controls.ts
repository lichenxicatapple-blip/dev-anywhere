import { ControlErrorCode, type RelayControlMessage } from "@dev-anywhere/shared";
import type { Logger } from "@dev-anywhere/shared/logger";
import { WebSocket } from "ws";
import type { VoiceConfigStore } from "./config-store.js";
import type { VoiceProvider } from "./provider.js";
import { VoiceError } from "./voice-error.js";

export function handleVoiceConfigControl(
  msg: RelayControlMessage,
  ws: WebSocket,
  store: VoiceConfigStore,
  logger: Logger,
  provider: VoiceProvider,
): boolean {
  function send(response: RelayControlMessage): void {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(response));
  }

  function failure(error: unknown, fallback: string) {
    const reason = error instanceof VoiceError ? error.message : fallback;
    logger.warn({ type: msg.type, reason }, "Voice configuration request failed");
    return { success: false, errorCode: ControlErrorCode.UNKNOWN, error: reason };
  }

  switch (msg.type) {
    case "voice_config_request":
      send({ type: "voice_config_response", requestId: msg.requestId, config: store.read() });
      return true;
    case "voice_config_update": {
      const response = { type: "voice_config_update_response", requestId: msg.requestId } as const;
      try {
        send({ ...response, success: true, config: store.update(msg.config) });
      } catch (error) {
        send({ ...response, ...failure(error, "语音配置保存失败") });
      }
      return true;
    }
    case "voice_capabilities_request":
    case "voice_config_test": {
      const controller = new AbortController();
      const cancel = () => controller.abort();
      ws.once("close", cancel);
      void (async () => {
        try {
          const config = store.readSecret(msg.config);
          if (msg.type === "voice_capabilities_request") {
            const capabilities = await provider.readCapabilities(config, controller.signal);
            send({ type: "voice_capabilities_response", requestId: msg.requestId, capabilities });
            return;
          }
          const result = await provider.testConfig(config, controller.signal);
          send({
            type: "voice_config_test_response",
            requestId: msg.requestId,
            success: true,
            audioBase64: result.audio.toString("base64"),
            audioSampleRate: result.sampleRate,
            audioEncoding: "pcm_s16le",
            transcript: result.transcript,
          });
        } catch (error) {
          if (controller.signal.aborted) return;
          if (msg.type === "voice_capabilities_request") {
            send({
              type: "voice_capabilities_response",
              requestId: msg.requestId,
              ...failure(error, "音色列表获取失败"),
            });
          } else {
            send({
              type: "voice_config_test_response",
              requestId: msg.requestId,
              ...failure(error, "豆包语音测试失败"),
            });
          }
        } finally {
          ws.off("close", cancel);
        }
      })();
      return true;
    }
    default:
      return false;
  }
}
