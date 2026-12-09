import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { nanoid } from "nanoid";
import {
  encodeContentDisposition,
  FILE_TUNNEL_HEALTH_HEADER,
  FILE_TUNNEL_HEALTH_PATH,
  parseRemoteFileRange,
  serializeControl,
  type ControlMessage,
} from "@dev-anywhere/shared";
import {
  startCloudflaredQuickTunnel,
  type CloudflaredQuickTunnel,
} from "../common/cloudflared-quick-tunnel.js";
import { serviceLogger } from "../common/logger.js";
import { CloudflaredLocator } from "./preview/cloudflared-locator.js";
import { guessMimeType, resolveRemoteFilePath } from "./remote-file-path.js";
import type { SessionManager } from "./session-manager.js";
import type { FileUploadReceiver } from "./file-upload-receiver.js";
import type { RelayConnection } from "./relay-connection.js";

type Request = ControlMessage<"remote_file_tunnel_request">;
type Grant = Pick<Request, "sessionId" | "transfer"> & {
  expires: number;
  timer: NodeJS.Timeout;
  requests: number;
  upload?: Awaited<ReturnType<FileUploadReceiver["open"]>>;
  writer?: { request: IncomingMessage; done: Promise<void> };
  cancelled?: boolean;
  savedPath?: string;
};
const IDLE_MS = 5 * 60_000;

class FileTunnelOrigin {
  private readonly grants = new Map<string, Grant>();
  private readonly server = createServer({ requestTimeout: 0 }, (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    const target = req.url ?? "";
    if (target === FILE_TUNNEL_HEALTH_PATH && req.method === "HEAD") {
      res
        .writeHead(204, {
          [FILE_TUNNEL_HEALTH_HEADER]: "1",
          "Access-Control-Expose-Headers": FILE_TUNNEL_HEALTH_HEADER,
        })
        .end();
      return;
    }
    const split = target.indexOf("?");
    const path = split < 0 ? target : target.slice(0, split);
    const query = split < 0 ? "" : target.slice(split);
    const grant = this.grants.get(path);
    const session = grant && this.sessions.getSession(grant.sessionId);
    if (!grant || !session || grant.cancelled || (!grant.requests && grant.expires <= Date.now())) {
      res.writeHead(404).end();
      return;
    }
    if (req.method === "OPTIONS") {
      res
        .writeHead(204, {
          "Access-Control-Allow-Methods": "GET, HEAD, POST, DELETE",
          "Access-Control-Allow-Headers": "Content-Type, Range",
          "Access-Control-Max-Age": "600",
        })
        .end();
      return;
    }
    grant.requests++;
    const done = this.begin();
    const operation =
      grant.transfer.direction === "download"
        ? this.download(req, res, session.cwd, grant.transfer)
        : this.upload(req, res, path, query, grant);
    void operation
      .catch(() => {
        if (!res.headersSent && !res.destroyed) res.writeHead(500).end();
        else res.destroy();
      })
      .finally(() => {
        grant.requests--;
        if (!grant.cancelled && this.grants.get(path) === grant) {
          grant.expires = Date.now() + IDLE_MS;
          grant.timer.refresh();
        }
        done();
      });
  });
  private readonly lifetime = new AbortController();
  private directory?: string;
  private tunnel?: CloudflaredQuickTunnel;
  private active = 0;
  private held = false;
  private idle?: NodeJS.Timeout;
  private stopping?: Promise<void>;
  readonly ready: Promise<string>;

  constructor(
    private readonly sessions: Pick<SessionManager, "getSession">,
    private readonly uploads: FileUploadReceiver,
    locator: CloudflaredLocator,
    startTunnel: typeof startCloudflaredQuickTunnel,
    private readonly onClose: (cleanup: Promise<void>) => void,
  ) {
    this.updateIdleTimer();
    this.ready = this.start(locator, startTunnel).catch(async (error) => {
      await this.close();
      throw error;
    });
  }

