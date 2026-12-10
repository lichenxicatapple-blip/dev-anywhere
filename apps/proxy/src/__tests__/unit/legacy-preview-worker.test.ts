import { createServer, type Socket } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { describe, it, expect, vi } from "vitest";
import type { DevicePreviewSummary, PreviewSummary } from "@dev-anywhere/shared";
import {
  readPreviewWorkerMessages,
  writePreviewWorkerMessage,
} from "#src/ipc/preview-worker-protocol.js";
import { tryAcquireFileLock } from "#src/common/file-lock.js";
import {
  DevicePreviewHandoffStore,
  LegacyPreviewWorker,
} from "#src/serve/preview/legacy-preview-worker.js";

const device: DevicePreviewSummary = {
  previewId: "original-ios-id",
  targetId: "ios:one",
  platform: "ios",
  name: "Phone",
  model: "Phone",
  osVersion: "27.2",
  state: "ready",
  interactive: true,
  createdAt: 1,
  updatedAt: 1,
};
const web: PreviewSummary = {
  previewId: "original-web-id",
  name: "Site",
  source: { kind: "local", url: "http://127.0.0.1:5199/" },
  tunnelProvider: "cloudflare",
  state: "ready",
  publicUrl: "https://original.trycloudflare.com/",
  createdAt: 1,
  updatedAt: 1,
};
const scope = { proxyId: "p", bindingId: "b" };

describe.skipIf(process.platform === "win32")("legacy preview worker handoff", () => {
  it("checkpoints device identities before releasing them, keeps the Web owner, then retires it when drained", async () => {
    const root = await mkdtemp("/tmp/da-handoff-");
    const endpoint = join(root, "old.sock");
    const lockPath = join(root, "old.lock");
    const storePath = join(root, "identities.json");
    const lock = tryAcquireFileLock(lockPath)!;
    const devices = [device];
    const sites = [web];
    let peer: Socket | undefined;
    const onFailure = vi.fn();
    const onEvent = vi.fn();
    const server = createServer((socket) => {
      peer = socket;
      socket.once("close", () => {
        if (!sites.length && !devices.length) lock.release();
      });
      readPreviewWorkerMessages(
        socket,
        (envelope) => {
          if (envelope.type === "serve_preview_hello") {
            writePreviewWorkerMessage(socket, {
              type: "preview_worker_hello",
              protocolVersion: 1,
              profile: "test",
              pid: process.pid,
            });
            return;
          }
          if (envelope.type === "preview_worker_configure") {
            expect(envelope.relay.connectionId).toBeNull();
            return;
          }
          if (envelope.type !== "preview_worker_request") return;
          const m = envelope.message;
          const meta = { epoch: "old", revision: 1 };
          switch (m.type) {
            case "device_preview_list_request":
              writePreviewWorkerMessage(socket, {
                type: "preview_worker_event",
                message: { ...m, type: "device_preview_list_response", ...meta, previews: devices },
              });
              break;
            case "device_preview_close_request":
              expect(new DevicePreviewHandoffStore(storePath).read()).toEqual([device]);
              devices.length = 0;
              writePreviewWorkerMessage(socket, {
                type: "preview_worker_event",
                message: { ...m, type: "device_preview_close_response", success: true },
              });
              break;
            case "preview_list_request":
              writePreviewWorkerMessage(socket, {
                type: "preview_worker_event",
                message: { ...m, type: "preview_list_response", ...meta, previews: sites },
              });
              break;
            case "preview_close_request":
              sites.length = 0;
              writePreviewWorkerMessage(socket, {
                type: "preview_worker_event",
                message: { type: "preview_removed_event", ...meta, previewId: m.previewId },
              });
              writePreviewWorkerMessage(socket, {
                type: "preview_worker_event",
                message: { ...m, type: "preview_close_response", success: true },
              });
              break;
            default:
              throw new Error("Unexpected legacy command");
          }
        },
        onFailure,
      );
    });
    const legacy = new LegacyPreviewWorker({
      endpoint,
      lockPath,
      profile: "test",
      sendWebEvent: onEvent,
      onFailure,
    });
    try {
      await new Promise<void>((resolve) => server.listen(endpoint, resolve));
      expect(await legacy.attach()).toBe(true);
      await expect(
        legacy.transferDevices(() => {
          throw new Error("disk full");
        }),
      ).rejects.toThrow("disk full");
      expect(devices).toEqual([device]);
      const store = new DevicePreviewHandoffStore(storePath);
      await legacy.transferDevices((previews) => store.checkpoint(previews));
      expect(legacy.active).toBe(true);
      expect(
        JSON.parse(
          (await legacy.forward({
            type: "preview_list_request",
            scope,
            requestId: "client-list",
          }))!,
        ),
      ).toMatchObject({ requestId: "client-list", previews: [web] });
      await legacy.forward({
        type: "preview_close_request",
        scope,
        requestId: "client-close",
        operationId: "op",
        previewId: web.previewId,
      });
      expect(legacy.active).toBe(false);
      expect(onEvent).toHaveBeenCalledTimes(1);
      expect(onFailure).not.toHaveBeenCalled();
      store.save([]);
      expect(new DevicePreviewHandoffStore(storePath).read()).toEqual([]);
    } finally {
      legacy.close();
      peer?.destroy();
      lock.release();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  });
});
