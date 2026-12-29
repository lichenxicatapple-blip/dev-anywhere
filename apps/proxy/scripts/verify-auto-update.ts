import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocket } from "ws";
import {
  BrowserE2ee,
  decodeBinaryFrame,
  RELAY_CONTROL_PROTOCOL_VERSION,
} from "@dev-anywhere/shared";
import { spawnCommand } from "../src/common/command-launch.js";
import { saveIdentity } from "../src/common/device-identity.js";
import { localApprover } from "../src/common/local-pairing.js";
import { pairDevice } from "../src/common/pair-device.js";
import { buildProxyProfilePaths } from "../src/common/paths.js";
import { requestServiceControl } from "../src/common/service-control.js";
import { requestServiceHost } from "../src/common/service-host-control.js";
import { loadProxyRuntimeEnv } from "../src/common/runtime-env.js";
import { installAcceptanceService } from "./auto-update-service.js";

// Full native acceptance: packaged entrypoints, the real Relay, real npm installs, an OS
// service (or detached daemon), and an interactive shell. Only the retry interval is shortened;
// the packaged updater, npm, OS services and clock all run normally.
// A pre-pairing CLI cannot join a protected Relay. Pack the current source as the
// paired baseline and exercise two higher versions on the loopback registry only.
if (process.env.CI !== "true") throw new Error("Run on a disposable native CI host");
const mode = process.argv.includes("--daemon") ? "daemon" : "system";
const retryInitialMs = loadProxyRuntimeEnv().autoUpdateRetryInitialMs ?? 10_000;
const source = resolve(fileURLToPath(new URL("..", import.meta.url)));
const sourceVersion = JSON.parse(await readFile(join(source, "package.json"), "utf8"))
  .version as string;
const baselineVersion = sourceVersion;
const [major, minor, patch] = sourceVersion.split(".").map(Number);
const firstTargetVersion = `${major}.${minor}.${patch! + 1}`;
const retryTargetVersion = `${major}.${minor}.${patch! + 2}`;
const root = await mkdtemp(
  join(process.platform === "win32" ? (process.env.PUBLIC ?? tmpdir()) : "/tmp", "da-update-"),
);
// Both macOS modes share a runner. Give each its own short socket paths and
// config, including the baseline CLI, its postinstall and the system service.
const isolatedMac = process.platform === "darwin";
const runtimeHome = isolatedMac
  ? root
  : process.platform === "win32" && mode === "system"
    ? join(root, "account")
    : homedir();
const profile = `update-${randomUUID().slice(0, 8)}`;
const paths = buildProxyProfilePaths(runtimeHome, profile);
const prefix = join(root, "npm");
const packageRoot = join(
  prefix,
  ...(process.platform === "win32" ? [] : ["lib"]),
  "node_modules",
  "@dev-anywhere",
  "proxy",
);
const entry = join(packageRoot, "dist", "index.js");
const npm = join(dirname(process.execPath), process.platform === "win32" ? "npm.cmd" : "npm");
const originalConfig = existsSync(paths.configPath) ? await readFile(paths.configPath) : null;
const token = randomUUID();
const artifacts = new Map<
  string,
  { manifest: Record<string, unknown>; tar: Buffer; integrity: string }
>();
let blockTarball = false;
let blockedRequests = 0;
let relay: ChildProcess | undefined;
let client: WebSocket | undefined;
let service: Awaited<ReturnType<typeof installAcceptanceService>> | undefined;
let sessionId: string | undefined;
let originalWorkerPid: number | undefined;
let originalShellPid: number | undefined;
const shellState = randomUUID().replaceAll("-", "");
let proxyId: string | undefined;
let shellOutput = "";
let requestNumber = 0;
const messages: Array<Record<string, unknown>> = [];
const startedAt = Date.now();
const log = (event: string, details: unknown = {}) =>
  console.log(
    JSON.stringify({
      event,
      platform: process.platform,
      mode,
      elapsedMs: Date.now() - startedAt,
      ...(details as object),
    }),
  );
