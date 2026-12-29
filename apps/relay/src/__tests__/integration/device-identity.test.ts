import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clientSessionText, proxyTicketText } from "@dev-anywhere/shared";
import { createLogger } from "@dev-anywhere/shared/logger";
import { createRelayServer, type RelayServer } from "#src/server.js";
import { getPort } from "../helpers.js";
import { beginPair, browser, keys, pairProxy, post, read } from "../identity-helpers.js";

const logger = createLogger({ name: "identity-test", silent: true });
const password = "enroll-browser";
let relay: RelayServer | undefined;
let origin: string;
let root: string | undefined;

async function start(dataDir?: string) {
  relay = createRelayServer({ logger, dataDir, clientToken: password, webAssetDir: false });
  relay.httpServer.listen(0, "127.0.0.1");
  await once(relay.httpServer, "listening");
  origin = "http://127.0.0.1:" + getPort(relay);
}
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await relay?.close();
  relay = undefined;
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

async function signIn(key = keys()) {
  const challenge = await read<{ challengeId: string; networkId: string; nonce: string }>(
    await post(origin, "/auth/client/challenge"),
  );
  return {
    challengeId: challenge.challengeId,
    ed25519PublicKey: key.ed25519PublicKey,
    x25519PublicKey: key.x25519PublicKey,
    signature: key.sign(clientSessionText({ ...key, ...challenge })),
    deviceName: "Desktop browser",
  };
}

