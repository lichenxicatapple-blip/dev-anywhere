import { randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { PairRequest } from "@dev-anywhere/shared";
import { AuthError, secret, sha256 } from "./crypto.js";

const SESSION_MS = 30 * 24 * 60 * 60_000;
const MAX_PAIR_REQUESTS = 256;

export interface Device {
  deviceId: string;
  role: "client" | "proxy";
  status: "active" | "revoked";
  authEpoch: number;
  ed25519PublicKey: string;
  x25519PublicKey: string | null;
  proxyId: string | null;
  name: string;
  platform: string | null;
  osName: string | null;
  createdAt: number;
  lastSeenAt: number;
}

export interface Pair extends PairRequest {
  status: "created" | "pending_approval" | "denied" | "approved" | "claimed";
  requestHash?: string;
  deviceSignature?: string;
  deviceId?: string;
  approvedProxyId?: string;
  approvedName?: string;
  grant?: {
    approverDeviceId: string;
    approverEd25519PublicKey: string;
    approvedAt: number;
    grantSignature: string;
  };
}

export class IdentityStore {
  private readonly db: DatabaseSync;
  readonly networkId: string;

  constructor(dataDir?: string) {
    const required = process.env.RELAY_REQUIRE_DEVICE_AUTH === "1";
    if (required && !dataDir?.trim()) {
      throw new Error("RELAY_REQUIRE_DEVICE_AUTH=1 requires a writable DATA_DIR");
    }

    const { DatabaseSync } = createRequire(import.meta.url)(
      "node:sqlite",
    ) as typeof import("node:sqlite");
    let path = ":memory:";
    let hadExistingDb = false;
    if (dataDir) {
      // A missing mount must not silently create a fresh identity at the mount point.
      if (!required) mkdirSync(dataDir, { recursive: true });
      path = join(dataDir, "identity.sqlite");
      closeSync(openSync(path, "a", 0o600));
      hadExistingDb = statSync(path).size > 0;
    }
    this.db = new DatabaseSync(path);
    try {
      this.db.exec(`
        PRAGMA busy_timeout = 5000;
        PRAGMA journal_mode = WAL;
        PRAGMA foreign_keys = ON;
        CREATE TABLE IF NOT EXISTS network (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          networkId TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS devices (
          deviceId TEXT PRIMARY KEY,
          role TEXT NOT NULL CHECK (role IN ('client','proxy')),
          status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
          authEpoch INTEGER NOT NULL DEFAULT 1,
          ed25519PublicKey TEXT NOT NULL UNIQUE,
          x25519PublicKey TEXT,
          proxyId TEXT,
          name TEXT NOT NULL,
          platform TEXT,
          osName TEXT,
          createdAt INTEGER NOT NULL,
          lastSeenAt INTEGER NOT NULL
        );
        CREATE UNIQUE INDEX IF NOT EXISTS active_proxy ON devices(proxyId) WHERE status = 'active';
        CREATE INDEX IF NOT EXISTS reserved_proxy ON devices(proxyId);
        CREATE TABLE IF NOT EXISTS sessions (
          sessionHash TEXT PRIMARY KEY,
          deviceId TEXT NOT NULL REFERENCES devices(deviceId),
          authEpoch INTEGER NOT NULL,
          expiresAt INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS sessions_device ON sessions(deviceId, expiresAt);
        CREATE TABLE IF NOT EXISTS pairs (
          pairId TEXT PRIMARY KEY,
          pollHash TEXT NOT NULL,
          expiresAt INTEGER NOT NULL,
          data TEXT NOT NULL
        );
      `);
      if (required && hadExistingDb) {
        const existingNetwork = this.db.prepare("SELECT networkId FROM network WHERE id = 1").get();
        if (!existingNetwork) {
          throw new Error("Existing identity database is missing network identity");
        }
      }
      this.db
        .prepare("INSERT OR IGNORE INTO network(id, networkId) VALUES(1, ?)")
        .run(randomUUID());
      this.networkId = this.db.prepare("SELECT networkId FROM network").get()!.networkId as string;
      this.cleanup();
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  cleanup(): void {
    const now = Date.now();
    this.db.prepare("DELETE FROM sessions WHERE expiresAt <= ?").run(now);
    this.db.prepare("DELETE FROM pairs WHERE expiresAt <= ?").run(now);
  }

  // No await between the authorization check, the mutation, and commit.
  transaction<T>(run: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = run();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  get hasEnrolledDevices(): boolean {
    return !!this.db.prepare("SELECT 1 FROM devices WHERE status = 'active' LIMIT 1").get();
  }

  device(id: string): Device | undefined {
    return this.db.prepare("SELECT * FROM devices WHERE deviceId = ?").get(id) as unknown as
      | Device
      | undefined;
  }

  private byKey(key: string): Device | undefined {
    return this.db
      .prepare("SELECT * FROM devices WHERE ed25519PublicKey = ?")
      .get(key) as unknown as Device | undefined;
  }

  devices(): Device[] {
    return this.db
      .prepare("SELECT * FROM devices WHERE status = 'active' ORDER BY createdAt")
      .all() as unknown as Device[];
  }

  reserved(proxyId: string): boolean {
    // Keep revoked IDs reserved for a future *approved* pairing as well.
    return !!this.db.prepare("SELECT 1 FROM devices WHERE proxyId = ? LIMIT 1").get(proxyId);
  }

  touch(deviceId: string): void {
    this.db
      .prepare("UPDATE devices SET lastSeenAt = ? WHERE deviceId = ? AND status = 'active'")
      .run(Date.now(), deviceId);
  }

  createClientSession(
    input: {
      ed25519PublicKey: string;
      x25519PublicKey?: string;
      deviceName: string;
      platform?: string;
    },
    allowEnrollment: boolean,
  ) {
    return this.transaction(() => {
      const existing = this.byKey(input.ed25519PublicKey);
      const now = Date.now();
      const deviceId = existing?.deviceId ?? randomUUID();
      if (existing) {
        if (existing.status !== "active") throw new AuthError(403, "device_revoked");
        if (
          existing.role !== "client" ||
          existing.x25519PublicKey !== (input.x25519PublicKey ?? null)
        ) {
          throw new AuthError(403, "device_key_mismatch");
        }
        this.touch(deviceId);
      } else {
        if (!allowEnrollment) throw new AuthError(401, "invalid_client_token");
        this.db
          .prepare(
            `INSERT INTO devices
          (deviceId, role, ed25519PublicKey, x25519PublicKey, name, platform, createdAt, lastSeenAt)
          VALUES (?, 'client', ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            deviceId,
            input.ed25519PublicKey,
            input.x25519PublicKey ?? null,
            input.deviceName,
            input.platform ?? null,
            now,
            now,
          );
      }
      const session = secret();
      const authEpoch = existing?.authEpoch ?? 1;
      const expiresAt = now + SESSION_MS;
      this.db
        .prepare("INSERT INTO sessions VALUES (?, ?, ?, ?)")
        .run(sha256(session), deviceId, authEpoch, expiresAt);
      // Bound abandoned sign-ins, without invalidating another tab on every refresh.
      this.db
        .prepare(
          `DELETE FROM sessions WHERE rowid IN (
        SELECT rowid FROM sessions WHERE deviceId = ? ORDER BY expiresAt DESC, rowid DESC LIMIT -1 OFFSET 32
      )`,
        )
        .run(deviceId);
      return {
        session,
        deviceId,
        authEpoch,
        expiresAt,
        networkId: this.networkId,
        authMode: "device" as const,
      };
    });
  }

  clientSession(session: string): Device | undefined {
    return this.db
      .prepare(
        `SELECT d.* FROM sessions s JOIN devices d ON d.deviceId = s.deviceId
      WHERE s.sessionHash = ? AND s.expiresAt > ? AND s.authEpoch = d.authEpoch
        AND d.role = 'client' AND d.status = 'active'`,
      )
      .get(sha256(session), Date.now()) as unknown as Device | undefined;
  }

  revoke(id: string): Device {
    return this.transaction(() => {
      const device = this.device(id);
      if (!device) throw new AuthError(404, "device_not_found");
      if (device.status === "active") {
        this.db
          .prepare(
            "UPDATE devices SET status = 'revoked', authEpoch = authEpoch + 1 WHERE deviceId = ?",
          )
          .run(id);
        this.db.prepare("DELETE FROM sessions WHERE deviceId = ?").run(id);
      }
      return device;
    });
  }

  createPair(pair: Pair, pollToken: string): void {
    this.transaction(() => {
      const existing = this.byKey(pair.ed25519PublicKey);
      if (existing?.status === "revoked") throw new AuthError(403, "device_revoked");
      if (
        existing &&
        (existing.role !== "proxy" || existing.x25519PublicKey !== pair.x25519PublicKey)
      ) {
        throw new AuthError(409, "device_key_mismatch");
      }
      this.db.prepare("DELETE FROM pairs WHERE expiresAt <= ?").run(Date.now());
      if (
        Number(this.db.prepare("SELECT count(*) AS total FROM pairs").get()!.total) >=
        MAX_PAIR_REQUESTS
      ) {
        throw new AuthError(429, "too_many_pair_requests");
      }
      this.db
        .prepare("INSERT INTO pairs VALUES (?, ?, ?, ?)")
        .run(pair.pairId, sha256(pollToken), pair.expiresAt, JSON.stringify(pair));
    });
  }

  pair(id: string, pollToken?: string): Pair {
    const row = this.db.prepare("SELECT * FROM pairs WHERE pairId = ?").get(id);
    if (!row || Number(row.expiresAt) <= Date.now()) throw new AuthError(410, "pair_expired");
    if (pollToken !== undefined && row.pollHash !== sha256(pollToken)) {
      throw new AuthError(401, "invalid_poll_token");
    }
    return JSON.parse(row.data as string) as Pair;
  }

  updatePair(pair: Pair, expiresAt = pair.expiresAt): void {
    this.db
      .prepare("UPDATE pairs SET data = ?, expiresAt = ? WHERE pairId = ?")
      .run(JSON.stringify(pair), expiresAt, pair.pairId);
  }

  prepareProxyBinding(pair: Pair): { deviceId: string; proxyId: string } {
    const existing = this.byKey(pair.ed25519PublicKey);
    if (existing) {
      if (existing.status !== "active") throw new AuthError(403, "device_revoked");
      if (
        existing.role !== "proxy" ||
        existing.x25519PublicKey !== pair.x25519PublicKey ||
        !existing.proxyId
      ) {
        throw new AuthError(409, "device_key_mismatch");
      }
      if (pair.requestedProxyId && existing.proxyId !== pair.requestedProxyId) {
        throw new AuthError(409, "proxy_id_conflict");
      }
      return { deviceId: existing.deviceId, proxyId: existing.proxyId };
    }
    const proxyId = pair.approvedProxyId ?? pair.requestedProxyId ?? randomUUID();
    if (
      this.db.prepare("SELECT 1 FROM devices WHERE proxyId = ? AND status = 'active'").get(proxyId)
    ) {
      throw new AuthError(409, "proxy_id_conflict");
    }
    return { deviceId: pair.deviceId ?? randomUUID(), proxyId };
  }

  // Materializes the approved proxy device when claimed by the holder of its private key.
  bindProxy(
    pair: Pair,
    name: string,
    assigned?: { deviceId: string; proxyId: string },
  ): { deviceId: string; proxyId: string } {
    const existing = this.byKey(pair.ed25519PublicKey);
    if (existing) {
      if (existing.status !== "active") throw new AuthError(403, "device_revoked");
      if (
        existing.role !== "proxy" ||
        existing.x25519PublicKey !== pair.x25519PublicKey ||
        !existing.proxyId
      ) {
        throw new AuthError(409, "device_key_mismatch");
      }
      if (pair.requestedProxyId && existing.proxyId !== pair.requestedProxyId) {
        throw new AuthError(409, "proxy_id_conflict");
      }
      this.db
        .prepare("UPDATE devices SET name = ?, osName = ? WHERE deviceId = ?")
        .run(name, pair.osName, existing.deviceId);
      return { deviceId: existing.deviceId, proxyId: existing.proxyId };
    }
    const proxyId = assigned?.proxyId ?? pair.requestedProxyId ?? randomUUID();
    if (
      this.db.prepare("SELECT 1 FROM devices WHERE proxyId = ? AND status = 'active'").get(proxyId)
    ) {
      throw new AuthError(409, "proxy_id_conflict");
    }
    const deviceId = assigned?.deviceId ?? randomUUID();
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO devices
      (deviceId, role, ed25519PublicKey, x25519PublicKey, proxyId, name, osName, createdAt, lastSeenAt)
      VALUES (?, 'proxy', ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        deviceId,
        pair.ed25519PublicKey,
        pair.x25519PublicKey,
        proxyId,
        name,
        pair.osName,
        now,
        now,
      );
    return { deviceId, proxyId };
  }
}
