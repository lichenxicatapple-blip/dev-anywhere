// L4 mobile spec 的 Playwright fixture: 通过 CDP 挂到 Android emu 的 Chrome 上.
// 入口前置: scripts/test/mobile.sh 已建 adb forward tcp:9222 -> chrome_devtools_remote.
import { chromium, type Browser, type Page } from "@playwright/test";
import { test as base } from "@playwright/test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const CDP_ENDPOINT = process.env.MOBILE_CDP_ENDPOINT ?? "http://127.0.0.1:9222";
const VITE_BASE_URL = process.env.MOBILE_VITE_BASE_URL ?? "http://127.0.0.1:5174";
const execFileAsync = promisify(execFile);
const MOBILE_NETWORK_ERROR =
  /(?:net::ERR_(?:EMPTY_RESPONSE|SOCKET_NOT_CONNECTED|CONNECTION_REFUSED)|chrome-error:\/\/chromewebdata)/;

function adbSerialArgs(): string[] {
  return process.env.ANDROID_SERIAL ? ["-s", process.env.ANDROID_SERIAL] : [];
}

async function restoreAdbReverse(): Promise<void> {
  const serialArgs = adbSerialArgs();
  const vitePort = new URL(VITE_BASE_URL).port || "5174";
  const relayPort = process.env.TIER_MOBILE_RELAY_PORT ?? "6100";
  await execFileAsync("adb", [...serialArgs, "reverse", `tcp:${vitePort}`, `tcp:${vitePort}`]);
  await execFileAsync("adb", [...serialArgs, "reverse", `tcp:${relayPort}`, `tcp:${relayPort}`]);
}

export async function backgroundAndroidChrome(): Promise<void> {
  await execFileAsync("adb", [...adbSerialArgs(), "shell", "input", "keyevent", "KEYCODE_HOME"]);
}

export async function foregroundAndroidChrome(): Promise<void> {
  await execFileAsync("adb", [
    ...adbSerialArgs(),
    "shell",
    "am",
    "start",
    "-W",
    "-n",
    "com.android.chrome/com.google.android.apps.chrome.Main",
  ]);
}

export async function isAndroidChromeForeground(): Promise<boolean> {
  const { stdout } = await execFileAsync(
    "adb",
    [...adbSerialArgs(), "shell", "dumpsys", "activity", "activities"],
    { encoding: "utf8" },
  );
  const resumedActivity = stdout.match(/topResumedActivity=.*$/m)?.[0] ?? "";
  return resumedActivity.includes("com.android.chrome/");
}

function isMobileNetworkError(error: unknown): boolean {
  return MOBILE_NETWORK_ERROR.test(error instanceof Error ? error.message : String(error));
}

async function isChromeNetworkErrorPage(page: Page): Promise<boolean> {
  return page
    .evaluate(() => {
      if (document.documentURI.startsWith("chrome-error://")) return true;
      if (document.querySelector("#main-frame-error, .interstitial-wrapper")) return true;
      const text = document.body?.innerText ?? "";
      return /(?:ERR_(?:EMPTY_RESPONSE|SOCKET_NOT_CONNECTED|CONNECTION_REFUSED)|No internet connection)/i.test(
        text,
      );
    })
    .catch(() => page.url().startsWith("chrome-error://"));
}

async function waitForFailedNavigationToSettle(page: Page): Promise<void> {
  await page.waitForLoadState("domcontentloaded", { timeout: 2_000 }).catch(() => {});
  await page.waitForTimeout(250);
}

async function navigateWithTransportRecovery<T>(
  page: Page,
  navigate: (attempt: number) => Promise<T>,
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const result = await navigate(attempt);
      if (!(await isChromeNetworkErrorPage(page))) return result;
      lastError = new Error("Android Chrome loaded chrome-error://chromewebdata/");
    } catch (error) {
      if (!isMobileNetworkError(error)) throw error;
      lastError = error;
    }

    if (attempt === 2) throw lastError;
    await restoreAdbReverse();
    // Chrome may still be committing its native offline page when Playwright's
    // navigation rejects. Let that commit finish before starting the retry.
    await waitForFailedNavigationToSettle(page);
  }
  throw lastError;
}

