import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, request, type IncomingMessage, type Server } from "node:http";
import { join } from "node:path";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLogger } from "@dev-anywhere/shared/logger";
import { RELAY_CONTROL_PROTOCOL_VERSION, type WebPreviewSourceInput } from "@dev-anywhere/shared";
import { createRelayServer } from "@dev-anywhere/relay/server";
import { buildProxyProfilePaths, localIpcEndpointPath } from "#src/common/paths.js";
import { PreviewWorkerClient } from "#src/serve/preview/preview-worker-client.js";
import type { RelayControlMessage } from "@dev-anywhere/shared";
import { PreviewRuntime } from "#src/serve/preview/preview-runtime.js";
import { RelayPreviewConnection } from "#src/serve/preview/relay-preview-connection.js";
import { CloudflaredLocator } from "#src/serve/preview/cloudflared-locator.js";
import { CpolarLocator } from "#src/serve/preview/cpolar-locator.js";
import { localApprover } from "#src/common/local-pairing.js";
import { pairDevice } from "#src/common/pair-device.js";
import { requestProxyTicket } from "#src/common/device-auth.js";
import { saveIdentity } from "#src/common/device-identity.js";

const logger = createLogger({ name: "relay-web-preview-test", silent: true });
const cleanup: (() => void | Promise<void>)[] = [];
const PING = "/.well-known/da-preview/ping";
const REDEEM = "/.well-known/da-preview/redeem";
const password = "preview-enrollment-test";
type Headers = Record<string, string>;

afterEach(async () => {
  vi.restoreAllMocks();
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

function portOf(server: Server): number {
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing test port");
  return address.port;
}

async function listen(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return "http://127.0.0.1:" + portOf(server);
}

interface OpenResult {
  redeemUrl: string;
  entryUrl: string;
  ticket: string;
}

async function fixture(previewOrigins = ["http://127.0.0.1:0"], protectedMode = false) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "da-native-preview-")));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const webRoot = join(root, "static");
  await mkdir(webRoot);
  await writeFile(join(webRoot, "Hello World.html"), "private content");
  const source = { kind: "static", path: webRoot, entryPath: "Hello World.html" } as const;
  const relay = createRelayServer({
    logger,
    webAssetDir: false,
    dataDir: join(root, "relay"),
    previewPort: 0,
    previewOrigins,
    clientToken: protectedMode ? password : undefined,
  });
  cleanup.push(relay.close);
  const channels: Duplex[] = [];
  relay.httpServer.on("upgrade", (req, socket) => {
    if (req.url === "/proxy-preview") channels.push(socket);
  });
  const origin = await listen(relay.httpServer);
  const relayUrl = origin.replace("http:", "ws:");
  if (relay.previewServer && !relay.previewServer.listening)
    await once(relay.previewServer, "listening");
  const port = relay.previewServer && portOf(relay.previewServer);
  const local = "http://127.0.0.1:" + port;
  const approver = protectedMode ? await localApprover(relayUrl, password) : undefined;

  // Simulate the host reverse proxy without external DNS, real certificates or a fixed port.
  function http(
    url: string,
    options: { headers?: Headers; method?: string; body?: string | Buffer } = {},
  ) {
    const target = new URL(url, local);
    return new Promise<{ status: number; headers: IncomingMessage["headers"]; body: Buffer }>(
      (resolve, reject) => {
        const req = request(
          {
            hostname: "127.0.0.1",
            port,
            method: options.method ?? "GET",
            path: target.pathname + target.search,
            agent: false,
            headers: {
              host: target.host,
              "x-forwarded-proto": target.protocol.slice(0, -1),
              ...options.headers,
            },
            signal: AbortSignal.timeout(5000),
          },
          (res) => {
            const parts: Buffer[] = [];
            res.on("error", reject);
            res.on("data", (chunk) => parts.push(chunk));
            res.once("end", () =>
              resolve({
                status: res.statusCode!,
                headers: res.headers,
                body: Buffer.concat(parts),
              }),
            );
          },
        );
        req.once("error", reject);
        req.end(options.body);
      },
    );
  }

  async function register() {
    const identity =
      approver &&
      (await pairDevice({
        relayUrl,
        deviceName: "Preview test",
        osName: process.platform,
        timeoutMs: 5000,
        onPending: approver.approve,
      }));
    const proxyId = identity?.proxyId ?? randomUUID();
    const identityDir = join(root, proxyId);
    if (identity) saveIdentity(join(identityDir, "proxy-id"), identity);
    const main = new WebSocket(relayUrl + "/proxy", {
      headers: identity ? { "x-proxy-ticket": await requestProxyTicket(identity) } : {},
    });
    cleanup.push(() => main.terminate());
    await once(main, "open");
    const registered = once(main, "message");
    main.send(
      JSON.stringify({
        type: "proxy_register",
        proxyId,
        protocolVersion: RELAY_CONTROL_PROTOCOL_VERSION,
        proxyVersion: "0.21.1",
      }),
    );
    const { connectionId } = JSON.parse((await registered)[0].toString());
    expect(connectionId).toBeTruthy();
    function open(previewId: string, headers: Headers = approver?.headers ?? {}) {
      return fetch(origin + "/api/preview/open", {
        method: "POST",
        headers: { "content-type": "application/json", origin, ...headers },
        body: JSON.stringify({ proxyId, previewId }),
      });
    }
    async function ticket(previewId: string, headers?: Headers): Promise<OpenResult> {
      const res = await open(previewId, headers);
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      return (await res.json()) as OpenResult;
    }
    async function session(previewId: string, headers?: Headers) {
      const grant = await ticket(previewId, headers);
      const res = await redeem(grant);
      expect(res.status).toBe(303);
      return res.headers["set-cookie"]![0].split(";")[0];
    }
    return { proxyId, identity, identityDir, connectionId, main, open, ticket, session };
  }

  async function worker() {
    const proxy = await register();
    const { proxyId, identity, identityDir, connectionId } = proxy;
    const findCandidates = vi.fn(() => []);
    const runtime = new PreviewRuntime({
      web: {
        persistPath: join(identityDir, "previews.json"),
        runtimeRoot: join(identityDir, "run"),
        locator: new CloudflaredLocator({ findCandidates }),
        cpolarLocator: new CpolarLocator({ findCandidates }),
      },
      send: () => undefined,
      identityDir,
    });
    cleanup.push(() => runtime.shutdown());
    runtime.configure({ relayUrl, proxyId, connectionId, deviceAuth: !!identity });
    const web = runtime.web;
    async function start(input: WebPreviewSourceInput = source) {
      const created = await web.create(randomUUID(), input, "relay");
      const current = () => web.list().previews.find((p) => p.previewId === created.previewId)!;
      await vi.waitFor(() => expect(current().state).not.toBe("starting"));
      return current();
    }
    return { ...proxy, runtime, web, start, findCandidates };
  }

  function redeem(
    grant: OpenResult,
    from = origin,
    body = new URLSearchParams({ ticket: grant.ticket }).toString(),
  ) {
    return http(grant.redeemUrl, {
      method: "POST",
      headers: { origin: from, "content-type": "application/x-www-form-urlencoded;charset=UTF-8" },
      body,
    });
  }
  return {
    relay,
    origin,
    relayUrl,
    local,
    approver,
    register,
    worker,
    http,
    redeem,
    source,
    channels,
  };
}

