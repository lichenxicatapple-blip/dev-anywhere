#!/usr/bin/env bash
# Deploy dev-anywhere on a VPS using the pre-built Relay image from Aliyun ACR.
#
# The public installation entry point downloads this internal script and its helpers.
# Use the same online command to install or upgrade; no repository checkout is needed.
# Two modes:
#
#   1) Run from your laptop; auto-ssh into a remote VPS and deploy there:
#        curl -fsSL https://raw.githubusercontent.com/lichenxicatapple-blip/dev-anywhere/main/install.sh | bash -s -- --ssh user@vps-host <domain-or-public-ip>
#      Requires ssh-key access and, for non-root users, passwordless sudo.
#
#   2) Run directly on the VPS:
#        curl -fsSL https://raw.githubusercontent.com/lichenxicatapple-blip/dev-anywhere/main/install.sh | sudo bash -s -- <domain-or-public-ip>
#      When already logged in as root, omit sudo.
#
# Arguments:
#   public_host  — public DNS name pointing at the VPS, or its public IPv4 address.
#   proxy_token  — deprecated unused positional slot kept for CLI compatibility.
#   client_token — optional; a fresh RELAY_CLIENT_TOKEN is generated when omitted.
#
# Environment overrides:
#   REGISTRY_BASE — registry + namespace prefix for the image
#                   (default: Aliyun ACR personal instance bound to this project):
#                   crpi-ibzynlurwxb2ye5w.cn-guangzhou.personal.cr.aliyuncs.com/lichenxicatapple-blip
#                   To deploy from GHCR explicitly:
#                   REGISTRY_BASE=ghcr.io/lichenxicatapple-blip
#   IMAGE_TAG     — image tag to pull (default: latest).
#   DEV_ANYWHERE_RELAY_PORT — loopback relay port on the VPS (default: 3100).
#   DEV_ANYWHERE_PREVIEW_PORT — loopback preview port on the VPS (default: 3101).
#   DEV_ANYWHERE_PREVIEW_HTTPS_PORT — public fallback HTTPS port (default: 8443).
#
# Layout created on the VPS:
#   /opt/dev-anywhere/
#     ├─ docker-compose.yml
#     └─ .env                # RELAY_REQUIRE_DEVICE_AUTH=1 + RELAY_CLIENT_TOKEN, chmod 600
#
# Docker starts one loopback-only Relay service that serves the Web UI, HTTP API,
# files, voice endpoints, and WebSockets. Host nginx owns public 80/443 and
# terminates TLS, leaving the VPS free to host more services.
# Domain certificates use the host's regular Certbot state. Public-IP
# certificates use isolated state under /opt/dev-anywhere/certbot-ip so their
# short renewal cycle cannot contend with certificates for other sites.
#
set -euo pipefail

if ! declare -F render_dev_anywhere_compose >/dev/null 2>&1; then
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
  RENDER_LIB="$SCRIPT_DIR/../lib/install-relay-render.sh"
  if [ -f "$RENDER_LIB" ]; then
    # shellcheck source=scripts/lib/install-relay-render.sh
    source "$RENDER_LIB"
  fi
fi

