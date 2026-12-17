import { useLayoutEffect, useRef, useState } from "react";
import { createClientUuid } from "@/lib/client-operation-id";
import runtime from "./visualize-runtime.js?raw";
import styles from "./visualize-frame.css?raw";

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

interface Props {
  html: string;
  title: string;
  state: string;
  expanded?: boolean;
  onState: (json: string) => void;
  onFollowUp: (request: FollowUp) => void;
  onEscape?: () => void;
}

export function VisualizeFrame({
  html,
  title,
  state,
  expanded,
  onState,
  onFollowUp,
  onEscape,
}: Props) {
  const ref = useRef<HTMLIFrameElement>(null);
  const [{ channel, srcDoc, initial }] = useState(() => makeFrame(html, state));
  const port = useRef<MessagePort | null>(null);
  const [height, setHeight] = useState(180);
  const current = useRef(state);
  const lastRequest = useRef(0);
  const handlers = useRef({ onState, onFollowUp, onEscape });
  useLayoutEffect(() => {
    handlers.current = { onState, onFollowUp, onEscape };
  });

  useLayoutEffect(() => {
    const frame = ref.current!;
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
        case "height":
          if (!expanded && Number.isFinite(data.height))
            setHeight(Math.max(120, Math.min(2400, Math.ceil(data.height))));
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
    syncTheme();
    return () => {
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

  return (
    <iframe
      ref={ref}
      data-slot="visualize-frame"
      title={title}
      className="block w-full min-w-0 border-0"
      style={{ height: expanded ? "100%" : height, colorScheme: theme() }}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      allow="camera 'none'; microphone 'none'; geolocation 'none'; clipboard-read 'none'; clipboard-write 'none'; display-capture 'none'; fullscreen 'none'; payment 'none'; usb 'none'; serial 'none'; hid 'none'"
      srcDoc={srcDoc}
    />
  );
}
