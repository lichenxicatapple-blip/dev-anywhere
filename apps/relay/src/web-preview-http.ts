import {
  STATUS_CODES,
  validateHeaderName,
  validateHeaderValue,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { Duplex } from "node:stream";
import type { WebPreviewRelayMode } from "@dev-anywhere/shared";
import { secure } from "./identity/admission.js";
import type { PreviewChannel, PreviewRequest, PreviewResponse } from "./preview-transport.js";

export interface PreviewOrigin {
  url: URL;
  mode: WebPreviewRelayMode;
  cookieName: string;
}

export function parsePreviewOrigin(input: string): PreviewOrigin {
  const url = new URL(input);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    (url.protocol !== "https:" && !(loopback && url.protocol === "http:")) ||
    url.username ||
    url.password ||
    url.href !== url.origin + "/" ||
    (url.port === "0" && !loopback)
  )
    throw new Error("PREVIEW_ORIGINS must contain HTTPS origins or loopback HTTP origins");
  const slot = !url.port && url.protocol === "https:" && /^(p\d+)\.preview\./u.exec(url.hostname);
  const key = slot ? slot[1] : url.port || (url.protocol === "https:" ? "443" : "80");
  return {
    url,
    mode: slot ? "subdomain" : "port",
    cookieName: (url.protocol === "https:" ? "__Host-da-pv-" : "da-pv-") + key,
  };
}

export function requestOrigin(
  req: IncomingMessage,
  origins: PreviewOrigin[],
): PreviewOrigin | undefined {
  const scheme = secure(req) ? "https:" : "http:";
  const host = req.headers.host?.toLowerCase();
  return origins.find(
    ({ url }) =>
      url.protocol === scheme &&
      (url.host === host ||
        (!url.port && host === url.host + (scheme === "https:" ? ":443" : ":80"))),
  );
}

export function validEntryPath(path: string): boolean {
  // Reject authority references, backslashes, control characters and normalization to //.
  if (!/^\/(?!\/)[!-~]*$/u.test(path) || path.includes("\\")) return false;
  const url = new URL(path, "https://preview.invalid");
  return url.origin === "https://preview.invalid" && !url.pathname.startsWith("//");
}

const hopHeaders = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);
const reservedCookie = /^(?:__Host-da-|da-pv-|da_session)/iu;

function appCookie(cookie: string): boolean {
  const name = cookie.slice(0, cookie.indexOf("=")).trim();
  return cookie.includes("=") && !!name && !reservedCookie.test(name);
}

function connectionHeaders(value: string | string[] | undefined): Set<string> {
  return new Set(
    String(value ?? "")
      .toLowerCase()
      .split(",")
      .map((name) => name.trim()),
  );
}

function leaseCookiePrefix(leaseId: string): string {
  return "__dapv_" + leaseId.replace(/[^A-Za-z0-9]/gu, "x").slice(0, 12) + "_";
}

function requestHeaders(
  req: IncomingMessage,
  origin: PreviewOrigin,
  leaseId: string,
): PreviewRequest["headers"] {
  const headers: PreviewRequest["headers"] = Object.create(null);
  const excluded = connectionHeaders(req.headers.connection);
  const cookiePrefix = leaseCookiePrefix(leaseId);
  for (const [name, value] of Object.entries(req.headers)) {
    if (
      value === undefined ||
      excluded.has(name) ||
      hopHeaders.has(name) ||
      name.startsWith("x-forwarded-") ||
      name === "forwarded" ||
      name === "x-real-ip" ||
      name === "x-proxy-ticket" ||
      name === "x-desktop-ticket" ||
      name === "expect"
    )
      continue;
    if (name === "cookie") {
      // Reusable subdomain slots scope app cookies to the active lease prefix so a
      // subsequent project reusing p1..p8 never inherits prior HttpOnly cookies.
      if (origin.mode === "subdomain") {
        const filtered = String(value)
          .split(";")
          .map((pair) => pair.trim())
          .filter((pair) => pair.startsWith(cookiePrefix))
          .map((pair) => pair.slice(cookiePrefix.length))
          .filter(appCookie)
          .join("; ");
        if (filtered) headers.cookie = filtered;
      }
      continue;
    }
    headers[name] = value;
  }
  const { url } = origin;
  headers.host = url.host;
  headers["x-forwarded-host"] = url.host;
  headers["x-forwarded-proto"] = url.protocol.slice(0, -1);
  headers["x-forwarded-port"] = url.port || (url.protocol === "https:" ? "443" : "80");
  return headers;
}