# --ssh mode: feed this very script over stdin to a remote bash.
if [ "${1:-}" = "--ssh" ]; then
  shift
  SSH_HOST="${1:?Usage: install.sh --ssh <ssh-host> <domain-or-public-ip> [proxy_token] [client_token]}"
  PUBLIC_HOST_ARG="${2:?Usage: install.sh --ssh <ssh-host> <domain-or-public-ip> [proxy_token] [client_token]}"
  PROXY_TOKEN_ARG="${3:-}"
  CLIENT_TOKEN_ARG="${4:-}"
  if [[ "$SSH_HOST" == -* ]]; then
    echo "error: SSH host must not start with '-'" >&2
    exit 1
  fi
  SELF_PATH="${BASH_SOURCE[0]}"
  if [ ! -f "$SELF_PATH" ]; then
    echo "error: --ssh mode needs the script on disk (can't pipe from curl)" >&2
    exit 1
  fi
  SELF_DIR="$(cd "$(dirname "$SELF_PATH")" && pwd)"
  RENDER_LIB="$SELF_DIR/../lib/install-relay-render.sh"
  if [ ! -f "$RENDER_LIB" ]; then
    echo "error: missing $RENDER_LIB" >&2
    exit 1
  fi
  echo "==> deploying to $SSH_HOST (public host: $PUBLIC_HOST_ARG)"
  # SSH passes one command string to the remote login shell. Quote each argument
  # for that shell, including quotes and command substitutions inside user input.
  quote_remote_arg() {
    local value="$1"
    local escaped_quote="'\\''"
    printf "'%s'" "${value//\'/$escaped_quote}"
  }
  REMOTE_COMMAND=""
  for argument in \
    "env" \
    "REGISTRY_BASE=${REGISTRY_BASE:-}" \
    "IMAGE_TAG=${IMAGE_TAG:-}" \
    "DEV_ANYWHERE_RELAY_PORT=${DEV_ANYWHERE_RELAY_PORT:-}" \
    "DEV_ANYWHERE_PREVIEW_PORT=${DEV_ANYWHERE_PREVIEW_PORT:-}" \
    "DEV_ANYWHERE_PREVIEW_HTTPS_PORT=${DEV_ANYWHERE_PREVIEW_HTTPS_PORT:-}" \
    "bash" "-s" "--" \
    "$PUBLIC_HOST_ARG" "$PROXY_TOKEN_ARG" "$CLIENT_TOKEN_ARG"; do
    REMOTE_COMMAND+="$(quote_remote_arg "$argument") "
  done
  # A root login does not need sudo installed. Other accounts must have
  # passwordless sudo because stdin carries the installer, not a password.
  REMOTE_COMMAND="if [ \"\$(id -u)\" -eq 0 ]; then exec $REMOTE_COMMAND; else exec sudo -n $REMOTE_COMMAND; fi"
  {
    cat "$RENDER_LIB"
    printf '\n'
    cat "$SELF_PATH"
  } | ssh -T -- "$SSH_HOST" "$REMOTE_COMMAND"
  exit $?
fi

PUBLIC_HOST="${1:?Usage: install.sh <domain-or-public-ip> [proxy_token] [client_token]  |  install.sh --ssh <host> <domain-or-public-ip> [proxy_token] [client_token]}"
PROXY_TOKEN="${2:-}"
CLIENT_TOKEN="${3:-}"
INSTALL_DIR="/opt/dev-anywhere"
CERT_NAME="${CERT_NAME:-relay}"   # existing deployments already use this Let's Encrypt cert name
NGINX_SITE_NAME="${NGINX_SITE_NAME:-dev-anywhere}"
NGINX_SITE_PATH="/etc/nginx/conf.d/${NGINX_SITE_NAME}.conf"
CERTBOT_WEBROOT="/var/www/certbot"
CERTBOT_CONFIG_DIR="/etc/letsencrypt"
CERTBOT_WORK_DIR="/var/lib/letsencrypt"
CERTBOT_LOGS_DIR="/var/log/letsencrypt"
CERT_LIVE_ROOT="$CERTBOT_CONFIG_DIR/live"
DEV_ANYWHERE_RELAY_PORT="${DEV_ANYWHERE_RELAY_PORT:-3100}"
DEV_ANYWHERE_PREVIEW_PORT="${DEV_ANYWHERE_PREVIEW_PORT:-3101}"
DEV_ANYWHERE_PREVIEW_HTTPS_PORT="${DEV_ANYWHERE_PREVIEW_HTTPS_PORT:-8443}"
# REGISTRY_BASE is the "registry/namespace" prefix. Production defaults to the
# public Aliyun ACR image mirror used by the China VPS deployment path.
REGISTRY_BASE="${REGISTRY_BASE:-crpi-ibzynlurwxb2ye5w.cn-guangzhou.personal.cr.aliyuncs.com/lichenxicatapple-blip}"
IMAGE_TAG="${IMAGE_TAG:-latest}"
RELAY_IMAGE="${REGISTRY_BASE}/dev-anywhere-relay:${IMAGE_TAG}"

if ! TARGET_KIND="$(dev_anywhere_public_host_kind "$PUBLIC_HOST")"; then
  echo "error: public host must be a valid domain or public IPv4 address without a scheme, port, or path" >&2
  exit 1
