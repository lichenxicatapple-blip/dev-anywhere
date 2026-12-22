import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { xmlString } from "../../common/autostart-definition.js";

export const toolEnv = { PATH: "/usr/bin:/bin", HOME: process.env.HOME };

// "print" may contain an entire login environment. Only managername needs stdout.
function launchctl(args: string[], timeout: number, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const proc = spawn("/bin/launchctl", args, {
      env: toolEnv,
      stdio: ["ignore", args[0] === "managername" ? "pipe" : "ignore", "ignore"],
      timeout,
      killSignal: "SIGKILL",
    });
    let name = "";
    proc.stdout?.on("data", (bytes) => {
      name += bytes.toString();
    });
    // Wait for close before rolling back a bootstrap that may already have
    // registered its label with launchd.
    const cancel = () => proc.kill("SIGKILL");
    signal?.addEventListener("abort", cancel, { once: true });
    proc.once("error", () => reject(new Error("launchctl unavailable")));
    proc.once("close", (code) => {
      signal?.removeEventListener("abort", cancel);
      if (code === 0 && !signal?.aborted) resolve(name.trim());
      else reject(new Error("launchctl failed"));
    });
  });
}

let detection: Promise<boolean> | undefined;
export function needsAquaBridge(): Promise<boolean> {
  if (process.platform !== "darwin") return Promise.resolve(false);
  detection ??= launchctl(["managername"], 2000).then(
    (name) => name !== "" && name !== "Aqua",
    () => false,
  );
  return detection;
}

export async function hasAquaSession(uid: number, signal?: AbortSignal) {
  return launchctl(["print", "gui/" + uid], 2000, signal).then(
    () => true,
    () => false,
  );
}

type LaunchOptions = {
  labelPrefix: string;
  programArguments: string[];
  env: typeof toolEnv;
  signal: AbortSignal;
};

// Only the existing per-user GUI domain is eligible. Never create a login
// session, switch UIDs or install a persistent service.
export async function launchInAquaGui({
  labelPrefix,
  programArguments,
  env,
  signal,
}: LaunchOptions) {
  signal.throwIfAborted();
  const uid = process.getuid?.();
  if (
    process.platform !== "darwin" ||
    uid === undefined ||
    !/^[a-z0-9.-]+$/iu.test(labelPrefix) ||
    !programArguments[0]?.startsWith("/")
  )
    throw new Error("Invalid GUI launch");
  const domain = "gui/" + uid;
  const label = labelPrefix + "." + randomBytes(16).toString("hex");
  const args = programArguments
    .map((value) => "<string>" + xmlString(value) + "</string>")
    .join("");
  // Project only the two tool variables, never serialize process.env.
  const environment =
    "<key>PATH</key><string>" +
    xmlString(env.PATH) +
    "</string>" +
    (env.HOME ? "<key>HOME</key><string>" + xmlString(env.HOME) + "</string>" : "");
  const xml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<plist version="1.0"><dict>',
    "<key>Label</key><string>" + label + "</string>",
    "<key>ProgramArguments</key><array>" + args + "</array>",
    "<key>EnvironmentVariables</key><dict>" + environment + "</dict>",
    "<key>LimitLoadToSessionType</key><string>Aqua</string>",
    "<key>RunAtLoad</key><true/>",
    "<key>KeepAlive</key><false/>",
    "<key>StandardOutPath</key><string>/dev/null</string>",
    "<key>StandardErrorPath</key><string>/dev/null</string>",
    "</dict></plist>",
  ].join("\n");
  const dir = mkdtempSync(join(realpathSync("/tmp"), "da-gui-"));
  const file = join(dir, label + ".plist");
  let retiring: Promise<void> | undefined;
  const bootout = () =>
    (retiring ??= launchctl(["bootout", domain + "/" + label], 3000).then(
      () => {},
      () => {},
    ));
  try {
    try {
      chmodSync(dir, 0o700);
      writeFileSync(file, xml, { mode: 0o600, flag: "wx" });
      await launchctl(["bootstrap", domain, file], 5000, signal);
      signal.throwIfAborted();
    } finally {
      // Once launchd has read the file, only its unique label is needed.
      rmSync(dir, { recursive: true, force: true });
    }
    return { bootout, label };
  } catch {
    // Never reuse the cancelled launch signal for cleanup.
    await bootout();
    throw new Error("Desktop GUI launch failed");
  }
}
