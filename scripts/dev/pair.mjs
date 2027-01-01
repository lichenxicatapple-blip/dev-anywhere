#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import https from "node:https";
import http from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { detectLanIpv4 } from "../lib/dev-https.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

function parseArgs(args) {
  const opts = { relayPort: 3100, webPort: 5173, open: true };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--") continue;
    if (arg === "--profile") opts.profile = args[++i];
    else if (arg.startsWith("--profile=")) opts.profile = arg.slice("--profile=".length);
    else if (arg === "--relay-port") opts.relayPort = Number(args[++i]);
    else if (arg.startsWith("--relay-port="))
      opts.relayPort = Number(arg.slice("--relay-port=".length));
    else if (arg === "--web-port") opts.webPort = Number(args[++i]);
    else if (arg.startsWith("--web-port=")) opts.webPort = Number(arg.slice("--web-port=".length));
    else if (arg === "--https") opts.scheme = "https";
    else if (arg === "--http") opts.scheme = "http";
    else if (arg === "--no-open") opts.open = false;
    else if (arg === "--name") opts.name = args[++i];
    else if (arg === "-h" || arg === "--help") {
      console.log(
        "Usage: pnpm dev:pair -- [--profile <name>] [--relay-port 3100] [--web-port 5173] [--https|--http] [--no-open] [--name <label>]",
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (
    !Number.isInteger(opts.relayPort) ||
    opts.relayPort < 1 ||
    opts.relayPort > 65535 ||
    !Number.isInteger(opts.webPort) ||
    opts.webPort < 1 ||
    opts.webPort > 65535
  ) {
    throw new Error("Ports must be integers between 1 and 65535");
  }
  return opts;
}

function probePort(scheme, port) {
  return new Promise((resolve) => {
    const mod = scheme === "https" ? https : http;
    const req = mod.request(
      {
        hostname: "127.0.0.1",
        port,
        path: "/",
        method: "GET",
        timeout: 800,
        rejectUnauthorized: false,
      },
      (res) => {
        res.resume();
        resolve((res.statusCode ?? 500) < 500);
      },
    );
    req.on("error", () => resolve(false));
    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
    req.end();
  });
}

function openBrowser(url) {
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

export function rewriteApprovalUrl(line, relayPort, webOrigin, lanOrigin) {
  const pattern = new RegExp(`http://(?:localhost|127\\.0\\.0\\.1):${relayPort}/#/pair/([^\\s]+)`);
  const match = line.match(pattern);
  if (!match) return { line, url: null, lanUrl: null };
  const suffix = `/#/pair/${match[1]}`;
  const url = `${webOrigin}${suffix}`;
  const lanUrl = lanOrigin ? `${lanOrigin}${suffix}` : null;
  return { line: line.replace(match[0], url), url, lanUrl };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const relayUrl = `http://localhost:${opts.relayPort}`;
  if (!opts.profile) {
    const raw = execFileSync(
      process.execPath,
      [
        join(ROOT, "scripts/lib/resolve-dev-profile.mjs"),
        "--relay-url",
        `ws://localhost:${opts.relayPort}`,
        "--json",
      ],
      { encoding: "utf8" },
    );
    opts.profile = JSON.parse(raw).profile;
  }
  if (!opts.profile || opts.profile === "default") {
    throw new Error(
      `Refusing to run dev:pair on profile "${opts.profile || ""}". Pass an isolated local profile (for example --profile local).`,
    );
  }
  const scheme = opts.scheme ?? ((await probePort("https", opts.webPort)) ? "https" : "http");
  const webOrigin = `${scheme}://localhost:${opts.webPort}`;
  const lanIp = scheme === "https" ? detectLanIpv4() : null;
  const lanOrigin = lanIp ? `${scheme}://${lanIp}:${opts.webPort}` : null;

  const loginArgs = [
    "--filter",
    "@dev-anywhere/proxy",
    "run",
    "dev",
    "--",
    "--profile",
    opts.profile,
    "login",
    relayUrl,
    "--no-open",
  ];
  if (opts.name) loginArgs.push("--name", opts.name);

  console.log(`Pairing local profile "${opts.profile}" with ${relayUrl} via ${webOrigin} ...`);
  const child = spawn("pnpm", loginArgs, {
    cwd: ROOT,
    detached: process.platform !== "win32",
    env: { ...process.env, INIT_CWD: ROOT },
    stdio: ["inherit", "pipe", "inherit"],
  });

  const forwardSignal = (signal) => {
    if (!child.pid) return;
    try {
      if (process.platform !== "win32") process.kill(-child.pid, signal);
      else child.kill(signal);
    } catch {
      // Child already exited.
    }
  };
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => forwardSignal(signal));
  }

  let buffer = "";
  let opened = false;
  const handleLine = (rawLine) => {
    const { line, url, lanUrl } = rewriteApprovalUrl(rawLine, opts.relayPort, webOrigin, lanOrigin);
    console.log(line);
    if (lanUrl) {
      console.log(`Or approve on phone (same Wi-Fi):\n${lanUrl}`);
    }
    if (url && opts.open && !opened) {
      opened = true;
      openBrowser(url);
    }
  };

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, idx).replace(/\r$/u, "");
      buffer = buffer.slice(idx + 1);
      handleLine(line);
    }
  });
  child.stdout.on("end", () => {
    if (buffer) handleLine(buffer.replace(/\r$/u, ""));
  });
  child.on("error", (error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
  child.on("exit", (code, signal) => {
    process.exitCode = code ?? (signal ? 1 : 0);
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(`ERROR: ${error.message}`);
    process.exitCode = 1;
  });
}
