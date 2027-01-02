// Executed inside the sandbox, never imported as code by the host.
(() => {
  "use strict";
  const config = document.currentScript.previousElementSibling;
  const { channel, initial } = JSON.parse(config.textContent);
  config.remove();
  document.currentScript.remove();
  const send = (type, fields) => parent.postMessage({ channel, type, ...fields }, "*");
  let widgetState = JSON.parse(initial);
  let sequence = 0;
  let pending;

  window.openai = {
    get widgetState() {
      return widgetState;
    },
    async setWidgetState(value) {
      const json = JSON.stringify({
        modelContent: value?.modelContent ?? null,
        privateContent: value?.privateContent ?? null,
      });
      if (new TextEncoder().encode(json).length > 16384)
        throw new Error("Widget state exceeds 16 KiB");
      widgetState = JSON.parse(json);
      send("state", { json });
    },
    async sendFollowUpMessage({ prompt, title = "" }) {
      if (
        pending ||
        typeof prompt !== "string" ||
        !prompt.trim() ||
        prompt.length > 8192 ||
        typeof title !== "string" ||
        title.length > 250 ||
        /[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(title + prompt.replace(/[\r\n\t]/g, ""))
      )
        throw new Error("Invalid or pending follow-up");
      return new Promise((resolve) => {
        const id = ++sequence;
        pending = { id, resolve };
        send("followup", { id, prompt, title });
      });
    },
  };
  // Only this document holds port1. A navigation reuses contentWindow but
  // must not receive subsequent widget state or a channel identifier.
  const inbox = new MessageChannel();
  inbox.port1.onmessage = ({ data }) => {
    if (data?.channel !== channel) return;
    if (data.type === "theme") {
      document.documentElement.dataset.theme = data.theme;
      document.documentElement.classList.toggle("dark", data.theme === "dark");
      document.documentElement.classList.toggle("light", data.theme === "light");
    } else if (data.type === "state") {
      widgetState = JSON.parse(data.json);
      window.dispatchEvent(
        new CustomEvent("openai:set_globals", { detail: { globals: { widgetState } } }),
      );
    } else if (data.type === "result" && pending && data.id === pending.id) {
      pending.resolve({ sent: data.sent });
      pending = undefined;
    }
  };

  let lastHeight = 0;
  let queued = false;
  const measure = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      const height = Math.ceil(document.body.getBoundingClientRect().height);
      if (height !== lastHeight) {
        lastHeight = height;
        send("height", { height });
      }
    });
  };
  if (typeof ResizeObserver === "function") new ResizeObserver(measure).observe(document.body);
  window.addEventListener("resize", measure);
  window.addEventListener("load", measure);
  // The frame is for in-place interaction only. Keep ordinary links in it from
  // replacing the current document. The sandbox enforces the parent boundary.
  document.addEventListener(
    "click",
    (e) => {
      if (e.target.closest("a[href],area[href]")) e.preventDefault();
    },
    true,
  );
  function selectTab(tab) {
    const list = tab?.closest('[role="tablist"]');
    if (!list || tab.matches(':disabled,[aria-disabled="true"]')) return;
    const selected = tab.getAttribute("aria-controls");
    for (const item of list.querySelectorAll('[role="tab"]')) {
      const active = item === tab;
      item.setAttribute("aria-selected", String(active));
      item.classList.toggle("active", active);
      const panel = document.getElementById(item.getAttribute("aria-controls"));
      if (panel?.matches('[role="tabpanel"]')) panel.hidden = panel.id !== selected;
    }
    measure();
  }
  document.addEventListener("click", (e) => selectTab(e.target.closest('[role="tab"]')));
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") send("escape");
    const tab = e.target.closest('[role="tab"]');
    const list = tab?.closest('[role="tablist"]');
    if (!list || !["Home", "End", "ArrowRight", "ArrowLeft"].includes(e.key)) return;
    const tabs = [...list.querySelectorAll('[role="tab"]:not(:disabled,[aria-disabled="true"])')];
    if (!tabs.length) return;
    e.preventDefault();
    const at = tabs.indexOf(tab) + (e.key === "ArrowRight" ? 1 : -1);
    const next =
      e.key === "Home"
        ? tabs[0]
        : e.key === "End"
          ? tabs.at(-1)
          : tabs[(at + tabs.length) % tabs.length];
    next.focus();
    next.click();
  });

  let tip;
  function hideTip() {
    tip?.remove();
    tip = undefined;
  }
  function showTip(event) {
    hideTip();
    const node = event.target.closest("[data-tooltip]");
    if (!node?.dataset.tooltip) return;
    tip = document.createElement("div");
    tip.className = "tooltip";
    tip.setAttribute("role", "tooltip");
    tip.textContent = node.dataset.tooltip;
    document.body.append(tip);
    const rect = node.getBoundingClientRect();
    const x = rect.left + (rect.width - tip.offsetWidth) / 2;
    const y = rect.top - tip.offsetHeight - 6;
    tip.style.left = Math.max(4, Math.min(x, window.innerWidth - tip.offsetWidth - 4)) + "px";
    tip.style.top =
      Math.max(
        4,
        Math.min(
          y < 4 || node.dataset.tooltipPlacement === "bottom" ? rect.bottom + 6 : y,
          window.innerHeight - tip.offsetHeight - 4,
        ),
      ) + "px";
  }
  for (const type of ["pointerover", "focusin", "pointerdown"])
    document.addEventListener(type, showTip);
  for (const type of ["pointerout", "focusout", "scroll", "keydown"])
    document.addEventListener(type, hideTip);

  const paths = new Map(
    Object.entries({
      search: "M17 10a7 7 0 1 1-14 0a7 7 0 1 1 14 0M15 15l6 6",
      plus: "M4 12H20M12 4V20",
      minus: "M4 12H20",
      x: "M5 5L19 19M19 5L5 19",
      check: "M4 12L10 18L20 6",
      "chevron-left": "M15 6L9 12L15 18",
      "chevron-right": "M9 6L15 12L9 18",
      "chevron-down": "M6 9L12 15L18 9",
      "chevron-up": "M6 15L12 9L18 15",
      "arrow-right": "M4 12H20M13 5L20 12L13 19",
      "arrow-left": "M20 12H4M11 5L4 12L11 19",
      "arrow-up": "M12 20V4M5 11L12 4L19 11",
      "arrow-down": "M12 4V20M5 13L12 20L19 13",
      play: "M6 4V20L20 12Z",
      pause: "M8 4V20M16 4V20",
      info: "M22 12A10 10 0 1 1 2 12A10 10 0 1 1 22 12M12 11V17M12 7V7.1",
      download: "M12 3V16M7 11L12 16L17 11M4 16V21H20V16",
      "rotate-ccw": "M3 5V11H9M3 11A9 9 0 1 1 6 19",
      "refresh-cw": "M21 4V10H15M3 20V14H9M21 10A9 9 0 0 0 4 7M3 14A9 9 0 0 0 20 17",
      "external-link": "M14 3H21V10M21 3L11 13M10 4H4V20H20V14",
      "triangle-alert": "M12 3L22 21H2ZM12 10V14M12 17V17.1",
      clock: "M22 12A10 10 0 1 1 2 12A10 10 0 1 1 22 12M12 6V12L16 14",
      copy: "M8 8H21V21H8ZM4 16H3V3H16V4",
    }),
  );
  window.lucide = {
    createIcons({ attrs = {} } = {}) {
      for (const el of document.querySelectorAll("[data-lucide]")) {
        const d = paths.get(el.dataset.lucide);
        if (!d) continue;
        const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        const path = document.createElementNS(svg.namespaceURI, "path");
        path.setAttribute("d", d);
        for (const [name, value] of Object.entries({
          viewBox: "0 0 24 24",
          width: attrs.width ?? 16,
          height: attrs.height ?? 16,
          fill: "none",
          stroke: "currentColor",
          "stroke-width": 2,
          "stroke-linecap": "round",
          "stroke-linejoin": "round",
          "aria-hidden": "true",
          class: el.className,
        }))
          svg.setAttribute(name, value);
        svg.append(path);
        el.replaceWith(svg);
      }
    },
  };
  let initialLayoutSent = false;
  const sendInitialLayout = () => {
    if (initialLayoutSent) return;
    initialLayoutSent = true;
    const height = Math.ceil(document.body.getBoundingClientRect().height);
    lastHeight = height;
    send("initialLayout", { height });
  };
  const scheduleInitialLayout = () => {
    window.lucide.createIcons();
    measure();
    requestAnimationFrame(() => sendInitialLayout());
  };
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", scheduleInitialLayout, { once: true });
  } else {
    scheduleInitialLayout();
  }
  parent.postMessage({ channel, type: "ready" }, "*", [inbox.port2]);
})();
