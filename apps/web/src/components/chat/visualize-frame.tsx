import { useLayoutEffect, useRef, useState } from "react";
import { createClientUuid } from "@/lib/client-operation-id";
import runtime from "./visualize-runtime.js?raw";
import styles from "./visualize-frame.css?raw";
import { VisualizeSkeleton } from "./visualize-shell";

const RESOURCES =
  "blob: data: https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://esm.sh https://fonts.bunny.net https://fonts.googleapis.com https://fonts.gstatic.com https://unpkg.com";
const PLUGINS = "https://persistent.oaistatic.com/plugins/visualize/";
const CSP = [
  "default-src 'none'",
  `script-src 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' ${RESOURCES} ${PLUGINS}`,
  `style-src 'unsafe-inline' ${RESOURCES} ${PLUGINS}charts/`,
  `img-src ${RESOURCES}`,
  `font-src ${RESOURCES}`,
  `media-src ${RESOURCES}`,
  "worker-src blob:",
  "connect-src blob: data:",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

function theme() {
  const selected = document.documentElement.dataset.theme;
  if (selected === "dark" || selected === "light") return selected;
  return window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function makeFrame(html: string, initial: string) {
  const channel = createClientUuid();
  const config = JSON.stringify({ channel, initial }).replaceAll("<", "\\u003c");
  const mode = theme();
  // The trusted policy and bridge precede all untrusted bytes. Nothing from
  // this document is ever rendered in or evaluated by the host DOM.
  const srcDoc = `<!doctype html><html data-theme="${mode}" class="${mode}"><head>
<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${CSP}">
<meta name="referrer" content="no-referrer"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>${styles}</style></head><body>
<script type="application/json">${config}</script><script>${runtime}</script>
${html}</body></html>`;
  return { channel, srcDoc, initial };
}

export type FollowUp = { prompt: string; title: string; respond: (sent: boolean) => void };

function validState(json: unknown): json is string {
  if (
    typeof json !== "string" ||
    json.length > 16384 ||
    new TextEncoder().encode(json).length > 16384
  )
    return false;
  try {
    const value = JSON.parse(json);
    return (
      value !== null &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      Object.keys(value).every((key) => key === "modelContent" || key === "privateContent")
    );
  } catch {
    return false;
  }
}

const DEFAULT_HEIGHT = 180;
const INITIAL_REVEAL_TIMEOUT_MS = 1500;

function clampHeight(height: number): number {
  return Math.max(120, Math.min(2400, Math.ceil(height)));
}

interface Props {
  html: string;
  title: string;
  state: string;
  expanded?: boolean;
  initialHeight?: number;
  onHeightCommit?: (height: number) => void;
  onState: (json: string) => void;
  onFollowUp: (request: FollowUp) => void;
  onEscape?: () => void;
}

export function VisualizeFrame({
  html,
  title,
  state,
  expanded,
  initialHeight,
  onHeightCommit,
  onState,
  onFollowUp,
  onEscape,
}: Props) {
  const ref = useRef<HTMLIFrameElement>(null);
  const [{ channel, srcDoc, initial }] = useState(() => makeFrame(html, state));
  const port = useRef<MessagePort | null>(null);
  const [height, setHeight] = useState(() =>
    initialHeight !== undefined && Number.isFinite(initialHeight) && initialHeight > 0
      ? clampHeight(initialHeight)
      : DEFAULT_HEIGHT,
  );
  const [revealed, setRevealed] = useState(() => Boolean(expanded));
  const revealedRef = useRef(revealed);
  const initialCommittedRef = useRef(Boolean(expanded));
  const pendingHeightRef = useRef<number | null>(null);
  const revealRafRef = useRef(0);
  const current = useRef(state);
  const lastRequest = useRef(0);
  const handlers = useRef({ onState, onFollowUp, onEscape, onHeightCommit });
  useLayoutEffect(() => {
    handlers.current = { onState, onFollowUp, onEscape, onHeightCommit };
  });

  useLayoutEffect(() => {
    const frame = ref.current!;
    const revealAfterPaint = () => {
      if (revealedRef.current) return;
      if (revealRafRef.current) cancelAnimationFrame(revealRafRef.current);
      revealRafRef.current = requestAnimationFrame(() => {
        revealRafRef.current = 0;
        revealedRef.current = true;
        setRevealed(true);
      });
    };
    const commitHeight = (raw: unknown, isInitial: boolean) => {
      if (expanded || !Number.isFinite(raw)) return;
      const numeric = Number(raw);
      if (!isInitial && !initialCommittedRef.current) {
        // Buffer early ResizeObserver reports that arrive while a blocking script
        // delays DOMContentLoaded so the skeleton/cache does not jump to half-loaded sizes.
        pendingHeightRef.current = numeric;
        return;
      }
      if (isInitial) initialCommittedRef.current = true;
      const resolved = numeric > 0 || !isInitial ? numeric : pendingHeightRef.current;
      pendingHeightRef.current = null;
      if (resolved !== null && (resolved > 0 || !isInitial)) {
        const clamped = clampHeight(resolved);
        setHeight(clamped);
        if (resolved > 0) handlers.current.onHeightCommit?.(clamped);
      } else {
        // Keep the current fallback/hinted height when the first report is <= 0.
        setHeight((prev) => clampHeight(prev));
      }
      if (isInitial) revealAfterPaint();
    };
    const syncTheme = () => {
      const mode = theme();
      // The embedding element's color scheme also drives prefers-color-scheme
      // in fragments with their own CSS media queries.
      frame.style.colorScheme = mode;
      port.current?.postMessage({ channel, type: "theme", theme: mode });
    };
    const receive = (event: MessageEvent) => {
      if (!frame.contentWindow || event.source !== frame.contentWindow || event.origin !== "null")
        return;
      const data = event.data;
      if (!data || data.channel !== channel) return;
      if (data.type === "ready") {
        if (port.current || event.ports.length !== 1) return;
        port.current = event.ports[0];
        syncTheme();
        if (current.current !== initial)
          port.current.postMessage({ channel, type: "state", json: current.current });
        return;
      }
      if (!port.current) return;
      switch (data.type) {
        case "initialLayout":
          commitHeight(data.height, true);
          break;
        case "height":
          commitHeight(data.height, false);
          break;
        case "state":
          if (validState(data.json) && current.current !== data.json) {
            current.current = data.json;
            handlers.current.onState(data.json);
          }
          break;
        case "escape":
          handlers.current.onEscape?.();
          break;
        case "followup": {
          const { prompt, title, id } = data;
          if (
            !Number.isSafeInteger(id) ||
            id <= lastRequest.current ||
            typeof title !== "string" ||
            title.length > 250 ||
            /[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(title) ||
            typeof prompt !== "string" ||
            prompt.length > 8192 ||
            !prompt.trim() ||
            /[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(prompt.replace(/[\r\n\t]/g, ""))
          )
            return;
          lastRequest.current = id;
          handlers.current.onFollowUp({
            prompt,
            title,
            respond: (sent) => {
              port.current?.postMessage({ channel, type: "result", id, sent });
            },
          });
          break;
        }
      }
    };
    window.addEventListener("message", receive);
    const observer = new MutationObserver(syncTheme);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    const media = window.matchMedia?.("(prefers-color-scheme: dark)");
    media?.addEventListener("change", syncTheme);
    const revealTimer = expanded
      ? undefined
      : window.setTimeout(() => {
          initialCommittedRef.current = true;
          if (pendingHeightRef.current !== null) {
            const clamped = clampHeight(pendingHeightRef.current);
            pendingHeightRef.current = null;
            setHeight(clamped);
            handlers.current.onHeightCommit?.(clamped);
          }
          revealedRef.current = true;
          setRevealed(true);
        }, INITIAL_REVEAL_TIMEOUT_MS);
    syncTheme();
    return () => {
      if (revealRafRef.current) cancelAnimationFrame(revealRafRef.current);
      if (revealTimer !== undefined) window.clearTimeout(revealTimer);
      window.removeEventListener("message", receive);
      port.current?.close();
      port.current = null;
      observer.disconnect();
      media?.removeEventListener("change", syncTheme);
    };
  }, [channel, expanded, initial]);

  useLayoutEffect(() => {
    // Echoing to the originator could reset live stroke/selection state.
    if (state === current.current) return;
    current.current = state;
    port.current?.postMessage({ channel, type: "state", json: state });
  }, [state, channel]);

  const frameElement = (
    <iframe
      ref={ref}
      data-slot="visualize-frame"
      data-revealed={revealed ? "true" : "false"}
      inert={!expanded && !revealed}
      title={title}
      className="block w-full min-w-0 border-0 transition-opacity duration-150 motion-reduce:transition-none"
      style={{
        height: expanded ? "100%" : height,
        opacity: expanded || revealed ? 1 : 0,
        colorScheme: theme(),
      }}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      allow="camera 'none'; microphone 'none'; geolocation 'none'; clipboard-read 'none'; clipboard-write 'none'; display-capture 'none'; fullscreen 'none'; payment 'none'; usb 'none'; serial 'none'; hid 'none'"
      srcDoc={srcDoc}
    />
  );

  if (expanded) return frameElement;
  return (
    <span className="relative block w-full min-w-0">
      {frameElement}
      {!revealed && <VisualizeSkeleton height={height} overlay />}
    </span>
  );
}
