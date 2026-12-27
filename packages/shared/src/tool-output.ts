// The same path handles native history, live tool results and compact summaries.
// Keep the work bounded even if a provider returns an entire terminal transcript.
/* eslint-disable no-control-regex -- these expressions intentionally strip terminal controls. */
const CSI = /\x1b\[[0-?]*[ -/]*[@-~]/gu;
const OSC = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\|$)/gu;
const CONTROLS = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/gu;
/* eslint-enable no-control-regex */
const CREDENTIAL =
  /((?:(?:[\w.-]{1,64}[-_.])?(?:api[-_]?key|password|passwd|token|secret|access[-_]?key|private[-_]?key|authorization|credential|signature)|--(?:pass|key|auth))["']?(?:[ \t]*[:=]\s*|[ \t]+)(?:(?:bearer|basic)\s+)?)(?:"(?:\\.|[^"\\])*(?:"|$)|'(?:\\.|[^'\\])*(?:'|$)|[^\s'"&,;]+)/giu;

export function redactToolText(text: string): string {
  return text
    .replace(OSC, "")
    .replace(CSI, "")
    .replace(/\r\n?/gu, "\n")
    .replace(CONTROLS, "")
    .replace(
      /-----BEGIN [^-\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\n]*PRIVATE KEY-----|$)/gu,
      "[redacted]",
    )
    .replace(/(\b(?:set-cookie|cookie)\s*:\s*)[^\n]*/giu, "$1[redacted]")
    .replace(/([a-z][a-z\d+.-]{0,31}:\/\/)[^/\s@]+@/giu, "$1[redacted]@")
    .replace(
      /\b(Bearer|Basic)\s+(?:"[^"\n]*(?:"|$)|'[^'\n]*(?:'|$)|[^\s";',]+)/giu,
      "$1 [redacted]",
    )
    .replace(/\b(?:sk-[\w-]{16,}|gh[pousr]_[\w]{20,}|github_pat_[\w]{20,})\b/gu, "[redacted]")
    .replace(CREDENTIAL, "$1[redacted]");
}

function errorText(value: unknown, depth = 0): string {
  if (typeof value === "string") return value.slice(0, 8192);
  if (!value || typeof value !== "object" || depth > 3) return "";
  if (Array.isArray(value)) {
    // Only text blocks, never images, tool arguments, answers or unrelated JSON.
    return value
      .slice(0, 16)
      .flatMap((block) => {
        if (block?.type !== "text" && block?.type !== "content") return [];
        return errorText(block, depth + 1);
      })
      .filter(Boolean)
      .join("\n")
      .slice(0, 8192);
  }
  const item = value as Record<string, unknown>;
  if (item.type === "text") return typeof item.text === "string" ? item.text.slice(0, 8192) : "";
  if (item.type === "content") return errorText(item.content, depth + 1);
  if (item.type === "error-text") return errorText(item.value, depth + 1);
  for (const key of ["error", "stderr", "message"] as const) {
    const text = errorText(item[key], depth + 1);
    if (text) return text;
  }
  return "";
}

export function toolErrorOutput(value: unknown): string | undefined {
  const text = redactToolText(errorText(value)).trim();
  if (!text || /^(?:failed|cancell?ed|declined|interrupted)$/iu.test(text)) return;
  // Limit both wire bytes and UTF-16 units without splitting a surrogate pair.
  const bytes = new TextEncoder().encode(text);
  if (bytes.length <= 2048) return text;
  return new TextDecoder().decode(bytes.subarray(0, 2045), { stream: true }) + "…";
}
