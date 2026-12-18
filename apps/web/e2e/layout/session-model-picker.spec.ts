import { expect, test, type Page } from "@playwright/test";
import { gotoWithFakeProxy, installFakeRelay, sentFakeRelayMessages } from "../helpers";
import { expectNoHorizontalDocumentOverflow, expectTouchTarget } from "../mobile-helpers";

async function updates(page: Page) {
  return (await sentFakeRelayMessages(page)).filter((m) => m.type === "session_model_update");
}

for (const viewport of [
  { width: 320, height: 568 },
  { width: 390, height: 740 },
  { width: 768, height: 768 },
  { width: 1280, height: 800 },
]) {
  test(
    "model picker scrolls, searches and adjusts effort at " + viewport.width + "px",
    async ({ page }) => {
      await page.setViewportSize(viewport);
      const models = [
        {
          id: "neon",
          label: "Gemini 4 Neon",
          defaultReasoningEffort: "high",
          reasoningEfforts: ["low", "medium", "high", "xhigh"].map((value) => ({
            value,
            label: value,
          })),
        },
        ...Array.from({ length: 55 }, (_, i) => ({
          id: "m-" + i,
          label: "Model " + i,
          description: "Provider model with a description " + i,
        })),
      ];
      await installFakeRelay(page, {
        resources: {
          "test-sess": {
            provider: "antigravity",
            commands: [],
            controls: { canCompact: false, models, currentModelId: models[55].id },
          },
        },
      });
      await gotoWithFakeProxy(page, "/#/chat/test-sess?mode=json");
      const trigger = page.locator('[data-slot="chat-overflow-trigger"]');
      await trigger.tap();
      const item = page.locator('[data-slot="chat-menu-model"]');
      await expect(item).toContainText(models[55].label);
      await expect(page.locator('[data-slot="chat-menu-compact"]')).toHaveCount(0);
      await item.tap();
      const surface = page.getByRole("dialog", { name: "选择模型" });
      await expect(surface).toBeVisible();
      await expect(surface.getByRole("slider")).toHaveCount(0);
      await expect(surface.getByRole("radio")).toHaveCount(0);
      await expect(surface.getByRole("button", { name: /保存|取消|返回/ })).toHaveCount(0);
      const mobile = viewport.width < 768;
      await expect(page.locator('[data-slot="sheet-overlay"]')).toHaveCount(mobile ? 1 : 0);
      const expectPlacement = async () => {
        if (mobile) {
          await expect
            .poll(async () =>
              surface.evaluate((el) =>
                Math.round(window.innerHeight - el.getBoundingClientRect().bottom),
              ),
            )
            .toBe(0);
        } else {
          await expect
            .poll(async () =>
              surface.evaluate((el) => {
                const anchor = document
                  .querySelector('[data-slot="chat-overflow-trigger"]')!
                  .getBoundingClientRect();
                const bounds = el.getBoundingClientRect();
                return (
                  bounds.width >= 288 &&
                  bounds.width <= 320 &&
                  Math.abs(bounds.right - anchor.right) < 2 &&
                  Math.abs(bounds.top - anchor.bottom - 8) < 2
                );
              }),
            )
            .toBe(true);
        }
      };
      await expectPlacement();
      const checked = surface.getByRole("button", { name: models[55].label });
      await expect(checked).toHaveAttribute("aria-pressed", "true");
      await expect(checked).toBeInViewport({ ratio: 1 });
      const search = surface.getByRole("searchbox");
      await search.fill("neon");
      const neon = surface.getByRole("button", { name: "Gemini 4 Neon" });
      await expectTouchTarget(neon);
      await neon.tap();
      await expectPlacement();
      const slider = surface.getByRole("slider", { name: "思考强度" });
      await expectTouchTarget(slider);
      // The thumb moves optimistically. A raw coordinate tap, unlike locator.tap(),
      // does not wait for the previous save to release the slider.
      const expectSaved = async (count: number, effort: string, label: string) => {
        await expect
          .poll(async () => (await updates(page))[count - 1])
          .toMatchObject({
            modelId: "neon",
            reasoningEffort: effort,
          });
        await expect(slider).toHaveAttribute("aria-disabled", "false");
        await expect(slider).toHaveAttribute("aria-valuetext", label);
      };
      await expectSaved(1, "high", "高");
      await expect(surface.getByRole("button")).toHaveCount(1);
      await expect(surface.locator("svg.lucide-zap, svg.lucide-rotate-ccw")).toHaveCount(0);
      const rail = slider.locator('[data-slot="session-effort-rail"]');
      const tapStop = async (index: number) => {
        const rect = await rail.boundingBox();
        if (!rect) throw new Error("Missing effort rail");
        await page.touchscreen.tap(rect.x + (rect.width * index) / 3, rect.y + rect.height / 2);
      };
      await tapStop(1);
      await expectSaved(2, "medium", "中");
      await tapStop(2);
      await expectSaved(3, "high", "高");
      await expectTouchTarget(neon);
      await neon.tap();
      await expectTouchTarget(surface.getByRole("button", { name: "返回" }));
      await expect(search).toHaveValue("");
      await expectNoHorizontalDocumentOverflow(page);
      await search.fill("m-54");
      await checked.tap();
      await expect(surface).toHaveCount(0);
      await expect.poll(async () => (await updates(page)).length).toBe(4);
      const sent = await updates(page);
      expect(sent).toMatchObject([
        { modelId: "neon", reasoningEffort: "high" },
        { modelId: "neon", reasoningEffort: "medium" },
        { modelId: "neon", reasoningEffort: "high" },
        { modelId: models[55].id },
      ]);
      expect(sent[3]).not.toHaveProperty("reasoningEffort");
    },
  );
}
