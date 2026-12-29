import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { loadConfig, saveLoginTarget } from "./common/config.js";
import { loadIdentity, relayTarget, saveIdentity } from "./common/device-identity.js";
import { tryAcquireFileLock } from "./common/file-lock.js";
import { pairDevice } from "./common/pair-device.js";
import { PROFILE_NAME, PROXY_ID_PATH, RUN_DIR, SERVICE_CONTROL_PATH } from "./common/paths.js";
import { requestRelayAuthReload } from "./common/service-control.js";
import { proxyOsName } from "./serve/relay-connection.js";
import { getProxyName } from "./serve/service-files.js";

function openBrowser(url: string): void {
  const command =
    process.platform === "darwin"
      ? "open"
      : process.platform === "win32"
        ? "rundll32.exe"
        : "xdg-open";
  const args = process.platform === "win32" ? ["url.dll,FileProtocolHandler", url] : [url];
  const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true });
  child.once("error", () => console.warn("Open the approval link manually in your browser."));
  child.unref();
}

function currentProxyId(): string | undefined {
  try {
    return readFileSync(PROXY_ID_PATH, "utf8").trim() || undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export async function runLogin(options: {
  relayUrl?: string;
  relayName?: string;
  name?: string;
  timeout: number;
  open: boolean;
}): Promise<void> {
  if (!Number.isSafeInteger(options.timeout) || options.timeout < 1 || options.timeout > 86400) {
    throw new Error("--timeout must be an integer between 1 and 86400 seconds");
  }
  const url = options.relayUrl ?? loadConfig({ relayName: options.relayName }).relayUrl;
  if (!url)
    throw new Error(
      "Specify a Relay URL, for example dev-anywhere login https://relay.example.com",
    );
  const target = relayTarget(url);
  const lock = tryAcquireFileLock(join(RUN_DIR, "login.lock"));
  if (!lock) throw new Error("A login is already running for this profile");
  try {
    const existing = loadIdentity(dirname(PROXY_ID_PATH), target.ws);
    const identity = await pairDevice({
      relayUrl: target.ws,
      existing,
      requestedProxyId: existing?.proxyId ?? currentProxyId(),
      deviceName: options.name?.trim() || getProxyName(),
      osName: proxyOsName() ?? process.platform,
      timeoutMs: options.timeout * 1000,
      onPending({ approvalUrl, code }) {
        console.log(`Open this link to approve the device:\n${approvalUrl}`);
        console.log(`Verify that both screens show the same code: ${code}`);
        if (options.open) openBrowser(approvalUrl);
      },
    });
    saveIdentity(PROXY_ID_PATH, identity);
    const name = options.relayUrl
      ? saveLoginTarget(target.ws, options.relayName)
      : options.relayName;
    const selected = name ? " --relay " + name : "";
    console.log(`Paired ${identity.proxyId} with ${target.http} (profile ${PROFILE_NAME}).`);
    try {
      const reloaded = await requestRelayAuthReload(SERVICE_CONTROL_PATH, {
        proxyId: identity.proxyId,
        relayKey: target.relayKey,
      });
      if (reloaded) console.log("The running Proxy is reconnecting with its new identity.");
      else if (reloaded === false)
        console.warn(
          `The running Proxy uses a different Relay or proxy ID. Its sessions were left running. To switch, run dev-anywhere --profile ${PROFILE_NAME} serve restart${selected}`,
        );
      else console.log(`Start with dev-anywhere --profile ${PROFILE_NAME} serve start${selected}`);
    } catch {
      console.warn(
        "Identity saved. The running Proxy could not reload it. Restart the service when convenient.",
      );
    }
  } finally {
    lock.release();
  }
}