fi

if [ "$(id -u)" -ne 0 ]; then
  echo "error: must run as root (use sudo)" >&2
  exit 1
fi

for port in "$DEV_ANYWHERE_RELAY_PORT" "$DEV_ANYWHERE_PREVIEW_PORT" "$DEV_ANYWHERE_PREVIEW_HTTPS_PORT"; do
  if ! dev_anywhere_valid_port "$port" || [ "$port" = 80 ] || [ "$port" = 443 ]; then
    echo "error: invalid or reserved port '$port'" >&2
    exit 1
  fi
done
if [ "$DEV_ANYWHERE_RELAY_PORT" = "$DEV_ANYWHERE_PREVIEW_PORT" ]; then
  echo "error: Relay and preview loopback ports must be different" >&2
  exit 1
fi
dev_anywhere_configure_preview "$PUBLIC_HOST" "$INSTALL_DIR/.env"

echo "==> public host:  $PUBLIC_HOST ($TARGET_KIND)"
echo "==> install dir:  $INSTALL_DIR"
echo "==> relay image:  $RELAY_IMAGE"
echo "==> relay port:   127.0.0.1:$DEV_ANYWHERE_RELAY_PORT"
echo "==> preview:      127.0.0.1:$DEV_ANYWHERE_PREVIEW_PORT ($PREVIEW_MODE)"
echo "==> origins:      $PREVIEW_ORIGINS"
echo "==> nginx site:   $NGINX_SITE_PATH"

if ! declare -F render_dev_anywhere_compose >/dev/null 2>&1; then
  echo "error: install-relay render helpers are not loaded" >&2
  exit 1
fi

# Step 1: install docker if missing.
if ! command -v docker >/dev/null 2>&1; then
  echo "==> installing docker"
  curl -fsSL https://get.docker.com | sh
fi
if ! docker compose version >/dev/null 2>&1; then
  echo "error: docker compose v2 is required" >&2
  exit 1
fi

# Step 2: install host nginx and a suitable Certbot.
install_packages() {
  if command -v apt-get >/dev/null 2>&1; then
    apt-get update -y && apt-get install -y "$@"
  elif command -v yum >/dev/null 2>&1; then
    yum install -y epel-release && yum install -y "$@"
  else
    echo "error: unsupported distro (need apt-get or yum)" >&2
    exit 1
  fi
}

if ! command -v nginx >/dev/null 2>&1; then
  echo "==> installing nginx"
  install_packages nginx
fi

mkdir -p "$INSTALL_DIR"

CERTBOT_BIN=""
if command -v certbot >/dev/null 2>&1; then
  CERTBOT_BIN="$(command -v certbot)"
fi

if [ "$TARGET_KIND" = "domain" ]; then
  if [ -z "$CERTBOT_BIN" ]; then
    echo "==> installing certbot"
    install_packages certbot
    CERTBOT_BIN="$(command -v certbot)"
  fi
else
  CERTBOT_VENV="$INSTALL_DIR/certbot-venv"
  CERTBOT_STATE_DIR="$INSTALL_DIR/certbot-ip"
  CERTBOT_CONFIG_DIR="$CERTBOT_STATE_DIR/config"
  CERTBOT_WORK_DIR="$CERTBOT_STATE_DIR/work"
  CERTBOT_LOGS_DIR="$CERTBOT_STATE_DIR/logs"
  CERT_LIVE_ROOT="$CERTBOT_CONFIG_DIR/live"
  mkdir -p "$CERTBOT_CONFIG_DIR" "$CERTBOT_WORK_DIR" "$CERTBOT_LOGS_DIR"

  if [ -x "$CERTBOT_VENV/bin/certbot" ] &&
    dev_anywhere_certbot_supports_ip_certificates "$("$CERTBOT_VENV/bin/certbot" --version 2>&1)"; then
    CERTBOT_BIN="$CERTBOT_VENV/bin/certbot"
  elif [ -n "$CERTBOT_BIN" ] &&
    dev_anywhere_certbot_supports_ip_certificates "$("$CERTBOT_BIN" --version 2>&1)"; then
    :
  else
    echo "==> installing Certbot 5.4+ for public IP certificates"
    if command -v apt-get >/dev/null 2>&1; then
      install_packages python3 python3-venv
    else
      install_packages python3
    fi
    if ! python3 -c 'import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 1)'; then
      echo "error: public IP deployment requires Python 3.10+ to install Certbot 5.4+" >&2
      exit 1
    fi
    python3 -m venv "$CERTBOT_VENV"
    "$CERTBOT_VENV/bin/python" -m pip install --disable-pip-version-check --upgrade pip
    "$CERTBOT_VENV/bin/python" -m pip install --disable-pip-version-check "certbot>=5.4"
    CERTBOT_BIN="$CERTBOT_VENV/bin/certbot"
  fi

  if ! dev_anywhere_certbot_supports_ip_certificates "$("$CERTBOT_BIN" --version 2>&1)"; then
    echo "error: public IP deployment requires Certbot 5.4 or later" >&2
    exit 1
  fi