  private async start(
    locator: CloudflaredLocator,
    startTunnel: typeof startCloudflaredQuickTunnel,
  ) {
    const { command, env, capability } = await locator.inspect();
    if (!command)
      throw new Error(capability.available ? "开发机无法运行 cloudflared" : capability.error);
    const signal = this.lifetime.signal;
    signal.throwIfAborted();
    this.directory = mkdtempSync(join(tmpdir(), "dev-anywhere-file-tunnel-"));
    const configPath = join(this.directory, "cloudflared.yml");
    writeFileSync(configPath, "{}\n", { mode: 0o600 });
    await new Promise<void>((resolve, reject) => {
      const cancel = () => reject(signal.reason);
      signal.addEventListener("abort", cancel, { once: true });
      this.server.once("error", reject);
      this.server.listen({ port: 0, host: "127.0.0.1", signal }, () => {
        signal.removeEventListener("abort", cancel);
        resolve();
      });
    });
    signal.throwIfAborted();
    const address = this.server.address();
    if (!address || typeof address === "string") throw new Error("文件服务未启动");
    const tunnel = startTunnel({
      cloudflaredBin: command,
      env,
      configPath,
      protocol: "http2",
      originUrl: "http://127.0.0.1:" + address.port,
    });
    this.tunnel = tunnel;
    tunnel.child.once("exit", () => {
      void this.close();
    });
    try {
      const [url] = await Promise.all([tunnel.publicUrl, tunnel.connectionReady]);
      return url;
    } catch (error) {
      // getOutput redacts public tunnel hostnames. Only report the upstream HTTP status.
      const status = tunnel
        .getOutput()
        .match(/(?:status_code[=: ]+|status code[=: ]+|HTTP[ /]+)([45]\d\d)\b/i)?.[1];
      if (status)
        throw new Error("Cloudflare 创建文件隧道失败（HTTP " + status + "）", { cause: error });
      throw error;
    }
  }

  async issue(message: Request): Promise<string> {
    const base = await this.ready;
    this.lifetime.signal.throwIfAborted();
    if (!this.sessions.getSession(message.sessionId)) throw new Error("会话不存在");
    const path = "/files/" + nanoid(32);
    const timer = setTimeout(() => {
      const grant = this.grants.get(path);
      if (!grant || (grant.transfer.direction === "download" && grant.requests)) return;
      void this.discardGrant(path, grant).catch((err: unknown) => {
        serviceLogger.warn({ err }, "Failed to discard expired file upload");
      });
    }, IDLE_MS).unref();
    this.grants.set(path, {
      sessionId: message.sessionId,
      transfer: message.transfer,
      expires: Date.now() + IDLE_MS,
      requests: 0,
      timer,
    });
    this.updateIdleTimer();
    return base + path;
  }

  async cancelUpload(grantId: string, sessionId: string): Promise<void> {
    const path = "/files/" + grantId;
    const grant = this.grants.get(path);
    if (grant?.sessionId === sessionId && grant.transfer.direction === "upload") {
      await this.discardGrant(path, grant);
    }
  }

  private async discardGrant(path: string, grant: Grant): Promise<void> {
    grant.cancelled = true;
    clearTimeout(grant.timer);
    try {
      grant.writer?.request.destroy();
      await grant.writer?.done;
      await grant.upload?.discard();
    } finally {
      this.grants.delete(path);
    }
  }

  setWarm(held: boolean): void {
    this.held = held;
    this.updateIdleTimer();
  }

  private updateIdleTimer(): void {
    clearTimeout(this.idle);
    if (!this.held && !this.active && !this.lifetime.signal.aborted) {
      this.idle = setTimeout(() => void this.close(), IDLE_MS).unref();
    }
  }

  private begin() {
    this.active++;
    clearTimeout(this.idle);
    return () => {
      this.active--;
      this.updateIdleTimer();
    };
  }

