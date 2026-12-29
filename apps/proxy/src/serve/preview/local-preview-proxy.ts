import { Agent, request as httpRequest, type IncomingHttpHeaders } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { connect, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { sendPreviewError, setPreviewResponseHeaders } from "./preview-response-headers.js";

const HOP_BY_HOP_HEADERS = new Set([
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

function upstreamHostHeader(host: "127.0.0.1" | "::1", port: number): string {
  return `${host === "::1" ? "[::1]" : host}:${port}`;
}

function requestPath(request: IncomingMessage): string | null {
  const path = request.url ?? "/";
  return path.startsWith("/") && !path.includes("\0") && !path.includes("\\") ? path : null;
}

function publicAddress(headers: IncomingHttpHeaders) {
  const host = headers.host ?? "";
  const forwardedProto = headers["x-forwarded-proto"];
  const forwardedPort = headers["x-forwarded-port"];
  const hostPort = /:(\d+)$/u.exec(host)?.[1];
  const loopback = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/iu.test(host);
  const proto =
    forwardedProto === "https" || forwardedProto === "http"
      ? forwardedProto
      : loopback
        ? "http"
        : "https";
  const defaultPort = proto === "https" ? "443" : "80";
  const port =
    typeof forwardedPort === "string" &&
    /^[1-9]\d{0,4}$/u.test(forwardedPort) &&
    Number(forwardedPort) <= 65535
      ? forwardedPort
      : (hostPort ?? defaultPort);
  const hostname = hostPort ? host.slice(0, -(hostPort.length + 1)) : host;
  return { proto, port, authority: port === defaultPort ? hostname : hostname + ":" + port };
}

function forwardRequestHeaders(
  headers: IncomingHttpHeaders,
  upstreamAuthority: string,
): IncomingHttpHeaders {
  const forwarded: IncomingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || HOP_BY_HOP_HEADERS.has(name.toLowerCase())) continue;
    forwarded[name] = value;
  }
  const { proto, port, authority } = publicAddress(headers);
  if (headers.host) forwarded["x-forwarded-host"] = authority;
  forwarded["x-forwarded-proto"] = proto;
  forwarded["x-forwarded-port"] = port;
  forwarded.host = upstreamAuthority;
  if (headers.origin) forwarded.origin = `http://${upstreamAuthority}`;
  return forwarded;
}

function rewriteLoopbackLocation(
  value: string,
  request: IncomingMessage,
  upstreamPort: number,
): string {
  let location: URL;
  try {
    if (!/^(?:http:)?\/\//i.test(value)) return value;
    location = new URL(value, "http://preview.invalid");
  } catch {
    return value;
  }
  const hostname = location.hostname.toLowerCase();
  const loopback =
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "[::1]" ||
    hostname === "::1";
  const port = location.port ? Number(location.port) : 80;
  if (!loopback || location.protocol !== "http:" || port !== upstreamPort) return value;
  if (!request.headers.host) return value;
  try {
    const { proto, authority } = publicAddress(request.headers);
    const target = new URL(`${proto}://${authority}`);
    target.pathname = location.pathname;
    target.search = location.search;
    target.hash = location.hash;
    return target.toString();
  } catch {
    return value;
  }
}

function copyResponseHeaders(
  source: IncomingMessage,
  request: IncomingMessage,
  response: ServerResponse,
  upstreamPort: number,
): void {
  for (const [name, value] of Object.entries(source.headers)) {
    if (value === undefined || HOP_BY_HOP_HEADERS.has(name.toLowerCase())) continue;
    try {
      response.setHeader(
        name,
        name.toLowerCase() === "location" && typeof value === "string"
          ? rewriteLoopbackLocation(value, request, upstreamPort)
          : value,
      );
    } catch {
      // An invalid optional upstream header must not tear down the whole preview response.
    }
  }
  setPreviewResponseHeaders(response);
}

export class LocalPreviewProxy {
  // The global agent could lend an idle socket to a different preview of this
  // target. Closing one gateway must never interrupt another project's streams.
  private readonly agent = new Agent({ keepAlive: true, maxFreeSockets: 16 });
  private readonly upgrades = new Set<Socket>();

  constructor(
    private readonly host: "127.0.0.1" | "::1",
    private readonly port: number,
    private readonly upstreamAuthority = upstreamHostHeader(host, port),
  ) {}

  handle(request: IncomingMessage, response: ServerResponse): void {
    const path = requestPath(request);
    if (path === null) {
      sendPreviewError(response, 400, "请求地址无效");
      return;
    }

    const upstream = httpRequest(
      {
        agent: this.agent,
        hostname: this.host,
        port: this.port,
        method: request.method,
        path,
        headers: forwardRequestHeaders(request.headers, this.upstreamAuthority),
      },
      (upstreamResponse) => {
        response.statusCode = upstreamResponse.statusCode ?? 502;
        if (upstreamResponse.statusMessage) response.statusMessage = upstreamResponse.statusMessage;
        copyResponseHeaders(upstreamResponse, request, response, this.port);
        response.flushHeaders();
        upstreamResponse.once("error", () => response.destroy());
        upstreamResponse.pipe(response);
      },
    );

    upstream.once("error", () => {
      if (response.headersSent) response.destroy();
      else sendPreviewError(response, 502, "本地网页暂时无法访问");
    });
    request.once("aborted", () => upstream.destroy());
    request.once("error", () => upstream.destroy());
    response.once("close", () => {
      if (!response.writableFinished) upstream.destroy();
    });
    request.pipe(upstream);
  }

  handleUpgrade(request: IncomingMessage, clientSocket: Duplex, head: Buffer): void {
    const path = requestPath(request);
    if (path === null) {
      clientSocket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      return;
    }

    const upstreamSocket = connect({ host: this.host, port: this.port });
    this.upgrades.add(upstreamSocket);
    upstreamSocket.once("close", () => this.upgrades.delete(upstreamSocket));
    upstreamSocket.once("connect", () => {
      const headers = forwardRequestHeaders(request.headers, this.upstreamAuthority);
      headers.connection = "Upgrade";
      headers.upgrade = request.headers.upgrade ?? "websocket";
      const lines = [`${request.method ?? "GET"} ${path} HTTP/${request.httpVersion}`];
      for (const [name, value] of Object.entries(headers)) {
        if (value === undefined) continue;
        if (Array.isArray(value)) {
          for (const item of value) lines.push(`${name}: ${item}`);
        } else {
          lines.push(`${name}: ${value}`);
        }
      }
      upstreamSocket.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (head.length > 0) upstreamSocket.write(head);
      clientSocket.pipe(upstreamSocket);
      upstreamSocket.pipe(clientSocket);
    });
    upstreamSocket.once("error", () => {
      if (!clientSocket.destroyed) {
        clientSocket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
      }
    });
    clientSocket.once("error", () => upstreamSocket.destroy());
    clientSocket.once("close", () => upstreamSocket.destroy());
  }

  close(): void {
    this.agent.destroy();
    for (const socket of this.upgrades) socket.destroy();
    this.upgrades.clear();
  }
}
