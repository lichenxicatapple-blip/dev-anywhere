#!/usr/bin/env node
import { readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";

function parseArgs(args) {
  const opts = { host: "0.0.0.0", targetPort: 3101 };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--port") opts.port = Number(args[++i]);
    else if (arg === "--host") opts.host = args[++i];
    else if (arg === "--target-port") opts.targetPort = Number(args[++i]);
    else if (arg === "--cert") opts.cert = args[++i];
    else if (arg === "--key") opts.key = args[++i];
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (
    !Number.isInteger(opts.port) ||
    opts.port < 1 ||
    opts.port > 65535 ||
    !Number.isInteger(opts.targetPort) ||
    opts.targetPort < 1 ||
    opts.targetPort > 65535
  ) {
    throw new Error("--port and --target-port must be valid port numbers");
  }
  if (!opts.cert || !opts.key) throw new Error("--cert and --key are required");
  return opts;
}

export function createPreviewTlsServer({ cert, key, targetPort, targetHost = "127.0.0.1" }) {
  const server = https.createServer({ cert, key }, (req, res) => {
    const upstream = http.request(
      {
        hostname: targetHost,
        port: targetPort,
        method: req.method,
        path: req.url,
        headers: {
          ...req.headers,
          "x-forwarded-proto": "https",
        },
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      },
    );
    upstream.on("error", () => {
      if (!res.headersSent) res.writeHead(502, { "Cache-Control": "no-store" });
      res.end("Preview upstream unavailable");
    });
    req.on("aborted", () => upstream.destroy());
    req.pipe(upstream);
  });

  server.on("upgrade", (req, socket, head) => {
    const upstream = net.connect(targetPort, targetHost, () => {
      const lines = [`${req.method ?? "GET"} ${req.url ?? "/"} HTTP/1.1`];
      for (const [name, value] of Object.entries(req.headers)) {
        if (value === undefined || name.toLowerCase() === "x-forwarded-proto") continue;
        for (const item of Array.isArray(value) ? value : [value]) {
          lines.push(`${name}: ${item}`);
        }
      }
      lines.push("x-forwarded-proto: https", "", "");
      upstream.write(lines.join("\r\n"), "latin1");
      if (head.length) upstream.write(head);
      socket.pipe(upstream);
      upstream.pipe(socket);
    });
    const close = () => {
      socket.destroy();
      upstream.destroy();
    };
    socket.on("error", close);
    upstream.on("error", close);
  });

  return server;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const opts = parseArgs(process.argv.slice(2));
  const server = createPreviewTlsServer({
    cert: readFileSync(opts.cert),
    key: readFileSync(opts.key),
    targetPort: opts.targetPort,
  });
  server.listen(opts.port, opts.host, () => {
    console.log(
      `Preview TLS proxy listening on https://${opts.host}:${opts.port} -> http://127.0.0.1:${opts.targetPort}`,
    );
  });
  const shutdown = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1000).unref();
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}
