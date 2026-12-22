import { DevicePreviewWebCodecsPlayer } from "./device-preview-webcodecs-player";
import { DevicePreviewH264Player } from "./device-preview-h264-player";
import type { DevicePreviewHttpH264Packet } from "./device-preview-stream";

type PlaybackHooks = {
  paint: (caughtUp?: boolean) => void;
  error: () => void;
  resync: () => void;
};

// A replacing MediaSource can temporarily expose no seekable live edge.
// Preserve playback, but require a fresh frame before revealing a parked canvas.
function atLiveEdge(video: HTMLVideoElement, time: number) {
  if (video.paused || video.seeking) return false;
  try {
    const ranges = video.buffered;
    return ranges.length > 0 && Math.abs(ranges.end(ranges.length - 1) - time) < 0.15;
  } catch {
    return false;
  }
}

// Both decoders present on the same canvas. Keep its last good pixels during a
// transport/decoder handoff. The lease owner clears the canvas on suspension.
export function desktopPlayback(
  canvas: HTMLCanvasElement,
  useWebCodecs: boolean,
  hooks: PlaybackHooks,
  mediaHost?: HTMLElement,
) {
  if (useWebCodecs) {
    const player = new DevicePreviewWebCodecsPlayer(canvas, {
      onSize: () => {},
      onStart: () => {},
      onPaint: hooks.paint,
      keepPictureOnError: true,
      onResyncRequired: hooks.resync,
      onError: hooks.error,
    });
    return {
      feed: (packet: DevicePreviewHttpH264Packet) => player.feed(packet),
      queued: () => player.queuedFrames,
      close: () => player.destroy(true),
    };
  }
  const video = document.createElement("video");
  const ctx = canvas.getContext("2d", { alpha: false });
  if (!ctx) throw new Error("Canvas unavailable");
  // Keep an inline muted source in the document for WebKit autoplay.
  video.className = "pointer-events-none absolute left-0 top-0 size-px opacity-0";
  video.tabIndex = -1;
  video.setAttribute("aria-hidden", "true");
  let closed = false,
    scheduled = false,
    last = -1;
  let frame: number | undefined;
  const frameCallback = typeof video.requestVideoFrameCallback === "function";
  const draw = () => {
    if (closed) return;
    if (
      video.readyState >= 2 &&
      video.videoWidth &&
      video.videoHeight &&
      last !== video.currentTime
    ) {
      if (canvas.width !== video.videoWidth || canvas.height !== video.videoHeight) {
        canvas.width = video.videoWidth;
        canvas.height = video.videoHeight;
      }
      try {
        ctx.drawImage(video, 0, 0);
        last = video.currentTime;
        hooks.paint(atLiveEdge(video, last));
      } catch {
        hooks.error();
        return;
      }
    }
    if (!closed)
      frame = frameCallback ? video.requestVideoFrameCallback(draw) : requestAnimationFrame(draw);
  };
  (mediaHost ?? canvas.parentNode)?.appendChild(video);
  let player: DevicePreviewH264Player;
  try {
    player = new DevicePreviewH264Player(video, {
      onStart: () => {
        if (!scheduled) {
          scheduled = true;
          draw();
        }
      },
      onResyncRequired: hooks.resync,
      onError: hooks.error,
    });
  } catch (error) {
    video.remove();
    throw error;
  }
  return {
    feed: (packet: DevicePreviewHttpH264Packet) => player.feed(packet),
    queued: () => player.queuedFrames,
    close() {
      closed = true;
      if (frame !== undefined) {
        if (frameCallback) video.cancelVideoFrameCallback(frame);
        else cancelAnimationFrame(frame);
      }
      player.destroy();
      video.remove();
    },
  };
}
