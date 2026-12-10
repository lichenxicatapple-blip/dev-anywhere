import type { Socket } from "node:net";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import {
  DevicePreviewListSchema,
  type DevicePreviewSummary,
  type RelayControlMessage,
} from "@dev-anywhere/shared";
import { atomicWriteFileSync } from "../../common/atomic-write.js";
import { tryAcquireFileLock } from "../../common/file-lock.js";
import { tryConnectSocket } from "../../common/socket-connect.js";
import { readWorkerConnection } from "../../ipc/worker-connection.js";
import {
  readPreviewWorkerMessages,
  writePreviewWorkerMessage,
  type PreviewControlRequest,
} from "../../ipc/preview-worker-protocol.js";

/** An interrupted transfer can be retried even if the old worker has already removed some IDs. */
export class DevicePreviewHandoffStore {
  private readonly ids = new Set<string>();
  constructor(private readonly path: string) {}

  read(): DevicePreviewSummary[] {
    if (!existsSync(this.path)) return [];
    const records = DevicePreviewListSchema.parse(JSON.parse(readFileSync(this.path, "utf8")));
    for (const preview of records) this.ids.add(preview.previewId);
    return records;
  }

  checkpoint(records: DevicePreviewSummary[]): void {
    for (const preview of records) this.ids.add(preview.previewId);
    this.save(records);
  }

  /** Recover a retired owner's interrupted handoff before removing its checkpoint. */
  recoverFrom(previousPath: string): void {
    const previous = new DevicePreviewHandoffStore(previousPath);
    const records = previous.read();
    if (!records.length) return;
    const byId = new Map(records.map((preview) => [preview.previewId, preview]));
    for (const preview of this.read()) byId.set(preview.previewId, preview);
    this.checkpoint([...byId.values()]);
    previous.save([]);
  }

  save(records: DevicePreviewSummary[]): void {
    if (!this.ids.size) return;
    const restored = DevicePreviewListSchema.parse(
      records.filter((p) => this.ids.has(p.previewId)),
    );
    if (restored.length)
      atomicWriteFileSync(this.path, JSON.stringify(restored), { mode: 0o600, ensureDir: true });
    else rmSync(this.path, { force: true });
    this.ids.clear();
    for (const preview of restored) this.ids.add(preview.previewId);
  }
}

interface LegacyWorkerOptions {
  endpoint: string;
  lockPath: string;
  profile: string;
  sendWebEvent: (raw: string) => void;
  onFailure: (error: Error) => void;
}

/** Transfers device identities while the previous worker continues serving its Web resources. */
export class LegacyPreviewWorker {
  private readonly pending = new Map<
    string,
    {
      resolve: (message: RelayControlMessage) => void;
      reject: (error: Error) => void;
    }
  >();
  private readonly webIds = new Set<string>();
  private readonly lateDevices = new Map<string, DevicePreviewSummary>();
  private adopt?: (previews: DevicePreviewSummary[]) => void;
  private socket?: Socket;
  private retiring?: Promise<void>;
  private transferring = true;
  private intentionalClose = false;

  constructor(private readonly options: LegacyWorkerOptions) {}
  get active(): boolean {
    return !!this.socket || !!this.retiring;
  }

  async attach(): Promise<boolean> {
    const socket = await tryConnectSocket(this.options.endpoint);
    if (!socket) {
      if (!existsSync(this.options.lockPath)) return false;
      // A live lock owner can still be between acquiring its lock and opening its listener.
      const lock = tryAcquireFileLock(this.options.lockPath);
      if (!lock) throw new Error("The previous preview worker is starting or stopping");
      lock.release();
      return false;
    }
    this.socket = socket;
    return new Promise<boolean>((resolve, reject) => {
      let admitted = false;
      socket.on("error", () => socket.destroy());
      socket.once("close", () => {
        const error = new Error("The previous preview worker disconnected");
        for (const request of this.pending.values()) request.reject(error);
        this.pending.clear();
        reject(error);
        if (!this.intentionalClose && admitted) this.options.onFailure(error);
      });
      readWorkerConnection(socket, {
        read: readPreviewWorkerMessages,
        isHello: (m) => m.type === "preview_worker_hello",
        acceptHello: (m) =>
          m.type === "preview_worker_hello" &&
          m.protocolVersion === 1 &&
          m.profile === this.options.profile,
        onError: (error) => {
          reject(error);
          socket.destroy();
        },
        onAccepted: () => {
          admitted = true;
          // The old process keeps its live Web tunnels. Only the new worker registers a device-media connection.
          writePreviewWorkerMessage(socket, {
            type: "preview_worker_configure",
            relay: {
              relayUrl: "ws://127.0.0.1",
              proxyId: "preview-handoff",
              connectionId: null,
            },
          });
          resolve(true);
        },
        onMessage: (envelope) => {
          if (envelope.type !== "preview_worker_event") return;
          const message = envelope.message;
          if (message.type === "preview_state_event" || message.type === "preview_removed_event") {
            if (message.type === "preview_state_event") this.webIds.add(message.preview.previewId);
            else this.webIds.delete(message.previewId);
            this.options.sendWebEvent(JSON.stringify(message));
          } else if (message.type === "device_preview_state_event") {
            // A request admitted by the old Serve just before its disconnect can still finish.
            this.lateDevices.set(message.preview.previewId, message.preview);
            if (!this.transferring) {
              void this.transferLateDevices().catch((error: Error) =>
                this.options.onFailure(error),
              );
            }
          } else if (message.type === "device_preview_removed_event") {
            this.lateDevices.delete(message.previewId);
          } else if ("requestId" in message && typeof message.requestId === "string") {
            if (message.type === "preview_list_response") {
              // Apply in wire order with subsequent state events, even when they share a socket read.
              this.webIds.clear();
              for (const preview of message.previews) this.webIds.add(preview.previewId);
            }
            this.pending.get(message.requestId)?.resolve(message);
          }
        },
      });
      writePreviewWorkerMessage(socket, {
        type: "serve_preview_hello",
        profile: this.options.profile,
        protocolVersion: 1,
      });
    });
  }

