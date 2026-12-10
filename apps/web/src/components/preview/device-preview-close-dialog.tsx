import type { DevicePreviewSummary } from "@dev-anywhere/shared";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

export function DevicePreviewCloseDialog({
  preview,
  action,
  closing,
  onOpenChange,
  onConfirm,
}: {
  preview: DevicePreviewSummary | null;
  action: "close" | "shutdown";
  closing: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: (preview: DevicePreviewSummary) => void;
}) {
  const shutdown = action === "shutdown";
  const label = shutdown ? "关闭模拟器" : "停止预览";
  const platform = preview?.platform === "ios" ? "iOS" : "Android";
  return (
    <Dialog open={preview !== null} onOpenChange={onOpenChange}>
      <DialogContent data-slot={`device-preview-${action}-dialog`}>
        <DialogHeader>
          <DialogTitle>{label}？</DialogTitle>
          <DialogDescription className="break-words">
            {shutdown && preview ? (
              <>
                将关闭「{preview.name}」（{preview.name !== preview.model && `${preview.model} · `}
                {platform} {preview.osVersion}）。正在运行的 App 和这台模拟器的所有预览都会停止。
              </>
            ) : (
              "模拟器会继续在开发机上运行。"
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button
            type="button"
            variant="ghost"
            disabled={closing}
            onClick={() => onOpenChange(false)}
          >
            取消
          </Button>
          <Button
            type="button"
            variant="destructive"
            disabled={!preview || closing}
            onClick={() => preview && onConfirm(preview)}
            data-slot={`device-preview-${action}-confirm`}
          >
            {closing ? (shutdown ? "正在关闭..." : "正在停止...") : label}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
