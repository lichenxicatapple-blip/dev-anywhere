export function toVoiceWsUrl(path: "/voice/realtime" | "/voice/asr"): string {
  const base = new URL(path, window.location.origin);
  base.protocol = base.protocol === "https:" ? "wss:" : "ws:";
  return base.toString();
}
