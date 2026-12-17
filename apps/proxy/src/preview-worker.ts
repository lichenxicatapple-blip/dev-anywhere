import { createServer, type Socket } from "node:net";
import { RelayControlSchema } from "@dev-anywhere/shared";
import { flushLogger } from "@dev-anywhere/shared/logger";
import { serviceLogger } from "./common/logger.js";
import { tryAcquireFileLock } from "./common/file-lock.js";
import { tryConnectSocket } from "./common/socket-connect.js";
import {
  prepareLocalIpcEndpoint,
  removeLocalIpcEndpoint,
  setLocalIpcEndpointPermissions,
} from "./common/local-ipc-endpoint.js";
import {
  DEVICE_PREVIEW_HANDOFF_PATH,
  PREVIOUS_PREVIEW_WORKERS,
  PREVIEW_WORKER_LOCK,
  PREVIEW_WORKER_SOCK,
  PREVIEWS_PATH,
  PREVIEW_RUN_DIR,
  PROFILE_NAME,
  ensureProfileWorkspace,
} from "./common/paths.js";
import {
  readWorkerConnection,
  takeoverWorkerSocket,
  acceptCurrentWorkerSocketMessage,
  releaseWorkerSocket,
} from "./ipc/worker-connection.js";
import {
  PREVIEW_WORKER_PROTOCOL_VERSION,
  type PreviewMediaFeedback,
  readPreviewWorkerMessages,
  writePreviewWorkerMessage,
  isPreviewControlRequest,
} from "./ipc/preview-worker-protocol.js";
import { cleanupStalePreviewRuntimes } from "./serve/preview/stale-preview-runtime.js";
import { PreviewRuntime } from "./serve/preview/preview-runtime.js";
import {
  DevicePreviewHandoffStore,
  LegacyPreviewWorker,
} from "./serve/preview/legacy-preview-worker.js";

