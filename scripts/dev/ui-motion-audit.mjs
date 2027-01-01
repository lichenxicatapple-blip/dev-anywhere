#!/usr/bin/env node
// Reusable visual + motion/interruption audit for Source Control UI in real Chromium.
// Writes screenshots to artifacts/ui-audit/ (gitignored) and exits non-zero on regressions.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "../../apps/web/node_modules/@playwright/test/index.mjs";
import { createServer as createViteServer } from "../../apps/web/node_modules/vite/dist/node/index.js";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const OUT = join(REPO, "artifacts", "ui-audit");
mkdirSync(OUT, { recursive: true });

const VIRTUAL_ENTRY_ID = "\0virtual:sc-ui-audit-entry";
const VIRTUAL_RELAY_ID = "\0virtual:sc-ui-audit-relay";

const mockRelayCode = `
const now = Date.now();
const scope = { proxyId: "p1", bindingId: "b1" };
const sampleOld = [
  'import { useState } from "react";',
  'import { cn } from "@/lib/utils";',
  "",
  "export interface TabItem {",
  "  id: string;",
  "  label: string;",
  "}",
  "",
  "export function Tabs({ items, active }: { items: TabItem[]; active: string }) {",
  "  const [current, setCurrent] = useState(active);",
  "  return (",
  '    <div className="flex rounded-md bg-muted p-0.5" role="group">',
  "      {items.map((item) => (",
  '        <button key={item.id} type="button" aria-pressed={current === item.id}>',
  "          {item.label}",
  "        </button>",
  "      ))}",
  "    </div>",
  "  );",
  "}",
].join("\\n");
const sampleNew = sampleOld.replace(
  "  label: string;",
  "  label: string;\\n  count?: number;",
).replace("bg-muted", "sc-tabs");
const status = {
  type: "source_control_status_response",
  requestId: "r1",
  sessionId: "demo-session",
  available: true,
  repoRoot: "/repo",
  repoName: "dev-anywhere",
  branch: { head: "main", detached: false, oid: "4d07246f", upstream: "origin/main", ahead: 1, behind: 0 },
  staged: [{ path: "packages/shared/src/e2ee-compression.ts", status: "added", additions: 164, deletions: 0 }],
  unstaged: [
    { path: "apps/web/src/components/source-control/file-browser.tsx", status: "modified", additions: 14, deletions: 6 },
    { path: "apps/web/src/components/source-control/source-control.css", status: "modified", additions: 28, deletions: 9 },
  ],
  totalChangedCount: 3,
  commits: [
    { oid: "4d07246f9a886b7177157a565de3d1a8e96d3585", shortOid: "4d07246f", subject: "release: v0.22.6", authorName: "cat", authoredAt: now - 600000 },
    { oid: "ecbafb0d3b3aae2756cf42395c49e31773cf37ba", shortOid: "ecbafb0d", subject: "fix(web): restore mobile chat header alignment", authorName: "cat", authoredAt: now - 2700000 },
  ],
};
const diff = {
  type: "source_control_diff_response",
  requestId: "r2",
  sessionId: "demo-session",
  contentKind: "text",
  additions: 2,
  deletions: 1,
  oldText: sampleOld,
  newText: sampleNew,
  hunks: [{
    header: "@@ -4,12 +4,13 @@ export interface TabItem",
    oldStart: 4, oldLines: 12, newStart: 4, newLines: 13,
    lines: [
      { type: "context", text: "export interface TabItem {", oldLine: 4, newLine: 4 },
      { type: "context", text: "  id: string;", oldLine: 5, newLine: 5 },
      { type: "context", text: "  label: string;", oldLine: 6, newLine: 6 },
      { type: "add", text: "  count?: number;", newLine: 7 },
      { type: "context", text: "}", oldLine: 7, newLine: 8 },
      { type: "delete", text: '    <div className="flex rounded-md bg-muted p-0.5" role="group">', oldLine: 12 },
      { type: "add", text: '    <div className="flex rounded-md sc-tabs p-0.5" role="group">', newLine: 13 },
    ],
  }],
};
export const wsManagerRef = null;
export const relayClientRef = {
  e2eeActive: true,
  getPreviewScope: () => scope,
  requestSourceControlStatus: async () => status,
  requestSourceControlDiff: async () => diff,
  requestSourceControlCommitFiles: async (_s, oid) => ({
    type: "source_control_commit_files_response",
    requestId: "r3",
    sessionId: "demo-session",
    oid,
    files: [{ path: "apps/web/src/components/source-control/source-control.css", status: "modified", additions: 12, deletions: 4 }],
  }),
};
`;