describe("browser credentials", () => {
  it("enrolls a browser using non-exportable WebCrypto keys and SPKI public keys", async () => {
    await start();
    const { subtle } = globalThis.crypto;
    const signing = await subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"]);
    const encryption = await subtle.generateKey({ name: "X25519" }, false, ["deriveBits"]);
    if (!("publicKey" in signing) || !("publicKey" in encryption))
      throw new Error("Expected key pairs");
    expect(signing.privateKey.extractable).toBe(false);
    const ed25519PublicKey = Buffer.from(
      await subtle.exportKey("spki", signing.publicKey),
    ).toString("base64url");
    const x25519PublicKey = Buffer.from(
      await subtle.exportKey("spki", encryption.publicKey),
    ).toString("base64url");
    const challenge = await read<{ challengeId: string; networkId: string; nonce: string }>(
      await post(origin, "/auth/client/challenge"),
    );
    const text = [
      "da-client-session-v1",
      challenge.networkId,
      challenge.challengeId,
      challenge.nonce,
      ed25519PublicKey,
      x25519PublicKey,
    ].join("\n");
    const signature = Buffer.from(
      await subtle.sign("Ed25519", signing.privateKey, new TextEncoder().encode(text)),
    ).toString("base64url");
    const body = {
      challengeId: challenge.challengeId,
      ed25519PublicKey,
      x25519PublicKey,
      signature,
      legacyClientToken: password,
      deviceName: "WebCrypto",
    };
    expect(
      (
        await post(origin, "/auth/client/session", {
          ...body,
          ed25519PublicKey: ed25519PublicKey + "=",
        })
      ).status,
    ).toBe(400);
    expect((await post(origin, "/auth/client/session", body)).status).toBe(200);
  });

  it("accepts either bootstrap field, consumes challenges once and never permits invalid signatures or key substitution", async () => {
    await start();
    const key = keys();
    const first = await signIn(key);
    const deny = await post(origin, "/auth/client/session", {
      ...first,
      legacyClientToken: password,
      clientToken: "wrong",
    });
    expect(deny.status).toBe(401);
    expect(await deny.json()).toEqual({ error: "invalid_client_token" });
    const replay = await post(origin, "/auth/client/session", { ...first, clientToken: password });
    expect(await replay.json()).toEqual({ error: "invalid_challenge" });
    const substituted = await post(origin, "/auth/client/session", {
      ...(await signIn(key)),
      x25519PublicKey: keys().x25519PublicKey,
      clientToken: password,
    });
    expect(substituted.status).toBe(403);
    const malformed = await post(origin, "/auth/client/session", {
      ...(await signIn(key)),
      ed25519PublicKey: key.x25519PublicKey,
      clientToken: password,
    });
    expect(malformed.status).toBe(400);
    const valid = await post(origin, "/auth/client/session", {
      ...(await signIn(key)),
      clientToken: password,
    });
    expect(valid.headers.get("set-cookie")).toMatch(
      /^da_session=[\w-]{43}; HttpOnly; SameSite=Lax; Path=\/; Max-Age=2592000$/u,
    );
    expect(valid.headers.get("cache-control")).toBe("no-store");
    const cookie = valid.headers.get("set-cookie")!.split(";")[0];
    const device = await read<{ authEpoch: number; deviceId: string; authMode: string }>(valid);
    expect(device).toMatchObject({ authEpoch: 1, authMode: "device" });
    const secure = await post(origin, "/auth/client/session", await signIn(key), {
      "x-forwarded-proto": "https, http",
      origin: origin.replace("http:", "https:"),
    });
    expect(secure.headers.get("set-cookie")).toMatch(
      /^__Host-da-session=[\w-]{43}; HttpOnly; Secure; SameSite=Lax; Path=\/; Max-Age=2592000$/u,
    );
    expect(await secure.json()).toMatchObject({ deviceId: device.deviceId });
    const current = await fetch(origin + "/api/auth/client", { headers: { cookie } });
    expect(await current.json()).toEqual({
      authenticated: true,
      authMode: "device",
      deviceId: device.deviceId,
      canApprovePairing: true,
    });
    const forbidden = await post(origin, "/auth/client/logout", {}, { cookie, origin: "null" });
    expect(forbidden.status).toBe(403);
    const loggedOut = await post(origin, "/auth/client/logout", {}, { cookie });
    expect(loggedOut.status).toBe(204);
    expect(loggedOut.headers.get("set-cookie")).toContain("Max-Age=0");
    expect((await fetch(origin + "/api/devices", { headers: { cookie } })).status).toBe(401);
    await expect(browser(origin, password, key)).rejects.toThrow("device_revoked");
    const other = await browser(origin, password);
    const list = await fetch(origin + "/api/devices", { headers: { cookie: other.cookie } });
    expect(await list.json()).toMatchObject({ devices: [{ deviceId: other.deviceId }] });
  });

  it("limits unauthenticated challenges, and expires pending challenges and sessions", async () => {
    await start();
    vi.useFakeTimers({ toFake: ["Date"] });
    const user = await browser(origin, password);
    const request = await signIn(user.key);
    // Date-only mocks do not install interval or network timers.
    vi.setSystemTime(Date.now() + 61_000);
    expect((await post(origin, "/auth/client/session", request)).status).toBe(401);
    for (let i = 0; i < 120; i++)
      expect((await post(origin, "/auth/client/challenge")).status).toBe(200);
    expect((await post(origin, "/auth/client/challenge")).status).toBe(429);
    vi.setSystemTime(Date.now() + 31 * 86_400_000);
    expect(
      (await fetch(origin + "/api/devices", { headers: { cookie: user.cookie } })).status,
    ).toBe(401);
  });
});