fi

echo "==> certbot:      $CERTBOT_BIN ($("$CERTBOT_BIN" --version 2>&1))"

# Stop old docker-owned nginx before host nginx takes 80/443.
if [ -f "$INSTALL_DIR/docker-compose.yml" ]; then
  (cd "$INSTALL_DIR" && docker compose down 2>/dev/null || true)
fi
docker rm -f dev-anywhere-nginx 2>/dev/null || true

mkdir -p "$CERTBOT_WEBROOT" "$(dirname "$NGINX_SITE_PATH")"

# Step 3: obtain the TLS certificate through host nginx webroot.
CERT_PATH="$CERT_LIVE_ROOT/$CERT_NAME/fullchain.pem"
NEED_CERT=0
if [ ! -f "$CERT_PATH" ]; then
  NEED_CERT=1
elif ! dev_anywhere_certificate_covers "$CERT_PATH" "$PUBLIC_HOST" "$PREVIEW_MODE" "${PREVIEW_SUBDOMAIN_NAMES:-}"; then
  echo "==> existing cert '$CERT_NAME' lacks required names for $PUBLIC_HOST ($PREVIEW_MODE); renewing"
  NEED_CERT=1
else
  echo "==> cert already covers $PUBLIC_HOST at $CERT_LIVE_ROOT/$CERT_NAME"
fi

if [ "$NEED_CERT" -eq 1 ]; then
  echo "==> preparing nginx ACME challenge route"
  render_dev_anywhere_nginx_challenge_conf "$PUBLIC_HOST" "$PREVIEW_MODE" "${PREVIEW_SUBDOMAIN_NAMES:-}" > "$NGINX_SITE_PATH"
  nginx -t
  if command -v systemctl >/dev/null 2>&1; then
    systemctl enable nginx >/dev/null 2>&1 || true
    systemctl restart nginx
  else
    nginx -s reload 2>/dev/null || nginx
  fi

  echo "==> requesting TLS cert for $PUBLIC_HOST (cert name: $CERT_NAME)"
  if ! request_dev_anywhere_certificate \
    "$CERTBOT_BIN" \
    "$TARGET_KIND" \
    "$PUBLIC_HOST" \
    "$CERTBOT_WEBROOT" \
    "$CERT_NAME" \
    "$CERTBOT_CONFIG_DIR" \
    "$CERTBOT_WORK_DIR" \
    "$CERTBOT_LOGS_DIR" \
    "$PREVIEW_MODE" \
    "${PREVIEW_SUBDOMAIN_NAMES:-}"; then
    if [ "${PREVIEW_AUTO:-0}" = 1 ] && [ "$PREVIEW_MODE" = subdomain ]; then
      echo "warning: preview subdomain certificate order failed; falling back to port preview mode so main HTTPS stays online" >&2
      PREVIEW_MODE=port
      PREVIEW_SUBDOMAIN_NAMES=""
      PREVIEW_HTTPS_PORTS=""
      dev_anywhere_add_preview_port "${DEV_ANYWHERE_PREVIEW_HTTPS_PORT:-8443}"
      PREVIEW_ORIGINS="https://$PUBLIC_HOST:$PREVIEW_HTTPS_PORTS"
      if [ ! -f "$CERT_PATH" ] || ! dev_anywhere_certificate_covers "$CERT_PATH" "$PUBLIC_HOST" port; then
        render_dev_anywhere_nginx_challenge_conf "$PUBLIC_HOST" port > "$NGINX_SITE_PATH"
        nginx -t
        if command -v systemctl >/dev/null 2>&1; then
          systemctl reload nginx || systemctl restart nginx
        else
          nginx -s reload 2>/dev/null || nginx
        fi
        request_dev_anywhere_certificate \
          "$CERTBOT_BIN" \
          "$TARGET_KIND" \
          "$PUBLIC_HOST" \
          "$CERTBOT_WEBROOT" \
          "$CERT_NAME" \
          "$CERTBOT_CONFIG_DIR" \
          "$CERTBOT_WORK_DIR" \
          "$CERTBOT_LOGS_DIR" \
          port
      fi
    else
      exit 1
    fi
  fi