const entryCode = `
import React from "react";
import { createRoot } from "react-dom/client";
import "/src/app.css";
import { SourceControlWorkspace } from "/src/components/source-control/source-control-workspace.tsx";
import { useAppStore } from "/src/stores/app-store.ts";
import { usePreviewStore } from "/src/stores/preview-store.ts";
import { useSourceControlStore } from "/src/stores/source-control-store.ts";

const params = new URLSearchParams(location.search);
const theme = params.get("theme") ?? "dark";
const max = params.get("max") === "1";
document.documentElement.setAttribute("data-theme", theme);

const scope = { proxyId: "p1", bindingId: "b1" };
usePreviewStore.getState().activateScope(scope);
useAppStore.setState({ selectedProxyId: "p1", connected: true, proxyOnline: true });
if (max) useSourceControlStore.getState().configure({ maximized: true, layout: "split" });

window.__scSetOpen = (open) => useSourceControlStore.getState().setOpen("demo-session", open);

createRoot(document.getElementById("root")).render(
  React.createElement(
    "div",
    { style: { width: "100vw", height: "100dvh", background: "var(--background)" } },
    React.createElement(
      SourceControlWorkspace,
      { sessionId: "demo-session", mode: "json", enabled: true },
      React.createElement(
        "div",
        { style: { padding: 24, color: "var(--foreground)" } },
        React.createElement(
          "button",
          {
            type: "button",
            "data-slot": "source-control-trigger",
            style: { padding: "10px 14px", borderRadius: 6, background: "var(--card)", border: "1px solid var(--border)" },
            onClick: () => useSourceControlStore.getState().setOpen("demo-session", true),
          },
          "打开源代码管理",
        ),
        React.createElement("p", { style: { marginTop: 12, color: "var(--muted-foreground)", fontSize: 13 } }, "对话区（模拟）"),
      ),
    ),
  ),
);
`;

