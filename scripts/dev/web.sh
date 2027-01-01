#!/usr/bin/env bash
# Start only the Web dev server and point its relay proxy at a selected backend.
# This does not start, stop, or restart any local proxy daemon.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
HOST="127.0.0.1"
PORT=""
RELAY_NAME=""
TARGET=""
ENABLE_HTTPS=0

usage() {
  cat >&2 <<'EOF'
usage:
  scripts/dev/web.sh --relay <name> --port <port> [--host <addr>] [--https]
  scripts/dev/web.sh --target <relay-url> --port <port> [--host <addr>] [--https]

Examples:
  pnpm dev:web -- --relay local --port 5173
  pnpm dev:web -- --relay local --port 5173 --host 0.0.0.0 --https
  pnpm dev:web -- --relay cloud --port 5174

The script starts Vite only. It never restarts or switches a proxy daemon.
EOF
}

while [[ "$#" -gt 0 ]]; do
  case "$1" in
    --)
      shift
      ;;
    --relay)
      RELAY_NAME="${2:-}"
      if [[ -z "$RELAY_NAME" ]]; then
        echo "ERROR: missing value for --relay" >&2
        exit 2
      fi
      shift 2
      ;;
    --relay=*)
      RELAY_NAME="${1#--relay=}"
      shift
      ;;
    --target)
      TARGET="${2:-}"
      if [[ -z "$TARGET" ]]; then
        echo "ERROR: missing value for --target" >&2
        exit 2
      fi
      shift 2
      ;;
    --target=*)
      TARGET="${1#--target=}"
      shift
      ;;
    --port)
      PORT="${2:-}"
      if [[ -z "$PORT" ]]; then
        echo "ERROR: missing value for --port" >&2
        exit 2
      fi
      shift 2
      ;;
    --port=*)
      PORT="${1#--port=}"
      shift
      ;;
    --host)
      HOST="${2:-}"
      if [[ -z "$HOST" ]]; then
        echo "ERROR: missing value for --host" >&2
        exit 2
      fi
      shift 2
      ;;
    --host=*)
      HOST="${1#--host=}"
      shift
      ;;
    --https)
      ENABLE_HTTPS=1
      shift
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      echo "ERROR: unknown argument: $1" >&2
      usage
      exit 2
      ;;
  esac
done

normalize_http_url() {
  local url="$1"
  url="${url%/}"
  url="${url/#wss:/https:}"
  url="${url/#ws:/http:}"
  printf '%s\n' "$url"
}

