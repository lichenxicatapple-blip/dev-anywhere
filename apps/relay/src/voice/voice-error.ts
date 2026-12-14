import type { VoiceRealtimeServerMessage } from "@dev-anywhere/shared";

type VoiceErrorCode = NonNullable<
  Extract<VoiceRealtimeServerMessage, { type: "error" }>["errorCode"]
>;

const messages: Record<VoiceErrorCode, string> = {
  not_configured: "请先配置火山引擎 App ID 和 Access Token",
  auth_failed: "豆包实时语音鉴权失败，请检查 App ID、Access Token 和资源权限",
  connection_lost: "豆包实时语音连接已断开",
  upstream_error: "豆包实时语音服务异常，请稍后重试",
};

// Only locally authored diagnostics may cross the Relay boundary. Provider errors may echo headers.
export class VoiceError extends Error {
  constructor(
    readonly code: VoiceErrorCode,
    message = messages[code],
    readonly reason?: string,
  ) {
    super(message);
  }

  get recoverable(): boolean {
    return this.code === "connection_lost" || this.code === "upstream_error";
  }
}