function installNavigationTransportRecovery(page: Page): void {
  const originalGoto = page.goto.bind(page);
  const originalReload = page.reload.bind(page);

  page.goto = ((...args: Parameters<Page["goto"]>) =>
    navigateWithTransportRecovery(page, async () => {
      return originalGoto(...args);
    })) as Page["goto"];

  page.reload = ((...args: Parameters<Page["reload"]>) => {
    const targetUrl = page.url();
    const options = args[0];
    return navigateWithTransportRecovery(page, async (attempt) => {
      return attempt === 0 ? originalReload(...args) : originalGoto(targetUrl, options);
    });
  }) as Page["reload"];
}

interface MobileWorkerFixtures {
  emuBrowser: Browser;
  emuPage: Page;
}

// Recover a closed CDP target only during fixture setup, before a test installs its routes.
async function openMobilePage(browser: Browser, url: string): Promise<Page> {
  let page: Page | undefined;
  for (let attempt = 0; ; attempt++) {
    try {
      if (!browser.isConnected()) browser = await chromium.connectOverCDP(CDP_ENDPOINT);
      if (!page || page.isClosed()) {
        const context = browser.contexts()[0];
        if (!context) throw new Error("Android Chrome has no default browser context");
        page =
          context.pages().find((candidate) => !candidate.isClosed()) ?? (await context.newPage());
        installNavigationTransportRecovery(page);
        await page.waitForLoadState("domcontentloaded", { timeout: 10_000 }).catch(() => {});
      }
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 20_000 });
      await page.waitForFunction(
        () => {
          const root = document.querySelector("#root");
          return root !== null && root.childElementCount > 0;
        },
        undefined,
        { timeout: 10_000 },
      );
      return page;
    } catch (err) {
      if (attempt === 2) throw err;
      if (!browser.isConnected() || page?.isClosed()) page = undefined;
      await new Promise((r) => setTimeout(r, 800));
    }
  }
}

export const test = base.extend<Record<never, never>, MobileWorkerFixtures>({
  // 整个 worker 复用一个 browser 连接, 减少 CDP attach 抖动.
  emuBrowser: [
    async ({}, use) => {
      const browser = await chromium.connectOverCDP(CDP_ENDPOINT);
      const disconnected = () =>
        console.error("[mobile] CDP disconnected", new Date().toISOString());
      browser.on("disconnected", disconnected);
      try {
        await use(browser);
      } finally {
        browser.off("disconnected", disconnected);
      }
      // The Android Chrome instance is owned by scripts/test/mobile.sh. Closing the
      // CDP-connected Browser from Playwright can hang or tear down the device-side
      // DevTools socket after a timed-out test, which makes retries connect to a
      // dead endpoint. Let the worker process drop the websocket; the script
      // replaces the page target before each spec file.
    },
    { scope: "worker" },
  ],

  // emuPage 是 worker scope 共享同一个 page. Android Chrome over CDP 的三条限制
  // 决定了这种实现方式:
  // 1. Target.createBrowserContext 失败, 不能 newContext 隔离;
  // 2. page.close 在 emu 上不会从 chrome 删 tab (CDP 会标 page object closed,
  //    但 emu chrome 里的实际 tab 仍保留, 多次 newPage 会让 chrome 里 tab 单调累积);
  // 3. addInitScript 没有 unregister API, 跨 spec 共用 page 时多次 install 会让
  //    fake relay 的 init script 重复叠加.
  //
  // 跨 spec file 隔离: scripts/test/mobile.sh 在每个 spec file 前创建新标签页并关闭旧标签页。
  // 同一 spec 内共用该页，各用例通过 setupPtyChat 或 installFakeRelay 初始化。
  emuPage: [
    async ({ emuBrowser }, use) => {
      const page = await openMobilePage(emuBrowser, VITE_BASE_URL);
      // A new Chrome tab preserves origin storage from the previous spec.
      await page.evaluate(() => {
        localStorage.clear();
        sessionStorage.clear();
      });
      await use(page);
    },
    { scope: "worker" },
  ],
});

export { expect } from "@playwright/test";
export const mobileBaseUrl = VITE_BASE_URL;
