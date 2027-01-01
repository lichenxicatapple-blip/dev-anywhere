import { useMemo, useState, type CSSProperties, type PointerEvent } from "react";
import type { SourceControlFileDiff, SourceControlImageSide } from "@dev-anywhere/shared";
import { Columns2, SplitSquareHorizontal } from "lucide-react";
import { IconButton, Notice } from "./controls";

const bitmapTypes = new Map<string, (bytes: string) => boolean>([
  ["image/png", (bytes) => bytes.startsWith("\x89PNG\r\n\x1a\n")],
  ["image/jpeg", (bytes) => bytes.startsWith("\xff\xd8\xff")],
  ["image/gif", (bytes) => bytes.startsWith("GIF87a") || bytes.startsWith("GIF89a")],
  ["image/webp", (bytes) => bytes.startsWith("RIFF") && bytes.slice(8, 12) === "WEBP"],
  ["image/x-icon", (bytes) => bytes.startsWith("\x00\x00\x01\x00")],
  ["image/bmp", (bytes) => bytes.startsWith("BM")],
  ["image/avif", (bytes) => bytes.slice(4, 8) === "ftyp" && /avi[fs]/.test(bytes.slice(8))],
]);

// The shared wire type also includes SVG. Never turn XML, a URL supplied as
// payload or a MIME parameter into an image source.
function bitmap(side: SourceControlImageSide | undefined, path: string) {
  if (
    !side ||
    /\.svgz?$/i.test(path) ||
    side.oversized ||
    !side.base64 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(side.base64)
  )
    return;
  // Sniff a bounded prefix only, so a mislabeled SVG cannot reach <img>
  // and multi-megabyte previews do not need a second decoded copy.
  const matches = bitmapTypes.get(side.mimeType);
  try {
    if (!matches?.(atob(side.base64.slice(0, 64)))) return;
  } catch {
    return;
  }
  return "data:" + side.mimeType + ";base64," + side.base64;
}

function size(bytes?: number) {
  if (bytes === undefined) return "—";
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
  return (bytes / 1024 / 1024).toFixed(1) + " MB";
}

function ImageCompare({
  diff,
  path,
  oldPath,
}: {
  diff: Extract<SourceControlFileDiff, { contentKind: "image" }>;
  path: string;
  oldPath?: string;
}) {
  const [curtain, setCurtain] = useState(false);
  const [position, setPosition] = useState(50);
  const [dimensions, setDimensions] = useState<Record<string, { url: string; size: string }>>({});
  const before = useMemo(
    () => bitmap(diff.oldImage, oldPath ?? path),
    [diff.oldImage, oldPath, path],
  );
  const after = useMemo(() => bitmap(diff.newImage, path), [diff.newImage, path]);
  const both = !!before && !!after;
  const overlay = both && curtain;
  if (!before && !after) {
    return (
      <Notice>
        {diff.oldImage?.oversized || diff.newImage?.oversized
          ? "图片过大，无法预览"
          : "二进制文件，无法预览"}
      </Notice>
    );
  }
  function move(event: PointerEvent<HTMLDivElement>) {
    const { left, width } = event.currentTarget.getBoundingClientRect();
    if (width > 0) setPosition(Math.min(100, Math.max(0, ((event.clientX - left) * 100) / width)));
  }
  const sides = [
    { label: "修改前", image: diff.oldImage, url: before },
    { label: "修改后", image: diff.newImage, url: after },
  ]
    .filter((side) => !!side.image)
    .map((side) => {
      // A silent refresh can replace a broken bitmap at the very same path.
      const previous = dimensions[side.label];
      return {
        ...side,
        measured: previous && previous.url === side.url ? previous.size : undefined,
      };
    });
  return (
    <div className="sc-scroll min-h-0 flex-1 overflow-auto px-3 py-2">
      {both && (
        <div className="mb-2 flex justify-center gap-1" role="group" aria-label="图片对比">
          <IconButton label="并排对比" aria-pressed={!curtain} onClick={() => setCurtain(false)}>
            <Columns2 />
          </IconButton>
          <IconButton label="滑块对比" aria-pressed={curtain} onClick={() => setCurtain(true)}>
            <SplitSquareHorizontal />
          </IconButton>
        </div>
      )}
      <div className="sc-images" data-curtain={overlay}>
        {sides.map(({ label, url, image, measured }, index) => (
          <div
            key={label}
            className="sc-image"
            style={
              overlay && index === 0
                ? { clipPath: "inset(0 " + (100 - position) + "% 0 0)", zIndex: 1 }
                : undefined
            }
          >
            {url && measured !== "error" ? (
              <img
                src={url}
                alt={label}
                draggable={false}
                onLoad={(event) => {
                  const { naturalWidth, naturalHeight } = event.currentTarget;
                  setDimensions((current) => ({
                    ...current,
                    [label]: { url, size: naturalWidth + " × " + naturalHeight },
                  }));
                }}
                onError={() =>
                  setDimensions((current) => ({ ...current, [label]: { url, size: "error" } }))
                }
              />
            ) : (
              <span className="bg-card p-2 text-sm">
                {image?.oversized ? "图片过大" : "无法预览"}
              </span>
            )}
          </div>
        ))}
        {overlay && (
          <div
            className="sc-curtain"
            style={{ "--sc-curtain": position + "%" } as CSSProperties}
            role="slider"
            tabIndex={0}
            aria-label="图片对比分界线"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(position)}
            onPointerDown={(event) => {
              if (event.button !== 0) return;
              event.currentTarget.setPointerCapture(event.pointerId);
              move(event);
            }}
            onPointerMove={(event) => {
              if (event.currentTarget.hasPointerCapture(event.pointerId)) move(event);
            }}
            onPointerUp={(event) => {
              if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
              move(event);
              event.currentTarget.releasePointerCapture(event.pointerId);
            }}
            onKeyDown={(event) => {
              if (event.key === "ArrowLeft" || event.key === "ArrowDown")
                setPosition(Math.max(0, position - 1));
              else if (event.key === "ArrowRight" || event.key === "ArrowUp")
                setPosition(Math.min(100, position + 1));
              else if (event.key === "Home") setPosition(0);
              else if (event.key === "End") setPosition(100);
              else return;
              event.preventDefault();
              event.stopPropagation();
            }}
          >
            <SplitSquareHorizontal aria-hidden="true" />
          </div>
        )}
      </div>
      <div className="mt-2 flex gap-2 text-center text-xs tabular-nums">
        {sides.map(({ label, image, measured }) => (
          <div
            key={label}
            className="sc-secondary flex min-w-0 flex-1 flex-wrap justify-center gap-x-2"
          >
            <span>{label}</span>
            {measured && measured !== "error" && <span>{measured}</span>}
            <span>{size(image?.byteLength)}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

export function FilePreview({
  diff,
  path,
  oldPath,
}: {
  diff: Exclude<SourceControlFileDiff, { contentKind: "text" }>;
  path: string;
  oldPath?: string;
}) {
  if (diff.contentKind === "image")
    return <ImageCompare diff={diff} path={path} oldPath={oldPath} />;
  if (diff.contentKind === "submodule")
    return (
      <Notice>
        子模块{" "}
        <code>
          {diff.oldOid ?? "—"} → {diff.newOid ?? "—"}
        </code>
        {diff.dirty && "有本地更改"}
      </Notice>
    );
  return (
    <Notice>
      二进制文件
      {(diff.oldBytes !== undefined || diff.newBytes !== undefined) && (
        <span>
          {size(diff.oldBytes)} → {size(diff.newBytes)}
        </span>
      )}
    </Notice>
  );
}