function responseHeaders(
  source: PreviewResponse["headers"],
  origin: PreviewOrigin,
  leaseId: string,
) {
  const headers: PreviewResponse["headers"] = Object.create(null);
  const excluded = connectionHeaders(source.connection);
  const cookiePrefix = leaseCookiePrefix(leaseId);
  for (const [rawName, value] of Object.entries(source)) {
    const name = rawName.toLowerCase();
    if (
      hopHeaders.has(name) ||
      excluded.has(name) ||
      name === "clear-site-data" ||
      name === "alt-svc" ||
      name.startsWith("x-accel-") ||
      name === "set-cookie2"
    )
      continue;
    validateHeaderName(name);
    for (const item of [value].flat()) validateHeaderValue(name, item);
    if (name === "set-cookie") {
      if (origin.mode === "subdomain") {
        const safe = [value]
          .flat()
          .map((cookie) => cookie.trimStart())
          .filter((cookie) => appCookie(cookie) && !/;\s*domain\s*=/iu.test(cookie))
          .map((cookie) => cookiePrefix + cookie);
        if (safe.length) headers[name] = safe;
      }
      continue;
    }
    headers[name] = value;
  }
  headers["cache-control"] = "private, no-store";
  return headers;
}

export type PreviewDestination =
  | { response: ServerResponse; socket?: never }
  | { socket: Duplex; head: Buffer; response?: never };

export function rejectPreview(target: PreviewDestination, status: number): void {
  if (target.socket) {
    target.socket.end(
      "HTTP/1.1 " +
        status +
        " " +
        STATUS_CODES[status] +
        "\r\nConnection: close\r\nCache-Control: no-store\r\nContent-Length: 0\r\n\r\n",
    );
  } else if (target.response.headersSent) {
    target.response.destroy();
  } else {
    // A rejected upload doesn't have a stream idle timer to bound its remaining body.
    if (!target.response.req.complete) target.response.shouldKeepAlive = false;
    target.response.writeHead(status, { "Cache-Control": "no-store" }).end();
  }
}

export function forwardPreview(
  channel: PreviewChannel,
  streamId: number,
  leaseId: string,
  origin: PreviewOrigin,
  req: IncomingMessage,
  target: PreviewDestination,
): Duplex | undefined {
  const path = req.url ?? "/";
  if (
    !path.startsWith("/") ||
    path.includes("\\") ||
    (target.socket && (req.method !== "GET" || req.headers.upgrade?.toLowerCase() !== "websocket"))
  ) {
    rejectPreview(target, 400);
    return;
  }
  const stream = channel.open(streamId);
  if (!stream) {
    rejectPreview(target, 503);
    return;
  }
  const timeout = setTimeout(() => stream.destroy(), 60_000).unref();
  let answered = false;
  let uploadEnded = Boolean(target.socket || req.complete);
  stream.on("activity", () => {
    if (!answered) timeout.refresh();
  });
  if (!uploadEnded) {
    req.on("data", () => timeout.refresh());
    req.once("end", () => {
      uploadEnded = true;
      if (answered) clearTimeout(timeout);
    });
  }
  const cancel = () => stream.destroy();
  const client = target.socket ?? target.response;
  client.once("close", cancel);
  client.once("error", cancel);
  req.once("aborted", cancel);
  req.once("error", cancel);
  stream.once("close", () => {
    clearTimeout(timeout);
    if (client.destroyed || client.writableEnded) return;
    if (!answered) rejectPreview(target, 502);
    else client.destroy();
  });
  stream.once("response", ({ status, headers }: PreviewResponse) => {
    if (uploadEnded) clearTimeout(timeout);
    else timeout.refresh();
    if (stream.destroyed || client.destroyed) return;
    try {
      const filtered = responseHeaders(headers, origin, leaseId);
      if (target.socket) {
        if (status !== 101) {
          rejectPreview(target, status >= 400 ? status : 502);
          stream.destroy();
          return;
        }
        const lines = [
          "HTTP/1.1 101 Switching Protocols",
          "Connection: Upgrade",
          "Upgrade: websocket",
        ];
        for (const [name, value] of Object.entries(filtered)) {
          if (name === "content-length") continue;
          for (const item of [value].flat()) lines.push(name + ": " + item);
        }
        target.socket.write(lines.join("\r\n") + "\r\n\r\n", "latin1");
        // Both upgrade heads contain bytes already removed from the socket by Node.
        if (target.head.length) stream.write(target.head);
        target.socket.pipe(stream);
        stream.pipe(target.socket);
      } else {
        if (status < 200) return void stream.destroy();
        target.response.writeHead(status, filtered);
        target.response.flushHeaders();
        stream.pipe(target.response);
      }
      answered = true;
    } catch {
      stream.destroy();
    }
  });
  channel.send({
    type: "request",
    leaseId,
    streamId,
    path,
    method: req.method ?? "GET",
    headers: requestHeaders(req, origin, leaseId),
    upgrade: !!target.socket,
  });
  if (!target.socket) req.pipe(stream);
  return stream;
}