  private async upload(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
    query: string,
    grant: Grant,
  ) {
    if (req.method === "HEAD") {
      res
        .writeHead(204, {
          "X-File-Upload": "ready",
          "Access-Control-Expose-Headers": "X-File-Upload",
        })
        .end();
      return;
    }
    if (req.method === "DELETE") {
      await this.discardGrant(path, grant);
      res.writeHead(204).end();
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }
    if (grant.writer) {
      res.writeHead(409).end();
      return;
    }
    const finish = query === "?finish";
    if (finish && grant.savedPath) {
      res.end(JSON.stringify({ path: grant.savedPath }));
      return;
    }
    if (grant.savedPath || (!finish && query !== "?offset=" + (grant.upload?.bytes ?? 0))) {
      res.writeHead(409).end();
      return;
    }
    const done = this.writeUpload(req, res, path, grant, finish);
    grant.writer = { request: req, done };
    try {
      await done;
    } finally {
      grant.writer = undefined;
    }
  }

  private async writeUpload(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
    grant: Grant,
    finish: boolean,
  ) {
    if (grant.transfer.direction !== "upload") throw new Error("Invalid upload grant");
    grant.timer.refresh();
    try {
      if (!grant.upload) {
        grant.upload = await this.uploads.open(grant.transfer);
        serviceLogger.info({ bytes: grant.transfer.size }, "Cloudflare file upload started");
      }
      for await (const chunk of req) {
        if (finish || grant.cancelled || this.lifetime.signal.aborted)
          throw new Error("上传已中断");
        await grant.upload.write(chunk);
        if (!grant.cancelled) grant.timer.refresh();
      }
      if (grant.cancelled || this.lifetime.signal.aborted) throw new Error("上传已取消");
      if (finish) {
        grant.savedPath = await grant.upload.finish();
        serviceLogger.info({ bytes: grant.upload.bytes }, "Cloudflare file upload completed");
        res.end(JSON.stringify({ path: grant.savedPath }));
      } else {
        res.end(JSON.stringify({ bytes: grant.upload.bytes }));
      }
    } catch (error) {
      grant.cancelled = true;
      if (!res.destroyed)
        res
          .writeHead(422, { "Content-Type": "application/json" })
          .end(JSON.stringify({ error: error instanceof Error ? error.message : "上传中断" }));
    } finally {
      if (grant.cancelled || this.lifetime.signal.aborted) {
        clearTimeout(grant.timer);
        try {
          await grant.upload?.discard();
        } finally {
          this.grants.delete(path);
        }
      }
    }
  }

  private async download(
    req: IncomingMessage,
    res: ServerResponse,
    cwd: string,
    transfer: Extract<Request["transfer"], { direction: "download" }>,
  ) {
    if (req.method !== "HEAD" && req.method !== "GET") {
      res.writeHead(405).end();
      return;
    }
    const path = resolveRemoteFilePath(transfer.path, cwd);
    const file = await open(path, "r");
    try {
      const stat = await file.stat();
      if (!stat.isFile()) {
        res.writeHead(404).end();
        return;
      }
      const range = parseRemoteFileRange(req.headers.range, stat.size);
      if (range === "invalid") {
        res.writeHead(416, { "Content-Range": "bytes */" + stat.size }).end();
        return;
      }
      const disposition = transfer.disposition ?? "download";
      const mimeType = disposition === "inline" ? guessMimeType(path) : "application/octet-stream";
      const media = /^(?:video|image)\//.test(mimeType) && mimeType !== "image/svg+xml";
      res.writeHead(range ? 206 : 200, {
        "Access-Control-Expose-Headers": "Content-Disposition, Content-Range",
        "Content-Type": media ? mimeType : "application/octet-stream",
        "Content-Disposition": encodeContentDisposition(disposition, basename(path)),
        "Content-Length": range ? range.end - range.start + 1 : stat.size,
        "Accept-Ranges": "bytes",
        "X-Content-Type-Options": "nosniff",
        ...(range
          ? { "Content-Range": "bytes " + range.start + "-" + range.end + "/" + stat.size }
          : {}),
      });
      if (req.method === "HEAD" || !stat.size) res.end();
      else await pipeline(file.createReadStream({ ...(range ?? {}), autoClose: true }), res);
    } finally {
      await file.close();
    }
  }

