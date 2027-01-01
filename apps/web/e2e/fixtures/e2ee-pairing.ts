import { spawn } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Browser } from "@playwright/test";
import type { LocalRuntime } from "./local-runtime";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const PROXY_DIST = join(REPO_ROOT, "apps/proxy/dist/index.js");

export async function pairLocalRuntimeViaBrowser(
  browser: Browser,
  runtime: Pick<LocalRuntime, "relayHttpUrl" | "relayPort" | "profileName" | "profileHome">,
  webBaseUrl: string,
): Promise<void> {
  const login = spawn(
    process.execPath,
    [PROXY_DIST, "--profile", runtime.profileName, "login", runtime.relayHttpUrl, "--no-open"],
    {
      cwd: REPO_ROOT,
      env: { ...process.env, HOME: runtime.profileHome },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let output = "";
  let approvalUrl: string | null = null;
  let resolveUrl!: (url: string) => void;
  let rejectUrl!: (error: Error) => void;
  const urlPromise = new Promise<string>((yes, no) => {
    resolveUrl = yes;
    rejectUrl = no;
  });
  const loginExit = new Promise<void>((yes, no) => {
    login.once("error", no);
    login.once("exit", (code, signal) => {
      if (code === 0) yes();
      else {
        const error = new Error(`proxy login failed (${code ?? signal}): ${output}`);
        rejectUrl(error);
        no(error);
      }
    });
  });

  const handleChunk = (chunk: Buffer) => {
    output += chunk.toString("utf8");
    if (approvalUrl) return;
    const match = output.match(/http:\/\/(?:localhost|127\.0\.0\.1):\d+\/#\/pair\/[^\s]+/);
    if (match) {
      approvalUrl = match[0].replace(/^http:\/\/(?:localhost|127\.0\.0\.1):\d+/, webBaseUrl);
      resolveUrl(approvalUrl);
    }
  };
  login.stdout.on("data", handleChunk);
  login.stderr.on("data", handleChunk);

  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    const link = await urlPromise;
    const page = await context.newPage();
    await page.goto(link, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.getByRole("button", { name: "批准" }).click({ timeout: 30_000 });
    await page.getByText("已批准配对。").waitFor({ timeout: 15_000 });
    await loginExit;
  } catch (error) {
    if (login.exitCode === null) login.kill("SIGTERM");
    throw error;
  } finally {
    await context.close().catch(() => undefined);
  }

  // Wait for the running Proxy daemon to reload its new identity and reconnect.
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const res = await fetch(`${runtime.relayHttpUrl}/api/proxies`).catch(() => null);
    if (res?.ok) {
      const data = (await res.json()) as Array<{ online?: boolean; authMode?: string }>;
      if (Array.isArray(data) && data.some((p) => p.online !== false)) return;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error("Paired proxy did not reconnect to Relay within 15s");
}
