import type { CaptureProfile } from "#src/serve/device-preview/capture-profile.js";
import { describe, expect, it, vi } from "vitest";
import { ControlErrorCode } from "@dev-anywhere/shared";
import type {
  DevicePreviewCapability,
  DevicePreviewInput,
  DevicePreviewTarget,
} from "@dev-anywhere/shared";
import { DevicePreviewManager } from "#src/serve/device-preview/device-preview-manager.js";
import type {
  DevicePreviewBackend,
  DevicePreviewFrame,
  DevicePreviewJpegFrame,
  DevicePreviewStreamTransport,
} from "#src/serve/device-preview/types.js";

const TARGET: DevicePreviewTarget = {
  targetId: "ios:simulator-one",
  platform: "ios",
  name: "iPhone 17 Pro",
  model: "iPhone 17 Pro",
  osVersion: "15",
  width: 1080,
  height: 2400,
  interactive: true,
};

const SECOND_TARGET: DevicePreviewTarget = {
  ...TARGET,
  targetId: "ios:simulator-two",
  name: "iPhone Air",
  model: "iPhone Air",
};

const ANDROID_TARGET: DevicePreviewTarget = {
  targetId: "android:emulator-5554",
  platform: "android",
  name: "Pixel 9 Pro",
  model: "Pixel 9 Pro",
  osVersion: "16",
  width: 1080,
  height: 2400,
  interactive: true,
};

const CAPABILITY: DevicePreviewCapability = {
  ios: { supported: true, available: false, interactive: false, error: "missing" },
  android: { supported: true, available: true, interactive: true, command: "adb" },
};

interface BackendFake extends DevicePreviewBackend {
  releaseInput(targetId: string): Promise<void>;
  releaseTarget(targetId: string): void;
  emitFrame(frame: DevicePreviewFrame): Promise<void>;
  failCapture(error: Error): void;
  captureAborted(): boolean;
}

function backendFake(): BackendFake {
  let onFrame: ((frame: DevicePreviewFrame) => void | Promise<void>) | undefined;
  let rejectCapture: ((error: Error) => void) | undefined;
  let aborted = false;
  const capture = vi.fn(
    async (
      _targetId: string,
      signal: AbortSignal,
      callback: (frame: DevicePreviewFrame) => void | Promise<void>,
    ) => {
      onFrame = callback;
      await new Promise<void>((resolve, reject) => {
        rejectCapture = reject;
        signal.addEventListener(
          "abort",
          () => {
            aborted = true;
            resolve();
          },
          { once: true },
        );
      });
    },
  );
  return {
    inspectCapabilities: vi.fn(async () => CAPABILITY),
    discoverTargets: vi.fn(async () => [TARGET]),
    capture,
    requestKeyframe: vi.fn(async () => undefined),
    sendInput: vi.fn(async () => undefined),
    releaseInput: vi.fn(async () => undefined),
    releaseTarget: vi.fn(),
    shutdownTarget: vi.fn(async () => undefined),
    dispose: vi.fn(),
    emitFrame: async (frame) => {
      if (!onFrame) throw new Error("capture has not started");
      await onFrame(frame);
    },
    failCapture: (error) => rejectCapture?.(error),
    captureAborted: () => aborted,
  };
}

function transportFake(): DevicePreviewStreamTransport {
  return { sendFrame: vi.fn(), sendH264Packet: vi.fn(), sendComplete: vi.fn() };
}

const controller = { controlMode: "controller", grantEpoch: 1 } as const;

function startJpegStream(
  manager: DevicePreviewManager,
  streamId: string,
  leaseId: string,
  previewId: string,
) {
  return manager.startStream({ ...controller, streamId, leaseId, previewId, format: "jpeg" });
}

async function createPreview(manager: DevicePreviewManager): Promise<string> {
  await manager.discoverTargets();
  return (await manager.create(TARGET.targetId)).previewId;
}

function frame(marker: number): DevicePreviewJpegFrame {
  return {
    format: "jpeg",
    jpeg: Buffer.from([0xff, 0xd8, marker, 0xff, 0xd9]),
  };
}

function h264Configuration(marker = 0x67): DevicePreviewFrame {
  return {
    format: "h264_annex_b",
    kind: "configuration",
    keyframe: false,
    durationMs: 0,
    data: Buffer.from([0, 0, 0, 1, marker]),
  };
}

function h264Frame(marker: number, keyframe = false): DevicePreviewFrame {
  return {
    format: "h264_annex_b",
    kind: "frame",
    keyframe,
    durationMs: 33,
    data: Buffer.from([0, 0, 0, 1, marker]),
  };
}

describe("DevicePreviewManager resources", () => {
  it("shuts down one target once, closes its viewers, and preserves the other previews", async () => {
    const backend = backendFake();
    vi.mocked(backend.discoverTargets).mockResolvedValue([TARGET, SECOND_TARGET]);
    let finish!: () => void;
    vi.mocked(backend.shutdownTarget).mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const manager = new DevicePreviewManager({ backend, streamTransport: transportFake() });
    const id = await createPreview(manager);
    const second = await manager.create(SECOND_TARGET.targetId);
    await startJpegStream(manager, "stream", "lease", id);
    const shutdown = manager.shutdownSimulator(id);
    const duplicate = manager.shutdownSimulator(id);
    await expect(manager.create(TARGET.targetId)).rejects.toThrow("正在关机");
    await expect(startJpegStream(manager, "other", "other-lease", id)).rejects.toThrow("正在关机");
    expect(backend.shutdownTarget).toHaveBeenCalledExactlyOnceWith(TARGET.targetId);
    finish();
    await Promise.all([shutdown, duplicate]);
    expect(manager.list().previews).toEqual([second]);
    expect(backend.captureAborted()).toBe(true);
    expect(manager.hasLease("lease")).toBe(false);
    manager.close(second.previewId);
    expect(backend.shutdownTarget).toHaveBeenCalledTimes(1);
  });

  it("binds a legacy Android preview on its first live frame and never shuts down a replacement at the same port", async () => {
    const backend = backendFake();
    vi.mocked(backend.discoverTargets).mockResolvedValue([ANDROID_TARGET]);
    const original = "ab123456-1234-4321-8765-123456789abc";
    const replacement = "bc234567-2345-4321-8765-123456789abc";
    const bootId = vi.fn(() => original);
    backend.getAndroidBootId = bootId;
    const events = vi.fn();
    const manager = new DevicePreviewManager({
      backend,
      streamTransport: transportFake(),
      onEvent: events,
    });
    const initial = await manager.create(ANDROID_TARGET.targetId);
    const restored = new DevicePreviewManager({
      backend,
      streamTransport: transportFake(),
      onEvent: events,
    });
    restored.restorePreviews([
      { ...initial, androidBootId: undefined, supportsShutdown: undefined },
    ]);
    expect(restored.list().previews[0]?.supportsShutdown).toBe(false);
    await expect(restored.shutdownSimulator(initial.previewId)).rejects.toThrow("请先打开设备预览");
    await restored.startStream({
      ...controller,
      streamId: "android",
      leaseId: "android-lease",
      previewId: initial.previewId,
      format: "h264_annex_b",
    });
    await backend.emitFrame(h264Configuration());
    await backend.emitFrame(h264Frame(0x65, true));
    expect(restored.list().previews[0]).toMatchObject({
      androidBootId: original,
      supportsShutdown: true,
    });
    expect(events).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "state",
        preview: expect.objectContaining({ androidBootId: original, supportsShutdown: true }),
      }),
    );
    bootId.mockReturnValue(replacement);
    await restored.discoverTargets(true);
    expect(restored.list().previews[0]?.state).toBe("disconnected");
    await expect(restored.shutdownSimulator(initial.previewId)).rejects.toThrow("实例已变更");
    expect(backend.shutdownTarget).not.toHaveBeenCalled();
    expect(backend.captureAborted()).toBe(true);
    const fresh = await restored.create(ANDROID_TARGET.targetId);
    expect(fresh.androidBootId).toBe(replacement);
    expect(fresh.previewId).not.toBe(initial.previewId);
    await restored.shutdownSimulator(fresh.previewId);
    expect(backend.shutdownTarget).toHaveBeenCalledExactlyOnceWith(
      ANDROID_TARGET.targetId,
      replacement,
    );
  });

  it("preserves the preview on shutdown failure and permits retry", async () => {
    const backend = backendFake();
    vi.mocked(backend.shutdownTarget).mockRejectedValueOnce(new Error("simctl failed"));
    const manager = new DevicePreviewManager({ backend, streamTransport: transportFake() });
    await expect(manager.shutdownSimulator("missing")).rejects.toThrow("预览不存在");
    expect(backend.shutdownTarget).not.toHaveBeenCalled();
    const id = await createPreview(manager);
    await startJpegStream(manager, "stream", "lease", id);
    await expect(manager.shutdownSimulator(id)).rejects.toThrow("simctl failed");
    expect(manager.list().previews[0]?.previewId).toBe(id);
    expect(manager.hasLease("lease")).toBe(true);
    await manager.shutdownSimulator(id);
    expect(backend.shutdownTarget).toHaveBeenCalledTimes(2);
    expect(manager.list().previews).toEqual([]);
  });

  it("upgrades restored preview controls and discards an inventory captured before shutdown", async () => {
    const backend = backendFake();
    const manager = new DevicePreviewManager({ backend, streamTransport: transportFake() });
    const original = await manager.create(TARGET.targetId);
    const restored = new DevicePreviewManager({ backend, streamTransport: transportFake() });
    restored.restorePreviews([{ ...original, supportsShutdown: undefined }]);
    expect(restored.list().previews[0]?.supportsShutdown).toBe(true);
    await restored.shutdownSimulator(original.previewId);
    expect(backend.shutdownTarget).toHaveBeenCalledExactlyOnceWith(TARGET.targetId);

    let publish!: (targets: DevicePreviewTarget[]) => void;
    vi.mocked(backend.discoverTargets).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          publish = resolve;
        }),
    );
    const inventory = manager.discoverTargets();
    await manager.shutdownSimulator(original.previewId);
    publish([TARGET]);
    expect(await inventory).toEqual([]);
    vi.mocked(backend.discoverTargets).mockResolvedValue([]);
    await expect(manager.create(TARGET.targetId)).rejects.toThrow("没有找到");
  });
  it("reports initial simulator tool preparation while it is pending", async () => {
    const backend = backendFake();
    const preparing = vi.fn().mockReturnValue(true);
    backend.isPreparingTargetTool = preparing;
    const manager = new DevicePreviewManager({ backend, streamTransport: transportFake() });
    const preview = await createPreview(manager);
    expect(await startJpegStream(manager, "stream", "lease", preview)).toMatchObject({
      preparingTool: true,
    });
    expect(preparing).toHaveBeenCalledWith(TARGET.targetId);
    preparing.mockReturnValue(false);
    expect(await startJpegStream(manager, "stream", "lease", preview)).not.toHaveProperty(
      "preparingTool",
    );
    await manager.shutdown();
  });
  it("deduplicates one target into one sidebar resource", async () => {
    const backend = backendFake();
    const events: unknown[] = [];
    const manager = new DevicePreviewManager({
      backend,
      streamTransport: transportFake(),
      onEvent: (event) => events.push(event),
      now: () => 100,
    });
    await manager.discoverTargets();

    const first = await manager.create(TARGET.targetId);
    const retried = await manager.create(TARGET.targetId);
    const sameTarget = await manager.create(TARGET.targetId);

    expect(retried.previewId).toBe(first.previewId);
    expect(sameTarget.previewId).toBe(first.previewId);
    expect(manager.list()).toMatchObject({
      revision: 1,
      previews: [
        {
          previewId: first.previewId,
          state: "ready",
          interactive: true,
        },
      ],
    });
    expect(events).toHaveLength(1);
  });

  it("keeps custom names across state changes and renames without restarting the stream", async () => {
    const backend = backendFake();
    const transport = transportFake();
    const events: Array<{ type: string; revision: number; preview?: { name: string } }> = [];
    let now = 100;
    const manager = new DevicePreviewManager({
      backend,
      streamTransport: transport,
      onEvent: (event) => events.push(event),
      now: () => now,
    });
    await manager.discoverTargets();
    const created = await manager.create(TARGET.targetId, "  QA phone  ");
    expect(created).toMatchObject({
      name: "QA phone",
      model: TARGET.model,
      osVersion: TARGET.osVersion,
      updatedAt: 100,
    });
    await manager.startStream({
      ...controller,
      streamId: "named-stream",
      leaseId: "named-lease",
      previewId: created.previewId,
      format: "jpeg",
    });
    expect(backend.capture).toHaveBeenCalledOnce();

    now = 200;
    const renamed = manager.rename(created.previewId, "  Checkout flow  ");

    expect(renamed).toMatchObject({
      name: "Checkout flow",
      state: "ready",
      updatedAt: 200,
    });
    expect(manager.list()).toMatchObject({
      revision: 2,
      previews: [{ name: "Checkout flow" }],
    });
    expect(events.at(-1)).toMatchObject({
      type: "state",
      revision: 2,
      preview: { name: "Checkout flow" },
    });
    expect(backend.capture).toHaveBeenCalledOnce();
    expect(backend.captureAborted()).toBe(false);
    expect(transport.sendComplete).not.toHaveBeenCalled();

    expect(() => manager.rename(created.previewId, "  ")).toThrow("预览名称不能为空");
    expect(() => manager.rename(created.previewId, "bad\tname")).toThrow("不能包含控制字符");
    manager.stopStream("named-stream");
    await manager.shutdown();
  });

  it("falls back to the target name when a create name is blank", async () => {
    const backend = backendFake();
    const manager = new DevicePreviewManager({ backend, streamTransport: transportFake() });
    await manager.discoverTargets();

    const created = await manager.create(TARGET.targetId, " \t ");

    expect(created.name).toBe(TARGET.name);
    await manager.shutdown();
  });

  it("refreshes device metadata without replacing the preview name", async () => {
    const backend = backendFake();
    const manager = new DevicePreviewManager({ backend, streamTransport: transportFake() });
    await manager.discoverTargets();
    const created = await manager.create(TARGET.targetId, "Checkout flow");
    vi.mocked(backend.discoverTargets).mockResolvedValueOnce([
      {
        ...TARGET,
        name: "Renamed simulator",
        model: "iPhone 18 Pro",
        osVersion: "27.0",
      },
    ]);

    await manager.reconnect(created.previewId);

    expect(manager.list().previews[0]).toMatchObject({
      name: "Checkout flow",
      model: "iPhone 18 Pro",
      osVersion: "27.0",
    });
  });

  it("does not disconnect an active preview when target discovery fails", async () => {
    const backend = backendFake();
    const transport = transportFake();
    const manager = new DevicePreviewManager({ backend, streamTransport: transport });
    const previewId = await createPreview(manager);
    await startJpegStream(manager, "stream-1", "lease-1", previewId);
    vi.mocked(backend.discoverTargets).mockRejectedValueOnce(new Error("transient probe failure"));

    await expect(manager.discoverTargets()).rejects.toThrow("transient probe failure");

    expect(manager.list().previews).toEqual([
      expect.objectContaining({ previewId, state: "ready" }),
    ]);
    expect(backend.captureAborted()).toBe(false);
    expect(transport.sendComplete).not.toHaveBeenCalled();
    manager.stopStream("stream-1");
    await manager.shutdown();
  });

  it("does not let a slow older discovery overwrite a faster newer snapshot", async () => {
    const backend = backendFake();
    const manager = new DevicePreviewManager({ backend, streamTransport: transportFake() });
    const previewId = await createPreview(manager);
    let finishSlow!: (targets: DevicePreviewTarget[]) => void;
    const slowStarted = new Promise<void>((resolve) => {
      vi.mocked(backend.discoverTargets).mockImplementationOnce(
        () =>
          new Promise((finish) => {
            finishSlow = finish;
            resolve();
          }),
      );
    });
    const currentTarget = {
      ...TARGET,
      name: "Current simulator",
      model: "iPhone 18 Pro",
      osVersion: "27.0",
    };
    vi.mocked(backend.discoverTargets).mockResolvedValueOnce([currentTarget]);

    const slowDiscovery = manager.discoverTargets();
    await slowStarted;
    await expect(manager.discoverTargets()).resolves.toEqual([currentTarget]);
    finishSlow([]);

    await expect(slowDiscovery).resolves.toEqual([currentTarget]);
    expect(manager.list().previews).toEqual([
      expect.objectContaining({
        previewId,
        state: "ready",
        model: "iPhone 18 Pro",
        osVersion: "27.0",
      }),
    ]);
  });

  it("keeps create joined through repeated discovery supersession", async () => {
    const backend = backendFake();
    const manager = new DevicePreviewManager({ backend, streamTransport: transportFake() });
    let finishCreateDiscovery!: (targets: DevicePreviewTarget[]) => void;
    let finishMiddleDiscovery!: (targets: DevicePreviewTarget[]) => void;
    let finishNewestDiscovery!: (targets: DevicePreviewTarget[]) => void;
    const createDiscoveryStarted = new Promise<void>((resolve) => {
      vi.mocked(backend.discoverTargets).mockImplementationOnce(
        () =>
          new Promise((finish) => {
            finishCreateDiscovery = finish;
            resolve();
          }),
      );
    });
    const middleDiscoveryStarted = new Promise<void>((resolve) => {
      vi.mocked(backend.discoverTargets).mockImplementationOnce(
        () =>
          new Promise((finish) => {
            finishMiddleDiscovery = finish;
            resolve();
          }),
      );
    });
    const newestDiscoveryStarted = new Promise<void>((resolve) => {
      vi.mocked(backend.discoverTargets).mockImplementationOnce(
        () =>
          new Promise((finish) => {
            finishNewestDiscovery = finish;
            resolve();
          }),
      );
    });

    const creating = manager.create(TARGET.targetId);
    await createDiscoveryStarted;
    const middleDiscovery = manager.discoverTargets(true);
    await middleDiscoveryStarted;
    let createSettled = false;
    void creating.then(
      () => {
        createSettled = true;
      },
      () => {
        createSettled = true;
      },
    );

    finishCreateDiscovery([]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(createSettled).toBe(false);

    const newestDiscovery = manager.discoverTargets(true);
    await newestDiscoveryStarted;
    finishMiddleDiscovery([]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(createSettled).toBe(false);

    finishNewestDiscovery([TARGET]);
    await expect(newestDiscovery).resolves.toEqual([TARGET]);
    await expect(middleDiscovery).resolves.toEqual([TARGET]);
    await expect(creating).resolves.toMatchObject({ targetId: TARGET.targetId, state: "ready" });
  });

  it("deduplicates concurrent creates by target", async () => {
    const backend = backendFake();
    vi.mocked(backend.discoverTargets).mockResolvedValue([TARGET, SECOND_TARGET]);
    const manager = new DevicePreviewManager({ backend, streamTransport: transportFake() });
    const pendingFirst = manager.create(TARGET.targetId);
    const pendingRetry = manager.create(TARGET.targetId);

    const [created, retried] = await Promise.all([pendingFirst, pendingRetry]);
    expect(retried.previewId).toBe(created.previewId);
    expect(manager.list().previews).toHaveLength(1);
  });

  it("closing a preview stops capture resources but never disposes or shuts down the simulator", async () => {
    const backend = backendFake();
    const events: Array<{ type: string }> = [];
    const manager = new DevicePreviewManager({
      backend,
      streamTransport: transportFake(),
      onEvent: (event) => events.push(event),
    });
    const previewId = await createPreview(manager);
    await manager.startStream({
      ...controller,
      streamId: "stream-1",
      leaseId: "lease-1",
      previewId,
      format: "jpeg",
    });

    manager.close(previewId);
    await vi.waitFor(() => expect(backend.captureAborted()).toBe(true));

    expect(manager.list().previews).toEqual([]);
    expect(backend.dispose).not.toHaveBeenCalled();
    expect(backend.releaseTarget).toHaveBeenCalledWith(TARGET.targetId);
    expect(events.at(-1)).toMatchObject({ type: "removed" });
  });

  it("releases an active touch and its target exactly once when the preview closes", async () => {
    const backend = backendFake();
    let finishRelease!: () => void;
    vi.mocked(backend.releaseInput).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishRelease = resolve;
        }),
    );
    const manager = new DevicePreviewManager({ backend, streamTransport: transportFake() });
    const previewId = await createPreview(manager);
    await startJpegStream(manager, "stream-1", "lease-1", previewId);
    await manager.sendInput("lease-1", 1, 1, {
      kind: "touch",
      phase: "down",
      x: 0.5,
      y: 0.5,
    });

    manager.close(previewId);
    await vi.waitFor(() => expect(backend.releaseInput).toHaveBeenCalledOnce());
    expect(backend.releaseTarget).not.toHaveBeenCalled();

    finishRelease();
    await vi.waitFor(() => expect(backend.releaseTarget).toHaveBeenCalledOnce());
    await Promise.resolve();
    expect(backend.releaseTarget).toHaveBeenCalledTimes(1);
  });

  it("keeps a shared capture alive until close releases its active touch", async () => {
    const backend = backendFake();
    let finishRelease!: () => void;
    vi.mocked(backend.releaseInput).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishRelease = resolve;
        }),
    );
    const manager = new DevicePreviewManager({ backend, streamTransport: transportFake() });
    const previewId = await createPreview(manager);
    await startJpegStream(manager, "stream-1", "lease-1", previewId);
    await startJpegStream(manager, "stream-2", "lease-2", previewId);
    await manager.sendInput("lease-1", 1, 1, {
      kind: "touch",
      phase: "down",
      x: 0.5,
      y: 0.5,
    });

    manager.close(previewId);
    await vi.waitFor(() => expect(backend.releaseInput).toHaveBeenCalledOnce());
    expect(backend.captureAborted()).toBe(false);

    finishRelease();
    await vi.waitFor(() => expect(backend.captureAborted()).toBe(true));
    expect(vi.mocked(backend.releaseInput).mock.invocationCallOrder[0]!).toBeLessThan(
      vi.mocked(backend.releaseTarget).mock.invocationCallOrder[0]!,
    );
  });

  it("does not resurrect a preview when close wins a pending reconnect", async () => {
    const backend = backendFake();
    const events: Array<{ type: string; revision: number }> = [];
    const manager = new DevicePreviewManager({
      backend,
      streamTransport: transportFake(),
      onEvent: (event) => events.push(event),
    });
    const previewId = await createPreview(manager);
    vi.mocked(backend.discoverTargets).mockResolvedValueOnce([]);
    await manager.discoverTargets();

    let finishReconnect!: (targets: DevicePreviewTarget[]) => void;
    vi.mocked(backend.discoverTargets).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishReconnect = resolve;
        }),
    );
    const reconnecting = manager.reconnect(previewId);
    await vi.waitFor(() => expect(finishReconnect).toBeTypeOf("function"));
    manager.close(previewId);
    const removedRevision = events.at(-1)?.revision;
    finishReconnect([TARGET]);

    await expect(reconnecting).rejects.toThrow("已关闭");
    expect(manager.list().previews).toEqual([]);
    expect(events.at(-1)).toMatchObject({ type: "removed", revision: removedRevision });
  });
});