describe("signed pairing and persistence", () => {
  it("enforces poll, session, origin, transcript, time and state boundaries before approving", async () => {
    await start();
    const approver = await browser(origin, password);
    const { cookie } = approver;
    const pair = await beginPair(origin, "test-proxy");
    const { path, commit, headers, input, init } = pair;
    expect((await post(origin, path + "/commit", commit)).status).toBe(401);
    expect(
      (await post(origin, path + "/commit", { ...commit, requestHash: "a".repeat(43) }, headers))
        .status,
    ).toBe(403);
    expect(
      (
        await post(
          origin,
          path + "/commit",
          { ...commit, deviceSignature: keys().sign("wrong") },
          headers,
        )
      ).status,
    ).toBe(403);
    expect((await post(origin, "/pair/init", { ...input, deviceName: "bad\nfield" })).status).toBe(
      400,
    );
    const committed = await post(origin, path + "/commit", commit, headers);
    expect(await committed.json()).toMatchObject({ status: "pending_approval" });
    expect((await pair.claim()).status).toBe(202);
    expect((await pair.claim(Date.now() - 301_000)).status).toBe(403);
    const url = origin + "/api" + path;
    expect((await fetch(url, { headers })).status).toBe(401);
    const view = await fetch(url, { headers: { cookie } });
    expect(await view.json()).toEqual({
      pairId: init.pairId,
      networkId: init.networkId,
      serverNonce: init.serverNonce,
      expiresAt: init.expiresAt,
      ...input,
      ...commit,
      status: "pending_approval",
    });
    const grant = pair.grant(approver);
    const approve = path + "/approve";
    expect((await post(origin, approve, grant)).status).toBe(401);
    expect(
      (await post(origin, approve, grant, { cookie, origin: "https://wrong.example" })).status,
    ).toBe(403);
    expect(
      (await post(origin, approve, { ...grant, approvedAt: grant.approvedAt - 5 }, { cookie }))
        .status,
    ).toBe(403);
    const approval = await post(origin, approve, { ...grant, name: "Renamed" }, { cookie });
    const response = await read<{ deviceId: string }>(approval);
    expect(response).toMatchObject({ status: "approved", proxyId: "test-proxy" });
    expect((await post(origin, path + "/deny", {}, { cookie })).status).toBe(409);
    const claim = await pair.claim();
    expect(await claim.json()).toMatchObject({
      deviceId: response.deviceId,
      status: "approved",
      authEpoch: 1,
      grant: {
        ...grant,
        approverDeviceId: approver.deviceId,
        approverEd25519PublicKey: approver.key.ed25519PublicKey,
      },
    });
    expect((await pair.claim()).status).toBe(200);
    const conflict = await beginPair(origin, "test-proxy");
    await read(await post(origin, conflict.path + "/commit", conflict.commit, conflict.headers));
    expect(
      (await post(origin, conflict.path + "/approve", conflict.grant(approver), { cookie })).status,
    ).toBe(409);
    expect((await post(origin, conflict.path + "/deny", {}, { cookie })).status).toBe(200);
    const denied = await conflict.claim();
    expect(denied.status).toBe(410);
    expect(await denied.json()).toEqual({ error: "pair_denied" });
    const repeated = await pairProxy(origin, approver, "test-proxy", pair.key);
    expect(repeated.deviceId).toBe(response.deviceId);
    const challenge = await read<{ challengeId: string; networkId: string; nonce: string }>(
      await post(origin, "/auth/proxy/challenge", { deviceId: repeated.deviceId }),
    );
    const ticket = {
      deviceId: repeated.deviceId,
      challengeId: challenge.challengeId,
      signature: pair.key.sign(proxyTicketText({ ...challenge, deviceId: repeated.deviceId })),
    };
    expect((await post(origin, "/auth/proxy/ticket", ticket)).status).toBe(200);
    expect((await post(origin, "/auth/proxy/ticket", ticket)).status).toBe(401);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 61_000);
    expect((await pair.claim()).status).toBe(410);
    vi.setSystemTime(Date.now() + 301_000);
    expect(await (await conflict.claim()).json()).toEqual({ error: "pair_expired" });
  });

  it("preserves network, devices and hashed sessions across restarts, but discards tickets", async () => {
    root = mkdtempSync(join(tmpdir(), "relay-identity-"));
    await start(root);
    const client = await browser(origin, password);
    const headers = { cookie: client.cookie };
    const proxy = await pairProxy(origin, client, "persistent");
    const unused = await proxy.ticket();
    const path = join(root, "identity.sqlite");
    const { DatabaseSync } = createRequire(import.meta.url)(
      "node:sqlite",
    ) as typeof import("node:sqlite");
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      expect(db.prepare("PRAGMA journal_mode").get()).toMatchObject({ journal_mode: "wal" });
      expect(db.prepare("SELECT * FROM sessions").get()!.sessionHash).not.toBe(
        client.cookie.split("=")[1],
      );
      expect(db.prepare("SELECT * FROM pairs").get()!.pollHash).not.toBe(proxy.pair.init.pollToken);
      await relay!.close();
      relay = undefined;
      await start(root);
      expect(await (await fetch(origin + "/health")).json()).toMatchObject({
        networkId: client.networkId,
        auth: { hasEnrolledDevices: true },
      });
      expect((await fetch(origin + "/api/devices", { headers })).status).toBe(200);
      expect(
        (
          await fetch(origin + "/api/proxy-upgrade-bootstrap", {
            headers: { "x-proxy-ticket": unused },
          })
        ).status,
      ).toBe(401);
      const revoke = "/devices/" + proxy.deviceId + "/revoke";
      expect((await post(origin, revoke, {}, headers)).status).toBe(200);
      expect((await post(origin, revoke, {}, headers)).status).toBe(200);
      expect(
        db.prepare("SELECT * FROM devices WHERE deviceId = ?").get(proxy.deviceId),
      ).toMatchObject({
        status: "revoked",
        authEpoch: 2,
      });
      expect((await post(origin, "/pair/init", proxy.pair.input)).status).toBe(403);
      await relay!.close();
      relay = undefined;
      await start(root);
      const revoked = await post(origin, "/auth/proxy/challenge", { deviceId: proxy.deviceId });
      expect(await revoked.json()).toEqual({ error: "device_revoked" });
      expect((await fetch(origin + "/api/devices", { headers })).status).toBe(200);
      expect(readFileSync(path).includes(Buffer.from(password))).toBe(false);
    } finally {
      db.close();
    }
  });

  it("fails closed when persistence is required but the directory is absent or unusable", () => {
    root = mkdtempSync(join(tmpdir(), "relay-identity-required-"));
    vi.stubEnv("RELAY_REQUIRE_DEVICE_AUTH", "1");
    expect(() => createRelayServer({ logger })).toThrow(/DATA_DIR/);
    expect(() => createRelayServer({ logger, dataDir: join(root!, "missing") })).toThrow();
    const file = join(root, "file");
    writeFileSync(file, "not a directory");
    expect(() => createRelayServer({ logger, dataDir: file })).toThrow();

    const corruptDir = mkdtempSync(join(tmpdir(), "relay-identity-corrupt-"));
    const { DatabaseSync } = createRequire(import.meta.url)(
      "node:sqlite",
    ) as typeof import("node:sqlite");
    const badDb = new DatabaseSync(join(corruptDir, "identity.sqlite"));
    badDb.exec(
      "CREATE TABLE unrelated (id INTEGER PRIMARY KEY); INSERT INTO unrelated VALUES (1);",
    );
    badDb.close();
    expect(() => createRelayServer({ logger, dataDir: corruptDir })).toThrow(
      /missing network identity/,
    );
  });

  it("does not lock requestedProxyId when an approved pairing expires unclaimed", async () => {
    await start();
    const approver = await browser(origin, password);
    const headers = { cookie: approver.cookie };
    const abandoned = await beginPair(origin, "abandoned-proxy");
    expect(
      (await post(origin, abandoned.path + "/commit", abandoned.commit, abandoned.headers)).status,
    ).toBe(200);
    expect(
      (await post(origin, abandoned.path + "/approve", abandoned.grant(approver), headers)).status,
    ).toBe(200);

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 301_000);
    const replacement = await pairProxy(origin, approver, "abandoned-proxy");
    expect(replacement.proxyId).toBe("abandoned-proxy");
  });
});
