import { createServer, type Socket } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect, vi } from "vitest";
import type { DevicePreviewSummary, PreviewSummary } from "@dev-anywhere/shared";
import {
  PREVIEW_WORKER_PROTOCOL_VERSION,
  readPreviewWorkerMessages,
  writePreviewWorkerMessage,
} from "#src/ipc/preview-worker-protocol.js";
import { tryAcquireFileLock } from "#src/common/file-lock.js";
import {
  PREVIOUS_PREVIEW_WORKERS,
  PREVIEW_WORKER_SOCK,
  PREVIEW_WORKER_LOCK,
  DEVICE_PREVIEW_HANDOFF_PATH,
  localIpcEndpointPath,
} from "#src/common/paths.js";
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

describe("legacy preview worker handoff", () => {
  it("reserves hello v2 and an independent checkpoint for preview4, probing preview3 first", () => {
    expect(PREVIEW_WORKER_PROTOCOL_VERSION).toBe(2);
    expect(PREVIEW_WORKER_LOCK).toMatch(/preview4\.lock$/u);
    expect(DEVICE_PREVIEW_HANDOFF_PATH).toMatch(/device-preview-handoff-4\.json$/u);
    expect(PREVIOUS_PREVIEW_WORKERS[0]).toMatchObject({
      lockPath: expect.stringMatching(/preview3\.lock$/u),
      checkpoint: expect.stringMatching(/device-preview-handoff-3\.json$/u),
    });
    expect(
      new Set([PREVIEW_WORKER_SOCK, ...PREVIOUS_PREVIEW_WORKERS.map((worker) => worker.endpoint)])
        .size,
    ).toBe(4);
  });

  it("recovers a retired generation's checkpoint once and keeps newer device metadata", async () => {
    const root = await mkdtemp(join(tmpdir(), "da-checkpoint-"));
    try {
      const oldPath = join(root, "old.json");
      const old = new DevicePreviewHandoffStore(oldPath);
      const current = new DevicePreviewHandoffStore(join(root, "current.json"));
      const previousDevices = Array.from({ length: 15 }, (_, index) => ({
        ...device,
        previewId: `previous-${index}`,
        targetId: `ios:previous-${index}`,
      }));
      const added = { ...device, previewId: "new-device", targetId: "ios:new" };
      const renamed = { ...device, name: "Renamed" };
      old.checkpoint([device, ...previousDevices]);
      current.checkpoint([renamed, added]);
      current.recoverFrom(oldPath);
      expect(current.read()).toEqual([renamed, ...previousDevices, added]);
      expect(old.read()).toEqual([]);
      current.save([]);
      current.recoverFrom(oldPath);
      expect(current.read()).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("checkpoints device identities before releasing them, keeps the Web owner, then retires it when drained", async () => {
    const root = await mkdtemp(join(tmpdir(), "da-handoff-"));
    const endpoint = localIpcEndpointPath(join(root, "preview3.sock"));
    const lockPath = join(root, "preview3.lock");
    const storePath = join(root, "device-preview-handoff-4.json");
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
            expect(envelope.protocolVersion).toBe(1);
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