describe("DevicePreviewManager shared capture and backpressure", () => {
  it("caps all active viewers at eight while allowing idempotent start retries", async () => {
    const backend = backendFake();
    const manager = new DevicePreviewManager({ backend, streamTransport: transportFake() });
    const previewId = await createPreview(manager);

    for (let index = 0; index < 8; index += 1) {
      await manager.startStream({
        ...controller,
        streamId: `stream-${index}`,
        leaseId: `lease-${index}`,
        previewId,
        format: "jpeg",
      });
    }
    await expect(
      manager.startStream({
        ...controller,
        streamId: "stream-0",
        leaseId: "lease-0",
        previewId,
        format: "jpeg",
      }),
    ).resolves.toMatchObject({ streamId: "stream-0" });
    await expect(
      manager.startStream({
        ...controller,
        streamId: "stream-8",
        leaseId: "lease-8",
        previewId,
        format: "jpeg",
      }),
    ).rejects.toMatchObject({
      message: "每台开发机最多可同时打开 8 个设备画面",
      errorCode: ControlErrorCode.STREAM_CAPACITY_EXCEEDED,
    });
    expect(backend.capture).toHaveBeenCalledOnce();

    manager.stopStream("stream-0");
    await expect(
      manager.startStream({
        ...controller,
        streamId: "stream-8",
        leaseId: "lease-8",
        previewId,
        format: "jpeg",
      }),
    ).resolves.toMatchObject({ streamId: "stream-8" });
    for (let index = 1; index <= 8; index += 1) manager.stopStream(`stream-${index}`);
  });

  it("reserves the global viewer limit for pending starts without charging retries twice", async () => {
    const backend = backendFake();
    const manager = new DevicePreviewManager({ backend, streamTransport: transportFake() });
    const previewId = await createPreview(manager);
    vi.mocked(backend.discoverTargets).mockResolvedValueOnce([]);
    await manager.discoverTargets();

    const finishDiscoveries: Array<(targets: DevicePreviewTarget[]) => void> = [];
    vi.mocked(backend.discoverTargets).mockImplementation(
      () =>
        new Promise((resolve) => {
          finishDiscoveries.push(resolve);
        }),
    );
    const pending = Array.from({ length: 8 }, (_, index) =>
      manager.startStream({
        ...controller,
        streamId: `pending-stream-${index}`,
        leaseId: `pending-lease-${index}`,
        previewId,
        format: "jpeg",
      }),
    );
    const retry = manager.startStream({
      ...controller,
      streamId: "pending-stream-0",
      leaseId: "pending-lease-0",
      previewId,
      format: "jpeg",
    });
    const results = Promise.allSettled([...pending, retry]);
    await vi.waitFor(() => expect(finishDiscoveries).toHaveLength(8));

    await expect(
      manager.startStream({
        ...controller,
        streamId: "pending-stream-8",
        leaseId: "pending-lease-8",
        previewId,
        format: "jpeg",
      }),
    ).rejects.toMatchObject({
      message: "每台开发机最多可同时打开 8 个设备画面",
      errorCode: ControlErrorCode.STREAM_CAPACITY_EXCEEDED,
    });
    expect(finishDiscoveries).toHaveLength(8);

    manager.disconnectTransport();
    for (const finish of finishDiscoveries) finish([TARGET]);
    expect((await results).every((result) => result.status === "rejected")).toBe(true);
    expect(backend.capture).not.toHaveBeenCalled();
  });

  it("shares one device capture across viewers and retains only each viewer's latest pending frame", async () => {
    const backend = backendFake();
    let releaseFirst!: () => void;
    const firstPending = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const transport = transportFake();
    vi.mocked(transport.sendFrame).mockImplementationOnce(() => firstPending);
    let now = 1_000;
    const manager = new DevicePreviewManager({
      backend,
      streamTransport: transport,
      now: () => (now += 100),
    });
    const previewId = await createPreview(manager);
    await manager.startStream({
      ...controller,
      streamId: "stream-1",
      leaseId: "lease-1",
      previewId,
      format: "jpeg",
      maxFps: 30,
    });
    await manager.startStream({
      ...controller,
      streamId: "stream-2",
      leaseId: "lease-2",
      previewId,
      format: "jpeg",
      maxFps: 30,
    });

    expect(backend.capture).toHaveBeenCalledTimes(1);
    await backend.emitFrame(frame(1));
    await backend.emitFrame(frame(2));
    await backend.emitFrame(frame(3));
    expect(transport.sendFrame).toHaveBeenCalledTimes(4);

    releaseFirst();
    await vi.waitFor(() => expect(transport.sendFrame).toHaveBeenCalledTimes(5));
    const streamOneFrames = vi
      .mocked(transport.sendFrame)
      .mock.calls.filter((call) => call[0] === "stream-1");
    expect(streamOneFrames).toHaveLength(2);
    expect(Buffer.from(streamOneFrames[1]![2]).includes(3)).toBe(true);

    manager.stopStream("stream-1");
    expect(backend.captureAborted()).toBe(false);
    expect(backend.releaseTarget).not.toHaveBeenCalled();
    manager.stopStream("stream-2");
    await vi.waitFor(() => expect(backend.captureAborted()).toBe(true));
    expect(backend.releaseTarget).toHaveBeenCalledOnce();
  });

  it.each([
    [15, 200],
    [30, 118],
    [6, 500],
  ])(
    "paces large JPEGs at %i FPS and sends the newest frame when the next slot opens",
    async (maxFps, interval) => {
      vi.useFakeTimers({ now: 1_000 });
      const backend = backendFake();
      const transport = transportFake();
      const manager = new DevicePreviewManager({ backend, streamTransport: transport });
      try {
        const previewId = await createPreview(manager);
        await manager.startStream({
          ...controller,
          streamId: "stream",
          leaseId: "lease",
          previewId,
          format: "jpeg",
          maxFps,
        });
        const largeFrame = { ...frame(1), jpeg: Buffer.alloc(40_000) };
        await backend.emitFrame(largeFrame);
        expect(transport.sendFrame).toHaveBeenCalledWith("stream", 0, largeFrame.jpeg);

        await vi.advanceTimersByTimeAsync(70);
        await backend.emitFrame(frame(2));
        await vi.advanceTimersByTimeAsync(interval - 71);
        const latest = frame(3);
        await backend.emitFrame(latest);
        expect(transport.sendFrame).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(1);
        expect(transport.sendFrame).toHaveBeenCalledTimes(2);
        expect(transport.sendFrame).toHaveBeenLastCalledWith("stream", 1, latest.jpeg);
      } finally {
        manager.stopStream("stream");
        vi.useRealTimers();
      }
    },
  );

  it("immediately gives a later viewer the shared capture's latest frame", async () => {
    const backend = backendFake();
    const transport = transportFake();
    const manager = new DevicePreviewManager({ backend, streamTransport: transport });
    const previewId = await createPreview(manager);
    await manager.startStream({
      ...controller,
      streamId: "early-stream",
      leaseId: "early-lease",
      previewId,
      format: "jpeg",
    });
    const latest = frame(7);
    await backend.emitFrame(latest);
    expect(transport.sendFrame).toHaveBeenCalledWith("early-stream", 0, latest.jpeg);

    await manager.startStream({
      ...controller,
      streamId: "late-stream",
      leaseId: "late-lease",
      previewId,
      format: "jpeg",
    });

    expect(backend.capture).toHaveBeenCalledOnce();
    expect(transport.sendFrame).toHaveBeenCalledWith("late-stream", 0, latest.jpeg);
    const lateFrame = vi
      .mocked(transport.sendFrame)
      .mock.calls.find(([streamId]) => streamId === "late-stream");
    expect(lateFrame?.[2]).toBe(latest.jpeg);
    manager.stopStream("early-stream");
    manager.stopStream("late-stream");
  });

  it.each(["stop", "disconnect", "close"] as const)(
    "%s cancels a stream start that is awaiting target discovery",
    async (action) => {
      const backend = backendFake();
      const manager = new DevicePreviewManager({ backend, streamTransport: transportFake() });
      const previewId = await createPreview(manager);
      vi.mocked(backend.discoverTargets).mockResolvedValueOnce([]);
      await manager.discoverTargets();

      let finishDiscovery!: (targets: DevicePreviewTarget[]) => void;
      vi.mocked(backend.discoverTargets).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishDiscovery = resolve;
          }),
      );
      const starting = manager.startStream({
        ...controller,
        streamId: "pending-stream",
        leaseId: "pending-lease",
        previewId,
        format: "jpeg",
      });
      const rejection = expect(starting).rejects.toThrow("启动已取消");
      await vi.waitFor(() => expect(finishDiscovery).toBeTypeOf("function"));

      if (action === "stop") manager.stopStream("pending-stream");
      else if (action === "disconnect") manager.disconnectTransport();
      else manager.close(previewId);
      finishDiscovery([TARGET]);

      await rejection;
      expect(backend.capture).not.toHaveBeenCalled();
    },
  );

  it("holds the latest frame while Relay flow control is paused and flushes it on resume", async () => {
    const backend = backendFake();
    const transport = transportFake();
    let now = 1_000;
    const manager = new DevicePreviewManager({
      backend,
      streamTransport: transport,
      now: () => (now += 100),
    });
    const previewId = await createPreview(manager);
    await manager.startStream({
      ...controller,
      streamId: "stream-1",
      leaseId: "lease-1",
      previewId,
      format: "jpeg",
    });

    manager.setFlowPaused("stream-1", true, false);
    await backend.emitFrame(frame(1));
    await backend.emitFrame(frame(2));
    expect(transport.sendFrame).not.toHaveBeenCalled();

    manager.setFlowPaused("stream-1", false, false);
    await vi.waitFor(() => expect(transport.sendFrame).toHaveBeenCalledOnce());
    expect(Buffer.from(vi.mocked(transport.sendFrame).mock.calls[0]![2]).includes(2)).toBe(true);
  });

  it("replays the capture's latest JPEG when flow control resumes after an in-flight frame", async () => {
    const backend = backendFake();
    const transport = transportFake();
    const manager = new DevicePreviewManager({ backend, streamTransport: transport });
    const previewId = await createPreview(manager);
    await manager.startStream({
      ...controller,
      streamId: "stream-replay",
      leaseId: "lease-replay",
      previewId,
      format: "jpeg",
    });

    await backend.emitFrame(frame(7));
    await vi.waitFor(() => expect(transport.sendFrame).toHaveBeenCalledOnce());
    manager.setFlowPaused("stream-replay", true, false);
    manager.setFlowPaused("stream-replay", false, false);

    await vi.waitFor(() => expect(transport.sendFrame).toHaveBeenCalledTimes(2));
    expect(Buffer.from(vi.mocked(transport.sendFrame).mock.calls[1]![2]).includes(7)).toBe(true);
  });

  it("streams Android only as ordered H.264 and resynchronizes after flow control", async () => {
    const backend = backendFake();
    vi.mocked(backend.discoverTargets).mockResolvedValue([ANDROID_TARGET]);
    const transport = transportFake();
    const sendH264Packet = vi.mocked(transport.sendH264Packet!);
    const manager = new DevicePreviewManager({ backend, streamTransport: transport });
    await manager.discoverTargets();
    const previewId = (await manager.create(ANDROID_TARGET.targetId)).previewId;

    await expect(
      manager.startStream({
        ...controller,
        streamId: "jpeg-stream",
        leaseId: "jpeg-lease",
        previewId,
        format: "jpeg",
      }),
    ).rejects.toThrow("仅支持 H.264");
    await manager.startStream({
      ...controller,
      streamId: "h264-stream",
      leaseId: "h264-lease",
      previewId,
      format: "h264_annex_b",
    });

    await backend.emitFrame(h264Configuration());
    await backend.emitFrame(h264Frame(0x41));
    expect(sendH264Packet).not.toHaveBeenCalled();
    await backend.emitFrame(h264Frame(0x65, true));
    await vi.waitFor(() => expect(sendH264Packet).toHaveBeenCalledTimes(2));
    expect(sendH264Packet.mock.calls.map((call) => call[2].kind)).toEqual([
      "configuration",
      "frame",
    ]);
    expect(sendH264Packet.mock.calls[1]?.[2].keyframe).toBe(true);
    expect(transport.sendFrame).not.toHaveBeenCalled();

    manager.setFlowPaused("h264-stream", true, false);
    await backend.emitFrame(h264Frame(0x41));
    manager.setFlowPaused("h264-stream", false, false);
    await vi.waitFor(() =>
      expect(backend.requestKeyframe).toHaveBeenCalledWith(ANDROID_TARGET.targetId),
    );
    await backend.emitFrame(h264Frame(0x41));
    expect(sendH264Packet).toHaveBeenCalledTimes(2);
    await backend.emitFrame(h264Configuration(0x68));
    await backend.emitFrame(h264Frame(0x65, true));
    await vi.waitFor(() => expect(sendH264Packet).toHaveBeenCalledTimes(4));
    expect(sendH264Packet.mock.calls.slice(2).map((call) => call[2].kind)).toEqual([
      "configuration",
      "frame",
    ]);
  });

  it("keeps an H.264 viewer synchronized when HTTP backpressure drains without dropping a packet", async () => {
    const backend = backendFake();
    vi.mocked(backend.discoverTargets).mockResolvedValue([ANDROID_TARGET]);
    const transport = transportFake();
    const manager = new DevicePreviewManager({ backend, streamTransport: transport });
    await manager.discoverTargets();
    const previewId = (await manager.create(ANDROID_TARGET.targetId)).previewId;
    await manager.startStream({
      ...controller,
      streamId: "h264-stream",
      leaseId: "h264-lease",
      previewId,
      format: "h264_annex_b",
    });
    await backend.emitFrame(h264Configuration());
    await backend.emitFrame(h264Frame(0x65, true));
    await vi.waitFor(() => expect(transport.sendH264Packet).toHaveBeenCalledTimes(2));
    vi.mocked(backend.requestKeyframe).mockClear();

    manager.setFlowPaused("h264-stream", true, false);
    manager.setFlowPaused("h264-stream", false, false);
    await Promise.resolve();

    expect(backend.requestKeyframe).not.toHaveBeenCalled();
    await backend.emitFrame(h264Frame(0x41));
    await vi.waitFor(() => expect(transport.sendH264Packet).toHaveBeenCalledTimes(3));
  });

  it("actively resets Scrcpy so a later H.264 viewer receives a fresh decodable GOP", async () => {
    const backend = backendFake();
    vi.mocked(backend.discoverTargets).mockResolvedValue([ANDROID_TARGET]);
    const transport = transportFake();
    const sendH264Packet = vi.mocked(transport.sendH264Packet);
    const manager = new DevicePreviewManager({ backend, streamTransport: transport });
    await manager.discoverTargets();
    const previewId = (await manager.create(ANDROID_TARGET.targetId)).previewId;
    await manager.startStream({
      ...controller,
      streamId: "early-stream",
      leaseId: "early-lease",
      previewId,
      format: "h264_annex_b",
    });
    await backend.emitFrame(h264Configuration());
    await backend.emitFrame(h264Frame(0x65, true));
    await vi.waitFor(() => expect(sendH264Packet).toHaveBeenCalledTimes(2));

    await manager.startStream({
      ...controller,
      streamId: "late-stream",
      leaseId: "late-lease",
      previewId,
      format: "h264_annex_b",
    });
    await vi.waitFor(() =>
      expect(backend.requestKeyframe).toHaveBeenCalledWith(ANDROID_TARGET.targetId),
    );
    await backend.emitFrame(h264Frame(0x41));
    expect(sendH264Packet.mock.calls.some(([streamId]) => streamId === "late-stream")).toBe(false);

    await backend.emitFrame(h264Configuration(0x68));
    await backend.emitFrame(h264Frame(0x65, true));
    await vi.waitFor(() => {
      const latePackets = sendH264Packet.mock.calls.filter(
        ([streamId]) => streamId === "late-stream",
      );
      expect(latePackets.map((call) => call[2].kind)).toEqual(["configuration", "frame"]);
      expect(latePackets[1]?.[2].keyframe).toBe(true);
    });
  });

  it.each(["bytes", "age"])(
    "discards a whole unsent GOP after exceeding the %s limit even below four packets",
    async (reason) => {
      vi.useFakeTimers();
      const backend = backendFake();
      vi.mocked(backend.discoverTargets).mockResolvedValue([ANDROID_TARGET]);
      const transport = transportFake();
      const manager = new DevicePreviewManager({ backend, streamTransport: transport });
      try {
        const { previewId } = await manager.create(ANDROID_TARGET.targetId);
        await manager.startStream({
          ...controller,
          streamId: "s",
          leaseId: "l",
          previewId,
          format: "h264_annex_b",
        });
        await backend.emitFrame(h264Configuration());
        await backend.emitFrame(h264Frame(0x65, true));
        let release!: () => void;
        const send = vi.mocked(transport.sendH264Packet);
        send.mockImplementationOnce(
          () =>
            new Promise<void>((resolve) => {
              release = resolve;
            }),
        );
        await backend.emitFrame(h264Frame(0x41));
        const delta = {
          format: "h264_annex_b" as const,
          kind: "frame" as const,
          durationMs: 17,
          keyframe: false,
          data: Buffer.alloc(300 * 1024),
        };
        await backend.emitFrame(delta);
        if (reason === "age") await vi.advanceTimersByTimeAsync(151);
        else await backend.emitFrame(delta);
        expect(backend.requestKeyframe).toHaveBeenCalledTimes(1);
        release();
        await backend.emitFrame(h264Frame(0x42));
        expect(send).toHaveBeenCalledTimes(3);
        await backend.emitFrame(h264Frame(0x65, true));
        expect(send.mock.calls.slice(-2).map(([, , p]) => [p.kind, p.keyframe])).toEqual([
          ["configuration", false],
          ["frame", true],
        ]);
      } finally {
        await manager.shutdown();
        vi.useRealTimers();
      }
    },
  );

  it("drops an overflowing H.264 queue and requests a fresh GOP", async () => {
    const backend = backendFake();
    vi.mocked(backend.discoverTargets).mockResolvedValue([ANDROID_TARGET]);
    const transport = transportFake();
    let releaseFirstSend!: () => void;
    const firstSend = new Promise<void>((resolve) => {
      releaseFirstSend = resolve;
    });
    vi.mocked(transport.sendH264Packet).mockImplementationOnce(() => firstSend);
    const manager = new DevicePreviewManager({ backend, streamTransport: transport });
    await manager.discoverTargets();
    const previewId = (await manager.create(ANDROID_TARGET.targetId)).previewId;
    await manager.startStream({
      ...controller,
      streamId: "h264-stream",
      leaseId: "h264-lease",
      previewId,
      format: "h264_annex_b",
    });

    await backend.emitFrame(h264Configuration());
    await backend.emitFrame(h264Frame(0x65, true));
    for (let marker = 1; marker <= 4; marker += 1) {
      await backend.emitFrame(h264Frame(0x40 + marker));
    }
    await vi.waitFor(() =>
      expect(backend.requestKeyframe).toHaveBeenCalledWith(ANDROID_TARGET.targetId),
    );

    await backend.emitFrame(h264Configuration(0x68));
    await backend.emitFrame(h264Frame(0x65, true));
    releaseFirstSend();
    await vi.waitFor(() => expect(transport.sendH264Packet).toHaveBeenCalledTimes(3));
    expect(
      vi
        .mocked(transport.sendH264Packet)
        .mock.calls.slice(1)
        .map((call) => call[2].kind),
    ).toEqual(["configuration", "frame"]);
  });

  it("fails only viewers awaiting a recovery keyframe and keeps synced viewers alive", async () => {
    const backend = backendFake();
    vi.mocked(backend.discoverTargets).mockResolvedValue([ANDROID_TARGET]);
    const transport = transportFake();
    const sendH264Packet = vi.mocked(transport.sendH264Packet);
    const manager = new DevicePreviewManager({ backend, streamTransport: transport });
    await manager.discoverTargets();
    const previewId = (await manager.create(ANDROID_TARGET.targetId)).previewId;
    await manager.startStream({
      ...controller,
      streamId: "synced-stream",
      leaseId: "synced-lease",
      previewId,
      format: "h264_annex_b",
    });
    await manager.startStream({
      ...controller,
      streamId: "recovering-stream",
      leaseId: "recovering-lease",
      previewId,
      format: "h264_annex_b",
    });
    await backend.emitFrame(h264Configuration());
    await backend.emitFrame(h264Frame(0x65, true));
    await vi.waitFor(() => expect(sendH264Packet).toHaveBeenCalledTimes(4));
    sendH264Packet.mockClear();
    vi.mocked(backend.requestKeyframe).mockRejectedValue(new Error("control socket closed"));

    manager.setFlowPaused("recovering-stream", true, false);
    manager.setFlowPaused("recovering-stream", false, true);

    await vi.waitFor(() =>
      expect(transport.sendComplete).toHaveBeenCalledWith(
        expect.objectContaining({
          streamId: "recovering-stream",
          success: false,
          error: "无法恢复模拟器画面",
        }),
      ),
    );
    expect(manager.hasLease("recovering-lease")).toBe(false);
    expect(manager.hasLease("synced-lease")).toBe(true);
    expect(manager.list().previews[0]).toMatchObject({
      previewId,
      state: "ready",
    });

    await backend.emitFrame(h264Frame(0x41));
    await vi.waitFor(() =>
      expect(sendH264Packet).toHaveBeenCalledWith(
        "synced-stream",
        expect.any(Number),
        expect.objectContaining({ keyframe: false }),
      ),
    );
  });

  it("ignores a stale keyframe request failure after the viewer has already resynchronized", async () => {
    const backend = backendFake();
    vi.mocked(backend.discoverTargets).mockResolvedValue([ANDROID_TARGET]);
    const transport = transportFake();
    const manager = new DevicePreviewManager({ backend, streamTransport: transport });
    await manager.discoverTargets();
    const previewId = (await manager.create(ANDROID_TARGET.targetId)).previewId;
    await manager.startStream({
      ...controller,
      streamId: "h264-stream",
      leaseId: "h264-lease",
      previewId,
      format: "h264_annex_b",
    });
    await backend.emitFrame(h264Configuration());
    await backend.emitFrame(h264Frame(0x65, true));
    await vi.waitFor(() => expect(transport.sendH264Packet).toHaveBeenCalledTimes(2));

    let rejectRequest!: (error: Error) => void;
    vi.mocked(backend.requestKeyframe).mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectRequest = reject;
        }),
    );
    manager.setFlowPaused("h264-stream", true, false);
    manager.setFlowPaused("h264-stream", false, true);
    await vi.waitFor(() => expect(backend.requestKeyframe).toHaveBeenCalledTimes(1));

    await backend.emitFrame(h264Configuration(0x68));
    await backend.emitFrame(h264Frame(0x65, true));
    await vi.waitFor(() => expect(transport.sendH264Packet).toHaveBeenCalledTimes(4));
    rejectRequest(new Error("late control socket failure"));
    await Promise.resolve();
    await Promise.resolve();

    expect(transport.sendComplete).not.toHaveBeenCalled();
    expect(manager.hasLease("h264-lease")).toBe(true);
    expect(manager.list().previews[0]).toMatchObject({ state: "ready" });
  });

  it("retries a silent Scrcpy reset once, then fails instead of freezing forever", async () => {
    vi.useFakeTimers();
    try {
      const backend = backendFake();
      vi.mocked(backend.discoverTargets).mockResolvedValue([ANDROID_TARGET]);
      const transport = transportFake();
      const manager = new DevicePreviewManager({ backend, streamTransport: transport });
      await manager.discoverTargets();
      const previewId = (await manager.create(ANDROID_TARGET.targetId)).previewId;
      await manager.startStream({
        ...controller,
        streamId: "h264-stream",
        leaseId: "h264-lease",
        previewId,
        format: "h264_annex_b",
      });
      await backend.emitFrame(h264Configuration());
      await backend.emitFrame(h264Frame(0x65, true));
      await Promise.resolve();
      await Promise.resolve();

      manager.setFlowPaused("h264-stream", true, false);
      manager.setFlowPaused("h264-stream", false, true);
      await Promise.resolve();
      expect(backend.requestKeyframe).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(2_500);
      expect(backend.requestKeyframe).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(2_500);

      expect(transport.sendComplete).toHaveBeenCalledWith(
        expect.objectContaining({
          streamId: "h264-stream",
          success: false,
          error: "模拟器画面恢复超时",
        }),
      );
      expect(manager.hasLease("h264-lease")).toBe(false);
      expect(manager.list().previews[0]).toMatchObject({ state: "ready" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("completes every viewer but keeps the resource ready after a transient capture failure", async () => {
    const backend = backendFake();
    const transport = transportFake();
    const manager = new DevicePreviewManager({ backend, streamTransport: transport });
    const previewId = await createPreview(manager);
    await startJpegStream(manager, "stream-1", "lease-1", previewId);
    await startJpegStream(manager, "stream-2", "lease-2", previewId);
    const revisionBeforeFailure = manager.list().revision;

    backend.failCapture(new Error("capture unavailable"));
    await vi.waitFor(() => expect(transport.sendComplete).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(backend.discoverTargets).toHaveBeenCalledTimes(2));

    expect(manager.list()).toMatchObject({
      revision: revisionBeforeFailure,
      previews: [{ previewId, state: "ready" }],
    });
    expect(manager.hasLease("lease-1")).toBe(false);
    expect(manager.hasLease("lease-2")).toBe(false);

    await startJpegStream(manager, "stream-3", "lease-3", previewId);
    expect(backend.capture).toHaveBeenCalledTimes(2);
    await backend.emitFrame(frame(3));
    await vi.waitFor(() =>
      expect(transport.sendFrame).toHaveBeenCalledWith(
        "stream-3",
        0,
        expect.objectContaining({ 0: 0xff, 1: 0xd8, 2: 3 }),
      ),
    );

    manager.stopStream("stream-3");
    await manager.shutdown();
  });

  it("marks the resource disconnected only after discovery confirms the target is gone", async () => {
    const backend = backendFake();
    const transport = transportFake();
    const events: unknown[] = [];
    const manager = new DevicePreviewManager({
      backend,
      streamTransport: transport,
      onEvent: (event) => events.push(event),
    });
    const previewId = await createPreview(manager);
    await startJpegStream(manager, "stream-offline", "lease-offline", previewId);
    vi.mocked(backend.discoverTargets).mockResolvedValue([]);

    backend.failCapture(new Error("device transport closed"));
    await vi.waitFor(() =>
      expect(manager.list().previews[0]).toMatchObject({ previewId, state: "disconnected" }),
    );

    expect(events).toHaveLength(2);
    expect(events.at(-1)).toMatchObject({
      type: "state",
      revision: 2,
      preview: { previewId, state: "disconnected" },
    });
    await expect(
      startJpegStream(manager, "stream-still-offline", "lease-still-offline", previewId),
    ).rejects.toThrow("模拟器没有运行");
    await manager.shutdown();
  });

  it("keeps the resource ready when the post-failure availability probe also fails", async () => {
    const backend = backendFake();
    const transport = transportFake();
    const manager = new DevicePreviewManager({ backend, streamTransport: transport });
    const previewId = await createPreview(manager);
    await startJpegStream(manager, "stream-probe-failure", "lease-probe-failure", previewId);
    vi.mocked(backend.discoverTargets).mockRejectedValueOnce(new Error("simctl unavailable"));

    backend.failCapture(new Error("capture unavailable"));
    await vi.waitFor(() => expect(backend.discoverTargets).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(manager.hasLease("lease-probe-failure")).toBe(false));

    expect(manager.list().previews[0]).toMatchObject({ previewId, state: "ready" });
    await startJpegStream(
      manager,
      "stream-after-probe-failure",
      "lease-after-probe-failure",
      previewId,
    );
    expect(backend.capture).toHaveBeenCalledTimes(2);

    manager.stopStream("stream-after-probe-failure");
    await manager.shutdown();
  });

  it("coalesces availability probes per target and waits for them before backend disposal", async () => {
    const backend = backendFake();
    const transport = transportFake();
    const manager = new DevicePreviewManager({ backend, streamTransport: transport });
    const previewId = await createPreview(manager);
    let finishProbe!: (targets: DevicePreviewTarget[]) => void;
    vi.mocked(backend.discoverTargets).mockImplementationOnce(
      () =>
        new Promise<DevicePreviewTarget[]>((resolve) => {
          finishProbe = resolve;
        }),
    );
    await startJpegStream(manager, "stream-probe-1", "lease-probe-1", previewId);

    backend.failCapture(new Error("first capture failure"));
    await vi.waitFor(() => expect(backend.discoverTargets).toHaveBeenCalledTimes(2));
    await startJpegStream(manager, "stream-probe-2", "lease-probe-2", previewId);
    backend.failCapture(new Error("second capture failure"));
    await vi.waitFor(() => expect(transport.sendComplete).toHaveBeenCalledTimes(2));
    expect(backend.discoverTargets).toHaveBeenCalledTimes(2);

    const shutdown = manager.shutdown();
    await Promise.resolve();
    expect(backend.dispose).not.toHaveBeenCalled();
    finishProbe([TARGET]);
    await shutdown;
    expect(backend.dispose).toHaveBeenCalledOnce();
  });
});

describe("DevicePreviewManager direct media", () => {
  const scope = { proxyId: "proxy", bindingId: "binding" };
  const direct = () => ({ sendFrame: vi.fn(), sendH264Packet: vi.fn(), close: vi.fn() });

  function attach(
    manager: DevicePreviewManager,
    leaseId: string,
    clientId: string,
    scope: { proxyId: string; bindingId: string },
    transport: Parameters<DevicePreviewManager["attachDirectTransport"]>[3],
  ) {
    manager.setDirectRoute({
      type: "device_preview_direct_attach",
      leaseId,
      scope,
      peerId: "peer",
    });
    return manager.attachDirectTransport(leaseId, clientId, scope, transport, "peer");
  }

  it("shares iOS authority across codecs, coalesces manual changes through UP and honors takeover", async () => {
    vi.useFakeTimers();
    const retune = vi.fn(async (_id: string, _profile: CaptureProfile) => {});
    const backend = Object.assign(backendFake(), { setIosCaptureProfile: retune });
    const transport = transportFake();
    const manager = new DevicePreviewManager({ backend, streamTransport: transport });
    try {
      const previewId = await createPreview(manager);
      await manager.startStream({
        ...controller,
        previewId,
        streamId: "video",
        leaseId: "leader",
        format: "h264_annex_b",
        directPeerId: "peer",
        clientId: "c",
        scope,
      });
      const media = direct();
      const detach = attach(manager, "leader", "c", scope, media)!;
      const calls = vi.mocked(backend.capture).mock.calls;
      expect(calls[0]![3]).toEqual({ format: "h264_annex_b", tier: "auto", fps: 60 });
      const emit = calls[0]![2];
      await emit(h264Configuration());
      await emit(h264Frame(1, true));
      await manager.startStream({
        previewId,
        streamId: "still",
        leaseId: "observer",
        format: "jpeg",
        maxFps: 30,
        controlMode: "view_only",
        grantEpoch: 2,
        quality: "hd",
      });
      expect(calls[1]![3]).toEqual({ format: "jpeg", tier: "auto", fps: 60 });
      await calls[1]![2](frame(2));
      expect(media.sendFrame).not.toHaveBeenCalled();
      expect(transport.sendFrame).toHaveBeenCalledOnce();
      expect(transport.sendH264Packet).not.toHaveBeenCalled();
      manager.setQuality("observer", "smooth");
      await vi.advanceTimersByTimeAsync(500);
      expect(retune).not.toHaveBeenCalled();
      await manager.sendInput("leader", 1, 0, { kind: "touch", phase: "down", x: 0.5, y: 0.6 });
      manager.setQuality("leader", "smooth");
      manager.setQuality("leader", "hd");
      await vi.advanceTimersByTimeAsync(500);
      expect(retune).not.toHaveBeenCalled();
      await manager.sendInput("leader", 1, 1, { kind: "touch", phase: "up", x: 0.5, y: 0.4 });
      await vi.advanceTimersByTimeAsync(200);
      expect(retune).toHaveBeenCalledExactlyOnceWith(TARGET.targetId, { tier: "hd", fps: 60 });
      await emit(h264Configuration());
      await emit(h264Frame(3, true));
      expect(media.sendH264Packet.mock.calls.map((call) => call[1])).toEqual([0, 1, 2, 3]);
      expect(media.close).not.toHaveBeenCalled();
      detach();
      await vi.advanceTimersByTimeAsync(1200);
      expect(retune).toHaveBeenLastCalledWith(TARGET.targetId, { tier: "hd", fps: 30 });
      expect(
        await manager.grantInput({
          type: "device_preview_input_grant",
          previewId,
          streamId: "still",
          leaseId: "observer",
          grantEpoch: 3,
        }),
      ).toBe(true);
      await vi.advanceTimersByTimeAsync(300);
      expect(retune).toHaveBeenLastCalledWith(TARGET.targetId, { tier: "smooth", fps: 30 });
      manager.stopStream("video");
      expect(calls[0]![1].aborted).toBe(true);
      expect(calls[1]![1].aborted).toBe(false);
      expect(manager.hasLease("observer")).toBe(true);
      expect(transport.sendComplete).not.toHaveBeenCalled();
    } finally {
      await manager.shutdown();
      vi.useRealTimers();
    }
  });

  it("keeps the Android lease and prefers the final click when replacing a live encoder", async () => {
    vi.useFakeTimers();
    const backend = backendFake();
    vi.mocked(backend.discoverTargets).mockResolvedValue([ANDROID_TARGET]);
    const manager = new DevicePreviewManager({ backend, streamTransport: transportFake() });
    try {
      const { previewId } = await manager.create(ANDROID_TARGET.targetId);
      await manager.startStream({
        ...controller,
        previewId,
        streamId: "video",
        leaseId: "l",
        format: "h264_annex_b",
        directPeerId: "peer",
        clientId: "c",
        scope,
      });
      const media = direct();
      attach(manager, "l", "c", scope, media);
      const paint = async () => {
        await backend.emitFrame(h264Configuration());
        await backend.emitFrame(h264Frame(1, true));
      };
      await paint();
      for (const quality of ["smooth", "hd", "auto"] as const) {
        manager.setQuality("l", quality === "hd" ? "auto" : "hd");
        manager.setQuality("l", quality);
        await vi.advanceTimersByTimeAsync(250);
        await paint();
      }
      const profiles = vi.mocked(backend.capture).mock.calls.map(([, , , profile]) => profile);
      expect(profiles).toEqual(
        ["auto", "smooth", "hd", "auto"].map((tier) => ({ format: "h264_annex_b", tier, fps: 60 })),
      );
      expect(media.sendH264Packet.mock.calls.map((call) => call[1])).toEqual([
        0, 1, 2, 3, 4, 5, 6, 7,
      ]);
      expect(media.close).not.toHaveBeenCalled();
      expect(manager.hasLease("l")).toBe(true);
    } finally {
      await manager.shutdown();
      vi.useRealTimers();
    }
  });

  it("starts at 60 fps and assigns the next sequence only to the freshest JPEG when credit returns", async () => {
    vi.useFakeTimers();
    const backend = backendFake();
    const relay = transportFake();
    const manager = new DevicePreviewManager({ backend, streamTransport: relay });
    try {
      await manager.startStream({
        ...controller,
        directPeerId: "peer",
        previewId: await createPreview(manager),
        streamId: "stream",
        leaseId: "lease",
        clientId: "client",
        scope,
        format: "jpeg",
        maxFps: 6,
        directMaxFps: 60,
      });
      let wake!: () => void;
      let allowed = true;
      const transport = {
        ...direct(),
        canSendJpeg: (_length: number, onCredit: () => void) => {
          wake = onCredit;
          return allowed;
        },
      };
      const picture = { format: "jpeg" as const, jpeg: Buffer.alloc(100_000) };
      await backend.emitFrame(picture);
      const detach = attach(manager, "lease", "client", scope, transport)!;
      await backend.emitFrame(picture);
      await vi.advanceTimersByTimeAsync(17);
      expect(transport.sendFrame).toHaveBeenCalledTimes(2);
      allowed = false;
      await backend.emitFrame(frame(1));
      await vi.advanceTimersByTimeAsync(85);
      await backend.emitFrame(frame(2));
      await backend.emitFrame(frame(3));
      expect(transport.sendFrame).toHaveBeenCalledTimes(2);
      allowed = true;
      wake();
      expect(transport.sendFrame).toHaveBeenLastCalledWith("stream", 2, frame(3).jpeg);
      expect(relay.sendFrame).not.toHaveBeenCalled();
      detach();
      expect(relay.sendFrame).toHaveBeenLastCalledWith("stream", 3, frame(3).jpeg);
      wake();
      expect(transport.sendFrame).toHaveBeenCalledTimes(3);
    } finally {
      await manager.shutdown();
      vi.useRealTimers();
    }
  });

  it("can emit all 60 direct slots in the first second without rounding every slot up to 17 ms", async () => {
    vi.useFakeTimers();
    const backend = backendFake();
    const manager = new DevicePreviewManager({ backend, streamTransport: transportFake() });
    try {
      await manager.startStream({
        ...controller,
        directPeerId: "peer",
        previewId: await createPreview(manager),
        streamId: "s",
        leaseId: "l",
        clientId: "c",
        scope,
        format: "jpeg",
        maxFps: 30,
        directMaxFps: 60,
      });
      const transport = direct();
      attach(manager, "l", "c", scope, transport);
      for (let t = 0; t < 1000; t += 16) {
        await backend.emitFrame(frame(t % 256));
        await vi.advanceTimersByTimeAsync(Math.min(16, 999 - t));
      }
      expect(transport.sendFrame).toHaveBeenCalledTimes(60);
    } finally {
      await manager.shutdown();
      vi.useRealTimers();
    }
  });

  it("holds full rate at WAN latency, downshifts only on sustained starvation, and starts the next route at 60", async () => {
    vi.useFakeTimers();
    const backend = Object.assign(backendFake(), {
      setIosCaptureProfile: vi.fn(async (_target: string, _profile: CaptureProfile) => {}),
    });
    const manager = new DevicePreviewManager({ backend, streamTransport: transportFake() });
    try {
      await manager.startStream({
        ...controller,
        directPeerId: "peer",
        previewId: await createPreview(manager),
        streamId: "s",
        leaseId: "l",
        clientId: "c",
        scope,
        format: "jpeg",
        maxFps: 30,
        directMaxFps: 60,
      });
      let wake!: () => void;
      let allowed = true;
      const media = {
        ...direct(),
        canSendJpeg: (_bytes: number, ready: () => void) => {
          wake = ready;
          return allowed;
        },
      };
      const detach = attach(manager, "l", "c", scope, media)!;
      const wait = async (ms: number) => {
        await vi.advanceTimersByTimeAsync(40);
        allowed = false;
        await backend.emitFrame(frame(1));
        await vi.advanceTimersByTimeAsync(ms);
        allowed = true;
        wake();
      };
      for (let i = 0; i < 25; i++) await wait(100);
      await wait(250);
      expect(backend.setIosCaptureProfile).not.toHaveBeenCalled();
      for (let i = 0; i < 12; i++) await wait(250);
      expect(backend.setIosCaptureProfile).toHaveBeenCalledExactlyOnceWith(TARGET.targetId, {
        tier: "smooth",
        fps: 30,
      });
      await vi.advanceTimersByTimeAsync(8000);
      expect(backend.setIosCaptureProfile).toHaveBeenCalledOnce();
      await backend.emitFrame(frame(2));
      expect(backend.setIosCaptureProfile).toHaveBeenLastCalledWith(TARGET.targetId, {
        tier: "auto",
        fps: 60,
      });
      detach();
      attach(manager, "l", "c", scope, direct());
      expect(backend.setIosCaptureProfile.mock.calls.map(([, profile]) => profile.fps)).toEqual([
        30, 60, 30, 60,
      ]);
    } finally {
      await manager.shutdown();
      vi.useRealTimers();
    }
  });

  it("does not let a late write error from a previous route fail a replacement viewer", async () => {
    const backend = backendFake();
    const relay = transportFake();
    let fail!: (e: Error) => void;
    vi.mocked(relay.sendFrame).mockImplementationOnce(
      () =>
        new Promise<void>((_, reject) => {
          fail = reject;
        }),
    );
    const manager = new DevicePreviewManager({ backend, streamTransport: relay });
    await manager.startStream({
      ...controller,
      previewId: await createPreview(manager),
      streamId: "s",
      leaseId: "l",
      clientId: "c",
      scope,
      format: "jpeg",
      maxFps: 30,
      directMaxFps: 60,
    });
    await backend.emitFrame(frame(1));
    const transport = direct();
    const detach = attach(manager, "l", "c", scope, transport)!;
    expect(transport.sendFrame).toHaveBeenCalledOnce();
    detach();
    fail(new Error("late callback"));
    await Promise.resolve();
    expect(manager.hasLease("l")).toBe(true);
    expect(relay.sendComplete).not.toHaveBeenCalled();
    await manager.shutdown();
  });

  it("requires all three owner identifiers and a live stream, including for legacy Relay starts", async () => {
    const manager = new DevicePreviewManager({
      backend: backendFake(),
      streamTransport: transportFake(),
    });
    const previewId = await createPreview(manager);
    await manager.startStream({
      ...controller,
      streamId: "s",
      previewId,
      leaseId: "lease",
      format: "jpeg",
      clientId: "client",
      scope,
    });
    await manager.startStream({
      streamId: "legacy",
      leaseId: "legacy",
      previewId,
      format: "jpeg",
      controlMode: "view_only",
      grantEpoch: 1,
    });
    const transport = direct();
    expect(attach(manager, "legacy", "client", scope, transport)).toBeUndefined();
    expect(attach(manager, "lease", "other", scope, transport)).toBeUndefined();
    expect(
      attach(manager, "lease", "client", { ...scope, bindingId: "other" }, transport),
    ).toBeUndefined();
    expect(
      attach(manager, "lease", "client", { ...scope, proxyId: "other" }, transport),
    ).toBeUndefined();
    const early = direct();
    const cancel = attach(manager, "missing", "client", scope, early);
    expect(cancel).toBeTypeOf("function");
    expect(early.sendFrame).not.toHaveBeenCalled();
    cancel!();
    expect(attach(manager, "lease", "client", scope, transport)).toBeTypeOf("function");
    expect(attach(manager, "lease", "client", scope, direct())).toBeUndefined();
    manager.stopStream("s");
    expect(transport.close).toHaveBeenCalledOnce();
    const late = direct();
    attach(manager, "lease", "client", scope, late);
    expect(manager.hasLease("lease")).toBe(false);
    await manager.shutdown();
    expect(late.close).toHaveBeenCalledOnce();
    expect(late.sendFrame).not.toHaveBeenCalled();
  });

  it("replays a still JPEG on each switch and honors the Relay's own flow state on fallback", async () => {
    vi.useFakeTimers();
    try {
      const backend = backendFake();
      const relay = transportFake();
      const transport = direct();
      const manager = new DevicePreviewManager({ backend, streamTransport: relay });
      const previewId = await createPreview(manager);
      await manager.startStream({
        ...controller,
        streamId: "s",
        previewId,
        leaseId: "lease",
        format: "jpeg",
        clientId: "c",
        scope,
      });
      await backend.emitFrame(frame(1));
      const detach = attach(manager, "lease", "c", scope, transport)!;
      await vi.advanceTimersByTimeAsync(100);
      expect(transport.sendFrame).toHaveBeenCalledWith("s", 1, frame(1).jpeg);
      expect(relay.sendFrame).toHaveBeenCalledTimes(1);
      manager.setFlowPaused("s", true, false);
      await backend.emitFrame(frame(2));
      await vi.advanceTimersByTimeAsync(100);
      expect(transport.sendFrame).toHaveBeenCalledWith("s", 2, frame(2).jpeg);
      detach();
      await vi.advanceTimersByTimeAsync(100);
      expect(relay.sendFrame).toHaveBeenCalledTimes(1);
      manager.setFlowPaused("s", false, false);
      expect(relay.sendFrame).toHaveBeenLastCalledWith("s", 3, frame(2).jpeg);
      expect(transport.close).toHaveBeenCalledOnce();
      await manager.shutdown();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["new viewer", "next second"])(
    "retries a failed iOS capture rate on %s",
    async (trigger) => {
      let now = 1_000;
      const retune = vi.fn(async (_targetId: string, _profile: CaptureProfile) => undefined);
      retune.mockRejectedValueOnce(new Error("temporary capture error"));
      const backend = Object.assign(backendFake(), { setIosCaptureProfile: retune });
      const transport = transportFake();
      const manager = new DevicePreviewManager({
        backend,
        streamTransport: transport,
        now: () => now,
      });
      try {
        const previewId = await createPreview(manager);
        await manager.startStream({
          streamId: "legacy",
          leaseId: "legacy",
          previewId,
          format: "jpeg",
          controlMode: "view_only",
          grantEpoch: 1,
        });
        const fast = (id: string) =>
          manager.startStream({
            ...controller,
            streamId: id,
            leaseId: id,
            previewId,
            format: "jpeg",
            maxFps: 30,
          });
        await fast("high");
        await backend.emitFrame(frame(1));
        expect(retune.mock.calls.map((call) => call[1].fps)).toEqual([30]);
        if (trigger === "new viewer") {
          await fast("second");
          manager.stopStream("second");
        } else {
          now += 1_000;
          await backend.emitFrame(frame(2));
        }
        expect(retune.mock.calls.map((call) => call[1].fps)).toEqual([30, 30]);
        // A Relay HTTP write/drain pauses one viewer without reconfiguring the shared encoder.
        manager.setFlowPaused("high", true, false);
        vi.mocked(transport.sendFrame).mockClear();
        now += 100;
        const latest = frame(3);
        await backend.emitFrame(latest);
        expect(vi.mocked(transport.sendFrame).mock.calls.map(([id]) => id)).toEqual(["legacy"]);
        manager.setFlowPaused("high", false, false);
        expect(vi.mocked(transport.sendFrame).mock.calls.at(-1)?.[2]).toBe(latest.jpeg);
        expect(retune).toHaveBeenCalledTimes(2);
        manager.stopStream("high");
        expect(retune.mock.calls.map((call) => call[1].fps)).toEqual([30, 30, 15]);
        expect(backend.capture).toHaveBeenCalledTimes(1);
      } finally {
        await manager.shutdown();
      }
    },
  );

  it.each([false, true])(
    "starts capture at 60 and only retunes for Relay (attached=%s)",
    async (attached) => {
      vi.useFakeTimers();
      const backend = Object.assign(backendFake(), {
        setIosCaptureProfile: vi.fn(async () => {}),
      });
      const manager = new DevicePreviewManager({ backend, streamTransport: transportFake() });
      try {
        await manager.startStream({
          ...controller,
          directPeerId: "peer",
          previewId: await createPreview(manager),
          streamId: "stream",
          leaseId: "lease",
          clientId: "client",
          scope,
          format: "jpeg",
          maxFps: 30,
          directMaxFps: 60,
        });
        expect(backend.capture).toHaveBeenCalledWith(
          TARGET.targetId,
          expect.any(AbortSignal),
          expect.any(Function),
          { format: "jpeg", tier: "auto", fps: 60 },
        );
        await vi.advanceTimersByTimeAsync(500);
        expect(backend.setIosCaptureProfile).not.toHaveBeenCalled();
        await backend.emitFrame(frame(0));
        const detach = attached ? attach(manager, "lease", "client", scope, direct()) : undefined;
        await vi.advanceTimersByTimeAsync(3100);
        if (attached) {
          expect(backend.setIosCaptureProfile).not.toHaveBeenCalled();
          detach!();
        }
        expect(backend.setIosCaptureProfile).toHaveBeenCalledExactlyOnceWith(TARGET.targetId, {
          tier: "smooth",
          fps: 30,
        });
      } finally {
        await manager.shutdown();
        vi.useRealTimers();
      }
    },
  );

  it("raises one shared iOS capture for fast viewers and preserves each Relay cap", async () => {
    vi.useFakeTimers();
    try {
      const backend = Object.assign(backendFake(), {
        setIosCaptureProfile: vi.fn(
          async (_targetId: string, _profile: CaptureProfile) => undefined,
        ),
      });
      const relay = transportFake();
      const manager = new DevicePreviewManager({ backend, streamTransport: relay });
      const previewId = await createPreview(manager);
      const add = (streamId: string, maxFps: number, directMaxFps?: number) =>
        manager.startStream({
          controlMode: "view_only",
          grantEpoch: 1,
          streamId,
          leaseId: streamId,
          clientId: streamId,
          directPeerId: directMaxFps ? "peer" : undefined,
          scope,
          format: "jpeg",
          previewId,
          maxFps,
          directMaxFps,
        });
      await add("fast", 15, 30);
      await add("wan", 6);
      await add("medium", 15, 24);
      await backend.emitFrame(frame(0));
      expect(backend.setIosCaptureProfile).not.toHaveBeenCalled();
      const medium = direct();
      const fast = direct();
      attach(manager, "medium", "medium", scope, medium);
      const detach = attach(manager, "fast", "fast", scope, fast)!;
      vi.mocked(relay.sendFrame).mockClear();
      // Direct viewers already got the cached frame at t=0. Count [0, 1000)
      // so the first frame of the second second isn't counted twice.
      for (let t = 10; t < 1_000; t += 10) {
        await vi.advanceTimersByTimeAsync(10);
        await backend.emitFrame(frame(t % 256));
      }
      await vi.advanceTimersByTimeAsync(9);
      expect(fast.sendFrame.mock.calls.length).toBeGreaterThanOrEqual(28);
      expect(fast.sendFrame.mock.calls.length).toBeLessThanOrEqual(30);
      expect(medium.sendFrame.mock.calls.length).toBeGreaterThanOrEqual(22);
      expect(medium.sendFrame.mock.calls.length).toBeLessThanOrEqual(24);
      expect(
        vi.mocked(relay.sendFrame).mock.calls.filter((call) => call[0] === "wan").length,
      ).toBeLessThanOrEqual(6);
      detach();
      manager.stopStream("medium");
      await add("legacy", 6);
      attach(manager, "legacy", "legacy", scope, direct());
      await add("fast-relay", 30);
      manager.stopStream("fast-relay");
      expect(backend.setIosCaptureProfile.mock.calls.map((call) => call[1])).toEqual([
        { fps: 24, tier: "auto" },
        { fps: 15, tier: "smooth" },
        { fps: 15, tier: "auto" },
        { fps: 30, tier: "auto" },
        { fps: 15, tier: "auto" },
      ]);
      await manager.shutdown();
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts Android at 60, defers a steady Relay downshift through UP and rejects obsolete encoder packets", async () => {
    vi.useFakeTimers();
    const backend = backendFake();
    vi.mocked(backend.discoverTargets).mockResolvedValue([ANDROID_TARGET]);
    const relay = transportFake();
    const manager = new DevicePreviewManager({ backend, streamTransport: relay });
    try {
      const { previewId } = await manager.create(ANDROID_TARGET.targetId);
      await manager.startStream({
        ...controller,
        directPeerId: "peer",
        streamId: "s",
        leaseId: "l",
        previewId,
        format: "h264_annex_b",
        clientId: "c",
        scope,
      });
      const captures = vi.mocked(backend.capture).mock.calls;
      expect(captures[0]?.[3]).toEqual({ format: "h264_annex_b", fps: 60, tier: "auto" });
      const detach = attach(manager, "l", "c", scope, direct())!;
      await backend.emitFrame(h264Configuration());
      await backend.emitFrame(h264Frame(0x65, true));
      await manager.sendInput("l", 1, 1, { kind: "touch", phase: "down", x: 0.2, y: 0.2 });
      detach();
      await backend.emitFrame(h264Frame(0x65, true));
      await vi.advanceTimersByTimeAsync(1500);
      expect(captures).toHaveLength(1);
      await manager.sendInput("l", 1, 2, { kind: "touch", phase: "up", x: 0.4, y: 0.3 });
      await vi.advanceTimersByTimeAsync(1000);
      expect(captures.map((call) => call[3].fps)).toEqual([60, 30]);
      expect(captures[0]?.[1].aborted).toBe(true);
      vi.mocked(relay.sendH264Packet).mockClear();
      await captures[0]![2](h264Frame(0x65, true));
      await backend.emitFrame(h264Frame(0x41));
      expect(relay.sendH264Packet).not.toHaveBeenCalled();
      await backend.emitFrame(h264Configuration());
      await backend.emitFrame(h264Frame(0x65, true));
      expect(relay.sendH264Packet).toHaveBeenCalledTimes(2);
      const media = direct();
      attach(manager, "l", "c", scope, media);
      await vi.advanceTimersByTimeAsync(0);
      expect(captures.map((call) => call[3].fps)).toEqual([60, 30, 60]);
      const key = manager.sendInput("l", 1, 3, { kind: "button", button: "home" });
      await vi.advanceTimersByTimeAsync(1);
      expect(backend.sendInput).toHaveBeenCalledTimes(2);
      await backend.emitFrame(h264Configuration());
      expect(backend.sendInput).toHaveBeenCalledTimes(2);
      await backend.emitFrame(h264Frame(0x65, true));
      await key;
      expect(media.sendH264Packet).toHaveBeenCalledTimes(2);
      expect(relay.sendComplete).not.toHaveBeenCalled();
    } finally {
      await manager.shutdown();
      vi.useRealTimers();
    }
  });

  it.each(["revoke", "stop", "timeout"])(
    "releases queued Android inputs on %s while the replacement encoder is silent",
    async (action) => {
      vi.useFakeTimers();
      const backend = backendFake();
      vi.mocked(backend.discoverTargets).mockResolvedValue([ANDROID_TARGET]);
      const relay = transportFake();
      const manager = new DevicePreviewManager({ backend, streamTransport: relay });
      try {
        const { previewId } = await manager.create(ANDROID_TARGET.targetId);
        await manager.startStream({
          ...controller,
          directPeerId: "peer",
          streamId: "s",
          leaseId: "l",
          previewId,
          format: "h264_annex_b",
          clientId: "c",
          scope,
        });
        await backend.emitFrame(h264Configuration());
        await backend.emitFrame(h264Frame(0x65, true));
        await vi.advanceTimersByTimeAsync(4000);
        expect(backend.capture).toHaveBeenCalledTimes(2);
        const pending = expect(
          manager.sendInput("l", 1, 1, { kind: "button", button: "home" }),
        ).rejects.toThrow("租约已失效");
        await vi.advanceTimersByTimeAsync(0);
        if (action === "revoke") manager.revokeInput("l");
        else if (action === "stop") manager.stopStream("s");
        else await vi.advanceTimersByTimeAsync(5000);
        await pending;
        if (action === "revoke") {
          await backend.emitFrame(h264Configuration());
          await backend.emitFrame(h264Frame(0x65, true));
          expect(manager.hasLease("l")).toBe(true);
        } else expect(manager.hasLease("l")).toBe(false);
        expect(backend.sendInput).not.toHaveBeenCalled();
      } finally {
        await manager.shutdown();
        vi.useRealTimers();
      }
    },
  );

  it("does not let a congested Android viewer downshift a healthy direct viewer", async () => {
    vi.useFakeTimers();
    const backend = backendFake();
    vi.mocked(backend.discoverTargets).mockResolvedValue([ANDROID_TARGET]);
    const manager = new DevicePreviewManager({ backend, streamTransport: transportFake() });
    try {
      const { previewId } = await manager.create(ANDROID_TARGET.targetId);
      const slow = direct();
      for (const id of ["slow", "fast"]) {
        await manager.startStream({
          controlMode: "view_only",
          grantEpoch: 1,
          directPeerId: "peer",
          streamId: id,
          leaseId: id,
          previewId,
          format: "h264_annex_b",
          clientId: id,
          scope,
        });
        attach(manager, id, id, scope, id === "slow" ? slow : direct());
      }
      await backend.emitFrame(h264Configuration());
      await backend.emitFrame(h264Frame(0x65, true));
      for (let i = 0; i < 6; i++) {
        manager.requestDirectKeyframe("slow", slow, slow.sendH264Packet.mock.calls.at(-1)![1]);
        await vi.advanceTimersByTimeAsync(800);
        await backend.emitFrame(h264Frame(0x65, true));
      }
      const captures = vi.mocked(backend.capture).mock.calls;
      expect(captures.map((c) => c[3].fps)).toEqual([60]);
      manager.stopStream("fast");
      await vi.advanceTimersByTimeAsync(1000);
      expect(captures.map((c) => c[3].fps)).toEqual([60, 30]);
      expect(slow.close).not.toHaveBeenCalled();
    } finally {
      await manager.shutdown();
      vi.useRealTimers();
    }
  });

  it("honors one decoder resync per sent GOP on the owning media socket only", async () => {
    vi.useFakeTimers();
    const backend = backendFake();
    vi.mocked(backend.discoverTargets).mockResolvedValue([ANDROID_TARGET]);
    const manager = new DevicePreviewManager({ backend, streamTransport: transportFake() });
    try {
      const { previewId } = await manager.create(ANDROID_TARGET.targetId);
      await manager.startStream({
        ...controller,
        directPeerId: "peer",
        streamId: "s",
        leaseId: "l",
        previewId,
        format: "h264_annex_b",
        clientId: "c",
        scope,
      });
      const transport = direct();
      attach(manager, "l", "c", scope, transport);
      await backend.emitFrame(h264Configuration());
      await backend.emitFrame(h264Frame(0x65, true));
      await backend.emitFrame(h264Frame(0x41));
      manager.requestDirectKeyframe("l", direct(), 2);
      manager.requestDirectKeyframe("l", transport, 0);
      manager.requestDirectKeyframe("l", transport, 3);
      expect(backend.requestKeyframe).not.toHaveBeenCalled();
      manager.requestDirectKeyframe("l", transport, 2);
      manager.requestDirectKeyframe("l", transport, 2);
      expect(backend.requestKeyframe).toHaveBeenCalledTimes(1);
      await backend.emitFrame(h264Frame(0x42));
      expect(transport.sendH264Packet).toHaveBeenCalledTimes(3);
      await backend.emitFrame(h264Frame(0x65, true));
      manager.requestDirectKeyframe("l", transport, 2);
      await vi.advanceTimersByTimeAsync(500);
      expect(backend.requestKeyframe).toHaveBeenCalledTimes(1);
      expect(transport.sendH264Packet).toHaveBeenCalledTimes(5);
    } finally {
      await manager.shutdown();
      vi.useRealTimers();
    }
  });

  it("requests an IDR for an idle Android screen and preserves the other viewer's synchronization", async () => {
    const backend = backendFake();
    vi.mocked(backend.discoverTargets).mockResolvedValue([ANDROID_TARGET]);
    const relay = transportFake();
    const manager = new DevicePreviewManager({ backend, streamTransport: relay });
    const { previewId } = await manager.create(ANDROID_TARGET.targetId);
    for (const streamId of ["a", "b"]) {
      await manager.startStream({
        ...controller,
        directPeerId: "first",
        previewId,
        streamId,
        leaseId: streamId,
        format: "h264_annex_b",
        clientId: streamId,
        scope,
      });
      manager.setDirectRoute({
        type: "device_preview_direct_detach",
        scope,
        leaseId: streamId,
        peerId: "first",
      });
    }
    await backend.emitFrame(h264Configuration());
    await backend.emitFrame(h264Frame(0x65, true));
    const transport = direct();
    attach(manager, "a", "a", scope, transport);
    expect(backend.requestKeyframe).toHaveBeenCalledWith(ANDROID_TARGET.targetId);
    vi.mocked(relay.sendH264Packet).mockClear();
    await backend.emitFrame(h264Configuration(0x68));
    await backend.emitFrame(h264Frame(0x41));
    await backend.emitFrame(h264Frame(0x65, true));
    expect(transport.sendH264Packet.mock.calls.map((call) => call[2].kind)).toEqual([
      "configuration",
      "frame",
    ]);
    expect(
      vi.mocked(relay.sendH264Packet).mock.calls.map((call) => [call[0], call[2].kind]),
    ).toEqual([
      ["b", "configuration"],
      ["b", "frame"],
    ]);
    expect(relay.sendComplete).not.toHaveBeenCalled();
    await manager.shutdown();
  });

  it("keeps the healthy Relay stream if the encoder rejects a direct upgrade keyframe", async () => {
    const backend = backendFake();
    vi.mocked(backend.discoverTargets).mockResolvedValue([ANDROID_TARGET]);
    vi.mocked(backend.requestKeyframe).mockRejectedValueOnce(new Error("reset unavailable"));
    const relay = transportFake();
    const manager = new DevicePreviewManager({ backend, streamTransport: relay });
    const { previewId } = await manager.create(ANDROID_TARGET.targetId);
    await manager.startStream({
      ...controller,
      directPeerId: "first",
      previewId,
      streamId: "s",
      leaseId: "l",
      format: "h264_annex_b",
      clientId: "c",
      scope,
    });
    manager.setDirectRoute({
      type: "device_preview_direct_detach",
      scope,
      leaseId: "l",
      peerId: "first",
    });
    await backend.emitFrame(h264Configuration());
    await backend.emitFrame(h264Frame(0x65, true));
    const transport = direct();
    attach(manager, "l", "c", scope, transport);
    await backend.emitFrame(h264Frame(0x41));
    expect(transport.close).toHaveBeenCalledOnce();
    expect(transport.sendH264Packet).not.toHaveBeenCalled();
    expect(relay.sendH264Packet).toHaveBeenCalledTimes(3);
    expect(relay.sendComplete).not.toHaveBeenCalled();
    expect(manager.hasLease("l")).toBe(true);
    await manager.shutdown();
  });

  it("resumes Relay H.264 from configuration and keyframe after a failed direct write", async () => {
    vi.useFakeTimers();
    try {
      const backend = backendFake();
      vi.mocked(backend.discoverTargets).mockResolvedValue([ANDROID_TARGET]);
      const relay = transportFake();
      const transport = direct();
      const manager = new DevicePreviewManager({ backend, streamTransport: relay });
      const { previewId } = await manager.create(ANDROID_TARGET.targetId);
      await manager.startStream({
        ...controller,
        directPeerId: "first",
        streamId: "s",
        previewId,
        leaseId: "lease",
        format: "h264_annex_b",
        clientId: "c",
        scope,
      });
      manager.setDirectRoute({
        type: "device_preview_direct_detach",
        scope,
        leaseId: "lease",
        peerId: "first",
      });
      await backend.emitFrame(h264Configuration());
      await backend.emitFrame(h264Frame(0x65, true));
      expect(relay.sendH264Packet).toHaveBeenCalledTimes(2);
      const detach = attach(manager, "lease", "c", scope, transport)!;
      await backend.emitFrame(h264Frame(0x41));
      expect(transport.sendH264Packet).not.toHaveBeenCalled();
      expect(relay.sendH264Packet).toHaveBeenCalledTimes(3);
      await backend.emitFrame(h264Frame(0x65, true));
      expect(transport.sendH264Packet.mock.calls.map((call) => call[2].kind)).toEqual([
        "configuration",
        "frame",
      ]);
      transport.sendH264Packet.mockRejectedValueOnce(new Error("broken media pipe"));
      await backend.emitFrame(h264Frame(0x41));
      await backend.emitFrame(h264Frame(0x41));
      expect(transport.close).toHaveBeenCalledOnce();
      expect(relay.sendH264Packet).toHaveBeenCalledTimes(3);
      await backend.emitFrame(h264Frame(0x65, true));
      expect(
        vi
          .mocked(relay.sendH264Packet)
          .mock.calls.slice(-2)
          .map((call) => [call[1], call[2].kind]),
      ).toEqual([
        [6, "configuration"],
        [7, "frame"],
      ]);
      detach();
      expect(relay.sendComplete).not.toHaveBeenCalled();
      await manager.shutdown();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("DevicePreviewManager input lease", () => {
  const grant = (previewId: string, index: number, grantEpoch: number) => ({
    type: "device_preview_input_grant" as const,
    previewId,
    streamId: `stream-${index}`,
    leaseId: `lease-${index}`,
    grantEpoch,
  });
  it("shares the rolling rate limit and result cache across both transports", async () => {
    let now = 0;
    const backend = backendFake();
    const manager = new DevicePreviewManager({
      backend,
      streamTransport: transportFake(),
      now: () => now,
    });
    const previewId = await createPreview(manager);
    const scope = { proxyId: "p", bindingId: "b" };
    const channel = { close: vi.fn() };
    const media = { sendFrame: vi.fn(), sendH264Packet: vi.fn(), close: vi.fn() };
    await manager.startStream({
      ...controller,
      previewId,
      scope,
      leaseId: "l",
      streamId: "s",
      clientId: "c",
      directPeerId: "hot",
      format: "jpeg",
    });
    const detach = manager.attachDirectTransport("l", "c", scope, media, "hot")!;
    const detachInput = manager.attachInputChannel("l", "c", scope, "hot", channel)!;
    const button = { kind: "button", button: "home" } as const;
    for (let n = 1; n <= 120; n++) {
      await manager.sendInput("l", 1, n, button, n % 2 ? channel : undefined);
      await manager.sendInput("l", 1, n, button, n % 2 ? undefined : channel);
    }
    expect(backend.sendInput).toHaveBeenCalledTimes(120);
    await expect(manager.sendInput("l", 1, 1, button, channel)).rejects.toThrow("已过期");
    await expect(manager.sendInput("l", 1, 121, button)).rejects.toMatchObject({
      errorCode: "RATE_LIMITED",
    });
    await expect(manager.sendInput("l", 1, 122, button, channel)).rejects.toMatchObject({
      errorCode: "RATE_LIMITED",
    });
    now = 1000;
    await expect(manager.sendInput("l", 1, 122, button)).rejects.toThrow("已过期");
    await manager.sendInput("l", 1, 123, { kind: "touch", phase: "down", x: 0, y: 0 }, channel);
    detachInput();
    await vi.waitFor(() => expect(backend.releaseInput).toHaveBeenCalledOnce());
    await expect(manager.sendInput("l", 1, 124, button, channel)).rejects.toThrow("租约已失效");
    await manager.sendInput("l", 1, 124, button);
    expect(media.close).not.toHaveBeenCalled();
    detach();
    await manager.shutdown();
  });

  it("never reactivates a delayed start or an in-flight grant after closure", async () => {
    const backend = backendFake();
    const manager = new DevicePreviewManager({ backend, streamTransport: transportFake() });
    const previewId = await createPreview(manager);
    const start = async (index: number, epoch: number, controlMode: "controller" | "view_only") => {
      await manager.startStream({
        streamId: `stream-${index}`,
        leaseId: `lease-${index}`,
        previewId,
        format: "jpeg",
        controlMode,
        grantEpoch: epoch,
      });
    };
    await start(2, 2, "view_only");
    await expect(manager.grantInput(grant(previewId, 2, 3))).resolves.toBe(true);
    await start(1, 1, "controller");
    const down = { kind: "touch", phase: "down", x: 0, y: 0 } as const;
    await expect(manager.sendInput("lease-1", 1, 1, down)).rejects.toThrow("租约已失效");
    await manager.sendInput("lease-2", 3, 1, down);
    let finish!: () => void;
    vi.mocked(backend.releaseInput).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const taking = manager.grantInput(grant(previewId, 1, 4));
    await vi.waitFor(() => expect(backend.releaseInput).toHaveBeenCalledOnce());
    await expect(manager.sendInput("lease-2", 3, 2, down)).rejects.toThrow("租约已失效");
    await expect(manager.sendInput("lease-1", 4, 2, down)).rejects.toThrow("租约已失效");
    manager.stopStream("stream-1");
    finish();
    expect(await taking).toBe(false);
    expect(await manager.grantInput(grant(previewId, 1, 4))).toBe(false);
    expect(await manager.grantInput(grant(previewId, 2, 5))).toBe(true);
    manager.revokeInput("lease-2", {
      ...grant(previewId, 2, 3),
      type: "device_preview_input_revoke",
      reason: "control_taken_over",
    });
    await manager.sendInput("lease-2", 5, 1, down);
    await manager.shutdown();
    expect(backend.releaseInput).toHaveBeenCalledTimes(2);
  });

  it("fences the old controller even if a claimant was already closed before its grant arrived", async () => {
    const backend = backendFake();
    const manager = new DevicePreviewManager({ backend, streamTransport: transportFake() });
    const previewId = await createPreview(manager);
    await startJpegStream(manager, "stream-1", "lease-1", previewId);
    const down = { kind: "touch", phase: "down", x: 0, y: 0 } as const;
    await manager.sendInput("lease-1", 1, 1, down);
    expect(await manager.grantInput(grant(previewId, 2, 3))).toBe(false);
    await expect(manager.sendInput("lease-1", 1, 2, down)).rejects.toThrow("租约已失效");
    expect(await manager.grantInput(grant(previewId, 1, 2))).toBe(false);
    await manager.shutdown();
    expect(backend.releaseInput).toHaveBeenCalledOnce();
  });

  it("classifies input against an unknown lease as an invalid control lease", async () => {
    const manager = new DevicePreviewManager({
      backend: backendFake(),
      streamTransport: transportFake(),
    });

    await expect(
      manager.sendInput("missing-lease", 1, 1, { kind: "button", button: "home" }),
    ).rejects.toMatchObject({
      message: "设备控制租约已失效",
      errorCode: ControlErrorCode.CONTROL_LEASE_INVALID,
    });
  });

  it("deduplicates input sequence numbers and serializes input across leases for one target", async () => {
    const backend = backendFake();
    let releaseFirst!: () => void;
    const firstPending = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    vi.mocked(backend.sendInput).mockImplementationOnce(() => firstPending);
    const manager = new DevicePreviewManager({
      backend,
      streamTransport: transportFake(),
    });
    const previewId = await createPreview(manager);
    await startJpegStream(manager, "stream-1", "lease-1", previewId);
    await startJpegStream(manager, "stream-2", "lease-2", previewId);
    const input: DevicePreviewInput = { kind: "button", button: "home" };

    const first = manager.sendInput("lease-1", 1, 7, input);
    const duplicate = manager.sendInput("lease-1", 1, 7, input);

    await vi.waitFor(() => expect(backend.sendInput).toHaveBeenCalledOnce());
    expect(first).toBe(duplicate);
    expect(backend.sendInput).toHaveBeenCalledWith(TARGET.targetId, input, expect.any(AbortSignal));

    const taking = manager.grantInput(grant(previewId, 2, 2));
    await expect(manager.sendInput("lease-2", 2, 1, input)).rejects.toThrow("租约已失效");
    releaseFirst();
    expect(await taking).toBe(true);
    const secondLease = manager.sendInput("lease-2", 2, 1, input);
    await Promise.all([first, duplicate, secondLease]);
    expect(backend.sendInput).toHaveBeenCalledTimes(2);
  });

  it("invalidates stopped leases before queued input reaches the adapter", async () => {
    const backend = backendFake();
    let releaseFirst!: () => void;
    vi.mocked(backend.sendInput).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseFirst = resolve;
        }),
    );
    const manager = new DevicePreviewManager({ backend, streamTransport: transportFake() });
    const previewId = await createPreview(manager);
    await startJpegStream(manager, "stream-1", "lease-1", previewId);
    await startJpegStream(manager, "stream-2", "lease-2", previewId);

    const first = manager.sendInput("lease-1", 1, 1, { kind: "button", button: "home" });
    const queued = manager.sendInput("lease-1", 1, 2, { kind: "button", button: "back" });
    await vi.waitFor(() => expect(backend.sendInput).toHaveBeenCalledOnce());
    manager.stopStream("stream-1");
    releaseFirst();

    await first;
    await expect(queued).rejects.toThrow("租约已失效");
    expect(backend.sendInput).toHaveBeenCalledTimes(1);
  });

  it("aborts revoked input and only accepts a strictly newer grant for the same lease", async () => {
    const backend = backendFake();
    vi.mocked(backend.sendInput)
      .mockImplementationOnce(
        (_targetId, _input, signal) =>
          new Promise<void>((_resolve, reject) => {
            signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          }),
      )
      .mockResolvedValue(undefined);
    const manager = new DevicePreviewManager({ backend, streamTransport: transportFake() });
    const previewId = await createPreview(manager);
    await startJpegStream(manager, "stream-1", "lease-1", previewId);

    const running = manager.sendInput("lease-1", 1, 1, { kind: "button", button: "home" });
    const queued = manager.sendInput("lease-1", 1, 2, { kind: "button", button: "back" });
    const oldResults = Promise.allSettled([running, queued]);
    await vi.waitFor(() => expect(backend.sendInput).toHaveBeenCalledOnce());

    manager.revokeInput("lease-1");

    expect(await oldResults).toMatchObject([{ status: "rejected" }, { status: "rejected" }]);
    expect(backend.sendInput).toHaveBeenCalledOnce();
    expect(manager.hasLease("lease-1")).toBe(true);

    // No input, including duplicates, is authorised until an explicit new grant.
    await expect(
      manager.sendInput("lease-1", 1, 1, { kind: "button", button: "home" }),
    ).rejects.toThrow("租约已失效");
    expect(backend.sendInput).toHaveBeenCalledOnce();
    expect(await manager.grantInput(grant(previewId, 1, 1))).toBe(false);
    expect(await manager.grantInput(grant(previewId, 1, 2))).toBe(true);

    await expect(
      manager.sendInput("lease-1", 2, 3, { kind: "button", button: "home" }),
    ).resolves.toBeUndefined();
    expect(backend.sendInput).toHaveBeenCalledTimes(2);
  });

  it("releases an active touch before accepting input after a lease revocation", async () => {
    const backend = backendFake();
    let finishRelease!: () => void;
    vi.mocked(backend.releaseInput).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishRelease = resolve;
        }),
    );
    const manager = new DevicePreviewManager({ backend, streamTransport: transportFake() });
    const previewId = await createPreview(manager);
    await startJpegStream(manager, "stream-1", "lease-1", previewId);

    await manager.sendInput("lease-1", 1, 1, {
      kind: "touch",
      phase: "down",
      x: 0.5,
      y: 0.98,
    });
    manager.revokeInput("lease-1");
    const resumed = manager.grantInput(grant(previewId, 1, 2));
    await expect(
      manager.sendInput("lease-1", 1, 1, { kind: "button", button: "home" }),
    ).rejects.toThrow("租约已失效");

    await vi.waitFor(() => expect(backend.releaseInput).toHaveBeenCalledWith(TARGET.targetId));

    expect(backend.sendInput).toHaveBeenCalledOnce();
    finishRelease();
    await expect(resumed).resolves.toBe(true);
    await manager.sendInput("lease-1", 2, 1, { kind: "button", button: "home" });
    expect(backend.sendInput).toHaveBeenCalledTimes(2);
    expect(manager.hasLease("lease-1")).toBe(true);
  });

  it("keeps the revoke queue usable when best-effort touch release fails", async () => {
    const backend = backendFake();
    vi.mocked(backend.releaseInput).mockRejectedValueOnce(new Error("release failed"));
    const manager = new DevicePreviewManager({ backend, streamTransport: transportFake() });
    const previewId = await createPreview(manager);
    await startJpegStream(manager, "stream-1", "lease-1", previewId);
    await manager.sendInput("lease-1", 1, 1, {
      kind: "touch",
      phase: "down",
      x: 0.5,
      y: 0.5,
    });

    manager.revokeInput("lease-1");
    await manager.grantInput(grant(previewId, 1, 2));
    await expect(
      manager.sendInput("lease-1", 2, 2, {
        kind: "touch",
        phase: "down",
        x: 0.4,
        y: 0.5,
      }),
    ).resolves.toBeUndefined();

    expect(backend.releaseInput).toHaveBeenCalledOnce();
    expect(vi.mocked(backend.releaseInput).mock.invocationCallOrder[0]!).toBeLessThan(
      vi.mocked(backend.sendInput).mock.invocationCallOrder[1]!,
    );
  });

  it("keeps the capture alive until an interrupted last-viewer touch is released", async () => {
    const backend = backendFake();
    let finishRelease!: () => void;
    vi.mocked(backend.releaseInput).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishRelease = resolve;
        }),
    );
    const manager = new DevicePreviewManager({ backend, streamTransport: transportFake() });
    const previewId = await createPreview(manager);
    await startJpegStream(manager, "stream-1", "lease-1", previewId);
    await manager.sendInput("lease-1", 1, 1, {
      kind: "touch",
      phase: "down",
      x: 0.01,
      y: 0.5,
    });

    manager.stopStream("stream-1");
    await vi.waitFor(() => expect(backend.releaseInput).toHaveBeenCalledOnce());
    expect(backend.captureAborted()).toBe(false);
    expect(backend.releaseTarget).not.toHaveBeenCalled();

    finishRelease();
    await vi.waitFor(() => expect(backend.captureAborted()).toBe(true));
    expect(backend.releaseTarget).toHaveBeenCalledWith(TARGET.targetId);
    expect(vi.mocked(backend.releaseInput).mock.invocationCallOrder[0]!).toBeLessThan(
      vi.mocked(backend.releaseTarget).mock.invocationCallOrder[0]!,
    );
  });

  it("does not release another lease's active touch when a view-only peer disconnects", async () => {
    const backend = backendFake();
    const manager = new DevicePreviewManager({ backend, streamTransport: transportFake() });
    const previewId = await createPreview(manager);
    await startJpegStream(manager, "stream-1", "lease-1", previewId);
    await startJpegStream(manager, "stream-2", "lease-2", previewId);
    await manager.sendInput("lease-1", 1, 1, {
      kind: "touch",
      phase: "down",
      x: 0.01,
      y: 0.5,
    });

    manager.stopStream("stream-2");
    await Promise.resolve();
    expect(backend.releaseInput).not.toHaveBeenCalled();
    await manager.sendInput("lease-1", 1, 2, {
      kind: "touch",
      phase: "up",
      x: 0.4,
      y: 0.5,
    });
    expect(backend.releaseInput).not.toHaveBeenCalled();
  });

  it("coalesces only consecutive unsent moves and preserves the last point and UP", async () => {
    const backend = backendFake();
    const manager = new DevicePreviewManager({ backend, streamTransport: transportFake() });
    await startJpegStream(manager, "stream", "lease", await createPreview(manager));
    const inputs = ["down", "move", "move", "move", "up"] as const;
    await Promise.all(
      inputs.map((phase, i) =>
        manager.sendInput("lease", 1, i, { kind: "touch", phase, x: i / 10, y: 0.5 }),
      ),
    );
    expect(vi.mocked(backend.sendInput).mock.calls.map(([, event]) => event)).toEqual([
      { kind: "touch", phase: "down", x: 0, y: 0.5 },
      { kind: "touch", phase: "move", x: 0.3, y: 0.5 },
      { kind: "touch", phase: "up", x: 0.4, y: 0.5 },
    ]);
    await manager.shutdown();
  });

  it("tracks one strict down-move-up touch lifecycle at a time", async () => {
    const backend = backendFake();
    const manager = new DevicePreviewManager({ backend, streamTransport: transportFake() });
    const previewId = await createPreview(manager);
    await startJpegStream(manager, "stream-1", "lease-1", previewId);

    const inputs = [
      { kind: "touch", phase: "down", x: 0.3, y: 0.5 },
      { kind: "touch", phase: "move", x: 0.2, y: 0.5 },
      { kind: "touch", phase: "up", x: 0.1, y: 0.5 },
    ] as const;

    for (const [index, input] of inputs.entries()) {
      await manager.sendInput("lease-1", 1, index + 1, input);
    }

    expect(vi.mocked(backend.sendInput).mock.calls.map(([, input]) => input)).toEqual(inputs);
    expect(backend.releaseInput).not.toHaveBeenCalled();

    await manager.sendInput("lease-1", 1, inputs.length + 1, {
      kind: "touch",
      phase: "down",
      x: 0.5,
      y: 0.5,
    });
    expect(backend.sendInput).toHaveBeenCalledTimes(inputs.length + 1);
  });

  it("releases an active touch before rotating the target", async () => {
    const backend = backendFake();
    let finishRelease!: () => void;
    vi.mocked(backend.releaseInput).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishRelease = resolve;
        }),
    );
    const manager = new DevicePreviewManager({ backend, streamTransport: transportFake() });
    const previewId = await createPreview(manager);
    await startJpegStream(manager, "stream-1", "lease-1", previewId);

    await manager.sendInput("lease-1", 1, 1, {
      kind: "touch",
      phase: "down",
      x: 0.3,
      y: 0.5,
    });
    const rotation = manager.sendInput("lease-1", 1, 2, {
      kind: "orientation",
      orientation: "landscape_right",
    });

    await vi.waitFor(() => expect(backend.releaseInput).toHaveBeenCalledOnce());
    expect(backend.releaseInput).toHaveBeenCalledWith(TARGET.targetId);
    expect(backend.sendInput).toHaveBeenCalledOnce();
    finishRelease();
    await rotation;
    expect(vi.mocked(backend.releaseInput).mock.invocationCallOrder[0]!).toBeLessThan(
      vi.mocked(backend.sendInput).mock.invocationCallOrder[1]!,
    );
    expect(vi.mocked(backend.sendInput).mock.calls[1]?.[1]).toEqual({
      kind: "orientation",
      orientation: "landscape_right",
    });
    await expect(
      manager.sendInput("lease-1", 1, 3, {
        kind: "touch",
        phase: "move",
        x: 0.2,
        y: 0.5,
      }),
    ).rejects.toThrow("设备触控手势尚未开始");
    await manager.sendInput("lease-1", 1, 4, {
      kind: "touch",
      phase: "down",
      x: 0.5,
      y: 0.5,
    });
  });

  it("keeps rotation fail-closed when releasing its active touch fails", async () => {
    const backend = backendFake();
    vi.mocked(backend.releaseInput).mockRejectedValueOnce(new Error("release failed"));
    const manager = new DevicePreviewManager({ backend, streamTransport: transportFake() });
    const previewId = await createPreview(manager);
    await startJpegStream(manager, "stream-1", "lease-1", previewId);

    await manager.sendInput("lease-1", 1, 1, {
      kind: "touch",
      phase: "down",
      x: 0.3,
      y: 0.5,
    });
    await expect(
      manager.sendInput("lease-1", 1, 2, {
        kind: "orientation",
        orientation: "landscape_right",
      }),
    ).rejects.toThrow("release failed");

    expect(backend.releaseInput).toHaveBeenCalledOnce();
    expect(backend.sendInput).toHaveBeenCalledOnce();
    await expect(
      manager.sendInput("lease-1", 1, 3, {
        kind: "touch",
        phase: "up",
        x: 0.8,
        y: 0.5,
      }),
    ).rejects.toThrow("设备触控手势尚未开始");
  });

  it("accepts a fresh down after a native contact has already been released between moves", async () => {
    const backend = backendFake();
    const manager = new DevicePreviewManager({ backend, streamTransport: transportFake() });
    await startJpegStream(manager, "s", "l", await createPreview(manager));
    const down = { kind: "touch", phase: "down", x: 0.3, y: 0.4 } as const;
    await manager.sendInput("l", 1, 1, down);
    backend.isTouchActive = () => false;
    await manager.sendInput("l", 1, 2, down);
    expect(backend.sendInput).toHaveBeenCalledTimes(2);
    await manager.shutdown();
  });

  it("rejects a second down without disrupting the active touch", async () => {
    const backend = backendFake();
    const manager = new DevicePreviewManager({ backend, streamTransport: transportFake() });
    const previewId = await createPreview(manager);
    await startJpegStream(manager, "stream-1", "lease-1", previewId);

    await manager.sendInput("lease-1", 1, 1, {
      kind: "touch",
      phase: "down",
      x: 0.3,
      y: 0.5,
    });
    await expect(
      manager.sendInput("lease-1", 1, 2, {
        kind: "touch",
        phase: "down",
        x: 0.5,
        y: 0.5,
      }),
    ).rejects.toThrow("设备触控手势已经开始");

    await manager.sendInput("lease-1", 1, 3, {
      kind: "touch",
      phase: "move",
      x: 0.4,
      y: 0.5,
    });
    await manager.sendInput("lease-1", 1, 4, {
      kind: "touch",
      phase: "up",
      x: 0.4,
      y: 0.5,
    });

    expect(backend.sendInput).toHaveBeenCalledTimes(3);
    expect(backend.releaseInput).not.toHaveBeenCalled();
  });

  it("rejects another lease while a target touch is active", async () => {
    const backend = backendFake();
    const manager = new DevicePreviewManager({ backend, streamTransport: transportFake() });
    const previewId = await createPreview(manager);
    await startJpegStream(manager, "stream-1", "lease-1", previewId);
    await startJpegStream(manager, "stream-2", "lease-2", previewId);
    await manager.sendInput("lease-1", 1, 1, {
      kind: "touch",
      phase: "down",
      x: 0.3,
      y: 0.5,
    });

    await expect(
      manager.sendInput("lease-2", 1, 1, {
        kind: "touch",
        phase: "down",
        x: 0.7,
        y: 0.5,
      }),
    ).rejects.toThrow("设备控制租约已失效");
    await expect(
      manager.sendInput("lease-2", 1, 2, {
        kind: "touch",
        phase: "move",
        x: 0.8,
        y: 0.5,
      }),
    ).rejects.toThrow("设备控制租约已失效");
    await manager.sendInput("lease-1", 1, 2, {
      kind: "touch",
      phase: "up",
      x: 0.4,
      y: 0.5,
    });

    expect(backend.sendInput).toHaveBeenCalledTimes(2);
  });

  it("rejects move and up phases that have no successful down from the same lease", async () => {
    const backend = backendFake();
    const manager = new DevicePreviewManager({ backend, streamTransport: transportFake() });
    const previewId = await createPreview(manager);
    await manager.startStream({
      ...controller,
      streamId: "stream-1",
      leaseId: "lease-1",
      previewId,
      format: "jpeg",
    });

    await expect(
      manager.sendInput("lease-1", 1, 1, {
        kind: "touch",
        phase: "move",
        x: 0.2,
        y: 0.5,
      }),
    ).rejects.toThrow("设备触控手势尚未开始");
    await expect(
      manager.sendInput("lease-1", 1, 2, {
        kind: "touch",
        phase: "up",
        x: 0.4,
        y: 0.5,
      }),
    ).rejects.toThrow("设备触控手势尚未开始");
    expect(backend.sendInput).not.toHaveBeenCalled();
  });

  it("best-effort touch cleanup does not hide the original input failure", async () => {
    const backend = backendFake();
    vi.mocked(backend.sendInput).mockRejectedValueOnce(new Error("socket failed"));
    vi.mocked(backend.releaseInput).mockRejectedValueOnce(new Error("cleanup failed"));
    const manager = new DevicePreviewManager({ backend, streamTransport: transportFake() });
    const previewId = await createPreview(manager);
    await startJpegStream(manager, "stream-1", "lease-1", previewId);

    await expect(
      manager.sendInput("lease-1", 1, 1, {
        kind: "touch",
        phase: "down",
        x: 0.5,
        y: 0.98,
      }),
    ).rejects.toThrow("socket failed");
    expect(backend.releaseInput).toHaveBeenCalledWith(TARGET.targetId);
  });

  it("clears the active touch after a move fails", async () => {
    const backend = backendFake();
    vi.mocked(backend.sendInput).mockImplementation(async (_targetId, input) => {
      if (input.kind === "touch" && input.phase === "move") {
        throw new Error("move failed");
      }
    });
    const manager = new DevicePreviewManager({ backend, streamTransport: transportFake() });
    const previewId = await createPreview(manager);
    await startJpegStream(manager, "stream-1", "lease-1", previewId);

    await manager.sendInput("lease-1", 1, 1, {
      kind: "touch",
      phase: "down",
      x: 0.3,
      y: 0.5,
    });
    await expect(
      manager.sendInput("lease-1", 1, 2, {
        kind: "touch",
        phase: "move",
        x: 0.2,
        y: 0.5,
      }),
    ).rejects.toThrow("move failed");
    expect(backend.releaseInput).toHaveBeenCalledWith(TARGET.targetId);

    await expect(
      manager.sendInput("lease-1", 1, 3, {
        kind: "touch",
        phase: "move",
        x: 0.8,
        y: 0.5,
      }),
    ).rejects.toThrow("设备触控手势尚未开始");
    await manager.sendInput("lease-1", 1, 4, {
      kind: "touch",
      phase: "down",
      x: 0.5,
      y: 0.5,
    });
    expect(backend.sendInput).toHaveBeenCalledTimes(3);
  });

  it("caps pending input per lease before the adapter queue can grow without bound", async () => {
    const backend = backendFake();
    vi.mocked(backend.sendInput).mockImplementation(
      (_targetId, _input, signal) =>
        new Promise<void>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        }),
    );
    const manager = new DevicePreviewManager({ backend, streamTransport: transportFake() });
    const previewId = await createPreview(manager);
    await startJpegStream(manager, "stream-1", "lease-1", previewId);

    const accepted = Array.from({ length: 32 }, (_, index) =>
      manager.sendInput("lease-1", 1, index + 1, { kind: "button", button: "home" }),
    );
    const acceptedResults = Promise.allSettled(accepted);

    await expect(
      manager.sendInput("lease-1", 1, 33, { kind: "button", button: "home" }),
    ).rejects.toMatchObject({
      message: "设备输入队列已满",
      errorCode: ControlErrorCode.RATE_LIMITED,
    });
    await vi.waitFor(() => expect(backend.sendInput).toHaveBeenCalledOnce());

    manager.revokeInput("lease-1");
    expect((await acceptedResults).every((result) => result.status === "rejected")).toBe(true);
    expect(backend.sendInput).toHaveBeenCalledOnce();
    expect(manager.hasLease("lease-1")).toBe(true);
  });
});