  close(): Promise<void> {
    if (!this.stopping) {
      this.lifetime.abort();
      const cleanup = [];
      for (const [path, grant] of this.grants) {
        cleanup.push(this.discardGrant(path, grant));
      }
      this.grants.clear();
      clearTimeout(this.idle);
      this.server.closeAllConnections();
      this.stopping = Promise.allSettled([
        ...cleanup,
        this.tunnel?.stop(),
        this.directory && rm(this.directory, { recursive: true, force: true }),
      ]).then(() => undefined);
      this.onClose(this.stopping);
    }
    return this.stopping;
  }
}

export class CloudflareFileTunnel {
  private origin?: FileTunnelOrigin;
  private cleanup = Promise.resolve();
  private warm = false;
  private retry?: NodeJS.Timeout;
  private retryDelay = 2_000;
  constructor(
    private readonly sessions: Pick<SessionManager, "getSession">,
    private readonly relay: Pick<RelayConnection, "sendRaw">,
    private readonly uploads: FileUploadReceiver,
    private readonly locator = new CloudflaredLocator(),
    private readonly startTunnel = startCloudflaredQuickTunnel,
  ) {}

  async issue(message: Request) {
    const respond = (result: { url: string } | { error: string }) =>
      this.relay.sendRaw(
        serializeControl({
          type: "remote_file_tunnel_response",
          requestId: message.requestId,
          ...result,
        }),
      );
    if (!this.sessions.getSession(message.sessionId)) {
      respond({ error: "会话不存在" });
      return;
    }
    if (this.warm && !this.origin) {
      respond({ error: "文件隧道正在重新连接" });
      return;
    }
    const origin = this.getOrigin();
    try {
      respond({ url: await origin.issue(message) });
    } catch (error) {
      const reason = error instanceof Error ? error.message : "开发机的 Cloudflare 文件隧道不可用";
      serviceLogger.warn({ reason }, "Cloudflare file tunnel unavailable");
      respond({ error: reason });
    }
  }

  async cancelUpload(message: ControlMessage<"remote_file_tunnel_cancel_upload">) {
    try {
      await this.cleanup;
      await this.origin?.cancelUpload(message.grantId, message.sessionId);
      this.relay.sendRaw(
        serializeControl({
          type: "remote_file_tunnel_response",
          requestId: message.requestId,
          cancelled: true,
        }),
      );
    } catch (err) {
      serviceLogger.warn({ err }, "Failed to discard tunnel upload");
      this.relay.sendRaw(
        serializeControl({
          type: "remote_file_tunnel_response",
          requestId: message.requestId,
          error: "开发机无法清理未完成的上传",
        }),
      );
    }
  }

  setWarm(enabled: boolean): void {
    if (this.warm === enabled) return;
    this.warm = enabled;
    clearTimeout(this.retry);
    this.retryDelay = 2_000;
    if (enabled) this.prepare();
    else this.origin?.setWarm(false);
  }

  private getOrigin(): FileTunnelOrigin {
    if (this.origin) return this.origin;
    const origin = new FileTunnelOrigin(
      this.sessions,
      this.uploads,
      this.locator,
      this.startTunnel,
      (cleanup) => {
        this.cleanup = Promise.all([this.cleanup, cleanup]).then(() => undefined);
        if (this.origin !== origin) return;
        this.origin = undefined;
        if (this.warm) {
          this.publish(null);
          // Registration failures (including HTTP 429) must not spin up a new process per click.
          this.retry = setTimeout(() => this.prepare(), this.retryDelay).unref();
          this.retryDelay = Math.min(this.retryDelay * 2, 60_000);
        }
      },
    );
    this.origin = origin;
    return origin;
  }

  private prepare(): void {
    if (!this.warm) return;
    const origin = this.getOrigin();
    origin.setWarm(true);
    void origin.ready
      .then((url) => {
        if (this.warm && this.origin === origin) {
          this.retryDelay = 2_000;
          this.publish(url);
        }
      })
      .catch((err: unknown) => serviceLogger.warn({ err }, "File tunnel preconnection failed"));
  }

  private publish(origin: string | null): void {
    this.relay.sendRaw(serializeControl({ type: "remote_file_tunnel_endpoint", origin }));
  }

  close() {
    this.setWarm(false);
    this.origin?.close();
    return this.cleanup;
  }
}