function parseColor(rgb) {
  const match = rgb.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
  if (!match) return [0, 0, 0];
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function luminance([r, g, b]) {
  const c = [r, g, b].map((v) => {
    const n = v / 255;
    return n <= 0.03928 ? n / 12.92 : Math.pow((n + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}

const vite = await createViteServer({
  root: join(REPO, "apps/web"),
  configFile: join(REPO, "apps/web/vite.config.ts"),
  server: { port: 4191, strictPort: false, host: "127.0.0.1" },
  plugins: [
    {
      name: "sc-ui-audit-virtuals",
      enforce: "pre",
      resolveId(source, importer) {
        if (source === "/__sc_ui_audit__/entry.js") return VIRTUAL_ENTRY_ID;
        if (
          source === "@/hooks/use-relay-setup" ||
          (source === "./use-relay-setup" && importer?.includes("use-source-control-session"))
        ) {
          return VIRTUAL_RELAY_ID;
        }
      },
      load(id) {
        if (id === VIRTUAL_ENTRY_ID) return entryCode;
        if (id === VIRTUAL_RELAY_ID) return mockRelayCode;
      },
      configureServer(server) {
        server.middlewares.use(async (req, res, next) => {
          if (!req.url?.startsWith("/__sc_ui_audit__")) return next();
          if (req.url.startsWith("/__sc_ui_audit__/entry.js")) return next();
          const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/__sc_ui_audit__/entry.js"></script></body></html>`;
          res.setHeader("Content-Type", "text/html");
          res.end(await server.transformIndexHtml(req.url, html));
        });
      },
    },
  ],
  logLevel: "error",
});

await vite.listen();
const baseUrl = `http://127.0.0.1:${vite.httpServer.address().port}`;
const browser = await chromium.launch();

try {
  // 1. Mobile dark: visual contrast + motion/interruption + swipe-back
  const mobileDark = await browser.newContext({
    viewport: { width: 390, height: 844 },
    colorScheme: "dark",
    hasTouch: true,
    isMobile: true,
  });
  const page = await mobileDark.newPage();
  await page.goto(`${baseUrl}/__sc_ui_audit__?theme=dark`, { waitUntil: "networkidle" });

  // Warm lazy chunk so entry-interrupt measures real transform frames.
  await page.click('[data-slot="source-control-trigger"]');
  await page.waitForSelector('[data-slot="source-control-panel"]');
  await page.waitForTimeout(350);
  await page.screenshot({ path: join(OUT, "mobile-dark-changes.png") });

  const surfaceDark = await page.evaluate(() => ({
    track: getComputedStyle(document.querySelector(".sc-tabs")).backgroundColor,
    thumb: getComputedStyle(document.querySelector(".sc-tabs-thumb")).backgroundColor,
    group: getComputedStyle(document.querySelector(".sc-group")).backgroundColor,
    panel: getComputedStyle(document.querySelector(".sc-panel")).backgroundColor,
  }));
  const darkTabDelta = Math.abs(
    luminance(parseColor(surfaceDark.track)) - luminance(parseColor(surfaceDark.thumb)),
  );
  const darkGroupDelta = Math.abs(
    luminance(parseColor(surfaceDark.group)) - luminance(parseColor(surfaceDark.panel)),
  );
  assert.ok(
    darkTabDelta > 0.01,
    `dark segmented tab surface collapsed (${JSON.stringify(surfaceDark)})`,
  );
  assert.ok(
    darkGroupDelta > 0.005,
    `dark group header surface collapsed (${JSON.stringify(surfaceDark)})`,
  );

  // Close cleanly, then interrupt entry at ~85ms.
  await page.evaluate(() => window.__scSetOpen(false));
  await page.waitForTimeout(350);
  const entryInterrupt = await page.evaluate(async () => {
    const out = [];
    const tx = (el) => {
      const m = el ? getComputedStyle(el).transform.match(/matrix\(([^)]+)\)/) : null;
      return m ? Math.round(Number(m[1].split(",")[4])) : 0;
    };
    document.querySelector('[data-slot="source-control-trigger"]').click();
    const start = performance.now();
    let closed = false;
    await new Promise((done) => {
      const tick = () => {
        const now = performance.now() - start;
        const panel = document.querySelector('[data-slot="source-control-panel"]');
        out.push({ t: Math.round(now), tx: tx(panel), closing: panel?.dataset.closing });
        if (!closed && now >= 85 && panel) {
          closed = true;
          window.__scSetOpen(false);
        }
        if (now >= 320 || (closed && !panel)) return done();
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    return out;
  });
  const closeStartIdx = entryInterrupt.findIndex((frame) => frame.closing === "true");
  assert.ok(closeStartIdx > 0, "entry interrupt did not transition to closing");
  const txBeforeClose = entryInterrupt[closeStartIdx - 1].tx;
  assert.ok(txBeforeClose > 20, `expected mid-flight entry before close, got ${txBeforeClose}`);
  assert.ok(
    entryInterrupt[closeStartIdx].tx >= txBeforeClose - 5,
    `entry interrupt jumped back toward 0: ${txBeforeClose} -> ${entryInterrupt[closeStartIdx].tx}`,
  );

  // Reopen cleanly, verify segmented thumb slide & 5x rapid toggle.
  await page.waitForTimeout(260);
  await page.click('[data-slot="source-control-trigger"]');
  await page.waitForTimeout(350);
  const thumbFrames = await page.evaluate(async () => {
    const tx = (el) => {
      const m = el ? getComputedStyle(el).transform.match(/matrix\(([^)]+)\)/) : null;
      return m ? Math.round(Number(m[1].split(",")[4])) : 0;
    };
    const thumb = document.querySelector(".sc-tabs-thumb");
    const commitsBtn = [...document.querySelectorAll(".sc-tabs button")].find((b) =>
      b.textContent?.includes("提交"),
    );
    const out = [tx(thumb)];
    commitsBtn.click();
    const start = performance.now();
    await new Promise((done) => {
      const tick = () => {
        out.push(tx(thumb));
        if (performance.now() - start >= 280) return done();
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    return out;
  });
  const midFrames = thumbFrames.filter((x) => x > 10 && x < thumbFrames.at(-1) - 10);
  assert.ok(midFrames.length >= 2, `segmented thumb did not interpolate smoothly: ${thumbFrames}`);
  await page.screenshot({ path: join(OUT, "mobile-dark-commits.png") });

  const rapidSection = await page.evaluate(async () => {
    const [changesBtn, commitsBtn] = document.querySelectorAll(".sc-tabs button");
    for (const btn of [changesBtn, commitsBtn, changesBtn, commitsBtn, changesBtn]) {
      btn.click();
      await new Promise((r) => setTimeout(r, 30));
    }
    await new Promise((r) => setTimeout(r, 260));
    return document.querySelector(".sc-tabs")?.getAttribute("data-section");
  });
  assert.equal(rapidSection, "changes");

  // Interrupt closing mid-exit by reopening.
  const closeInterrupt = await page.evaluate(async () => {
    const tx = (el) => {
      const m = el ? getComputedStyle(el).transform.match(/matrix\(([^)]+)\)/) : null;
      return m ? Math.round(Number(m[1].split(",")[4])) : 0;
    };
    const out = [];
    window.__scSetOpen(false);
    const start = performance.now();
    let reopened = false;
    await new Promise((done) => {
      const tick = () => {
        const now = performance.now() - start;
        const panel = document.querySelector('[data-slot="source-control-panel"]');
        out.push({ t: Math.round(now), tx: tx(panel), closing: panel?.dataset.closing });
        if (!reopened && now >= 75) {
          reopened = true;
          window.__scSetOpen(true);
        }
        if (now >= 380) return done();
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    return out;
  });
  const reopenIdx = closeInterrupt.findIndex(
    (f, i) => i > 0 && f.closing === "false" && closeInterrupt[i - 1].closing === "true",
  );
  assert.ok(reopenIdx > 0, "close interrupt did not reverse back to open");
  assert.ok(
    closeInterrupt[reopenIdx].tx > 100,
    `close interrupt snapped to 0 instead of reversing: ${JSON.stringify(closeInterrupt.slice(reopenIdx - 1, reopenIdx + 2))}`,
  );
  assert.equal(closeInterrupt.at(-1).tx, 0, "reopened panel did not settle at 0");

  // Chevron rotation + edge swipe-back 1:1 scrim sync.
  const chevron = await page.evaluate(async () => {
    const btn = document.querySelector(".sc-group button");
    const svg = btn.querySelector(".sc-chevron");
    const openT = getComputedStyle(svg).transform;
    btn.click();
    await new Promise((r) => setTimeout(r, 200));
    const closedT = getComputedStyle(svg).transform;
    btn.click();
    await new Promise((r) => setTimeout(r, 200));
    return { openT, closedT };
  });
  assert.notEqual(chevron.openT, chevron.closedT, "chevron did not rotate on collapse");

  const swipe = await page.evaluate(() => {
    const panel = document.querySelector('[data-slot="source-control-panel"]');
    const scrim = document.querySelector(".sc-scrim");
    const ev = (type, x, y, ts) => {
      const e = new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        button: 0,
        pointerId: 1,
        clientX: x,
        clientY: y,
        pointerType: "touch",
      });
      Object.defineProperty(e, "timeStamp", { value: ts });
      return e;
    };
    panel.dispatchEvent(ev("pointerdown", 8, 300, 100));
    panel.dispatchEvent(ev("pointermove", 118, 302, 180));
    return {
      tx: panel.style.transform,
      swiping: panel.getAttribute("data-swiping"),
      scrim: scrim?.style.opacity,
    };
  });
  assert.equal(swipe.swiping, "true");
  assert.equal(swipe.tx, "translateX(110px)");
  assert.ok(
    Number(swipe.scrim) > 0.65 && Number(swipe.scrim) < 0.78,
    `scrim did not track swipe: ${swipe.scrim}`,
  );
  await page.screenshot({ path: join(OUT, "mobile-dark-swipe-mid.png") });
  await page.evaluate(() => {
    const panel = document.querySelector('[data-slot="source-control-panel"]');
    panel.dispatchEvent(
      new PointerEvent("pointerup", {
        bubbles: true,
        button: 0,
        pointerId: 1,
        clientX: 118,
        clientY: 302,
        pointerType: "touch",
      }),
    );
  });
  await mobileDark.close();

  // 2. Reduced motion
  const reducedCtx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    colorScheme: "dark",
    reducedMotion: "reduce",
    hasTouch: true,
    isMobile: true,
  });
  const pageR = await reducedCtx.newPage();
  await pageR.goto(`${baseUrl}/__sc_ui_audit__?theme=dark`, { waitUntil: "networkidle" });
  await pageR.click('[data-slot="source-control-trigger"]');
  await pageR.waitForSelector('[data-slot="source-control-panel"]');
  await pageR.waitForTimeout(180);
  const reduced = await pageR.evaluate(() => ({
    prop: getComputedStyle(document.querySelector('[data-slot="source-control-panel"]'))
      .transitionProperty,
    tx: getComputedStyle(document.querySelector('[data-slot="source-control-panel"]')).transform,
    thumbDur: parseFloat(
      getComputedStyle(document.querySelector(".sc-tabs-thumb")).transitionDuration,
    ),
  }));
  assert.equal(reduced.prop, "opacity");
  assert.equal(reduced.tx, "none");
  assert.ok(
    reduced.thumbDur <= 0.001,
    `thumb transition not disabled under reduced motion: ${reduced.thumbDur}`,
  );
  await reducedCtx.close();

  // 3. Light mobile + desktop dark/light screenshots
  for (const shot of [
    {
      name: "mobile-light-commits.png",
      viewport: { width: 390, height: 844 },
      theme: "light",
      mobile: true,
      commits: true,
      max: false,
    },
    {
      name: "desktop-dark-max.png",
      viewport: { width: 1280, height: 800 },
      theme: "dark",
      mobile: false,
      commits: false,
      max: true,
    },
    {
      name: "desktop-light-max.png",
      viewport: { width: 1280, height: 800 },
      theme: "light",
      mobile: false,
      commits: false,
      max: true,
    },
  ]) {
    const ctx = await browser.newContext({
      viewport: shot.viewport,
      colorScheme: shot.theme,
      hasTouch: shot.mobile,
      isMobile: shot.mobile,
    });
    const p = await ctx.newPage();
    await p.goto(`${baseUrl}/__sc_ui_audit__?theme=${shot.theme}${shot.max ? "&max=1" : ""}`, {
      waitUntil: "networkidle",
    });
    await p.click('[data-slot="source-control-trigger"]');
    await p.waitForSelector('[data-slot="source-control-panel"]');
    if (shot.commits) {
      await p.locator(".sc-tabs button", { hasText: "提交" }).click();
    }
    await p.waitForTimeout(350);
    await p.screenshot({ path: join(OUT, shot.name) });
    await ctx.close();
  }

  console.log("UI & motion audit passed. Screenshots saved to", OUT);
} finally {
  await browser.close();
  await vite.close();
}
