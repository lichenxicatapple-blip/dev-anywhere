#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, networkInterfaces } from "node:os";
import { join } from "node:path";

export const DEFAULT_CERT_DIR = join(homedir(), ".dev-anywhere", "dev-certs");
const META_FILE = "meta.json";
const CERT_FILE = "cert.pem";
const KEY_FILE = "key.pem";
const CA_CERT_FILE = "rootCA.pem";
const CA_KEY_FILE = "rootCA-key.pem";
const CERT_DAYS = 365;
const CA_DAYS = 3650;
const RENEW_BEFORE_SECONDS = 24 * 60 * 60;

export function detectLanIpv4(interfaces = networkInterfaces()) {
  const candidates = [];
  for (const [name, list] of Object.entries(interfaces)) {
    if (!list) continue;
    for (const entry of list) {
      const family = typeof entry.family === "string" ? entry.family : String(entry.family);
      if (family !== "IPv4" || entry.internal) continue;
      if (entry.address.startsWith("169.254.")) continue;
      candidates.push({ name, address: entry.address });
    }
  }
  const preferred =
    candidates.find((item) => /^en0$|^eth0$|^wlan0$/u.test(item.name)) ??
    candidates.find((item) => /^en\d+$|^wl/u.test(item.name)) ??
    candidates[0];
  return preferred?.address ?? null;
}

