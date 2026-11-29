// PTY 输入相关 e2e: 基础按键, 移动端 on-screen controls, IME 全角符号.
import { expect, test } from "@playwright/test";
import { expectTouchTarget } from "../mobile-helpers";
import { expectPtyTerminalMounted, readRawPtyInput, setupPtyChat } from "../pty-fixture";

const SESSION_ID = "pty-input";

test.describe("PTY input: keyboard, mobile soft controls, IME", () => {
  for (const platform of ["Win32", "MacIntel", "Linux x86_64"]) {
    test(`forwards physical Ctrl+/ to Codex on ${platform}`, async ({ page }) => {
      await page.addInitScript((value) => {
        Object.defineProperty(navigator, "platform", { get: () => value });
      }, platform);
      await setupPtyChat(page, {
        sessionId: SESSION_ID,
        sessionKind: "agent",
        provider: "codex",
        ptyOwner: "proxy-hosted",
        cols: 80,
        rows: 24,
      });
      await expectPtyTerminalMounted(page);
      const input = page.getByRole("textbox", { name: "Terminal input" });
      await input.evaluate((element) => {
        element.addEventListener("keydown", (event) => {
          if (event instanceof KeyboardEvent && event.key === "/" && event.ctrlKey) {
            element.setAttribute("data-control-slash-received", "true");
          }
        });
      });
      const before = await readRawPtyInput(page);
      await input.press("Control+/");
      await expect(input).toHaveAttribute("data-control-slash-received", "true");
      await expect.poll(() => readRawPtyInput(page)).toBe(before + "\x1b[47;5u");
    });
  }

  test("sends raw keystrokes and exposes touch-only on-screen keys when pointer is coarse", async ({
    page,
  }) => {
    await setupPtyChat(page, {
      sessionId: SESSION_ID,
      sessionKind: "agent",
      provider: "claude",
      ptyOwner: "proxy-hosted",
      cols: 80,
      rows: 24,
      withVisualViewportMock: true,
    });

    await expect(page.locator('[data-slot="chat-pty-view"]')).toBeVisible();
    await expect(page.locator('[data-slot="input-bar-region"]')).toHaveCount(0);
    await expect(page.locator('[data-slot="pty-connecting"]')).toHaveCount(0);
    await expectPtyTerminalMounted(page);
    await expect
      .poll(() =>
        page
          .locator('[data-slot="pty-terminal"]')
          .evaluate((el) => getComputedStyle(el).touchAction),
      )
      .toBe("pan-x pan-y");
    const touchEditingSurface = await page.evaluate(
      () => window.matchMedia("(pointer: coarse), (hover: none)").matches,
    );

    await page.locator('[data-slot="pty-host"] textarea[aria-label="Terminal input"]').focus();
    await page.keyboard.type("abc");
    await page.keyboard.press("Enter");
    await expect
      .poll(() => readRawPtyInput(page))
      .toContain(touchEditingSurface ? "abc\n" : "abc\r");

    if (!touchEditingSurface) {
      await expect(page.locator('[data-slot="pty-mobile-controls"]')).toHaveCount(0);
      return;
    }

    const controls = page.locator('[data-slot="pty-mobile-controls"]');
    await expect(controls).toBeVisible();
    await expectTouchTarget(page.locator('[data-slot="pty-mobile-key-clear"]'));
    await expectTouchTarget(page.locator('[data-slot="pty-mobile-key-left"]'));
    await expectTouchTarget(page.locator('[data-slot="pty-mobile-key-enter"]'));
    await expectTouchTarget(page.locator('[data-slot="pty-mobile-key-tab"]'));
    await expectTouchTarget(page.locator('[data-slot="pty-mobile-key-shift-tab"]'));
    await expectTouchTarget(page.locator('[data-slot="pty-mobile-key-ctrl-o"]'));
    await expectTouchTarget(page.locator('[data-slot="pty-mobile-key-esc"]'));
    await expectTouchTarget(page.locator('[data-slot="pty-mobile-key-ctrl-c"]'));
    await expectTouchTarget(page.locator('[data-slot="pty-mobile-key-ctrl-r"]'));
    await expectTouchTarget(page.locator('[data-slot="pty-mobile-key-ctrl-s"]'));
    await page.locator('[data-slot="pty-mobile-key-tab"]').click();
    await page.locator('[data-slot="pty-mobile-key-shift-tab"]').click();
    await page.locator('[data-slot="pty-mobile-key-ctrl-o"]').click();
    await page.locator('[data-slot="pty-mobile-key-esc"]').click();
    await page.locator('[data-slot="pty-mobile-key-ctrl-r"]').click();
    await page.locator('[data-slot="pty-mobile-key-ctrl-c"]').click();
    await page.locator('[data-slot="pty-mobile-key-clear"]').click();
    await page.locator('[data-slot="pty-mobile-key-ctrl-s"]').click();
    await page.locator('[data-slot="pty-mobile-key-left"]').click();
    await page.locator('[data-slot="pty-mobile-key-right"]').click();
    await page.locator('[data-slot="pty-mobile-key-up"]').click();
    await page.locator('[data-slot="pty-mobile-key-down"]').click();
    await page.locator('[data-slot="pty-mobile-key-enter"]').click();
    await expect
      .poll(() => readRawPtyInput(page))
      .toContain("abc\n\t\x1b[Z\x0f\x1b\x12\x03\x1b\x1b\x13\x1b[D\x1b[C\x1b[A\x1b[B\r");

    await page.evaluate(() =>
      window.__devAnywhereSetVisualViewport?.({
        height: Math.floor(window.innerHeight * 0.55),
        offsetTop: 0,
      }),
    );
    await expect(controls).toBeVisible();
    await page.evaluate(() =>
      window.__devAnywhereSetVisualViewport?.({
        height: window.innerHeight,
        offsetTop: 0,
      }),
    );
    await expect
      .poll(() => page.evaluate(() => document.activeElement?.getAttribute("aria-label") ?? ""))
      .toBe("Terminal input");
    await expect(controls).toHaveCount(0);

    await page
      .locator('[data-slot="pty-host"] textarea[aria-label="Terminal input"]')
      .evaluate((el) => (el as HTMLTextAreaElement).blur());
    await expect(controls).toHaveCount(0);
  });

  test("preserves IME-transformed full-width punctuation in raw PTY input", async ({ page }) => {
    await setupPtyChat(page, {
      sessionId: SESSION_ID,
      sessionKind: "agent",
      provider: "claude",
      ptyOwner: "proxy-hosted",
      cols: 80,
      rows: 24,
    });
    await expectPtyTerminalMounted(page);

    const input = page.locator('[data-slot="pty-host"] textarea[aria-label="Terminal input"]');
    await input.focus();
    await input.evaluate((el) => {
      el.dispatchEvent(new KeyboardEvent("keydown", { key: ",", bubbles: true, cancelable: true }));
      el.dispatchEvent(
        new InputEvent("input", {
          data: "，",
          inputType: "insertText",
          bubbles: true,
          composed: true,
        }),
      );
    });

    await expect.poll(() => readRawPtyInput(page)).toBe("，");

    await input.evaluate((el) => {
      el.dispatchEvent(new KeyboardEvent("keydown", { key: ".", bubbles: true, cancelable: true }));
      el.dispatchEvent(
        new InputEvent("input", {
          data: ".",
          inputType: "insertText",
          bubbles: true,
          composed: true,
        }),
      );
    });

    await expect.poll(() => readRawPtyInput(page)).toBe("，.");
  });

  test("anchors IME composition to the visible cursor at a scrollback-backed live bottom", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 800, height: 360 });
    const history = Array.from(
      { length: 100 },
      (_, index) => `history ${String(index).padStart(3, "0")}\r\n`,
    ).join("");
    await setupPtyChat(page, {
      sessionId: "pty-ime-anchor",
      sessionKind: "agent",
      provider: "claude",
      ptyOwner: "proxy-hosted",
      cols: 80,
      rows: 40,
      snapshotData: `${history}\x1b[2J\x1b[Hfirst\r\nsecond\r\nime-anchor> `,
    });
    await expectPtyTerminalMounted(page);

    await expect
      .poll(() =>
        page.evaluate(() => {
          const term = window.__ccTestPtyTerminals?.get("pty-ime-anchor");
          if (!term) return false;
          return term.buffer.active.viewportY < term.buffer.active.baseY;
        }),
      )
      .toBe(true);

    const input = page.locator('[data-slot="pty-host"] .xterm-helper-textarea');
    await input.focus();
    // Focus changes xterm's rendered cursor spans and can remap the viewport. Capture the
    // cursor only after that paint, rather than retaining a span from the unfocused row.
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );

    const offsets = await input.evaluate(async (textarea) => {
      const renderedRows = document.querySelector<HTMLElement>(
        '[data-slot="pty-host"] .xterm-screen > .xterm-rows',
      );
      const cursorRow = Array.from(renderedRows?.children ?? []).find((row) =>
        row.textContent?.startsWith("ime-anchor> "),
      );
      const cursorCell = cursorRow?.lastElementChild;
      const helpers = textarea.parentElement;
      if (!(cursorCell instanceof HTMLElement) || !helpers?.classList.contains("xterm-helpers")) {
        throw new Error("xterm cursor geometry is missing");
      }
      const originalHelpersTop = helpers.style.top;

      const readOffset = () => {
        const textareaRect = textarea.getBoundingClientRect();
        const cursorRect = cursorCell.getBoundingClientRect();
        return {
          x: textareaRect.left - cursorRect.left,
          y: textareaRect.top - cursorRect.top,
        };
      };

      textarea.style.left = "1px";
      textarea.style.top = "1px";
      let startOffset = { x: Number.NaN, y: Number.NaN };
      textarea.addEventListener(
        "compositionstart",
        () => {
          startOffset = readOffset();
        },
        { once: true },
      );
      textarea.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      textarea.dispatchEvent(
        new CompositionEvent("compositionupdate", { bubbles: true, data: "ni" }),
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
      const updateOffset = readOffset();
      textarea.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "你" }));
      await new Promise((resolve) => setTimeout(resolve, 20));

      return {
        startOffset,
        updateOffset,
        helpersTopAfterEnd: helpers.style.top,
        originalHelpersTop,
      };
    });

    expect(Math.abs(offsets.startOffset.x)).toBeLessThanOrEqual(1);
    expect(Math.abs(offsets.startOffset.y)).toBeLessThanOrEqual(1);
    expect(Math.abs(offsets.updateOffset.x)).toBeLessThanOrEqual(1);
    expect(Math.abs(offsets.updateOffset.y)).toBeLessThanOrEqual(1);
    expect(offsets.helpersTopAfterEnd).toBe(offsets.originalHelpersTop);
  });

  test("guards repeated Codex clear taps while preserving explicit Ctrl+C", async ({ page }) => {
    await setupPtyChat(page, {
      sessionId: "pty-input-codex-editing",
      sessionKind: "agent",
      provider: "codex",
      ptyOwner: "proxy-hosted",
      cols: 80,
      rows: 24,
      withVisualViewportMock: true,
    });
    await expectPtyTerminalMounted(page);

    const touchEditingSurface = await page.evaluate(
      () => window.matchMedia("(pointer: coarse), (hover: none)").matches,
    );
    if (!touchEditingSurface) return;

    await page.locator('[data-slot="pty-host"] textarea[aria-label="Terminal input"]').focus();
    await expect(page.locator('[data-slot="pty-mobile-controls"]')).toBeVisible();
    const clearButton = page.locator('[data-slot="pty-mobile-key-clear"]');
    await clearButton.click();
    await clearButton.dispatchEvent("click");

    await expect.poll(() => readRawPtyInput(page)).toBe("\x03");

    await page.locator('[data-slot="pty-mobile-key-ctrl-c"]').click();

    await expect.poll(() => readRawPtyInput(page)).toBe("\x03\x03");
  });
});
