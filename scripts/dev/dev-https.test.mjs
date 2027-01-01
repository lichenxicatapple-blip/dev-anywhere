import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { detectLanIpv4, ensureDevHttpsCert, proxyIdentityPath } from "../lib/dev-https.mjs";
import { createPreviewTlsServer } from "../lib/dev-preview-tls.mjs";
import { rewriteApprovalUrl } from "./pair.mjs";

test("detectLanIpv4 prefers primary LAN interface and skips loopback/link-local", () => {
  const ip = detectLanIpv4({
    lo0: [{ family: "IPv4", internal: true, address: "127.0.0.1" }],
    awdl0: [{ family: "IPv4", internal: false, address: "169.254.1.2" }],
    utun3: [{ family: "IPv4", internal: false, address: "10.0.0.9" }],
    en0: [
      { family: "IPv6", internal: false, address: "fe80::1" },
      { family: "IPv4", internal: false, address: "192.168.1.42" },
    ],
  });
  assert.equal(ip, "192.168.1.42");
});

test("ensureDevHttpsCert creates 0600 cert with SANs, reuses cache, and regenerates on IP change", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "dev-anywhere-cert-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const first = ensureDevHttpsCert({ certDir: dir, ips: ["192.168.1.10"] });
  assert.equal(first.reused, false);
  if (process.platform !== "win32") {
    const keyMode = (await stat(first.key)).mode & 0o777;
    assert.equal(keyMode, 0o600);
  }

  const sanText = execFileSync(
    "openssl",
    ["x509", "-in", first.cert, "-noout", "-ext", "subjectAltName"],
    {
      encoding: "utf8",
    },
  );
  assert.match(sanText, /DNS:localhost/);
  assert.match(sanText, /IP Address:127\.0\.0\.1/);
  assert.match(sanText, /IP Address:192\.168\.1\.10/);

  const second = ensureDevHttpsCert({ certDir: dir, ips: ["192.168.1.10"] });
  assert.equal(second.reused, true);
  assert.equal(second.cert, first.cert);

  const third = ensureDevHttpsCert({ certDir: dir, ips: ["192.168.1.20"] });
  assert.equal(third.reused, false);
  const sanUpdated = execFileSync(
    "openssl",
    ["x509", "-in", third.cert, "-noout", "-ext", "subjectAltName"],
    {
      encoding: "utf8",
    },
  );
  assert.match(sanUpdated, /IP Address:192\.168\.1\.20/);

  if (third.method === "local-ca") {
    assert.ok(third.ca);
    execFileSync("openssl", ["verify", "-CAfile", third.ca, third.cert], { stdio: "ignore" });
    if (process.platform !== "win32") {
      const caKeyMode = (await stat(join(dir, "rootCA-key.pem"))).mode & 0o777;
      assert.equal(caKeyMode, 0o600);
    }
  }
});

test("createPreviewTlsServer terminates TLS and forwards x-forwarded-proto=https", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "dev-anywhere-pv-tls-"));
  const upstream = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        proto: req.headers["x-forwarded-proto"],
        host: req.headers.host,
        url: req.url,
      }),
    );
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const certInfo = ensureDevHttpsCert({ certDir: dir, ips: [] });
  const tlsServer = createPreviewTlsServer({
    cert: await readFile(certInfo.cert),
    key: await readFile(certInfo.key),
    targetPort: upstream.address().port,
  });
  await new Promise((resolve) => tlsServer.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise((resolve) => tlsServer.close(resolve));
    await new Promise((resolve) => upstream.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });

  const port = tlsServer.address().port;
  const body = await new Promise((resolve, reject) => {
    const req = https.get(
      {
        hostname: "127.0.0.1",
        port,
        path: "/hello?a=1",
        ca: certInfo.ca ? readFileSync(certInfo.ca) : undefined,
        rejectUnauthorized: Boolean(certInfo.ca),
      },
      (res) => {
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => resolve(JSON.parse(data)));
      },
    );
    req.on("error", reject);
  });
  assert.equal(body.proto, "https");
  assert.equal(body.host, `127.0.0.1:${port}`);
  assert.equal(body.url, "/hello?a=1");
});

test("proxyIdentityPath normalizes HTTP/WS URLs and isolates profiles", () => {
  const a = proxyIdentityPath("local", "http://localhost:3100/", "/tmp/home");
  const b = proxyIdentityPath("local", "ws://localhost:3100", "/tmp/home");
  const c = proxyIdentityPath("default", "ws://localhost:3100", "/tmp/home");
  assert.equal(a, b);
  assert.match(a.replaceAll("\\", "/"), /\/profiles\/local\/identity\/[0-9a-f]{64}\.json$/);
  assert.notEqual(a, c);
  assert.doesNotMatch(c.replaceAll("\\", "/"), /\/profiles\//);
});

test("rewriteApprovalUrl points local pairing links at the Vite dev origin and LAN phone origin", () => {
  const line = "http://localhost:3100/#/pair/abc-123?h=deadbeef";
  const result = rewriteApprovalUrl(
    line,
    3100,
    "https://localhost:5173",
    "https://192.168.2.241:5173",
  );
  assert.equal(result.url, "https://localhost:5173/#/pair/abc-123?h=deadbeef");
  assert.equal(result.lanUrl, "https://192.168.2.241:5173/#/pair/abc-123?h=deadbeef");
  assert.equal(result.line, result.url);

  const untouched = rewriteApprovalUrl(
    "Verify that both screens show the same code: 123-456",
    3100,
    "https://localhost:5173",
    null,
  );
  assert.equal(untouched.url, null);
  assert.equal(untouched.lanUrl, null);
  assert.equal(untouched.line, "Verify that both screens show the same code: 123-456");
});
