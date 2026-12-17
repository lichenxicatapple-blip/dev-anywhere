import { useLayoutEffect, useRef, useState, type SyntheticEvent } from "react";
import { Copy, Download, LoaderCircle, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { toast } from "@/components/toast";
import { relayClientRef } from "@/hooks/use-relay-setup";
import { openDirectVideoPreview } from "@/lib/direct-video-preview";
import { getDownloadFileName, triggerFileDownload } from "@/lib/file-download-trigger";
import { transferFile, type RemotePreviewFile } from "@/lib/file-transfer-routes";
import type { MediaPreviewState } from "./media-preview-windows";

type PlayerKind = "video" | "audio";
type PreviewProps = {
  state: MediaPreviewState;
  sessionId: string;
  onRetry: () => void;
};
const labels = { video: "视频", audio: "音频" };

export function PlaybackPreviewContent({
  kind,
  state,
  sessionId,
  onRetry,
}: PreviewProps & { kind: PlayerKind }) {
  const label = labels[kind];
  async function downloadMedia() {
    const relay = relayClientRef;
    if (!relay) return;
    const toastId = toast.loading(`正在下载 ${getDownloadFileName(state.path)}`);
    try {
      const result = await triggerFileDownload({ relay, sessionId, path: state.path, toastId });
      if (result.ok) toast.success(`已开始下载 ${state.path}`, { id: toastId });
      else if ("cancelled" in result) toast.dismiss(toastId);
      else toast.error(result.error, { id: toastId });
    } catch {
      toast.error("下载失败，请稍后重试", { id: toastId });
    }
  }

  async function copyPath() {
    try {
      await navigator.clipboard.writeText(state.path);
      toast.success(`${label}路径已复制`);
    } catch {
      window.prompt(`复制${label}路径`, state.path);
    }
  }

  return (
    <>
      <div
        className={
          kind === "audio"
            ? "flex min-h-14 min-w-0 items-center justify-center"
            : "relative flex min-h-0 min-w-0 items-center justify-center overflow-hidden rounded-md bg-black"
        }
        data-slot={`${kind}-preview-stage`}
      >
        {state.status === "loading" && (
          <MediaLoading kind={kind} label={`正在从开发机读取${label}...`} />
        )}
        {state.status === "error" && (
          <MediaError kind={kind} message={state.error ?? `${label}预览失败`} onRetry={onRetry} />
        )}
        {state.status === "ready" && (state.url || state.file) && (
          <RemoteMediaPlayer
            kind={kind}
            key={JSON.stringify([state.path, state.mtimeMs, state.size, state.url])}
            url={state.url ?? ""}
            file={state.file}
            onRetry={onRetry}
          />
        )}
      </div>
      <div className="flex min-w-0 justify-end gap-2" data-slot={`${kind}-preview-footer`}>
        <Button
          className="flex-1 sm:flex-none"
          variant="outline"
          size="sm"
          onClick={() => void downloadMedia()}
        >
          <Download aria-hidden="true" />
          下载
        </Button>
        <Button
          className="flex-1 sm:flex-none"
          variant="outline"
          size="sm"
          onClick={() => void copyPath()}
        >
          <Copy aria-hidden="true" />
          复制路径
        </Button>
      </div>
    </>
  );
}

type Playback = { time: number; playing: boolean };

function RemoteMediaPlayer({
  kind,
  url,
  file,
  onRetry,
}: {
  kind: PlayerKind;
  url: string;
  file?: RemotePreviewFile;
  onRetry: () => void;
}) {
  const [source, setSource] = useState(url);
  const [failed, setFailed] = useState(false);
  const [resume, setResume] = useState<Playback>();
  const label = labels[kind];

  useLayoutEffect(() => {
    if (!file) return;
    const controller = new AbortController();
    const { signal } = controller;
    // A native player error can switch sources once. Tear down the direct
    // handler and any open ranges before resolving the replacement URL.
    const request = resume
      ? file.relayUrl()
      : transferFile(file.routes, {
          signal,
          direct: () => openDirectVideoPreview(file, signal),
          relay: file.relayUrl,
        });
    void request.then(
      (selected) => {
        if (!signal.aborted) setSource(selected);
      },
      () => {
        if (!signal.aborted) setFailed(true);
      },
    );
    return () => controller.abort();
  }, [file, resume]);

  if (failed) return <MediaError kind={kind} message={`${label}预览失败`} onRetry={onRetry} />;
  if (!source) return <MediaLoading kind={kind} label={`正在加载${label}...`} />;
  return (
    <MediaPlayer
      key={source}
      kind={kind}
      src={source}
      resume={resume}
      onFallback={
        file && !resume && source.startsWith("/api/direct-video/")
          ? (playback) => {
              setSource("");
              setResume((previous) => previous ?? playback);
            }
          : undefined
      }
      onRetry={onRetry}
    />
  );
}

function MediaPlayer({
  kind,
  src,
  resume,
  onFallback,
  onRetry,
}: {
  kind: PlayerKind;
  src: string;
  resume?: Playback;
  onFallback?: (playback: Playback) => void;
  onRetry: () => void;
}) {
  const mediaRef = useRef<HTMLMediaElement | null>(null);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState("");
  const label = labels[kind];

  useLayoutEffect(() => {
    const media = mediaRef.current;
    if (!media) return;
    // Restore the source when React replays effects in development StrictMode.
    if (media.getAttribute("src") !== src) media.setAttribute("src", src);
    return () => {
      media.pause();
      media.removeAttribute("src");
      media.load();
    };
  }, [src]);

  const player = {
    ref: (element: HTMLMediaElement | null) => {
      mediaRef.current = element;
    },
    src,
    controls: true,
    crossOrigin: "anonymous" as const,
    preload: "metadata" as const,
    "aria-label": `${label}播放器`,
    "data-slot": `${kind}-preview-player`,
    onLoadedMetadata(event: SyntheticEvent<HTMLMediaElement>) {
      const media = event.currentTarget;
      if (resume?.time) media.currentTime = resume.time;
      if (resume?.playing) void media.play().catch(() => {});
      setReady(true);
    },
    onError(event: SyntheticEvent<HTMLMediaElement>) {
      const media = event.currentTarget;
      if (onFallback) {
        onFallback({ time: media.currentTime, playing: !media.paused && !media.ended });
        return;
      }
      const code = media.error?.code;
      setError(
        code === 3 || code === 4
          ? `浏览器无法播放这个${label}格式或编码，可以下载后用本地播放器打开。`
          : `${label}加载失败，请重试或下载后播放。`,
      );
    },
  };

  return (
    <>
      {kind === "video" && !ready && !error && <MediaLoading kind={kind} label="正在加载视频..." />}
      {kind === "audio" ? (
        <audio {...player} className={error ? "hidden" : "w-full min-w-0"} />
      ) : (
        <video
          {...player}
          playsInline
          className={error ? "hidden" : "h-full w-full min-w-0 object-contain"}
        />
      )}
      {error && <MediaError kind={kind} message={error} onRetry={onRetry} />}
    </>
  );
}

function MediaLoading({ kind, label }: { kind: PlayerKind; label: string }) {
  return (
    <div
      className={
        kind === "audio"
          ? "flex items-center gap-2 text-sm text-muted-foreground"
          : "pointer-events-none absolute inset-0 flex items-center justify-center gap-2 p-5 text-sm text-white/80"
      }
      role="status"
    >
      <LoaderCircle className="size-5 animate-spin" aria-hidden="true" />
      {label}
    </div>
  );
}

function MediaError({
  kind,
  message,
  onRetry,
}: {
  kind: PlayerKind;
  message: string;
  onRetry: () => void;
}) {
  return (
    <div
      className={
        kind === "audio" ? "space-y-2 text-center" : "max-w-sm space-y-3 p-5 text-center text-white"
      }
      role="alert"
    >
      <p className="text-sm font-medium">无法预览这个{labels[kind]}</p>
      <p className="text-xs leading-relaxed opacity-70">{message}</p>
      <Button size="sm" variant="secondary" onClick={onRetry}>
        <RotateCcw aria-hidden="true" />
        重试
      </Button>
    </div>
  );
}
