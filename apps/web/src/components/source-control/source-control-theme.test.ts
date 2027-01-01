// @vitest-environment node
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const app = readFileSync(new URL("../../app.css", import.meta.url), "utf8");
const panel = readFileSync(new URL("./source-control.css", import.meta.url), "utf8");

function luminance(rgb: number[]) {
  const [r, g, b] = rgb.map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a: number[], b: number[]) {
  const left = luminance(a) + 0.05;
  const right = luminance(b) + 0.05;
  return Math.max(left, right) / Math.min(left, right);
}
function mix(fg: number[], percent: number, bg: number[]) {
  return fg.map((value, i) => bg[i] + ((value - bg[i]) * percent) / 100);
}

// Resolve the actual theme variables instead of copying a palette into the test.
// GitHub Dark is loaded globally by Markdown, so the reader must own both
// plain text and nested spans even when light mode is explicitly selected.
it.each([":root {", ':root[data-theme="dark"] {', ':root:not([data-theme="light"]) {'])(
  "keeps text and syntax at 4.5:1 on changes and selections under %s",
  (selector) => {
    const theme = app.split(selector)[1].split("}")[0];
    const color = (key: string) => {
      const value = theme.split("--" + key + ": #")[1].slice(0, 6);
      return value.match(/../g)!.map((hex) => Number.parseInt(hex, 16) / 255);
    };
    const fg = color("foreground");
    const card = color("card");
    const tokens = [
      ...panel.matchAll(
        /--sc-(\w+): color-mix\(in srgb, var\(--([\w-]+)\) (\d+)%, var\(--foreground\)\)/g,
      ),
    ];
    expect(tokens).toHaveLength(6);
    const opacity = Number(
      panel.match(/--sc-fill: color-mix\(in srgb, var\(--sc-color\) (\d+)%/)![1],
    );
    const selected = Number(
      panel.match(/--sc-selected: color-mix\(in srgb, var\(--ring\) (\d+)%/)![1],
    );
    const mark = Number(
      panel.match(/background: color-mix\(in srgb, var\(--sc-color\) (\d+)%/)![1],
    );
    const changes = [color("color-status-success"), color("color-status-error")];
    const backgrounds = [
      card,
      color("accent"),
      color("muted"),
      mix(color("ring"), selected, card),
      ...changes.map((c) => mix(c, opacity, card)),
    ];
    for (const bg of backgrounds) {
      expect(contrast(fg, bg)).toBeGreaterThanOrEqual(4.5);
      for (const [, token, variable, percent] of tokens) {
        expect(
          contrast(mix(color(variable), Number(percent), fg), bg),
          token,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
    for (const c of changes) expect(contrast(fg, mix(c, mark, card))).toBeGreaterThanOrEqual(4.5);
    expect(contrast(color("primary"), color("primary-foreground"))).toBeGreaterThanOrEqual(4.5);
    expect(panel).toMatch(/\.sc-panel \.sc-code\.hljs\s*\{[^}]*color: var\(--foreground\)/);
    expect(panel).toMatch(/\.sc-panel \.sc-code\.hljs > span\s*\{[^}]*color: inherit/);
  },
);