read_relay_url_from_config() {
  node - "$1" <<'NODE'
const { readFileSync } = require("node:fs");
const { homedir } = require("node:os");
const path = `${homedir()}/.dev-anywhere/config.json`;
const relayName = process.argv[2];
try {
  const config = JSON.parse(readFileSync(path, "utf-8"));
  const relayUrl = config.relays?.[relayName]?.url;
  if (!relayUrl) {
    console.error(`Missing relays.${relayName}.url in ${path}`);
    process.exit(2);
  }
  process.stdout.write(relayUrl);
} catch (err) {
  console.error(`Failed to read ${path}: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(2);
}
NODE
}

if [[ -n "$TARGET" && -n "$RELAY_NAME" ]]; then
  echo "ERROR: use either --relay or --target, not both" >&2
  usage
  exit 2
fi

if [[ -z "$TARGET" ]]; then
  if [[ -z "$RELAY_NAME" ]]; then
    echo "ERROR: missing --relay <name> or --target <relay-url>" >&2
    usage
    exit 2
  fi
  TARGET="$(read_relay_url_from_config "$RELAY_NAME")"
fi

TARGET="$(normalize_http_url "$TARGET")"

if [[ -z "$PORT" ]]; then
  echo "ERROR: missing --port" >&2
  usage
  exit 2
fi

if ! [[ "$PORT" =~ ^[0-9]+$ ]]; then
  echo "ERROR: --port must be a number" >&2
  exit 2
fi

pick_free_port() {
  local candidate="$1"
  while lsof -nP -iTCP:"$candidate" -sTCP:LISTEN >/dev/null 2>&1; do
    candidate=$((candidate + 1))
  done
  printf '%s\n' "$candidate"
}

PORT="$(pick_free_port "$PORT")"

WEB_SCHEME="http"
WEB_CERT_PATH="${DEV_ANYWHERE_WEB_HTTPS_CERT:-}"
WEB_KEY_PATH="${DEV_ANYWHERE_WEB_HTTPS_KEY:-}"
WEB_CA_PATH="${DEV_ANYWHERE_WEB_HTTPS_CA:-}"
WEB_CERT_METHOD=""
if [[ "$ENABLE_HTTPS" == "1" || -n "$WEB_CERT_PATH" || -n "$WEB_KEY_PATH" ]]; then
  WEB_SCHEME="https"
  if [[ -z "$WEB_CERT_PATH" && -z "$WEB_KEY_PATH" ]]; then
    cert_json="$(node "$ROOT/scripts/lib/dev-https.mjs" ensure)"
    WEB_CERT_PATH="$(printf '%s' "$cert_json" | node -e 'const d = JSON.parse(require("node:fs").readFileSync(0,"utf8")); process.stdout.write(d.cert);')"
    WEB_KEY_PATH="$(printf '%s' "$cert_json" | node -e 'const d = JSON.parse(require("node:fs").readFileSync(0,"utf8")); process.stdout.write(d.key);')"
    WEB_CA_PATH="$(printf '%s' "$cert_json" | node -e 'const d = JSON.parse(require("node:fs").readFileSync(0,"utf8")); process.stdout.write(d.ca ?? "");')"
    WEB_CERT_METHOD="$(printf '%s' "$cert_json" | node -e 'const d = JSON.parse(require("node:fs").readFileSync(0,"utf8")); process.stdout.write(d.method);')"
  elif [[ -z "$WEB_CERT_PATH" || -z "$WEB_KEY_PATH" ]]; then
    echo "ERROR: DEV_ANYWHERE_WEB_HTTPS_CERT and DEV_ANYWHERE_WEB_HTTPS_KEY must be set together" >&2
    exit 2
  fi
fi

LAN_IP=""
if [[ "$HOST" == "0.0.0.0" || "$HOST" == "::" ]]; then
  LAN_IP="$(node "$ROOT/scripts/lib/dev-https.mjs" lan-ip 2>/dev/null || true)"
fi

echo "=== DEV Anywhere web dev ==="
echo "Web:           $WEB_SCHEME://$HOST:$PORT"
if [[ -n "$LAN_IP" ]]; then
  echo "Phone:         $WEB_SCHEME://$LAN_IP:$PORT"
fi
echo "Relay:         ${RELAY_NAME:-custom}"
echo "Relay target:  $TARGET"
echo "Proxy daemon:  untouched"
echo "Proxy profile: unaffected"
if [[ "$WEB_SCHEME" == "https" && "$WEB_CERT_METHOD" == "local-ca" ]]; then
  echo "Cert:          local CA (run pnpm dev:cert for one-time trust instructions)"
fi

cd "$ROOT/apps/web"
WEB_ENV=(DEV_ANYWHERE_WEB_RELAY_TARGET="$TARGET")
if [[ "$WEB_SCHEME" == "https" ]]; then
  WEB_ENV+=(
    DEV_ANYWHERE_WEB_HTTPS_CERT="$WEB_CERT_PATH"
    DEV_ANYWHERE_WEB_HTTPS_KEY="$WEB_KEY_PATH"
  )
  if [[ -n "$WEB_CA_PATH" ]]; then
    WEB_ENV+=(DEV_ANYWHERE_WEB_HTTPS_CA="$WEB_CA_PATH")
  fi
fi
exec env "${WEB_ENV[@]}" "$ROOT/apps/web/node_modules/.bin/vite" \
  --host "$HOST" \
  --port "$PORT"
