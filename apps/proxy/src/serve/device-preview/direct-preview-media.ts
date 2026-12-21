import type { Socket } from "node:net";
import type { DataChannel } from "node-datachannel";
import { forwardDirectMedia } from "../direct-media.js";
import {
  type PreviewMediaFeedback,
  writePreviewWorkerMessage,
} from "../../ipc/preview-worker-protocol.js";

/** The worker emits the same framed byte stream as Relay HTTP. Hold at most
 * one IPC read and finish its unsent tail before admitting any more bytes. */
export function forwardDirectPreview(
  data: DataChannel,
  connect: () => Socket | undefined,
  lifetime: AbortSignal,
  onClose: () => void,
): void {
  forwardDirectMedia(
    data,
    (sink) => {
      const source = connect();
      if (!source) return;
      const close = sink.close;
      const feedback = new Map<PreviewMediaFeedback["type"], PreviewMediaFeedback>();
      const flushFeedback = () => {
        if (source.destroyed) return;
        try {
          for (const [type, message] of feedback) {
            if (source.writableNeedDrain) break;
            feedback.delete(type);
            writePreviewWorkerMessage(source, message);
          }
        } catch {
          close();
        }
      };
      const report = (message: PreviewMediaFeedback) => {
        feedback.set(message.type, message);
        flushFeedback();
      };

      source.once("error", close);
      source.once("close", close);
      source.on("drain", flushFeedback);
      source.on("data", sink.write);
      return {
        pause: () => source.pause(),
        resume: () => source.resume(),
        destroy: () => source.destroy(),
        report: ({ kind, value }) =>
          kind === "rx"
            ? report({ type: "serve_preview_media_progress", receivedBytes: value })
            : report({
                type: kind === "ack" ? "serve_preview_media_ack" : "serve_preview_media_resync",
                sequence: value,
              }),
      };
    },
    lifetime,
    onClose,
  );
}
