import { decodeClipboardChunk, type ControlMessage } from "@dev-anywhere/shared";
import type { FileUploadReceiver } from "./file-upload-receiver.js";
import type { SessionManager } from "./session-manager.js";

export interface ClipboardReceiver {
  sessions: Pick<SessionManager, "getSession">;
  uploads: FileUploadReceiver;
}

// Use the same session check, partial-file reservations, exclusive publication,
// cancellation and idle cleanup as the file bridge. The binding is supplied by
// the channel that verified the record, never by the upload metadata.
export async function receiveClipboard(
  receiver: ClipboardReceiver | undefined,
  bindingId: string,
  body: Uint8Array,
): Promise<ControlMessage<"clipboard_upload_result">> {
  const { request, data } = decodeClipboardChunk(body);
  const { requestId, action, offset, ...file } = request;
  const transfer = { bindingId, ...file };
  const response = { type: "clipboard_upload_result" as const, requestId };
  try {
    if (!receiver) throw new Error("无法接收剪贴板");
    const { sessions, uploads } = receiver;
    if (action === "discard") {
      await uploads.discard(transfer);
      return { ...response, success: true, offset: 0 };
    }
    if (!sessions.getSession(file.sessionId)) throw new Error("会话不存在");
    if (action === "finish")
      return { ...response, success: true, ...(await uploads.finish(transfer)) };
    const receipt = await uploads.append(transfer, offset, {
      consume: async (write) => {
        await write(data);
      },
      interrupt: () => {},
    });
    return { ...response, success: true, ...receipt };
  } catch (error) {
    return {
      ...response,
      success: false,
      offset: 0,
      error: error instanceof Error ? error.message : "接收剪贴板失败",
    };
  }
}