async function upstream() {
  const observed: IncomingMessage[] = [];
  const hmr = new WebSocketServer({ noServer: true });
  const eventClosed = vi.fn();
  const server = createServer((req, res) => {
    observed.push(req);
    if (req.url === "/echo") return void req.pipe(res);
    if (req.url === "/invalid-status") return void res.writeHead(700).end();
    if (req.url === "/events") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: live\n\n");
      res.once("close", eventClosed);
      return;
    }
    if (req.url === "/redirect") {
      res.writeHead(302, { location: "http://localhost:" + portOf(server) + "/next?tab=one" });
      res.end();
      return;
    }
    res.setHeader("set-cookie", [
      "app=ok; Path=/app; HttpOnly",
      "bad=1; dOmAiN = .example.test",
      "__Host-da-session=bad; Path=/; Secure",
      "da-pv-8443=bad",
      "da_session=bad",
      "__Host-da-pv-p1=bad; Path=/; Secure",
    ]);
    res.setHeader("clear-site-data", '"*"');
    res.setHeader("alt-svc", 'h3=":443"');
    res.setHeader("x-accel-redirect", "/private");
    res.end(req.url);
  });
  server.on("upgrade", (req, socket, head) => {
    observed.push(req);
    hmr.handleUpgrade(req, socket, head, (ws) => {
      ws.on("error", () => undefined);
      ws.on("message", (data, binary) => ws.send(data, { binary }));
      ws.send("connected");
    });
  });
  const url = await listen(server);
  cleanup.push(async () => {
    for (const client of hmr.clients) client.terminate();
    hmr.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return {
    url,
    hmr,
    observed,
    eventClosed,
    source: { kind: "local", url: url + "/app?foo=bar#hash" } as const,
  };
}

async function liveStreams(local: string, cookie: string) {
  const res = await fetch(local + "/events", { headers: { cookie } });
  const reader = res.body!.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toBe("data: live\n\n");
  const closed = reader.read().then(
    () => false,
    () => true,
  );
  const ws = new WebSocket(local.replace("http:", "ws:") + "/hmr", "vite-hmr", {
    headers: { cookie },
    origin: local,
  });
  cleanup.push(() => ws.terminate());
  const greeting = once(ws, "message");
  await once(ws, "open");
  expect(ws.protocol).toBe("vite-hmr");
  expect((await greeting)[0].toString()).toBe("connected");
  const socketClosed = once(ws, "close");
  return {
    ws,
    async expectClosed() {
      await expect(closed).resolves.toBe(true);
      await socketClosed;
      expect(ws.readyState).toBe(WebSocket.CLOSED);
    },
  };
}

describe("Relay native web previews", () => {
  it("allocates all eight origins atomically across concurrent workers without crossing responses", async () => {
    const origins = Array.from({ length: 8 }, (_, i) => `https://p${i + 1}.preview.example.test`);
    const f = await fixture(origins);
    const workers = await Promise.all([f.worker(), f.worker()]);
    const attempts = await Promise.all(
      Array.from({ length: 10 }, async (_, i) => {
        const worker = workers[i % workers.length];
        const entryPath = `project-${i}.html`;
        await writeFile(join(f.source.path, entryPath), entryPath);
        const preview = await worker.start({ ...f.source, entryPath });
        return { worker, preview, entryPath };
      }),
    );
    const ready = attempts.filter(({ preview }) => preview.state === "ready");
    expect(ready.map(({ preview }) => new URL(preview.publicUrl!).origin).sort()).toEqual(origins);
    expect(
      attempts
        .filter(({ preview }) => preview.state === "failed")
        .map(({ preview }) => preview.error),
    ).toEqual(Array(2).fill("Relay 原生预览名额已满，请先关闭闲置预览或改用外部隧道"));
    await Promise.all(
      ready.map(async ({ worker, preview, entryPath }) => {
        const cookie = await worker.session(preview.previewId);
        const page = await f.http(preview.publicUrl!, { headers: { cookie } });
        expect(page.status).toBe(200);
        expect(page.body.toString()).toBe(entryPath);
      }),
    );
  });

  it("withdraws an in-flight creation before reusing a slot without reviving the closed gateway", async () => {
    const f = await fixture();
    const a = await f.worker();
    expect((await a.web.inspectCapabilities()).relay?.available).toBe(true);
    const acquire = vi.spyOn(RelayPreviewConnection.prototype, "acquire");
    const channel = f.channels[0];
    channel.pause();
    const early = await a.web.create(randomUUID(), f.source, "relay");
    try {
      await vi.waitFor(() => expect(acquire).toHaveBeenCalledOnce());
      await a.web.close(early.previewId);
      expect(acquire.mock.calls[0][3].aborted).toBe(true);
    } finally {
      channel.resume();
    }
    const next = await a.start();
    expect(next.state).toBe("ready");
    expect((await a.open(early.previewId)).status).toBe(404);
    expect(a.web.list().previews).toEqual([next]);
    expect(
      (
        await f.http(next.publicUrl!, { headers: { cookie: await a.session(next.previewId) } })
      ).body.toString(),
    ).toBe("private content");
  });

  it("reuses HTTP connections within a gateway and closes only its own sockets on a shared target", async () => {
    const s = await upstream();
    const f = await fixture(["https://relay.example.test:8443", "http://127.0.0.1:0"]);
    const worker = await f.worker();
    const first = await worker.start(s.source);
    const second = await worker.start(s.source);
    const cookie = await worker.session(first.previewId);
    const other = await worker.session(second.previewId);
    for (let i = 0; i < 12; i++) {
      expect((await f.http(first.publicUrl!, { headers: { cookie } })).status).toBe(200);
    }
    const pages = s.observed.filter((req) => req.url === "/app?foo=bar");
    expect(pages).toHaveLength(12);
    expect(new Set(pages.map((req) => req.socket)).size).toBe(1);
    const live = await liveStreams(f.local, other);
    expect(s.observed.find((req) => req.url === "/events")!.socket).not.toBe(pages[0].socket);
    const invalid = new URL("/invalid-status", first.publicUrl!).href;
    expect((await f.http(invalid, { headers: { cookie } })).status).toBe(502);
    expect((await f.http(first.publicUrl!, { headers: { cookie } })).status).toBe(200);
    await worker.web.close(first.previewId);
    await vi.waitFor(() => expect(pages[0].socket.destroyed).toBe(true));
    expect(s.eventClosed).not.toHaveBeenCalled();
    const next = once(live.ws, "message");
    live.ws.send("still connected");
    expect((await next)[0].toString()).toBe("still connected");
    await worker.web.close(second.previewId);
    await live.expectClosed();
  });

  it("binds a valid optional development cookie and leaves an anonymous session independent", async () => {
    const f = await fixture();
    const a = await f.worker();
    const { previewId, publicUrl } = await a.start();
    const viewer = await localApprover(f.relayUrl, password);
    const anonymous = await a.session(previewId);
    const bound = await a.session(previewId, viewer.headers);
    await viewer.revoke();
    expect((await f.http(publicUrl!, { headers: { cookie: bound } })).status).toBe(401);
    expect((await f.http(publicUrl!, { headers: { cookie: anonymous } })).status).toBe(200);
  });

  it("allocates one global slot, redeems exactly once, serves a static range and invalidates on reuse", async () => {
    const f = await fixture();
    const a = await f.worker();
    const preview = await a.start();
    expect(a.findCandidates).not.toHaveBeenCalled();
    expect(preview).toMatchObject({
      state: "ready",
      publicUrl: f.local + "/Hello%20World.html",
      tunnelProvider: "relay",
    });
    expect((await a.web.inspectCapabilities()).relay).toEqual({
      available: true,
      mode: "port",
      probeUrl: f.local + PING,
    });
    const ping = await f.http(PING);
    expect(ping.status).toBe(200);
    expect(ping.headers).toMatchObject({
      "access-control-allow-origin": "*",
      "cache-control": "no-store",
    });
    expect(JSON.parse(ping.body.toString())).toEqual({ ok: true, mode: "port" });
    expect((await f.http("/api/status")).status).toBe(401);
    expect((await f.http("/client")).status).toBe(401);
    expect((await f.http("/Hello%20World.html")).status).toBe(401);
    const forbidden = await a.open(preview.previewId, { origin: f.local });
    expect(forbidden.status).toBe(403);
    expect(await forbidden.json()).toEqual({ error: "origin_mismatch" });
    const missing = await a.open("missing");
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "preview_not_ready" });
    const wrong = await a.ticket(preview.previewId);
    expect((await f.redeem(wrong, f.local)).status).toBe(403);
    expect((await f.redeem(wrong)).status).toBe(401);
    const grant = await a.ticket(preview.previewId);
    expect(grant).toEqual({
      redeemUrl: f.local + REDEEM,
      ticket: expect.stringMatching(/^[\w-]{43}$/u),
      entryUrl: preview.publicUrl,
    });
    expect((await f.redeem(grant, f.origin, "a".repeat(4097))).status).toBe(413);
    const both = await Promise.all([f.redeem(grant), f.redeem(grant)]);
    expect(both.map(({ status }) => status).sort()).toEqual([303, 401]);
    const redeemed = both.find(({ status }) => status === 303)!;
    expect(redeemed.headers).toMatchObject({
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      location: "/Hello%20World.html",
    });
    const setCookie = redeemed.headers["set-cookie"]![0];
    expect(setCookie).toMatch(
      /^da-pv-\d+=[\w-]+; HttpOnly; Path=\/; SameSite=Lax; Max-Age=43200$/u,
    );
    const cookie = setCookie.split(";")[0];
    const b = await f.worker();
    const full = await b.start();
    expect(full).toMatchObject({
      state: "failed",
      error: "Relay 原生预览名额已满，请先关闭闲置预览或改用外部隧道",
    });
    const range = await f.http(grant.entryUrl, { headers: { cookie, range: "bytes=0-6" } });
    expect(range.status).toBe(206);
    expect(range.body.toString()).toBe("private");
    const stale = await a.ticket(preview.previewId);
    await a.web.close(preview.previewId);
    await b.web.reconnect(full.previewId);
    await vi.waitFor(() => expect(b.web.list().previews[0].state).toBe("ready"));
    expect(b.findCandidates).not.toHaveBeenCalled();
    expect((await f.redeem(stale)).status).toBe(401);
    expect((await f.http(grant.entryUrl, { headers: { cookie } })).status).toBe(401);
    expect((await a.open(preview.previewId)).status).toBe(404);
    expect(
      (
        await f.http(grant.entryUrl, { headers: { cookie: await b.session(full.previewId) } })
      ).body.toString(),
    ).toBe("private content");
  });

  it("streams upload and download past the credit window, isolates cookies and passes Vite HMR in both directions", async () => {
    const s = await upstream();
    const f = await fixture();
    const a = await f.worker();
    const preview = await a.start(s.source);
    expect(preview.publicUrl).toBe(f.local + "/app?foo=bar#hash");
    const cookie = await a.session(preview.previewId);
    const response = await f.http(preview.publicUrl!, {
      headers: {
        cookie: cookie + "; da_session=main; __Host-da-session=main; app=private",
        "x-forwarded-port": "7777",
        "x-forwarded-host": "injected.test",
      },
    });
    expect(response.body.toString()).toBe("/app?foo=bar");
    expect(response.headers["set-cookie"]).toBeUndefined();
    for (const name of ["alt-svc", "clear-site-data", "x-accel-redirect"])
      expect(response.headers[name]).toBeUndefined();
    expect(s.observed[0].headers.cookie).toBeUndefined();
    expect(s.observed[0].headers).toMatchObject({
      "x-forwarded-host": new URL(f.local).host,
      "x-forwarded-port": new URL(f.local).port,
      "x-forwarded-proto": "http",
    });
    expect((await f.http("/redirect", { headers: { cookie } })).headers.location).toBe(
      f.local + "/next?tab=one",
    );
    expect(
      (await f.http("/sw.js", { headers: { cookie, "service-worker": "script" } })).status,
    ).toBe(403);
    expect(
      (await f.http("/sw.js", { headers: { cookie, "sec-fetch-dest": "serviceworker" } })).status,
    ).toBe(403);
    expect(
      (await f.http("/echo", { headers: { cookie, origin: f.origin }, method: "POST" })).status,
    ).toBe(403);
    const live = await liveStreams(f.local, cookie);
    for (const payload of ["update", randomBytes(131072)]) {
      const echo = once(live.ws, "message");
      live.ws.send(payload);
      const [data, binary] = await echo;
      expect(binary).toBe(Buffer.isBuffer(payload));
      expect(Buffer.from(data).equals(Buffer.from(payload))).toBe(true);
    }
    const hmrRequest = s.observed.find((req) => req.url === "/hmr")!;
    expect(hmrRequest.headers.origin).toBe(s.url);
    expect(hmrRequest.headers.cookie).toBeUndefined();
    const bytes = randomBytes(2 * 1024 * 1024 + 11);
    const result = await f.http("/echo", {
      method: "POST",
      headers: { cookie, origin: f.local },
      body: bytes,
    });
    expect(result.status).toBe(200);
    expect(result.body.equals(bytes)).toBe(true);
    await a.web.close(preview.previewId);
    await live.expectClosed();
    await vi.waitFor(() => {
      expect(s.eventClosed).toHaveBeenCalledOnce();
      expect(s.hmr.clients.size).toBe(0);
    });
  });

  it("binds HTTPS subdomain tickets and application cookies to one slot, including the upgrade response", async () => {
    const one = "https://p1.preview.example.test";
    const two = "https://p2.preview.example.test";
    const s = await upstream();
    const f = await fixture([one, two]);
    const a = await f.worker();
    const first = await a.start(s.source);
    const second = await a.start();
    expect(first.publicUrl).toBe(one + "/app?foo=bar#hash");
    expect(second.publicUrl).toBe(two + "/Hello%20World.html");
    expect((await a.web.inspectCapabilities()).relay).toEqual({
      available: true,
      mode: "subdomain",
      probeUrl: one + PING,
    });
    for (const base of [one, two]) {
      expect(JSON.parse((await f.http(base + PING)).body.toString())).toEqual({
        ok: true,
        mode: "subdomain",
      });
    }
    expect((await f.http("http://p1.preview.example.test" + PING)).status).toBe(421);
    expect((await f.http("https://unassigned.example.test" + PING)).status).toBe(421);
    const wrong = await a.ticket(first.previewId);
    expect((await f.redeem({ ...wrong, redeemUrl: two + REDEEM })).status).toBe(403);
    const grant = await a.ticket(first.previewId);
    expect(grant.entryUrl).toBe(first.publicUrl);
    const redeemed = await f.redeem(grant);
    expect(redeemed.headers.location).toBe("/app?foo=bar#hash");
    expect(redeemed.headers["clear-site-data"]).toBe('"cache", "storage"');
    const setCookie = redeemed.headers["set-cookie"]![0];
    expect(setCookie).toMatch(
      /^__Host-da-pv-p1=[\w-]+; HttpOnly; Secure; Path=\/; SameSite=Lax; Max-Age=43200$/u,
    );
    const cookie = setCookie.split(";")[0];
    expect(
      (
        await f.http(one + "/sw.js", {
          headers: { cookie, "sec-fetch-dest": "serviceworker" },
        })
      ).status,
    ).toBe(403);
    expect(
      (await f.http(two + "/", { headers: { cookie: cookie.replace("pv-p1", "pv-p2") } })).status,
    ).toBe(401);
    const firstPage = await f.http(grant.entryUrl, {
      headers: {
        cookie:
          cookie +
          "; stale=leaked; __Host-da-session=token; __Host-da-extra=hidden; da-pv-8443=hidden; da_session=hidden",
      },
    });
    const scopedAppCookie = firstPage.headers["set-cookie"]![0];
    expect(scopedAppCookie).toMatch(/^__dapv_[A-Za-z0-9]{12}_app=ok; Path=\/app; HttpOnly$/u);
    expect(s.observed[0].headers.cookie).toBeUndefined();
    expect(s.observed[0].headers["x-forwarded-port"]).toBe("443");
    const mixed =
      cookie +
      "; " +
      scopedAppCookie.split(";")[0] +
      "; __Host-da-session=token; __Host-da-extra=hidden; da-pv-8443=hidden; da_session=hidden";
    await f.http(grant.entryUrl, { headers: { cookie: mixed } });
    expect(s.observed[1].headers.cookie).toBe("app=ok");
    s.hmr.on("headers", (headers) => {
      headers.push("Set-Cookie: da_session=bad", "Set-Cookie: ws=ok; Secure", "Clear-Site-Data: *");
    });
    const ws = new WebSocket(f.local.replace("http:", "ws:") + "/hmr", "vite-hmr", {
      origin: one,
      headers: { host: new URL(one).host, "x-forwarded-proto": "https", cookie: mixed },
    });
    cleanup.push(() => ws.terminate());
    const [upgrade] = (await once(ws, "upgrade")) as [IncomingMessage];
    expect(upgrade.headers["set-cookie"]?.[0]).toMatch(/^__dapv_[A-Za-z0-9]{12}_ws=ok; Secure$/u);
    expect(upgrade.headers["clear-site-data"]).toBeUndefined();
    expect(s.observed.at(-1)?.headers.cookie).toBe("app=ok");

    // Reusing p1 for a new preview lease must never inherit Project A's scoped app cookies:
    ws.terminate();
    await a.web.close(first.previewId);
    await a.web.close(second.previewId);
    const nextProject = await a.start(s.source);
    if (nextProject.state !== "ready") throw new Error("expected ready preview");
    expect(nextProject.publicUrl.startsWith(one)).toBe(true);
    const nextCookie = await a.session(nextProject.previewId);
    await f.http(nextProject.publicUrl, {
      headers: { cookie: nextCookie + "; " + scopedAppCookie.split(";")[0] + "; stale=leaked" },
    });
    expect(s.observed.at(-1)?.headers.cookie).toBeUndefined();
  });

  it("isolates a custom HTTPS port pool and rejects foreign WebSocket origins", async () => {
    const one = "https://relay.example.test:8443";
    const two = "https://relay.example.test:9443";
    const s = await upstream();
    const f = await fixture([one, two]);
    const a = await f.worker();
    const first = await a.start(s.source);
    const second = await a.start(s.source);
    const cookie = await a.session(first.previewId);
    const other = await a.session(second.previewId);
    expect(cookie).toMatch(/^__Host-da-pv-8443=/u);
    expect(other).toMatch(/^__Host-da-pv-9443=/u);
    expect((await f.http(two + "/", { headers: { cookie } })).status).toBe(401);
    const headers = { cookie: cookie + "; " + other + "; __Host-da-session=main; private=1" };
    for (const origin of [one, two]) {
      const res = await f.http(origin + "/redirect", { headers });
      expect(res.headers.location).toBe(origin + "/next?tab=one");
      expect(s.observed.at(-1)!.headers).toMatchObject({
        "x-forwarded-proto": "https",
        "x-forwarded-port": new URL(origin).port,
        "x-forwarded-host": new URL(origin).host,
      });
      expect(s.observed.at(-1)!.headers.cookie).toBeUndefined();
    }
    const address = f.local.replace("http:", "ws:") + "/hmr";
    const host = new URL(one).host;
    for (const [from, value, status] of [
      [one, "", 401],
      [two, cookie, 403],
    ] as const) {
      const client = new WebSocket(address, "vite-hmr", {
        origin: from,
        headers: { host, cookie: value, "x-forwarded-proto": "https" },
      });
      const [error] = await once(client, "error");
      expect(error.message).toContain(String(status));
    }
    expect(s.hmr.clients.size).toBe(0);
  });

  it("revokes only the logged-out or revoked browser, then cuts all streams on machine revocation", async () => {
    const s = await upstream();
    const f = await fixture(undefined, true);
    const a = await f.worker();
    const preview = await a.start(s.source);
    expect(preview.state).toBe("ready");
    const unauthorized = await a.open(preview.previewId, {});
    expect(unauthorized.status).toBe(401);
    expect(await unauthorized.json()).toEqual({ error: "unauthorized" });
    const admin = f.approver!;
    const adminCookie = await a.session(preview.previewId);
    const adminLive = await liveStreams(f.local, adminCookie);
    for (const action of ["logout", "revoke"]) {
      const viewer = await localApprover(f.relayUrl, password);
      const cookie = await a.session(preview.previewId, viewer.headers);
      const grant = await a.ticket(preview.previewId, viewer.headers);
      const live = await liveStreams(f.local, cookie);
      if (action === "logout") {
        const res = await fetch(f.origin + "/api/auth/client/logout", {
          method: "POST",
          headers: viewer.headers,
        });
        expect(res.status).toBe(204);
      } else await admin.revoke(viewer.deviceId);
      await live.expectClosed();
      expect((await f.redeem(grant)).status).toBe(401);
      expect((await a.open(preview.previewId, viewer.headers)).status).toBe(401);
      expect((await f.http("/", { headers: { cookie } })).status).toBe(401);
      expect((await f.http("/", { headers: { cookie: adminCookie } })).status).toBe(200);
      expect(adminLive.ws.readyState).toBe(WebSocket.OPEN);
    }
    const pending = await a.ticket(preview.previewId);
    await admin.revoke(a.identity!.deviceId);
    await adminLive.expectClosed();
    expect((await f.redeem(pending)).status).toBe(401);
    expect((await a.open(preview.previewId)).status).toBe(404);
    expect((await f.http("/", { headers: { cookie: adminCookie } })).status).toBe(401);
    await vi.waitFor(() => {
      expect(a.web.list().previews[0].state).toBe("disconnected");
      expect(s.eventClosed).toHaveBeenCalledTimes(3);
      expect(s.hmr.clients.size).toBe(0);
    });
  });

  it("revokes on channel loss, reconnects with a new single-use ticket and drops the new lease on main disconnect", async () => {
    const s = await upstream();
    const f = await fixture(undefined, true);
    const a = await f.worker();
    const preview = await a.start(s.source);
    const cookie = await a.session(preview.previewId);
    const active = await liveStreams(f.local, cookie);
    f.channels[0].destroy();
    await active.expectClosed();
    await vi.waitFor(() => expect(a.web.list().previews[0].state).toBe("disconnected"));
    await vi.waitFor(
      async () => {
        expect((await a.web.inspectCapabilities()).relay?.available).toBe(true);
      },
      { timeout: 3000 },
    );
    expect(f.channels).toHaveLength(2);
    await a.web.reconnect(preview.previewId);
    await vi.waitFor(() => expect(a.web.list().previews[0].state).toBe("ready"));
    expect((await f.http("/", { headers: { cookie } })).status).toBe(401);
    const renewed = await a.session(preview.previewId);
    const next = await liveStreams(f.local, renewed);
    a.main.terminate();
    await next.expectClosed();
    expect((await a.open(preview.previewId)).status).toBe(404);
    expect((await f.http("/", { headers: { cookie: renewed } })).status).toBe(401);
  });

  it("reports missing Relay configuration without falling through to an external provider", async () => {
    const f = await fixture([]);
    expect(f.relay.previewServer).toBeUndefined();
    const a = await f.worker();
    const { relay } = await a.web.inspectCapabilities();
    expect(relay).toMatchObject({ available: false, error: expect.stringContaining("Relay") });
    a.findCandidates.mockClear();
    await expect(a.web.create(randomUUID(), f.source, "relay")).rejects.toThrow("Relay 未配置");
    expect(a.findCandidates).not.toHaveBeenCalled();
  });

  it("runs the actual worker IPC, signed preview channel and gateway under a disposable profile", async () => {
    const f = await fixture(undefined, true);
    const a = await f.register();
    // Keep AF_UNIX paths below the macOS length limit, even when TMPDIR is long.
    const home = await mkdtemp(join(process.platform === "win32" ? tmpdir() : "/tmp", "da-pv-"));
    cleanup.push(() => rm(home, { recursive: true, force: true }));
    const profile = "preview-ci";
    const paths = buildProxyProfilePaths(home, profile);
    saveIdentity(paths.proxyIdPath, a.identity!);
    const messages: RelayControlMessage[] = [];
    const client = new PreviewWorkerClient({
      profile,
      relay: { relayUrl: f.relayUrl, proxyId: a.proxyId, deviceAuth: true },
      socketPath: localIpcEndpointPath(join(paths.runDir, "preview4.sock")),
      send: (raw) => messages.push(JSON.parse(raw)),
      startupTimeoutMs: 5000,
      spawn: () => {
        const child = spawn(
          process.execPath,
          [
            "--import",
            "tsx",
            fileURLToPath(new URL("../../preview-worker.ts", import.meta.url)),
            "--profile",
            profile,
          ],
          {
            cwd: fileURLToPath(new URL("../../../", import.meta.url)),
            env: {
              HOME: home,
              USERPROFILE: home,
              DEV_ANYWHERE_PROCESS_ROLE: "preview-worker",
              VITEST: "true",
              PATH: process.env.PATH,
              SystemRoot: process.env.SystemRoot,
            },
            stdio: ["ignore", "ignore", "inherit"],
          },
        );
        cleanup.push(async () => {
          client.close();
          if (child.exitCode !== null || child.signalCode !== null) return;
          const stopped = once(child, "exit");
          child.kill("SIGTERM");
          await stopped;
        });
      },
    });
    cleanup.push(() => client.close());
    client.register(a.connectionId, true);
    const scope = { proxyId: a.proxyId, bindingId: randomUUID() };
    await client.handle({
      type: "preview_create_request",
      scope,
      requestId: randomUUID(),
      operationId: randomUUID(),
      tunnelProvider: "relay",
      source: f.source,
    });
    const ready = () =>
      messages.find((m) => m.type === "preview_state_event" && m.preview.state === "ready");
    await vi.waitFor(() => expect(ready()).toBeDefined(), { timeout: 3000 });
    const state = ready();
    if (state?.type !== "preview_state_event") throw new Error("missing ready event");
    expect(state.preview.publicUrl).toBe(f.local + "/Hello%20World.html");
    const previewId = state.preview.previewId;
    const cookie = await a.session(previewId);
    expect((await f.http(state.preview.publicUrl!, { headers: { cookie } })).body.toString()).toBe(
      "private content",
    );
    await client.handle({
      type: "preview_close_request",
      scope,
      previewId,
      requestId: randomUUID(),
      operationId: randomUUID(),
    });
    await vi.waitFor(() =>
      expect(messages.some((m) => m.type === "preview_removed_event")).toBe(true),
    );
    expect((await a.open(previewId)).status).toBe(404);
  }, 12000);

  it("expires 30s grants, slides the 2h idle limit and enforces the absolute 12h deadline", async () => {
    const f = await fixture();
    const a = await f.worker();
    const { previewId, publicUrl } = await a.start();
    const hour = 60 * 60 * 1000;
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const ticket = await a.ticket(previewId);
    now += 30_000;
    expect((await f.redeem(ticket)).status).toBe(401);
    const active = await a.session(previewId);
    const idle = await a.session(previewId);
    const read = (cookie: string) => f.http(publicUrl!, { headers: { cookie } });
    for (let elapsed = 1; elapsed < 12; elapsed++) {
      now += hour;
      if (elapsed === 2) expect((await read(idle)).status).toBe(401);
      expect((await read(active)).status).toBe(200);
    }
    now += hour;
    expect((await read(active)).status).toBe(401);
  });

  it("delivers partial uploads before EOF and cancels an upstream stream when the browser aborts", async () => {
    const s = await upstream();
    const f = await fixture();
    const a = await f.worker();
    const { previewId } = await a.start(s.source);
    const cookie = await a.session(previewId);
    const req = request(f.local + "/echo", {
      method: "POST",
      headers: { cookie, origin: f.local },
      signal: AbortSignal.timeout(3000),
    });
    const response = once(req, "response");
    req.write("early");
    const [res] = (await response) as [IncomingMessage];
    expect((await once(res, "data"))[0].toString()).toBe("early");
    const final = once(res, "data");
    req.end("late");
    expect((await final)[0].toString()).toBe("late");
    const abort = new AbortController();
    const events = await fetch(f.local + "/events", { headers: { cookie }, signal: abort.signal });
    expect((await events.body!.getReader().read()).value?.length).toBeGreaterThan(0);
    abort.abort();
    await vi.waitFor(() => expect(s.eventClosed).toHaveBeenCalledOnce());
    expect((await f.http("/still-live", { headers: { cookie } })).status).toBe(200);
  });

  it("preserves the first masked message pipelined with the WebSocket handshake", async () => {
    const s = await upstream();
    const f = await fixture();
    const a = await f.worker();
    const { previewId } = await a.start(s.source);
    const cookie = await a.session(previewId);
    const address = new URL(f.local);
    const socket = connect(Number(address.port), address.hostname);
    cleanup.push(() => {
      socket.destroy();
    });
    await once(socket, "connect");
    const chunks: Buffer[] = [];
    socket.on("data", (data) => chunks.push(Buffer.from(data)));
    const handshake = [
      "GET /hmr HTTP/1.1",
      "Host: " + address.host,
      "Connection: Upgrade",
      "Upgrade: websocket",
      "Cookie: " + cookie,
      "Origin: " + f.local,
      "Sec-WebSocket-Protocol: vite-hmr",
      "Sec-WebSocket-Key: " + randomBytes(16).toString("base64"),
      "Sec-WebSocket-Version: 13",
      "",
      "",
    ].join("\r\n");
    const mask = randomBytes(4);
    const payload = Buffer.from("first").map((byte, index) => byte ^ mask[index % 4]);
    socket.write(Buffer.concat([Buffer.from(handshake), Buffer.from([0x81, 0x85]), mask, payload]));
    const expected = Buffer.concat([
      Buffer.from([0x81, 9]),
      Buffer.from("connected"),
      Buffer.from([0x81, 5]),
      Buffer.from("first"),
    ]);
    await vi.waitFor(() => {
      const received = Buffer.concat(chunks);
      const offset = received.indexOf("\r\n\r\n");
      expect(received.subarray(0, offset).toString()).toContain("101 Switching Protocols");
      expect(received.subarray(offset + 4)).toEqual(expected);
    });
    socket.destroy();
    await vi.waitFor(() => expect(s.hmr.clients.size).toBe(0));
  });
});