fi

# Step 4: write host nginx route and docker deployment manifest. No build, no Dockerfile.
echo "==> writing nginx reverse-proxy route"
render_dev_anywhere_nginx_conf \
  "$PUBLIC_HOST" \
  "$CERT_NAME" \
  "$DEV_ANYWHERE_RELAY_PORT" \
  "$CERT_LIVE_ROOT" \
  "$PREVIEW_MODE" \
  "$DEV_ANYWHERE_PREVIEW_PORT" \
  "$PREVIEW_HTTPS_PORTS" \
  "${PREVIEW_SUBDOMAIN_NAMES:-}" \
  > "$NGINX_SITE_PATH"
nginx -t
if command -v systemctl >/dev/null 2>&1; then
  systemctl enable nginx >/dev/null 2>&1 || true
  systemctl reload nginx || systemctl restart nginx
else
  nginx -s reload 2>/dev/null || nginx
fi

configure_ip_certificate_renewal() {
  local deploy_hook_dir="$CERTBOT_CONFIG_DIR/renewal-hooks/deploy"
  local deploy_hook="$deploy_hook_dir/dev-anywhere-nginx-reload"

  mkdir -p "$deploy_hook_dir"
  render_dev_anywhere_certbot_deploy_hook > "$deploy_hook"
  chmod 755 "$deploy_hook"

  if command -v systemctl >/dev/null 2>&1; then
    render_dev_anywhere_certbot_renew_service \
      "$CERTBOT_BIN" \
      "$CERTBOT_CONFIG_DIR" \
      "$CERTBOT_WORK_DIR" \
      "$CERTBOT_LOGS_DIR" \
      "$CERT_NAME" \
      > /etc/systemd/system/dev-anywhere-certbot-renew.service
    render_dev_anywhere_certbot_renew_timer \
      > /etc/systemd/system/dev-anywhere-certbot-renew.timer
    systemctl daemon-reload
    systemctl enable --now dev-anywhere-certbot-renew.timer
  else
    render_dev_anywhere_certbot_renew_cron \
      "$CERTBOT_BIN" \
      "$CERTBOT_CONFIG_DIR" \
      "$CERTBOT_WORK_DIR" \
      "$CERTBOT_LOGS_DIR" \
      "$CERT_NAME" \
      > /etc/cron.d/dev-anywhere-certbot-renew
    chmod 644 /etc/cron.d/dev-anywhere-certbot-renew
  fi

  echo "==> public IP certificate renewal scheduled twice daily"
}

if [ "$TARGET_KIND" = "ip" ]; then
  configure_ip_certificate_renewal
fi

mkdir -p "$INSTALL_DIR"
cd "$INSTALL_DIR"

render_dev_anywhere_compose "$RELAY_IMAGE" "$DEV_ANYWHERE_RELAY_PORT" "$DEV_ANYWHERE_PREVIEW_PORT" > docker-compose.yml

# Step 5: reuse or generate the Relay bootstrap client token.
# Also keep a non-empty RELAY_PROXY_TOKEN guard in .env so an accidental rollback to a pre-0.22
# image never opens /proxy without authentication before Step 7 rejects the incompatible image.
if [ -z "$PROXY_TOKEN" ]; then
  if [ -f .env ] && grep -q '^RELAY_PROXY_TOKEN=' .env; then
    PROXY_TOKEN=$(grep '^RELAY_PROXY_TOKEN=' .env | cut -d= -f2-)
  else
    PROXY_TOKEN=$(openssl rand -hex 24)
  fi
