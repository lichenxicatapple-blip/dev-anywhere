import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

export function command(bin, args, options = {}) {
  return execFileSync(bin, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 8 * 1024 * 1024,
    ...options,
  });
}

export function retryAfter(value, now = Date.now()) {
  if (!value) return 0;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  return Math.max(0, Date.parse(value) - now) || 0;
}

export function transient(error) {
  const detail = `${error.code ?? ""} ${error.message} ${error.stderr ?? ""}`;
  if (
    /permission denied|authentication failed|certificate|host key verification|protected branch|pre-receive hook|non-fast-forward|\[rejected\]/i.test(
      detail,
    )
  )
    return false;
  if (error.httpStatus >= 400) return error.httpStatus === 429 || error.httpStatus >= 500;
  return /\bEOF\b|ECONNRESET|ETIMEDOUT|EAI_AGAIN|EPIPE|UND_ERR_SOCKET|connection (?:reset|timed out|closed)|timed? ?out|remote end hung up|could not resolve host|HTTP(?:\/\S+)? (?:429|5\d\d)|error: (?:429|5\d\d)|\bE(?:429|5\d\d)\b|curl (?:18|28|52|56|92)\b|\bempty reply from server\b|socket hang up/i.test(
    detail,
  );
}

// Callers with side effects must reconcile remote state inside each attempt.
export async function retryNetwork(
  label,
  operation,
  {
    sleep = delay,
    random = Math.random,
    deadline = Infinity,
    now = Date.now,
    signal,
    retries = 3,
  } = {},
) {
  const delays = [1000, 3000, 8000];
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    const remaining = deadline - now();
    if (remaining <= 0) throw new Error(`${label} exceeded its deadline`);
    try {
      return await operation(Math.min(30000, remaining), attempt);
    } catch (error) {
      if (attempt >= retries || attempt >= delays.length || !transient(error)) throw error;
      const wait = Math.max(delays[attempt] + Math.floor(random() * 500), error.retryAfterMs ?? 0);
      if (now() + wait >= deadline) throw error;
      console.warn(`[release] ${label} transient failure. Retry ${attempt + 1}/3 in ${wait}ms`);
      await sleep(wait, undefined, { signal });
    }
  }
}

export function githubRead(path, options = {}) {
  return retryNetwork(
    "GitHub API",
    (timeout) => {
      let raw;
      try {
        raw = command("gh", ["api", "--hostname", "github.com", "--include", path], { timeout });
      } catch (error) {
        const headers = String(error.stdout ?? "").split(/\r?\n\r?\n/, 1)[0];
        const status =
          /^HTTP\/[\d.]+ (\d{3})/m.exec(headers)?.[1] ?? /\(HTTP (\d{3})\)/.exec(error.stderr)?.[1];
        if (status) error.httpStatus = Number(status);
        error.retryAfterMs = retryAfter(/^retry-after:\s*(.*)$/im.exec(headers)?.[1]?.trim());
        throw error;
      }
      const body = raw.replace(/^HTTP\/[\s\S]*?\r?\n\r?\n/, "");
      try {
        return JSON.parse(body);
      } catch (error) {
        // A proxy can truncate even a 200 response without a nonzero gh exit.
        throw new Error("Unexpected EOF or malformed GitHub response", { cause: error });
      }
    },
    options,
  );
}
