import { sanitizeProviderErrorTail } from "./codex-session-conflict.js";

// Only local validation messages are safe to display verbatim. CLI diagnostics
// can include command input, file paths and credentials.
export class SessionControlError extends Error {}

export function sessionControlErrorMessage(error: unknown): string {
  if (error instanceof SessionControlError) return error.message;
  return (
    sanitizeProviderErrorTail(error instanceof Error ? error.message : String(error)) ||
    "操作失败，请重试"
  );
}
