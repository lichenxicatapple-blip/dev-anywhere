import type { Socket } from "node:net";
import type { DataChannel } from "node-datachannel";
import { DevicePreviewDirectInputSchema } from "@dev-anywhere/shared";
import {
  readPreviewWorkerMessages,
  writePreviewWorkerMessage,
} from "../../ipc/preview-worker-protocol.js";

// A small ordered channel independent of image backpressure. Its only
// capability is to submit validated points/keys to the worker for admission.
export function forwardDirectInput(
  data: DataChannel,
  connect: () => Socket | undefined,
  lifetime: AbortSignal,
  onClose: () => void,
): void {
  let source: Socket | undefined;
  let closed = false;
  let pending = 0;
  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(deadline);
    lifetime.removeEventListener("abort", close);
    source?.destroy();
    data.close();
    onClose();
  };
  const deadline = setTimeout(close, 1500).unref();
  const open = () => {
    if (closed || source) return;
    clearTimeout(deadline);
    try {
      source = connect();
      if (!source) return close();
      source.once("error", close);
      source.once("close", close);
      readPreviewWorkerMessages(
        source,
        (message) => {
          if (closed) return;
          if (
            message.type !== "preview_worker_input_ack" ||
            pending === 0 ||
            !data.isOpen() ||
            data.bufferedAmount() > 64 * 1024
          )
            return close();
          pending--;
          if (!data.sendMessage(JSON.stringify(message.ack)) && !data.bufferedAmount()) close();
        },
        close,
      );
    } catch {
      close();
    }
  };
  data.onClosed(close);
  data.onError(close);
  data.onMessage((raw) => {
    if (closed) return;
    try {
      if (
        !source?.writable ||
        source.writableNeedDrain ||
        pending >= 32 ||
        typeof raw !== "string" ||
        raw.length > 1024
      )
        return close();
      const event = DevicePreviewDirectInputSchema.parse(JSON.parse(raw));
      pending++;
      writePreviewWorkerMessage(source, { type: "serve_preview_input_event", event });
    } catch {
      close();
    }
  });
  if (lifetime.aborted) return close();
  lifetime.addEventListener("abort", close, { once: true });
  if (data.isOpen()) open();
  else data.onOpen(open);
}
