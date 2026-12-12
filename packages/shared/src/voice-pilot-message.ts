// Preserve the existing Voice Pilot IDs so older strict user_input parsers
// continue to accept voice turns while clients and proxies upgrade separately.
export function voicePilotMessageId(sessionId: string, timestamp: number): string {
  return `${sessionId}-voice-user-${timestamp}`;
}

export function isVoicePilotMessage(sessionId: string, messageId?: string): boolean {
  const prefix = `${sessionId}-voice-user-`;
  return (
    !!messageId && messageId.startsWith(prefix) && /^\d+$/.test(messageId.slice(prefix.length))
  );
}