const registry = createServer((req, res) => {
  const url = new URL(req.url!, "http://localhost");
  const name = decodeURIComponent(url.pathname);
  const packageMatch = /^\/@dev-anywhere\/(proxy|relay)$/.exec(name);
  if (packageMatch) {
    const kind = packageMatch[1]!;
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Cache-Control", "no-store");
    res.end(
      JSON.stringify({
        name: `@dev-anywhere/${kind}`,
        "dist-tags": { latest: retryTargetVersion },
        versions: Object.fromEntries(
          [...artifacts]
            .filter(([key]) => key.startsWith(`${kind}-`))
            .map(([key, item]) => [
              item.manifest.version,
              {
                ...item.manifest,
                dist: { tarball: `${registryUrl}/${key}.tgz`, integrity: item.integrity },
              },
            ]),
        ),
      }),
    );
  } else if (/^\/(proxy|relay)-[\d.]+\.tgz$/.test(name)) {
    const key = name.slice(1, -".tgz".length);
    const artifact = artifacts.get(key);
    if (!artifact) {
      res.writeHead(404).end();
      return;
    }
    if (blockTarball && key === `proxy-${retryTargetVersion}`) {
      blockedRequests++;
      log("tarball_download_stalled", { request: blockedRequests });
      // Send a partial body and leave it open. npm must enforce its actual fetch timeout.
      res.writeHead(200, {
        "Content-Length": artifact.tar.length,
        "Content-Type": "application/octet-stream",
      });
      res.write(artifact.tar.subarray(0, 256));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/octet-stream" }).end(artifact.tar);
  } else {
    // Dependency metadata and tarballs remain the real public npm artifacts.
    res.writeHead(307, { Location: `https://registry.npmjs.org${req.url}` }).end();
  }
});
await new Promise<void>((done) => registry.listen(0, "127.0.0.1", done));
const registryAddress = registry.address();
assert(registryAddress && typeof registryAddress === "object");
const registryUrl = `http://127.0.0.1:${registryAddress.port}`;
const runtimeEnv = {
  ...(isolatedMac ? { HOME: runtimeHome } : {}),
  npm_config_prefix: prefix,
  npm_config_cache: join(root, "npm-cache"),
  npm_config_registry: registryUrl,
  DEV_ANYWHERE_KEEP_AWAKE_ON_AC: "0",
  DEV_ANYWHERE_AUTO_UPDATE_RETRY_INITIAL_MS: String(retryInitialMs),
};
const env = { ...process.env, ...runtimeEnv };
const environmentModule = join(root, "environment.mjs");
await writeFile(environmentModule, `Object.assign(process.env, ${JSON.stringify(runtimeEnv)});`);

async function command(command: string, args: string[], cwd = root) {
  return new Promise<string>((done, reject) => {
    const child = spawnCommand(command, args, {
      env,
      cwd,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout?.on("data", (data) => {
      output += data;
    });
    child.stderr?.on("data", (data) => {
      output += data;
    });
    child.once("error", reject);
    child.once("close", (code) =>
      code === 0
        ? done(output)
        : reject(new Error(`${command} ${args.join(" ")} (${code}):\n${output}`)),
    );
  });
}
async function waitFor<T>(
  description: string,
  probe: () => Promise<T> | T,
  timeout = 60000,
): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await probe();
    if (result) return result as NonNullable<T>;
    await delay(300);
  }
  throw new Error(`Timed out: ${description}`);
}
async function logs(prefix: string) {
  if (!existsSync(paths.logDir)) return [];
  const files = (await readdir(paths.logDir)).filter(
    (name) => name.startsWith(prefix + "-") && name.endsWith(".log"),
  );
  const records: Array<Record<string, unknown>> = [];
  for (const name of files)
    for (const line of (await readFile(join(paths.logDir, name), "utf8")).trim().split("\n")) {
      try {
        records.push(JSON.parse(line));
      } catch {
        /* An active writer can have an incomplete last line. */
      }
    }
  return records.sort((a, b) => Number(a.time) - Number(b.time));
}
async function status() {
  return requestServiceControl(paths.serviceControlPath, "status", 2000).catch(() => null);
}
async function pack(kind: "proxy" | "relay", version: string) {
  const packageSource = kind === "proxy" ? source : resolve(source, "../relay");
  const directory = join(root, `${kind}-${version}`);
  const manifest = JSON.parse(await readFile(join(packageSource, "package.json"), "utf8"));
  await mkdir(directory, { recursive: true });
  for (const name of manifest.files)
    await cp(join(packageSource, name), join(directory, name), { recursive: true });
  manifest.version = version;
  if (kind === "proxy") manifest.dependencies["@dev-anywhere/relay"] = version;
  delete manifest.devDependencies;
  delete manifest.scripts.prepack;
  delete manifest.scripts.prepublishOnly;
  await writeFile(join(directory, "package.json"), JSON.stringify(manifest));
  // npm pack seeds its content-addressed cache. Keep that cache away from the updater so
  // the failure exercise must actually download the tarball through the loopback registry.
  const output = JSON.parse(
    await command(
      npm,
      ["pack", "--ignore-scripts", "--json", "--cache", join(root, "pack-cache")],
      directory,
    ),
  );
  const tar = await readFile(join(directory, output[0].filename));
  artifacts.set(`${kind}-${version}`, {
    manifest,
    tar,
    integrity: `sha512-${createHash("sha512").update(tar).digest("base64")}`,
  });
  log("candidate_packed", {
    kind,
    version,
    sha256: createHash("sha256").update(tar).digest("hex"),
  });
}
async function stopRelay() {
  secure?.destroy();
  secure = undefined;
  client?.terminate();
  client = undefined;
  if (!relay || relay.exitCode !== null) return;
  const stopped = new Promise<void>((done) => relay!.once("close", () => done()));
  relay.kill();
  await stopped;
  relay = undefined;
}
let relayRoot: string;
let relayPort: number;
let browserHeaders: Record<string, string>;
let browserApprover: Awaited<ReturnType<typeof localApprover>>;
let secure: BrowserE2ee | undefined;
async function startRelay(version: string) {
  await stopRelay();
  const relayPrefix = join(root, "relay-runtime");
  await command(npm, [
    "install",
    "--prefix",
    relayPrefix,
    "--global=false",
    `@dev-anywhere/relay@${version}`,
    "--no-audit",
    "--no-fund",
  ]);
  relayRoot = join(relayPrefix, "node_modules", "@dev-anywhere", "relay");
  const script = join(root, "relay.mjs");
  await writeFile(
    script,
    `
import { createRelayServer } from ${JSON.stringify(pathToFileURL(join(relayRoot, "dist/server.js")).href)};
import { createRequire } from 'node:module';
const require = createRequire(${JSON.stringify(join(relayRoot, "package.json"))});
const server = createRelayServer({ logger: require('pino')({level:'error'}), clientToken:${JSON.stringify(token)},dataDir:${JSON.stringify(join(root, "relay-data"))},webAssetDir:false });
server.httpServer.listen(${relayPort},'127.0.0.1',()=>console.log('RELAY_READY'));
`,
  );
  relay = spawn(process.execPath, [script], {
    cwd: root,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let output = "";
  relay.stdout!.on("data", (data) => {
    output += data;
  });
  relay.stderr!.on("data", (data) => {
    output += data;
  });
  await waitFor("Relay ready", () => {
    if (relay?.exitCode !== null) throw new Error(`Relay exited: ${output}`);
    return output.includes("RELAY_READY");
  });
  log("relay_started", { version, pid: relay.pid });
}
function send(message: Record<string, unknown>) {
  assert(client?.readyState === WebSocket.OPEN && secure);
  assert(secure.send(JSON.stringify(message)), `E2EE rejected ${String(message.type)}`);
}
async function response(type: string, requestId?: string) {
  return waitFor(type, () =>
    messages.find(
      (item) => item.type === type && (requestId === undefined || item.requestId === requestId),
    ),
  );
}
async function connectBrowser() {
  const protocolVersion = RELAY_CONTROL_PROTOCOL_VERSION;
  secure?.destroy();
  messages.length = 0;
  const socket = new WebSocket(`ws://127.0.0.1:${relayPort}/client`, { headers: browserHeaders });
  client = socket;
  const tunnel = new BrowserE2ee({
    device: {
      deviceId: browserApprover.deviceId,
      networkId: browserApprover.networkId,
      required: true,
    },
    signer: async () => async (text) => browserApprover.sign(text),
    write: (data) => socket.send(data),
    fail: () => socket.close(4402, "e2ee_failed"),
    deliver: (data) => {
      if (typeof data !== "string") {
        const frame = decodeBinaryFrame(Buffer.from(data));
        if (frame && frame.sessionId === sessionId)
          shellOutput += Buffer.from(frame.data).toString("utf8");
      } else messages.push(JSON.parse(data));
    },
  });
  secure = tunnel;
  socket.on("error", (error) => log("client_socket_error", { error: String(error) }));
  socket.on("message", (data, binary) => {
    tunnel.receive(binary ? new Uint8Array(data as Buffer) : data.toString());
  });
  socket.on("close", () => tunnel.destroy());
  await waitFor("browser connection", () => socket.readyState === WebSocket.OPEN);
  send({
    type: "client_register",
    protocolVersion,
    clientId: profile,
    browserName: "Acceptance",
    osName: process.platform,
    deviceKind: "desktop",
  });
  const registered = await response("client_register_response");
  assert.equal(registered.protocolVersion, protocolVersion);
  if (registered.status !== "restored") {
    const requestId = `select-${++requestNumber}`;
    send({ type: "proxy_select", requestId, proxyId });
    assert.equal((await response("proxy_select_response", requestId)).success, true);
  }
}
async function checkShell(label: string) {
  const requestId = `snapshot-${++requestNumber}`;
  send({ type: "session_subscribe", sessionId, requestId });
  await response("session_snapshot", requestId);
  const marker = randomUUID().replaceAll("-", "");
  shellOutput = "";
  // Verify both the original shell PID and its in-memory variable. An echoed command,
  // replacement shell or merely restored session record cannot satisfy this assertion.
  const initialize = originalShellPid === undefined;
  send({
    type: "remote_input_raw",
    sessionId,
    data:
      process.platform === "win32"
        ? `${initialize ? `$global:daUpdateToken = '${shellState}'; ` : ""}Write-Output ('DA_STATE_' + $global:daUpdateToken + ':' + $PID + ':${marker}')\r`
        : `${initialize ? `DA_UPDATE_TOKEN='${shellState}'; ` : ""}printf 'DA_STATE_%s:%s:%s\\n' "$DA_UPDATE_TOKEN" "$$" '${marker}'\r`,
  });
  const match = await waitFor("original shell state and command output", () =>
    new RegExp(`DA_STATE_${shellState}:(\\d+):${marker}`).exec(shellOutput),
  );
  const shellPid = Number(match[1]);
  originalShellPid ??= shellPid;
  assert.equal(shellPid, originalShellPid, "Shell process was replaced");
  const sessions = JSON.parse(await readFile(paths.sessionsPath, "utf8"));
  const session = sessions.find((item: { id: string }) => item.id === sessionId);
  assert(session, "Original terminal session is missing");
  originalWorkerPid ??= session.pid;
  assert.equal(session.pid, originalWorkerPid, "Terminal worker was replaced");
  log("original_shell_responded", { label, sessionId, workerPid: originalWorkerPid, shellPid });
}
try {
  log("acceptance_started", { node: process.version, root, retryInitialMs });
  for (const version of [baselineVersion, firstTargetVersion, retryTargetVersion]) {
    await pack("relay", version);
    await pack("proxy", version);
  }
  // Install the baseline once. From this point target versions are installed only by Proxy.
  log("baseline_install", {
    output: await command(npm, [
      "install",
      "--global",
      `@dev-anywhere/proxy@${baselineVersion}`,
      "--no-audit",
      "--no-fund",
    ]),
  });
  const portServer = createServer();
  await new Promise<void>((done) => portServer.listen(0, "127.0.0.1", done));
  const address = portServer.address();
  assert(address && typeof address === "object");
  relayPort = address.port;
  await new Promise<void>((done, reject) =>
    portServer.close((error) => (error ? reject(error) : done())),
  );
  const config = originalConfig
    ? JSON.parse(originalConfig.toString())
    : { profiles: {}, relays: {} };
  config.autoUpdate = true;
  config.profiles[profile] = { relay: profile };
  const relayUrl = `ws://127.0.0.1:${relayPort}`;
  config.relays[profile] = { url: relayUrl };
  await mkdir(dirname(paths.configPath), { recursive: true });
  await writeFile(paths.configPath, JSON.stringify(config), { mode: 0o600 });
  await mkdir(join(root, "relay-data"), { recursive: true });
  await startRelay(baselineVersion);
  const approver = await localApprover(relayUrl, token);
  // Use the same browser session and the same on-disk device throughout both
  // Relay replacements. Losing the identity database must fail this acceptance.
  browserApprover = approver;
  browserHeaders = approver.headers;
  const identity = await pairDevice({
    relayUrl,
    deviceName: profile,
    osName: process.platform,
    timeoutMs: 30_000,
    onPending: approver.approve,
  });
  saveIdentity(paths.proxyIdPath, identity);
  log("baseline_paired", { proxyId: identity.proxyId });
  if (mode === "system")
    service = await installAcceptanceService({
      home: runtimeHome,
      profile,
      entry,
      environmentModule: pathToFileURL(environmentModule).href,
      root,
    });
  else
    log("daemon_start", {
      output: await command(process.execPath, [
        entry,
        "--profile",
        profile,
        "serve",
        "start",
        "--json",
      ]),
    });
  const baseline = await waitFor("baseline connected", async () => {
    const current = await status();
    return current?.state === "ready" &&
      current.info?.relay?.connected &&
      current.version === baselineVersion
      ? current
      : null;
  });
  proxyId = baseline.info!.relay!.proxyId;
  assert.equal(proxyId, identity.proxyId);
  const host =
    mode === "system"
      ? await requestServiceHost(paths.serviceHostPath, profile, { action: "probe" })
      : undefined;
  if (mode === "system") assert.equal(host?.status, "host");
  if (host?.status === "host") log("system_service_identity", service!.verifyHost(host.pid));
  log("baseline_connected", { daemonPid: baseline.pid, host, service: service?.label });
  await connectBrowser();
  send({
    type: "session_create",
    requestId: "create",
    kind: "terminal",
    mode: "pty",
    ...(process.platform === "win32" ? { shell: "powershell" } : {}),
    cols: 100,
    rows: 30,
  });
  const created = await response("session_create_response", "create");
  assert.equal(created.success, true, JSON.stringify(created));
  sessionId = String(created.sessionId);
  await checkShell("before-upgrade");
  await startRelay(firstTargetVersion);
  const updated = await waitFor(
    "first automatic upgrade",
    async () => {
      const current = await status();
      return current?.version === firstTargetVersion && current.info?.relay?.connected
        ? current
        : null;
    },
    6 * 60000,
  );
  assert.notEqual(updated.pid, baseline.pid);
  assert.equal((await command(process.execPath, [entry, "--version"])).trim(), firstTargetVersion);
  await connectBrowser();
  await checkShell("after-first-upgrade");
  log("automatic_upgrade_passed", {
    from: baselineVersion,
    to: firstTargetVersion,
    daemonPid: updated.pid,
  });
  const retired = (await readdir(dirname(packageRoot))).filter((name) =>
    name.startsWith(".proxy-"),
  );
  log("npm_retired_directories", {
    directories: retired.map((name) => ({
      name,
      manifestPresent: existsSync(join(dirname(packageRoot), name, "package.json")),
    })),
  });
  if (process.platform === "win32")
    assert(
      retired.length > 0,
      "Expected npm to retain binaries used by the original Windows terminal",
    );
  blockTarball = true;
  await startRelay(retryTargetVersion);
  const retry = await waitFor(
    "download failure and automatic retry scheduled",
    async () => (await logs("service")).find((item) => item.msg === "Proxy auto-update will retry"),
    7 * 60000,
  );
  assert.equal(retry.retryInMs, retryInitialMs, "The packaged updater ignored its retry interval");
  assert(blockedRequests > 0, "The updater did not attempt the real tarball download");
  const stillRunning = await status();
  assert.equal(stillRunning?.pid, updated.pid, "Download failure stopped the old daemon");
  assert.equal(stillRunning?.version, firstTargetVersion);
  assert.equal(
    (await command(process.execPath, [entry, "--version"])).trim(),
    firstTargetVersion,
    "The npm installation was not restored",
  );
  await connectBrowser();
  await checkShell("after-download-failure");
  blockTarball = false;
  log("failure_recovered_waiting_for_retry", { retry, blockedRequests });
  const recovered = await waitFor(
    "automatic retry succeeds",
    async () => {
      const current = await status();
      return current?.version === retryTargetVersion && current.info?.relay?.connected
        ? current
        : null;
    },
    retryInitialMs + 6 * 60000,
  );
  const retryStarted = (await logs("service")).find(
    (item) =>
      item.msg === "Starting Relay-directed Proxy auto-update" &&
      item.targetVersion === retryTargetVersion &&
      Number(item.time) > Number(retry.time),
  );
  assert(retryStarted, "The failed update did not start another runner automatically");
  const retryWaitMs = Number(retryStarted.time) - Number(retry.time);
  // Log timestamps use wall time; timer scheduling has millisecond-level clock granularity.
  // Keep the real-delay check without rejecting a 9,999 ms observation of a 10-second timer.
  assert(
    retryWaitMs >= retryInitialMs - 50,
    `Retry waited ${retryWaitMs} ms; expected ${retryInitialMs} ms with 50 ms clock tolerance`,
  );
  assert.notEqual(recovered.pid, updated.pid);
  assert.equal((await command(process.execPath, [entry, "--version"])).trim(), retryTargetVersion);
  client?.terminate();
  await connectBrowser();
  await checkShell("after-automatic-retry");
  if (mode === "system")
    assert.deepEqual(
      await requestServiceHost(paths.serviceHostPath, profile, { action: "probe" }),
      host,
      "System service host was replaced",
    );
  log("ACCEPTANCE_PASSED", {
    from: baselineVersion,
    to: retryTargetVersion,
    daemonPid: recovered.pid,
    originalWorkerPid,
    originalShellPid,
    retryInMs: retry.retryInMs,
    retryWaitMs,
  });
} catch (error) {
  for (const kind of ["service", "auto-update", "terminal"])
    for (const record of await logs(kind)) log(`diagnostic_${kind}`, record);
  throw error;
} finally {
  if (sessionId && client?.readyState === WebSocket.OPEN) {
    send({ type: "session_terminate", sessionId });
    await delay(1000);
  }
  if (service) await service.dispose();
  else if (existsSync(entry))
    await command(process.execPath, [entry, "--profile", profile, "serve", "stop", "--json"]).catch(
      (error) => log("cleanup_error", { error: String(error) }),
    );
  await stopRelay();
  registry.closeAllConnections();
  await new Promise<void>((done) => registry.close(() => done()));
  if (originalConfig) await writeFile(paths.configPath, originalConfig);
  else await rm(paths.configPath, { force: true });
  // Keep the diagnostics on the disposable runner for the workflow artifact upload.
  await mkdir(join(source, "../../artifacts/auto-update"), { recursive: true });
  if (existsSync(paths.logDir))
    await cp(
      paths.logDir,
      join(source, "../../artifacts/auto-update", `${process.platform}-${mode}`),
      { recursive: true, dereference: true },
    );
  await delay(6000);
  if (isolatedMac) {
    assert.equal(await status(), null, "macOS daemon survived cleanup");
    for (const pid of [originalWorkerPid, originalShellPid]) {
      if (pid) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    }
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
    assert(!existsSync(root), "macOS runtime home survived cleanup");
    log("cleanup_verified", { mode });
  } else {
    await rm(paths.profileDir, { recursive: true, force: true, maxRetries: 5 }).catch(
      () => undefined,
    );
    await rm(root, { recursive: true, force: true, maxRetries: 5 }).catch((error) =>
      log("retained_runner_files", { error: String(error) }),
    );
  }
}