describe("DevicePreviewManager shutdown", () => {
  it("stops capture helpers and backend resources without invoking simulator lifecycle APIs", async () => {
    const backend = backendFake();
    const manager = new DevicePreviewManager({ backend, streamTransport: transportFake() });
    const previewId = await createPreview(manager);
    await startJpegStream(manager, "stream-1", "lease-1", previewId);

    await manager.shutdown();

    expect(backend.captureAborted()).toBe(true);
    expect(backend.dispose).toHaveBeenCalledOnce();
    await expect(
      manager.startStream({
        ...controller,
        streamId: "x",
        leaseId: "x",
        previewId,
        format: "jpeg",
      }),
    ).rejects.toThrow("Proxy 正在停止");
  });

  it("releases an active touch before disposing the backend", async () => {
    const backend = backendFake();
    let finishRelease!: () => void;
    vi.mocked(backend.releaseInput).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishRelease = resolve;
        }),
    );
    const manager = new DevicePreviewManager({ backend, streamTransport: transportFake() });
    const previewId = await createPreview(manager);
    await startJpegStream(manager, "stream-1", "lease-1", previewId);
    await manager.sendInput("lease-1", 1, 1, {
      kind: "touch",
      phase: "down",
      x: 0.5,
      y: 0.98,
    });

    const shutdown = manager.shutdown();
    await vi.waitFor(() => expect(backend.releaseInput).toHaveBeenCalledOnce());
    expect(backend.dispose).not.toHaveBeenCalled();
    finishRelease();
    await shutdown;

    expect(backend.dispose).toHaveBeenCalledOnce();
    expect(vi.mocked(backend.releaseInput).mock.invocationCallOrder[0]!).toBeLessThan(
      vi.mocked(backend.dispose).mock.invocationCallOrder[0]!,
    );
  });

  it("cancels and awaits a pending stream start before disposing the backend", async () => {
    const backend = backendFake();
    const manager = new DevicePreviewManager({ backend, streamTransport: transportFake() });
    const previewId = await createPreview(manager);
    vi.mocked(backend.discoverTargets).mockResolvedValueOnce([]);
    await manager.discoverTargets();

    let finishDiscovery!: (targets: DevicePreviewTarget[]) => void;
    vi.mocked(backend.discoverTargets).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishDiscovery = resolve;
        }),
    );
    const starting = manager.startStream({
      ...controller,
      streamId: "pending-stream",
      leaseId: "pending-lease",
      previewId,
      format: "jpeg",
    });
    const rejection = expect(starting).rejects.toThrow("Proxy 正在停止");
    await vi.waitFor(() => expect(finishDiscovery).toBeTypeOf("function"));
    const shutdown = manager.shutdown();
    const concurrentShutdown = manager.shutdown();
    let shutdownSettled = false;
    void concurrentShutdown.then(() => {
      shutdownSettled = true;
    });
    expect(concurrentShutdown).toBe(shutdown);
    await Promise.resolve();
    expect(shutdownSettled).toBe(false);
    expect(backend.dispose).not.toHaveBeenCalled();
    finishDiscovery([TARGET]);

    await Promise.all([rejection, shutdown, concurrentShutdown]);
    expect(shutdownSettled).toBe(true);
    expect(backend.capture).not.toHaveBeenCalled();
    expect(backend.dispose).toHaveBeenCalledOnce();
  });
});
