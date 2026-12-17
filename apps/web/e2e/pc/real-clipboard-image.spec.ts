import { execFile } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, test, type Download, type Locator, type Page } from "@playwright/test";
import {
  requireE2ERelayRestartConfig,
  type E2ERelayRestartConfig,
} from "../fixtures/real-backend-config";
import { openCreateAgentSessionDialog, selectAgentCli } from "../helpers";

const enabled = process.env.DEV_ANYWHERE_REAL_CLIPBOARD_IMAGE_SMOKE === "1";
const proxyName = "DEV Anywhere Clipboard Smoke";
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const fixtureRoot = resolve(repoRoot, "apps/web/e2e/fixtures");
const jsonFixture = resolve(fixtureRoot, "json-worker-chaos-agent.mjs");
const ptyFixture = resolve(fixtureRoot, "local-pty-chaos-agent.mjs");
const smokeRoot =
  process.env.DEV_ANYWHERE_REAL_CLIPBOARD_IMAGE_CWD ?? "/tmp/dev-anywhere-chaos/clipboard-image";
const execFileAsync = promisify(execFile);
const pngBytes = [
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 4, 0, 0,
  0, 181, 28, 12, 2, 0, 0, 0, 11, 73, 68, 65, 84, 120, 218, 99, 252, 255, 31, 0, 3, 3, 2, 0, 239,
  191, 167, 219, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
];

test.setTimeout(120_000);

type ImagePasteDispatchResult = {
  defaultPrevented: boolean;
  canceled: boolean;
};

async function run(command: string, args: string[], env: NodeJS.ProcessEnv = {}): Promise<void> {
  await execFileAsync(command, args, {
    cwd: repoRoot,
    timeout: 45_000,
    env: { ...process.env, ...env },
  });
}

async function restartRelay(config: E2ERelayRestartConfig): Promise<void> {
  await run("bash", [
    "scripts/dev/relay-restart.sh",
    "--relay-port",
    config.relayPort,
    "--log-dir",
    config.logDir,
  ]);
}

async function restartProxyWithFixtures(config: E2ERelayRestartConfig): Promise<void> {
  const args = [
    "--filter",
    "@dev-anywhere/proxy",
    "run",
    "dev",
    "--",
    "--profile",
    config.profile,
    "serve",
    "restart",
  ];
  if (config.relay) args.push("--relay", config.relay);
  await run("pnpm", args, {
    INIT_CWD: repoRoot,
    DEV_ANYWHERE_PROXY_NAME: proxyName,
    CLAUDE_BIN: jsonFixture,
    CODEX_BIN: ptyFixture,
  });
  await waitForProxyRelayConnected(config);
}

async function restartNormalProxyProfile(config: E2ERelayRestartConfig): Promise<void> {
  const args = [
    "--filter",
    "@dev-anywhere/proxy",
    "run",
    "dev",
    "--",
    "--profile",
    config.profile,
    "serve",
    "restart",
  ];
  if (config.relay) args.push("--relay", config.relay);
  await run("pnpm", args, { INIT_CWD: repoRoot });
}

