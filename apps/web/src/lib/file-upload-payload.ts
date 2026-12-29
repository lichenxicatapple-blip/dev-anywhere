import type { RelayClient } from "@/services/relay-client";
import type { FileTransferOptions } from "./direct-file-transfer";
import { toast } from "@/components/toast";
import { compressLargeImageForUpload } from "./image-upload-compression";

const CLIPBOARD_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

interface UploadFilesWithToastOptions {
  relay: RelayClient;
  sessionId: string;
  files: readonly File[];
  clipboard?: boolean;
  successLabel?: string | null;
  onUploaded?: (file: File, path: string) => void;
}

/** Upload sequentially so compression stays bounded and attachments keep their selected order. */
export async function uploadFilesAndShowToast(
  opts: UploadFilesWithToastOptions,
): Promise<Array<{ file: File; path: string }>> {
  const files = Array.from(opts.files);
  if (files.length === 0) return [];

  const uploaded: Array<{ file: File; path: string }> = [];
  const failures: string[] = [];
  const controller = new AbortController();
  const cancel = { label: "取消", onClick: () => controller.abort() };
  let toastId: string | number | undefined;
  for (const [index, file] of files.entries()) {
    const progress = `(${index + 1}/${files.length})`;
    const label = `正在上传 ${file.name} ${progress}`;
    toastId = toast.loading(label, { id: toastId, action: cancel, description: undefined });
    try {
      const prepared = await compressLargeImageForUpload(file);
      controller.signal.throwIfAborted();
      let lastPercent = -1;
      const updateToast = (description?: string) => {
        toast.loading(label, { id: toastId, action: cancel, description });
      };
      const options: FileTransferOptions = {
        signal: controller.signal,
        onTransport: () => {
          if (lastPercent < 0) return;
          lastPercent = -1;
          updateToast();
        },
        onProgress: (written, size) => {
          if (size <= 0) return;
          const percent = Math.min(100, Math.floor((written / size) * 100));
          if (percent <= lastPercent) return;
          lastPercent = percent;
          updateToast(`${percent}%`);
        },
      };
      const result =
        opts.clipboard && CLIPBOARD_IMAGE_TYPES.has(file.type)
          ? await opts.relay.uploadClipboardImage(opts.sessionId, prepared, options)
          : await opts.relay.uploadFile(
              opts.sessionId,
              prepared,
              opts.clipboard ? { ...options, clipboard: true } : options,
            );
      if (!result.success || !result.path) {
        failures.push(`${file.name}：${result.error || "上传失败"}`);
        continue;
      }
      uploaded.push({ file, path: result.path });
      try {
        opts.onUploaded?.(file, result.path);
      } catch (error) {
        failures.push(
          `${file.name}：已上传，但无法添加附件（${error instanceof Error ? error.message : String(error)}）`,
        );
      }
    } catch (error) {
      if (controller.signal.aborted) {
        toast.dismiss(toastId);
        return uploaded;
      }
      failures.push(`${file.name}：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  if (failures.length > 0) {
    toast.error(`已上传 ${uploaded.length}/${files.length} 个文件`, {
      id: toastId,
      action: undefined,
      description: failures.join("\n"),
    });
  } else if (opts.successLabel === null) {
    toast.dismiss(toastId);
  } else {
    toast.success(
      opts.successLabel ??
        (files.length === 1
          ? `已上传 ${uploaded[0]!.file.name}`
          : `已上传 ${uploaded.length} 个文件`),
      { id: toastId, action: undefined, description: undefined },
    );
  }
  return uploaded;
}