fi
if [ -z "$CLIENT_TOKEN" ]; then
  if [ -f .env ] && grep -q '^RELAY_CLIENT_TOKEN=' .env; then
    CLIENT_TOKEN=$(grep '^RELAY_CLIENT_TOKEN=' .env | cut -d= -f2-)
    echo "==> reusing existing RELAY_CLIENT_TOKEN from $INSTALL_DIR/.env"
  else
    CLIENT_TOKEN=$(openssl rand -hex 24)
    echo "==> generated a new RELAY_CLIENT_TOKEN"
  fi
fi
EXTRA_ENV=""
if [ -f .env ]; then
  EXTRA_ENV=$(grep -Ev '^(# DEV_ANYWHERE_GENERATED_PREVIEW_ORIGINS=|[[:space:]]*(RELAY_PROXY_TOKEN|RELAY_CLIENT_TOKEN|RELAY_REQUIRE_DEVICE_AUTH|PORT|PREVIEW_PORT|PREVIEW_ORIGINS|LOG_LEVEL|DATA_DIR|HEARTBEAT_INTERVAL)[[:space:]]*=)' .env || true)
fi
umask 077
{
  cat <<EOF
RELAY_REQUIRE_DEVICE_AUTH=1
RELAY_PROXY_TOKEN=$PROXY_TOKEN
RELAY_CLIENT_TOKEN=$CLIENT_TOKEN
PORT=3100
LOG_LEVEL=info
DATA_DIR=/data
HEARTBEAT_INTERVAL=30000
EOF
  render_dev_anywhere_preview_env
  if [ -n "$EXTRA_ENV" ]; then
    printf '%s\n' "$EXTRA_ENV"
  fi
} > .env
chmod 600 .env

# Step 6: pull images and start the stack.
# Remove pre-existing dev-anywhere containers.
# `docker compose down` alone only sees the compose project in the current dir.
docker compose down --remove-orphans 2>/dev/null || true
docker rm -f dev-anywhere-relay dev-anywhere-nginx 2>/dev/null || true

echo "==> pulling images"
docker compose pull
echo "==> starting containers"
docker compose up -d

# Step 7: verify health and device-auth capability.
sleep 3
HEALTH_JSON="$(curl -fsS "https://$PUBLIC_HOST/health" 2>/dev/null || true)"
if [ -n "$HEALTH_JSON" ] &&
  grep -q '"deviceAuthEnabled":true' <<<"$HEALTH_JSON" &&
  grep -q '"deviceAuthRequired":true' <<<"$HEALTH_JSON"; then
  cleanup_dev_anywhere_relay_images "${RELAY_IMAGE%:*}"
  echo
  echo "=== dev-anywhere deployed ==="
  echo "  Web UI:       https://$PUBLIC_HOST/"
  echo "  Health:       https://$PUBLIC_HOST/health"
  echo "  Preview:      $PREVIEW_ORIGINS"
  if [ -n "$PREVIEW_HTTPS_PORTS" ]; then
    echo "  Allow inbound TCP port(s) $PREVIEW_HTTPS_PORTS in the firewall and security group for previews."
  fi
  echo "  Relay token:  $CLIENT_TOKEN"
  echo
  echo "Next, on your development machine:"
  echo "  npm install -g @dev-anywhere/proxy"
  echo "  dev-anywhere login https://$PUBLIC_HOST"
  echo "  dev-anywhere serve start"
  echo
  echo "Approve the pairing link in your browser (enter the Relay token above on first browser login)."
  echo
  echo "To upgrade later, run on the VPS as root:"
  printf '  curl -fsSL https://raw.githubusercontent.com/lichenxicatapple-blip/dev-anywhere/main/install.sh | env IMAGE_TAG=%q bash -s -- %q\n' "$IMAGE_TAG" "$PUBLIC_HOST"
else
  docker compose down 2>/dev/null || true
  echo "error: health or deviceAuthEnabled check failed (image '$RELAY_IMAGE' may be outdated or unhealthy); run 'docker compose logs' in $INSTALL_DIR to investigate" >&2
  exit 1
fi
