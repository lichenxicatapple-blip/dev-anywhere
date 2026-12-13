import { getRelayClientToken } from "@/lib/relay-client-token";

export function toVoiceWsUrl(path: "/voice/asr" | "/voice/tts" | "/voice/speaker"): string {
  const base = new URL(path, window.location.origin);
  base.protocol = base.protocol === "https:" ? "wss:" : "ws:";
  const token = getRelayClientToken();
  if (token) base.searchParams.set("token", token);
  return base.toString();
}
