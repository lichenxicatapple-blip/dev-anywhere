import { toast } from "@/components/toast";
import { copyText } from "@/lib/copy-text";
import { webPreviewLaunchHref } from "@/lib/web-preview-url";
import { selectWebPreviews } from "@/stores/preview-store";
import { proxyContext } from "./proxy-context";
import type { InboundMessage, RelayClient } from "./relay-client";

async function copyPreviewUrl(url: string): Promise<void> {
  const result = await copyText(url, { allowUserGestureFallback: true });
  if (result === "failed") {
    toast.error("复制失败，请稍后重试");
    return;
  }
  toast.success("链接已复制");
}

export function dispatchPreviewMessage(
  relay: RelayClient,
  msg: InboundMessage,
  ctx = proxyContext(relay),
): void {
  const { previews: previewController, web } = ctx;
  const previous =
    msg.type === "preview_state_push" && previewController.isActive(relay, msg.scope)
      ? selectWebPreviews(web.getState()).find(
          (preview) => preview.previewId === msg.preview.previewId,
        )
      : undefined;
  if (
    !previewController.handleMessage(relay, msg) ||
    !ctx.isForeground() ||
    msg.type !== "preview_state_push"
  ) {
    return;
  }

  const applied = selectWebPreviews(web.getState()).find(
    (preview) => preview.previewId === msg.preview.previewId,
  );
  if (
    msg.preview.state !== "ready" ||
    previous?.state === "ready" ||
    applied?.state !== "ready" ||
    applied.updatedAt !== msg.preview.updatedAt
  ) {
    return;
  }
  if (applied.tunnelProvider === "relay") {
    const href = webPreviewLaunchHref(msg.scope.proxyId, applied.previewId);
    toast.success("预览已就绪", {
      action: {
        label: "打开",
        onClick: () => window.open(href, "_blank", "noopener,noreferrer"),
      },
    });
    return;
  }

  toast.success("预览已就绪", {
    action: {
      label: "复制链接",
      onClick: () => void copyPreviewUrl(applied.publicUrl),
    },
  });
}