  async transferDevices(adopt: (previews: DevicePreviewSummary[]) => void): Promise<void> {
    const scope = { proxyId: "preview-handoff", bindingId: "local" };
    const devices = await this.request({
      type: "device_preview_list_request",
      requestId: randomUUID(),
      scope,
    });
    if (devices.type !== "device_preview_list_response")
      throw new Error("Missing device preview snapshot");
    this.adopt = adopt;
    adopt(devices.previews);
    for (const preview of devices.previews) await this.closeOldDevice(preview, scope);
    const web = await this.request({
      type: "preview_list_request",
      requestId: randomUUID(),
      scope,
    });
    if (web.type !== "preview_list_response") throw new Error("Missing web preview snapshot");
    await this.transferLateDevices();
  }

  private async closeOldDevice(
    preview: DevicePreviewSummary,
    scope: { proxyId: string; bindingId: string },
  ): Promise<void> {
    const response = await this.request({
      type: "device_preview_close_request",
      scope,
      requestId: randomUUID(),
      operationId: randomUUID(),
      previewId: preview.previewId,
    });
    if (response.type !== "device_preview_close_response" || !response.success)
      throw new Error("Could not hand off device preview");
    this.lateDevices.delete(preview.previewId);
  }

  private async transferLateDevices(): Promise<void> {
    this.transferring = true;
    while (this.lateDevices.size) {
      const previews = [...this.lateDevices.values()];
      this.adopt!(previews);
      for (const preview of previews) {
        await this.closeOldDevice(preview, { proxyId: "preview-handoff", bindingId: "local" });
      }
    }
    this.transferring = false;
    await this.retireIfEmpty();
  }

  async forward(message: PreviewControlRequest): Promise<string | undefined> {
    if (this.retiring) {
      await this.retiring;
      return undefined;
    }
    if (!this.socket || !("requestId" in message)) return undefined;
    // Give outstanding requests unique IDs across Serve reconnects; never cross-deliver their responses.
    const response = await this.request({ ...message, requestId: randomUUID() });
    const raw = JSON.stringify({ ...response, requestId: message.requestId });
    await this.retireIfEmpty();
    return raw;
  }

  private request(
    message: PreviewControlRequest & { requestId: string },
  ): Promise<RelayControlMessage> {
    const socket = this.socket;
    if (!socket?.writable)
      return Promise.reject(new Error("The previous preview worker is unavailable"));
    return new Promise<RelayControlMessage>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(message.requestId);
        reject(new Error("Timed out waiting for the previous preview worker"));
      }, 65_000);
      this.pending.set(message.requestId, {
        resolve: (response) => {
          clearTimeout(timeout);
          this.pending.delete(message.requestId);
          resolve(response);
        },
        reject: (error) => {
          clearTimeout(timeout);
          this.pending.delete(message.requestId);
          reject(error);
        },
      });
      writePreviewWorkerMessage(socket, { type: "preview_worker_request", message });
    });
  }

  private retireIfEmpty(): Promise<void> | undefined {
    if (this.transferring || this.webIds.size || this.pending.size || !this.socket) return;
    this.retiring ??= this.retire().finally(() => {
      this.retiring = undefined;
    });
    return this.retiring;
  }

  private async retire(): Promise<void> {
    this.close();
    // Let the original worker decide it is empty. Its lock proves that no persisted Web state or
    // gateway is still owned by it, including a create already admitted before the handoff.
    const deadline = performance.now() + 5_000;
    while (performance.now() < deadline) {
      const lock = tryAcquireFileLock(this.options.lockPath);
      if (lock) {
        lock.release();
        return;
      }
      await sleep(50);
    }
    const error = new Error("The previous preview worker still owns preview resources");
    this.options.onFailure(error);
    throw error;
  }

  close(): void {
    this.intentionalClose = true;
    this.socket?.destroy();
    this.socket = undefined;
  }
}