function hasCommand(cmd) {
  try {
    execFileSync(cmd, ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function normalizeHosts(ips = []) {
  const unique = new Set(["localhost", "127.0.0.1", "::1"]);
  for (const raw of ips) {
    const value = String(raw || "").trim();
    if (value) unique.add(value);
  }
  return [...unique];
}

function isIpv4OrIpv6(host) {
  return host.includes(":") || /^\d{1,3}(?:\.\d{1,3}){3}$/u.test(host);
}

function certValidFor(certPath) {
  try {
    execFileSync(
      "openssl",
      ["x509", "-checkend", String(RENEW_BEFORE_SECONDS), "-noout", "-in", certPath],
      { stdio: "ignore" },
    );
    return true;
  } catch {
    return false;
  }
}

function canReuseCert(certPath, keyPath, metaPath, hosts, method, caCertPath, checkExpiry) {
  if (!existsSync(certPath) || !existsSync(keyPath) || !existsSync(metaPath)) return false;
  let meta;
  try {
    meta = JSON.parse(readFileSync(metaPath, "utf8"));
  } catch {
    return false;
  }
  if (meta.method !== method || !Array.isArray(meta.hosts)) return false;
  if (method === "local-ca" && (!caCertPath || !existsSync(caCertPath))) return false;
  const covered = new Set(meta.hosts);
  if (hosts.some((host) => !covered.has(host))) return false;
  if (checkExpiry) {
    if (!certValidFor(certPath)) return false;
    if (method === "local-ca" && !certValidFor(caCertPath)) return false;
    return true;
  }
  const ageMs = Date.now() - Number(meta.createdAt ?? 0);
  return Number.isFinite(ageMs) && ageMs >= 0 && ageMs < (CERT_DAYS - 1) * 24 * 60 * 60 * 1000;
}

function ensureLocalRootCa(certDir) {
  const caCertPath = join(certDir, CA_CERT_FILE);
  const caKeyPath = join(certDir, CA_KEY_FILE);
  if (existsSync(caCertPath) && existsSync(caKeyPath) && certValidFor(caCertPath)) {
    return { caCertPath, caKeyPath, caCreated: false };
  }
  const tmpCaCert = `${caCertPath}.${process.pid}.tmp`;
  const tmpCaKey = `${caKeyPath}.${process.pid}.tmp`;
  try {
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-nodes",
        "-keyout",
        tmpCaKey,
        "-out",
        tmpCaCert,
        "-days",
        String(CA_DAYS),
        "-subj",
        "/CN=DEV Anywhere Local Dev CA",
        "-addext",
        "basicConstraints=critical,CA:TRUE,pathlen:0",
        "-addext",
        "keyUsage=critical,keyCertSign,cRLSign",
        "-addext",
        "subjectKeyIdentifier=hash",
      ],
      { stdio: "ignore" },
    );
    chmodSync(tmpCaKey, 0o600);
    chmodSync(tmpCaCert, 0o644);
    renameSync(tmpCaKey, caKeyPath);
    renameSync(tmpCaCert, caCertPath);
    return { caCertPath, caKeyPath, caCreated: true };
  } catch (error) {
    rmSync(tmpCaCert, { force: true });
    rmSync(tmpCaKey, { force: true });
    throw error;
  }
}

function mkcertCaCertPath() {
  try {
    const dir = execFileSync("mkcert", ["-CAROOT"], { encoding: "utf8" }).trim();
    const candidate = join(dir, "rootCA.pem");
    return existsSync(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

export function ensureDevHttpsCert({ certDir = DEFAULT_CERT_DIR, ips = [] } = {}) {
  const hosts = normalizeHosts(ips);
  mkdirSync(certDir, { recursive: true, mode: 0o700 });
  const certPath = join(certDir, CERT_FILE);
  const keyPath = join(certDir, KEY_FILE);
  const metaPath = join(certDir, META_FILE);
  const hasMkcert = hasCommand("mkcert");
  const hasOpenssl = hasCommand("openssl");

  if (!hasMkcert && !hasOpenssl) {
    throw new Error(
      "Neither mkcert nor openssl is installed. Install mkcert (recommended) or openssl to use --https.",
    );
  }

  const preferredMethod = hasMkcert ? "mkcert" : "local-ca";
  const existingCa =
    preferredMethod === "mkcert" ? mkcertCaCertPath() : join(certDir, CA_CERT_FILE);
  if (canReuseCert(certPath, keyPath, metaPath, hosts, preferredMethod, existingCa, hasOpenssl)) {
    return {
      cert: certPath,
      key: keyPath,
      ca: existingCa && existsSync(existingCa) ? existingCa : null,
      hosts,
      method: preferredMethod,
      reused: true,
    };
  }

  const tmpCert = `${certPath}.${process.pid}.tmp`;
  const tmpKey = `${keyPath}.${process.pid}.tmp`;
  const tmpCsr = `${certPath}.${process.pid}.csr`;
  const tmpExt = `${certPath}.${process.pid}.ext`;
  const tmpSrl = `${certPath}.${process.pid}.srl`;
  try {
    let caPath = null;
    if (hasMkcert) {
      execFileSync("mkcert", ["-cert-file", tmpCert, "-key-file", tmpKey, ...hosts], {
        stdio: "ignore",
      });
      caPath = mkcertCaCertPath();
    } else {
      const { caCertPath, caKeyPath } = ensureLocalRootCa(certDir);
      caPath = caCertPath;
      const san = hosts
        .map((host) => (isIpv4OrIpv6(host) ? `IP:${host}` : `DNS:${host}`))
        .join(",");
      writeFileSync(
        tmpExt,
        [
          "basicConstraints=CA:FALSE",
          "keyUsage=critical,digitalSignature",
          "extendedKeyUsage=serverAuth",
          "subjectKeyIdentifier=hash",
          "authorityKeyIdentifier=keyid,issuer",
          `subjectAltName=${san}`,
        ].join("\n") + "\n",
        { mode: 0o600 },
      );
      execFileSync(
        "openssl",
        [
          "req",
          "-newkey",
          "ec",
          "-pkeyopt",
          "ec_paramgen_curve:prime256v1",
          "-nodes",
          "-keyout",
          tmpKey,
          "-out",
          tmpCsr,
          "-subj",
          "/CN=DEV Anywhere Local Dev",
        ],
        { stdio: "ignore" },
      );
      execFileSync(
        "openssl",
        [
          "x509",
          "-req",
          "-in",
          tmpCsr,
          "-CA",
          caCertPath,
          "-CAkey",
          caKeyPath,
          "-CAcreateserial",
          "-CAserial",
          tmpSrl,
          "-out",
          tmpCert,
          "-days",
          String(CERT_DAYS),
          "-extfile",
          tmpExt,
        ],
        { stdio: "ignore" },
      );
    }
    chmodSync(tmpKey, 0o600);
    chmodSync(tmpCert, 0o644);
    renameSync(tmpKey, keyPath);
    renameSync(tmpCert, certPath);
    writeFileSync(
      metaPath,
      JSON.stringify({ hosts, method: preferredMethod, createdAt: Date.now() }, null, 2) + "\n",
      { mode: 0o600 },
    );
    return {
      cert: certPath,
      key: keyPath,
      ca: caPath,
      hosts,
      method: preferredMethod,
      reused: false,
    };
  } catch (error) {
    rmSync(tmpCert, { force: true });
    rmSync(tmpKey, { force: true });
    throw error;
  } finally {
    rmSync(tmpCsr, { force: true });
    rmSync(tmpExt, { force: true });
    rmSync(tmpSrl, { force: true });
  }
}

export function proxyIdentityPath(profileName, relayUrl, homeDir = homedir()) {
  const url = new URL(relayUrl);
  url.protocol = url.protocol === "http:" || url.protocol === "ws:" ? "ws:" : "wss:";
  const ws = url.href.replace(/\/+$/u, "");
  const relayKey = createHash("sha256").update(ws).digest("hex");
  const profileDir =
    profileName === "default"
      ? join(homeDir, ".dev-anywhere")
      : join(homeDir, ".dev-anywhere", "profiles", profileName);
  return join(profileDir, "identity", `${relayKey}.json`);
}

function parseCliArgs(args) {
  const opts = { ips: [] };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--dir") opts.dir = args[++i];
    else if (arg === "--ip") opts.ips.push(args[++i]);
    else if (arg === "--profile") opts.profile = args[++i];
    else if (arg === "--relay-url") opts.relayUrl = args[++i];
    else if (arg === "--web-port") opts.webPort = Number(args[++i]);
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

function printCertGuide(result, lanIp, webPort = 5173) {
  console.log(`Method: ${result.method}`);
  console.log(`Cert:   ${result.cert}`);
  console.log(`Key:    ${result.key}`);
  console.log(`SANs:   ${result.hosts.join(", ")}`);
  if (result.ca) {
    console.log(`CA:     ${result.ca}`);
    if (result.method === "local-ca") {
      if (process.platform === "darwin") {
        console.log("\nTrust once on macOS:");
        console.log(
          `  sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain "${result.ca}"`,
        );
      } else if (process.platform === "win32") {
        console.log("\nTrust once on Windows (Administrator):");
        console.log(`  certutil -addstore -f Root "${result.ca}"`);
      } else {
        console.log("\nTrust once on Linux (Debian/Ubuntu):");
        console.log(
          `  sudo cp "${result.ca}" /usr/local/share/ca-certificates/dev-anywhere-local.crt && sudo update-ca-certificates`,
        );
      }
      if (lanIp) {
        console.log(
          "\nTrust once on iPhone / Android (same Wi-Fi, while dev:restart --https runs):",
        );
        console.log(`  Open https://${lanIp}:${webPort}/__dev_anywhere_debug/root-ca.pem`);
        console.log(
          "  iOS: Install downloaded profile -> Settings > General > About > Certificate Trust Settings > enable full trust",
        );
        console.log(
          "  Android: Settings > Security > Encryption & credentials > Install CA certificate",
        );
      }
    }
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [command, ...rest] = process.argv.slice(2);
  if (command === "lan-ip") {
    const ip = detectLanIpv4();
    if (ip) process.stdout.write(ip);
  } else if (command === "ensure") {
    const opts = parseCliArgs(rest);
    const lanIp = detectLanIpv4();
    const ips = [...opts.ips, ...(lanIp ? [lanIp] : [])];
    const result = ensureDevHttpsCert({ certDir: opts.dir || DEFAULT_CERT_DIR, ips });
    process.stdout.write(JSON.stringify({ ...result, lanIp }));
  } else if (command === "info") {
    const opts = parseCliArgs(rest);
    const lanIp = detectLanIpv4();
    const ips = [...opts.ips, ...(lanIp ? [lanIp] : [])];
    const result = ensureDevHttpsCert({ certDir: opts.dir || DEFAULT_CERT_DIR, ips });
    printCertGuide(result, lanIp, opts.webPort || 5173);
  } else if (command === "identity-status") {
    const opts = parseCliArgs(rest);
    if (!opts.profile || !opts.relayUrl) {
      console.error("Usage: dev-https.mjs identity-status --profile <name> --relay-url <url>");
      process.exitCode = 2;
    } else {
      const path = proxyIdentityPath(opts.profile, opts.relayUrl);
      process.stdout.write(JSON.stringify({ paired: existsSync(path), path }));
    }
  } else {
    console.error("Usage: dev-https.mjs <lan-ip|ensure|info|identity-status> [options]");
    process.exitCode = 2;
  }
}