async function waitForProxyRelayConnected(config: E2ERelayRestartConfig): Promise<void> {
  for (let i = 0; i < 60; i += 1) {
    const { stdout } = await execFileAsync(
      "pnpm",
      [
        "--filter",
        "@dev-anywhere/proxy",
        "run",
        "dev",
        "--",
        "--profile",
        config.profile,
        "serve",
        "status",
      ],
      {
        cwd: repoRoot,
        timeout: 10_000,
        env: { ...process.env, INIT_CWD: repoRoot },
      },
    ).catch((err: unknown) => ({ stdout: String(err) }));
    if (stdout.includes("Relay:   connected")) return;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("proxy serve did not connect to relay");
}

async function selectFirstProxy(page: Page): Promise<void> {
  await page.goto("/#/sessions");
  const switcher = page.locator('[data-slot="proxy-switcher-trigger"]').first();
  await expect(switcher).toBeVisible({ timeout: 30_000 });
  await switcher.click();

  const proxy = page
    .locator('[data-slot="proxy-item"][data-online="true"]:visible')
    .filter({ hasText: proxyName });
  await expect(proxy).toBeVisible({ timeout: 30_000 });
  await proxy.click();
}

async function createSession(
  page: Page,
  options: { mode: "json" | "pty"; provider?: "claude" | "codex"; cwd: string },
): Promise<string> {
  await selectFirstProxy(page);
  await openCreateAgentSessionDialog(page);
  await page.getByLabel("工作目录", { exact: true }).fill(options.cwd);
  await page.getByRole("heading", { name: "新建会话" }).click();

  if (options.mode === "json") {
    await page
      .getByLabel("交互方式")
      .getByRole("button", { name: /聊天模式/ })
      .click();
  } else {
    await page
      .getByLabel("交互方式")
      .getByRole("button", { name: /终端模式/ })
      .click();
  }

  if (options.provider === "codex") {
    await selectAgentCli(page, "Codex");
  }

  await page
    .getByRole("dialog", { name: "新建会话" })
    .getByRole("button", { name: "创建" })
    .click();

  await expect(page).toHaveURL(new RegExp(`/chat/[^?]+\\?mode=${options.mode}`), {
    timeout: 30_000,
  });
  const sessionId = new URL(page.url()).hash.match(/\/chat\/([^?]+)/)?.[1];
  expect(sessionId).toBeTruthy();
  return sessionId!;
}

async function terminateSession(page: Page, sessionId: string): Promise<void> {
  await page.goto("/#/sessions");
  const row = page.locator(`[data-slot="session-row"][data-session-id="${sessionId}"]:visible`);
  if ((await row.count()) === 0) return;
  await row.locator('[data-slot="session-row-menu-trigger"]').click();
  await page.locator('[data-slot="session-row-terminate-item"]').click();
  await page.locator('[data-slot="session-termination-confirm"]').click();
  await expect(row).toHaveCount(0, { timeout: 15_000 });
}

async function dispatchImagePaste(target: Locator): Promise<ImagePasteDispatchResult> {
  return target.evaluate((node, bytes) => {
    const file = new File([new Uint8Array(bytes)], "shot.png", { type: "image/png" });
    const data = new DataTransfer();
    data.items.add(file);
    const event = new ClipboardEvent("paste", {
      bubbles: true,
      cancelable: true,
      clipboardData: data,
    });
    const canceled = !node.dispatchEvent(event);
    return {
      defaultPrevented: event.defaultPrevented,
      canceled,
    };
  }, pngBytes);
}

function activePtyEntry(page: Page, sessionId: string): Locator {
  return page.locator(
    `[data-slot="pty-keepalive-entry"][data-session-id="${sessionId}"][data-active="true"]`,
  );
}

async function expectActivePtyReady(page: Page, sessionId: string): Promise<Locator> {
  const entry = activePtyEntry(page, sessionId);
  await expect(entry).toBeVisible({ timeout: 20_000 });
  const view = entry.locator('[data-slot="chat-pty-view"]');
  await expect(view).toBeVisible({ timeout: 20_000 });
  // A mounted xterm can still reject paste until its PTY subscription is ready.
  await expect(view).toHaveAttribute("data-connection-ready", "true", { timeout: 20_000 });
  await expect(entry.locator('[data-slot="pty-host"] .xterm')).toBeVisible({ timeout: 20_000 });
  await expect
    .poll(
      async () =>
        entry.locator('[data-slot="pty-host"]').evaluate((host) => {
          const screen = host.querySelector<HTMLElement>(".xterm-screen");
          const textarea = host.querySelector<HTMLTextAreaElement>(
            'textarea[aria-label="Terminal input"]',
          );
          if (!screen || !textarea) return false;
          return screen.clientWidth > 0 && screen.clientHeight > 0;
        }),
      { timeout: 20_000 },
    )
    .toBeTruthy();
  await expect
    .poll(
      async () =>
        page.evaluate(() => {
          const runtime = (
            window as typeof window & {
              __devAnywhereRelayRuntime?: {
                wsManagerRef?: { isConnected?: () => boolean } | null;
                relayClientRef?: { getBoundProxyId?: () => string | null } | null;
              };
            }
          ).__devAnywhereRelayRuntime;
          return {
            connected: Boolean(runtime?.wsManagerRef?.isConnected?.()),
            boundProxyId: runtime?.relayClientRef?.getBoundProxyId?.() ?? null,
          };
        }),
      { timeout: 20_000 },
    )
    .toEqual(
      expect.objectContaining({
        connected: true,
        boundProxyId: expect.any(String),
      }),
    );
  return entry;
}

function proxyDataRoot(config: E2ERelayRestartConfig): string {
  const appRoot = join(homedir(), ".dev-anywhere");
  return config.profile === "default"
    ? join(appRoot, "data")
    : join(appRoot, "profiles", config.profile, "data");
}

// 粘贴图片在根目录，普通文件在每次上传独立的子目录。
function uploadRoot(): string {
  return join(tmpdir(), "dev-anywhere");
}

function snapshotUploadRoot(): Set<string> {
  const root = uploadRoot();
  if (!existsSync(root)) return new Set();
  return new Set(readdirSync(root));
}

async function waitForNewUploadedFile(
  before: Set<string>,
  prefix: "up-" | "paste-",
  expected: string,
): Promise<string> {
  const root = uploadRoot();
  for (let i = 0; i < 80; i += 1) {
    if (existsSync(root)) {
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (before.has(entry.name) || !entry.name.startsWith(prefix)) continue;
        if (prefix === "paste-" && entry.isFile() && entry.name.endsWith(expected))
          return join(root, entry.name);
        if (prefix === "up-" && entry.isDirectory() && /^up-[\w-]{24}$/u.test(entry.name)) {
          const path = join(root, entry.name, expected);
          if (existsSync(path)) return path;
        }
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`uploaded ${prefix}*${expected} not found under ${root}`);
}

function expectUploadedBytes(path: string, expected: number[] | Buffer): void {
  expect([...readFileSync(path)]).toEqual([...expected]);
}

function cleanupSessionData(config: E2ERelayRestartConfig, sessionId: string): void {
  rmSync(join(proxyDataRoot(config), sessionId), { recursive: true, force: true });
}

function cleanupUploadedFile(path: string | undefined): void {
  if (!path) return;
  rmSync(path, { force: true });
  const folder = dirname(path);
  if (dirname(folder) === uploadRoot() && /^up-[\w-]{24}$/u.test(basename(folder)))
    rmdirSync(folder);
}

async function terminalText(page: Page, sessionId: string): Promise<string> {
  return page.evaluate((id) => window.__ccTest?.pty.serialize(id) ?? "", sessionId);
}

function compactTerminalText(text: string): string {
  return text.replace(/\s+/g, "");
}

async function previewJsonImagePath(page: Page, imagePath: string): Promise<void> {
  await page.locator('[data-slot="send-button"][data-variant="send"]').click();
  await expect(page.locator('[data-slot="image-preview-links"]')).toHaveCount(0);
  const previewLink = page
    .locator('[data-slot="inline-image-preview-link"]', { hasText: imagePath })
    .first();
  await expect(previewLink).toBeVisible({ timeout: 20_000 });
  await previewLink.click();
  await expect(page.locator('[data-slot="image-preview-dialog"]')).toBeVisible();
  await expect(page.locator('[data-slot="image-preview-img"]')).toHaveAttribute(
    "data-loaded",
    "true",
    { timeout: 20_000 },
  );
  await expect(page.locator('[data-slot="image-preview-meta"]')).toContainText("图片已加载");
  await page.keyboard.press("Escape");
}

async function readDownload(download: Download): Promise<Buffer> {
  const stream = await download.createReadStream();
  if (!stream) throw new Error("download stream unavailable");
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

async function expectDecodedFixtureImage(image: Locator): Promise<void> {
  await expect(image).toBeVisible();
  await expect
    .poll(
      () =>
        image.evaluate((element: HTMLImageElement) => ({
          width: element.naturalWidth,
          height: element.naturalHeight,
        })),
      { timeout: 20_000 },
    )
    .toEqual({ width: 96, height: 64 });
}

async function downloadJsonFilePath(page: Page, filePath: string): Promise<Download> {
  const input = page.getByLabel("输入聊天消息");
  await input.fill(`download ${filePath}`);
  await page.locator('[data-slot="send-button"][data-variant="send"]').click();
  await expect(page.locator('[data-slot="file-download-links"]')).toHaveCount(0);
  const downloadLink = page
    .locator('[data-slot="inline-file-download-link"]', { hasText: filePath })
    .first();
  await expect(downloadLink).toBeVisible({ timeout: 20_000 });
  const downloadPromise = page.waitForEvent("download");
  await downloadLink.click();
  return downloadPromise;
}

test.describe("real clipboard image chain", () => {
  test.describe.configure({ mode: "serial" });
  test.skip(!enabled, "set DEV_ANYWHERE_REAL_CLIPBOARD_IMAGE_SMOKE=1 to run real relay/proxy");

  let backendConfig: E2ERelayRestartConfig | undefined;

  test.beforeAll(async () => {
    backendConfig = requireE2ERelayRestartConfig();
    await restartRelay(backendConfig);
    await restartProxyWithFixtures(backendConfig);
  });

  test.afterAll(async () => {
    if (backendConfig) {
      await restartNormalProxyProfile(backendConfig).catch(() => undefined);
    }
  });

  test("uploads JSON and PTY pasted images through real relay/proxy and writes real files", async ({
    page,
  }) => {
    const config = backendConfig ?? requireE2ERelayRestartConfig();
    const jsonCwd = join(smokeRoot, `json-${Date.now()}`);
    const ptyCwd = join(smokeRoot, `pty-${Date.now()}`);
    mkdirSync(jsonCwd, { recursive: true });
    mkdirSync(ptyCwd, { recursive: true });
    writeFileSync(join(jsonCwd, ".gitignore"), "node_modules/\n");
    writeFileSync(join(ptyCwd, ".gitignore"), "node_modules/\n");

    let jsonSessionId: string | undefined;
    let ptySessionId: string | undefined;
    let jsonUpload: string | undefined;
    let ptyUpload: string | undefined;

    try {
      jsonSessionId = await createSession(page, { mode: "json", cwd: jsonCwd });
      await expect(page.locator('[data-slot="input-bar"][data-mode="json"]')).toBeVisible({
        timeout: 20_000,
      });
      const input = page.getByLabel("输入聊天消息");
      await input.fill("inspect ");
      const jsonBefore = snapshotUploadRoot();
      expect(await dispatchImagePaste(input)).toMatchObject({ defaultPrevented: true });

      jsonUpload = await waitForNewUploadedFile(jsonBefore, "paste-", ".png");
      expectUploadedBytes(jsonUpload, pngBytes);
      // 文件落 tmp 绝对路径, 不再相对 cwd, 不再追加 user .gitignore (commit 55ad4c4f)。
      await expect(page.locator('[data-slot="input-image-attachment"]')).toBeVisible();
      await expect(page.getByRole("img", { name: "shot.png" })).toBeVisible();
      await expect(input).toHaveValue("inspect ");
      await expect(input).not.toHaveValue(new RegExp(jsonUpload));
      await previewJsonImagePath(page, jsonUpload);

      ptySessionId = await createSession(page, { mode: "pty", provider: "codex", cwd: ptyCwd });
      await expect(page.locator('[data-slot="chat-pty-view"]')).toBeVisible({ timeout: 20_000 });
      const ptyEntry = await expectActivePtyReady(page, ptySessionId);
      const ptyTerminal = ptyEntry.locator('[data-slot="pty-terminal"]');
      await ptyTerminal.click();
      const ptyBefore = snapshotUploadRoot();
      expect(await dispatchImagePaste(ptyTerminal)).toMatchObject({ defaultPrevented: true });

      ptyUpload = await waitForNewUploadedFile(ptyBefore, "paste-", ".png");
      expectUploadedBytes(ptyUpload, pngBytes);
      const visiblePtyNameFragment = basename(ptyUpload).split("-").at(-1) ?? basename(ptyUpload);
      await expect
        .poll(async () => compactTerminalText(await terminalText(page, ptySessionId!)), {
          timeout: 20_000,
        })
        .toContain(visiblePtyNameFragment);
    } finally {
      cleanupUploadedFile(jsonUpload);
      cleanupUploadedFile(ptyUpload);
      if (jsonSessionId) {
        await terminateSession(page, jsonSessionId).catch(() => undefined);
        cleanupSessionData(config, jsonSessionId);
      }
      rmSync(jsonCwd, { recursive: true, force: true });
      if (ptySessionId) {
        await terminateSession(page, ptySessionId).catch(() => undefined);
        cleanupSessionData(config, ptySessionId);
      }
      rmSync(ptyCwd, { recursive: true, force: true });
    }
  });

  test("PTY chat menu uploads picked file and inserts the @<path> token", async ({ page }) => {
    const config = backendConfig ?? requireE2ERelayRestartConfig();
    const ptyCwd = join(smokeRoot, `pty-file-${Date.now()}`);
    mkdirSync(ptyCwd, { recursive: true });
    writeFileSync(join(ptyCwd, ".gitignore"), "node_modules/\n");
    let ptySessionId: string | undefined;
    let uploadedAbs: string | undefined;
    try {
      ptySessionId = await createSession(page, { mode: "pty", provider: "codex", cwd: ptyCwd });
      await expectActivePtyReady(page, ptySessionId);
      // A visible terminal can precede its worker handshake; wait for actual PTY output
      // before bypassing the file picker and submitting a file immediately.
      await expect
        .poll(() => terminalText(page, ptySessionId!), { timeout: 20_000 })
        .toContain("DEV Anywhere local PTY ready");

      // setInputFiles 直接打到 hidden input,绕过 Radix Portal 在 e2e 下的 pointer 不稳定。
      // 真实链路: input.change → relay.uploadFile → proxy 落盘 → "@<path> " sendRaw。
      const fileBytes = Buffer.from("hello dev-anywhere\n", "utf-8");
      const id = Date.now();
      const fileName = `笔记 ${id}@附件.txt`;
      const before = snapshotUploadRoot();
      await page
        .locator('input[data-slot="chat-menu-upload-file-input"]')
        .setInputFiles({ name: fileName, mimeType: "text/plain", buffer: fileBytes });

      uploadedAbs = await waitForNewUploadedFile(before, "up-", `笔记_${id}_附件.txt`);
      expectUploadedBytes(uploadedAbs, fileBytes);

      // 等到 xterm 回放出 @<path>, 证明终端 stdin 收到了 mention 文本
      await expect
        .poll(async () => compactTerminalText(await terminalText(page, ptySessionId!)), {
          timeout: 20_000,
        })
        .toContain(`@${uploadedAbs}`.replace(/\s+/g, ""));
    } finally {
      cleanupUploadedFile(uploadedAbs);
      if (ptySessionId) {
        await terminateSession(page, ptySessionId).catch(() => undefined);
        cleanupSessionData(config, ptySessionId);
      }
      rmSync(ptyCwd, { recursive: true, force: true });
    }
  });

  for (const { extension, mimeType, route } of [
    { extension: "heic", mimeType: "image/heic", route: "relay" },
    { extension: "bmp", mimeType: "image/bmp", route: "relay" },
    { extension: "heic", mimeType: "image/heic", route: "direct" },
    { extension: "bmp", mimeType: "image/bmp", route: "direct" },
  ]) {
    test(`previews and uploads ${extension.toUpperCase()} over ${route} without changing the original bytes`, async ({
      page,
    }, testInfo) => {
      const config = backendConfig ?? requireE2ERelayRestartConfig();
      const jsonCwd = join(smokeRoot, `json-${extension}-${Date.now()}`);
      const fileBytes = readFileSync(join(fixtureRoot, `media/quadrants.${extension}`));
      const filePath = join(jsonCwd, `four-colors.${extension}`);
      mkdirSync(jsonCwd, { recursive: true });
      writeFileSync(filePath, fileBytes);
      let jsonSessionId: string | undefined;
      let uploadedAbs: string | undefined;

      try {
        if (route === "relay") {
          await page.addInitScript(() => {
            Object.defineProperty(window, "RTCPeerConnection", { value: undefined });
          });
        }
        jsonSessionId = await createSession(page, { mode: "json", cwd: jsonCwd });
        if (route === "direct") {
          await page.evaluate(async () => {
            await navigator.serviceWorker.register("/direct-download-sw.js");
            await navigator.serviceWorker.ready;
          });
          await page.waitForFunction(
            () =>
              navigator.serviceWorker.controller !== null &&
              Reflect.get(window, "__devAnywhereRelayRuntime")?.relayClientRef?.fileDirect.ready ===
                true,
          );
        }
        const input = page.getByLabel("输入聊天消息");
        await expect(input).toBeVisible({ timeout: 20_000 });

        // This path exists only on the development machine: no HTTP or Relay mocks.
        const requests: string[] = [];
        page.on("request", (request) => {
          if (/\/api\/remote-(files|uploads)\//.test(request.url()))
            requests.push(request.method());
        });
        const inlineResponse =
          route === "relay"
            ? page.waitForResponse(
                (response) =>
                  new URL(response.url()).pathname.startsWith("/api/remote-files/") &&
                  response.status() === 200 &&
                  response.headers()["content-type"]?.startsWith(mimeType) === true,
              )
            : undefined;
        await input.fill(`inspect @${filePath}`);
        await page.locator('[data-slot="send-button"][data-variant="send"]').click();
        const thumbnail = page.locator('[data-slot="user-image-attachment"]').last();
        await expectDecodedFixtureImage(thumbnail.locator("img"));
        if (inlineResponse) expect(await (await inlineResponse).body()).toEqual(fileBytes);
        else expect(requests).toEqual([]);
        await thumbnail.click();

        const preview = page.locator('[data-slot="image-preview-img"]');
        await expect(preview).toHaveAttribute("data-loaded", "true", { timeout: 20_000 });
        await expectDecodedFixtureImage(preview);
        await testInfo.attach(`real-${extension}-preview`, {
          body: await page.locator('[data-slot="image-preview-dialog"]').screenshot(),
          contentType: "image/png",
        });
        const beforeDownload = requests.slice();
        const downloadPromise = page.waitForEvent("download");
        await page.locator('[data-slot="image-preview-download"]').click();
        const download = await downloadPromise;
        expect(download.suggestedFilename()).toBe(basename(filePath));
        expect(await readDownload(download)).toEqual(fileBytes);
        expect(new URL(download.url()).protocol).toBe("blob:");
        expect(requests).toEqual(beforeDownload);
        await page.keyboard.press("Escape");

        const before = snapshotUploadRoot();
        const uploadName = `uploaded-four-colors-${route}.${extension}`;
        await input.fill("inspect uploaded image");
        await page.locator('input[data-slot="input-attach-file-input"]').setInputFiles({
          name: uploadName,
          mimeType,
          buffer: fileBytes,
        });
        uploadedAbs = await waitForNewUploadedFile(before, "up-", uploadName);
        expectUploadedBytes(uploadedAbs, fileBytes);
        await expectDecodedFixtureImage(
          page.locator('[data-slot="input-image-attachment-preview"]'),
        );
        await expect(input).toHaveValue("inspect uploaded image");
        await page.locator('[data-slot="send-button"][data-variant="send"]').click();
        await expect(page.locator('[data-slot="user-image-attachment"]')).toHaveCount(2);
        await expectDecodedFixtureImage(thumbnail.locator("img"));
        await thumbnail.click();
        await expect(preview).toHaveAttribute("data-loaded", "true", { timeout: 20_000 });
        await expectDecodedFixtureImage(preview);
        if (route === "direct") expect(requests).toEqual([]);
        await page.keyboard.press("Escape");
      } finally {
        cleanupUploadedFile(uploadedAbs);
        if (jsonSessionId) {
          await terminateSession(page, jsonSessionId).catch(() => undefined);
          cleanupSessionData(config, jsonSessionId);
        }
        rmSync(jsonCwd, { recursive: true, force: true });
      }
    });
  }

  test("downloads JSON inline file paths through real relay/proxy HTTP streaming", async ({
    page,
  }) => {
    const config = backendConfig ?? requireE2ERelayRestartConfig();
    const jsonCwd = join(smokeRoot, `json-download-${Date.now()}`);
    mkdirSync(jsonCwd, { recursive: true });
    writeFileSync(join(jsonCwd, ".gitignore"), "node_modules\n");
    const fileBytes = Buffer.from("download through relay streaming\n", "utf-8");
    const filePath = join(jsonCwd, `artifact-${Date.now()}.txt`);
    writeFileSync(filePath, fileBytes);
    let jsonSessionId: string | undefined;
    try {
      jsonSessionId = await createSession(page, { mode: "json", cwd: jsonCwd });
      await expect(page.locator('[data-slot="input-bar"][data-mode="json"]')).toBeVisible({
        timeout: 20_000,
      });

      const download = await downloadJsonFilePath(page, filePath);
      expect(download.suggestedFilename()).toBe(basename(filePath));
      expect(await readDownload(download)).toEqual(fileBytes);
    } finally {
      if (jsonSessionId) {
        await terminateSession(page, jsonSessionId).catch(() => undefined);
        cleanupSessionData(config, jsonSessionId);
      }
      rmSync(jsonCwd, { recursive: true, force: true });
    }
  });
});