async function main(): Promise<void> {
  ensureProfileWorkspace();
  // The runtime owns this lock across Serve restarts. Only its owner may clean stale resources.
  const lock = tryAcquireFileLock(PREVIEW_WORKER_LOCK);
  if (!lock) return;
  process.once("exit", () => lock.release());
  const existing = await tryConnectSocket(PREVIEW_WORKER_SOCK);
  if (existing) {
    existing.destroy();
    throw new Error("Another preview worker is using this profile's IPC endpoint");
  }
  prepareLocalIpcEndpoint(PREVIEW_WORKER_SOCK);
  removeLocalIpcEndpoint(PREVIEW_WORKER_SOCK);
  let current: Socket | null = null;
  let stopping = false;
  let pendingCommands = 0;
  const sockets = new Set<Socket>();
  const sendToSocket = (socket: Socket, raw: string): void => {
    writePreviewWorkerMessage(socket, {
      type: "preview_worker_event",
      message: RelayControlSchema.parse(JSON.parse(raw)),
    });
  };
  const send = (raw: string): void => {
    if (current?.writable) sendToSocket(current, raw);
  };
  const store = new DevicePreviewHandoffStore(DEVICE_PREVIEW_HANDOFF_PATH);
  let startupFailure: Error | undefined;
  let listening = false;
  let legacy: LegacyPreviewWorker | undefined;
  const onLegacyFailure = (error: Error) => {
    startupFailure = error;
    if (listening && !stopping) {
      serviceLogger.warn({ error: error.message }, "Reattaching to previous preview worker");
      store.checkpoint(runtime.device.list().previews);
      void stop();
    }
  };
  for (const previous of PREVIOUS_PREVIEW_WORKERS) {
    const owner = new LegacyPreviewWorker({
      endpoint: previous.endpoint,
      lockPath: previous.lockPath,
      profile: PROFILE_NAME,
      sendWebEvent: send,
      onFailure: onLegacyFailure,
    });
    if (await owner.attach()) {
      legacy = owner;
      break;
    }
    if (previous.checkpoint) store.recoverFrom(previous.checkpoint);
  }
  const runtime = new PreviewRuntime({
    web: { persistPath: PREVIEWS_PATH, runtimeRoot: PREVIEW_RUN_DIR },
    send,
    webHandoff: legacy,
    persistRestoredDevices: (summaries) => store.save(summaries),
  });
  runtime.device.restorePreviews(store.read());
  await legacy?.transferDevices((previews) => {
    runtime.device.restorePreviews(previews);
    store.checkpoint(runtime.device.list().previews);
  });
  if (startupFailure) throw startupFailure;
  if (!legacy?.active) await cleanupStalePreviewRuntimes(PREVIEW_RUN_DIR);
  const stop = async (): Promise<void> => {
    if (stopping) return;
    stopping = true;
    legacy?.close();
    for (const socket of sockets) socket.destroy();
    await runtime.shutdown();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    removeLocalIpcEndpoint(PREVIEW_WORKER_SOCK);
    lock.release();
    await flushLogger(serviceLogger);
    process.exit(0);
  };
  const stopIfIdle = (): void => {
    if (!current && pendingCommands === 0 && runtime.empty) void stop();
  };
  const server = createServer((socket) => {
    sockets.add(socket);
    let configured = false;
    let input: ReturnType<PreviewRuntime["attachDirectInput"]>;
    let acknowledgeMedia: ((message: PreviewMediaFeedback) => void) | undefined;
    const commands = runtime.bindConnection(
      () => current === socket && socket.writable && !socket.destroyed && !stopping,
      (raw) => sendToSocket(socket, raw),
    );
    readWorkerConnection(socket, {
      read: readPreviewWorkerMessages,
      isHello: (message) =>
        message.type === "serve_preview_media" ||
        message.type === "serve_preview_input" ||
        message.type === "serve_preview_hello" ||
        message.type === "preview_worker_hello",
      acceptHello: (message) => {
        if (message.type === "serve_preview_media" || message.type === "serve_preview_input")
          return !!current && !stopping;
        if (message.type !== "serve_preview_hello") return false;
        if (
          message.profile !== PROFILE_NAME ||
          message.protocolVersion !== PREVIEW_WORKER_PROTOCOL_VERSION
        ) {
          writePreviewWorkerMessage(socket, {
            type: "preview_worker_error",
            error: "Preview worker identity or protocol version does not match Serve",
          });
          return false;
        }
        return true;
      },
      onAccepted: (message) => {
        if (message.type === "serve_preview_input") {
          input = runtime.attachDirectInput(socket, message);
          return;
        }
        if (message.type === "serve_preview_media") {
          acknowledgeMedia = runtime.attachDirectMedia(socket, message);
          return;
        }
        if (stopping) {
          socket.destroy();
          return;
        }
        const previous = current;
        current = socket;
        runtime.disconnect();
        takeoverWorkerSocket(previous, socket);
        writePreviewWorkerMessage(socket, {
          type: "preview_worker_hello",
          protocolVersion: PREVIEW_WORKER_PROTOCOL_VERSION,
          profile: PROFILE_NAME,
          pid: process.pid,
        });
      },
      onMessage: (message) => {
        if (input && message.type === "serve_preview_input_event") return input(message);
        if (
          acknowledgeMedia &&
          (message.type === "serve_preview_media_ack" ||
            message.type === "serve_preview_media_progress" ||
            message.type === "serve_preview_media_resync")
        ) {
          acknowledgeMedia(message);
          return;
        }
        if (!acceptCurrentWorkerSocketMessage(current, socket) || stopping) return;
        if (message.type === "preview_worker_configure") {
          commands.configure(message.relay);
          configured = true;
          return;
        }
        if (
          !configured ||
          message.type !== "preview_worker_request" ||
          !isPreviewControlRequest(message.message)
        ) {
          socket.destroy();
          return;
        }
        pendingCommands += 1;
        void commands
          .handle(message.message)
          .catch((error: unknown) =>
            serviceLogger.error({ error: String(error) }, "Preview command failed"),
          )
          .finally(() => {
            pendingCommands -= 1;
            stopIfIdle();
          });
      },
      onError: (error) =>
        serviceLogger.warn({ error: error.message }, "Preview worker IPC rejected"),
    });
    socket.on("error", () => socket.destroy());
    socket.once("close", () => {
      sockets.delete(socket);
      const owned = current === socket;
      current = releaseWorkerSocket(current, socket, () => runtime.disconnect());
      if (owned) stopIfIdle();
    });
  });
  server.on("error", (error) => {
    serviceLogger.error({ error: String(error) }, "Preview worker listener failed");
    void stop();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(PREVIEW_WORKER_SOCK, () => {
      server.off("error", reject);
      resolve();
    });
  });
  listening = true;
  if (startupFailure) {
    await stop();
    return;
  }
  setLocalIpcEndpointPermissions(PREVIEW_WORKER_SOCK);
  // A client can disappear between spawning and attaching; an unused runtime must not linger.
  setTimeout(stopIfIdle, 5_000).unref();
  process.on("SIGTERM", () => void stop());
  process.on("SIGINT", () => void stop());
  serviceLogger.info({ pid: process.pid, profile: PROFILE_NAME }, "Preview worker ready");
}

void main().catch(async (error: unknown) => {
  serviceLogger.error({ error: String(error) }, "Preview worker startup failed");
  await flushLogger(serviceLogger);
  process.exit(1);
});
