#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
source "$ROOT/scripts/lib/install-relay-render.sh"

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

assert_contains() {
  local haystack="$1"
  local needle="$2"
  if [[ "$haystack" != *"$needle"* ]]; then
    fail "missing expected text: $needle"
  fi
}

assert_not_contains() {
  local haystack="$1"
  local needle="$2"
  if [[ "$haystack" == *"$needle"* ]]; then
    fail "unexpected text present: $needle"
  fi
}

assert_success() {
  if ! "$@"; then
    fail "expected command to succeed: $*"
  fi
}

assert_failure() {
  if "$@"; then
    fail "expected command to fail: $*"
  fi
}

assert_success dev_anywhere_is_ipv4_address "203.0.113.10"
assert_success dev_anywhere_is_ipv4_address "1.1.1.1"
assert_failure dev_anywhere_is_ipv4_address "203.0.113.999"
assert_failure dev_anywhere_is_ipv4_address "dev-anywhere.example.com"

assert_success dev_anywhere_is_domain_name "dev-anywhere.example.com"
assert_success dev_anywhere_is_domain_name "relay.example.cn"
assert_failure dev_anywhere_is_domain_name "https://example.com"
assert_failure dev_anywhere_is_domain_name "relay_example.com"
assert_failure dev_anywhere_is_domain_name "999.999"
assert_failure dev_anywhere_is_domain_name "-relay.example.com"

assert_success test "$(dev_anywhere_public_host_kind "203.0.113.10")" = "ip"
assert_success test "$(dev_anywhere_public_host_kind "relay.example.com")" = "domain"
assert_failure dev_anywhere_public_host_kind "relay;include.example.com"

assert_success dev_anywhere_certbot_supports_ip_certificates "certbot 5.4.0"
assert_success dev_anywhere_certbot_supports_ip_certificates "certbot 6.0.0"
assert_failure dev_anywhere_certbot_supports_ip_certificates "certbot 5.3.1"
assert_failure dev_anywhere_certbot_supports_ip_certificates "missing"

compose="$(
  render_dev_anywhere_compose \
    "registry.example/dev-anywhere-relay:0.3.1" \
    "3100"
)"
assert_contains "$compose" "container_name: dev-anywhere-relay"
assert_contains "$compose" '"127.0.0.1:3100:3100"'
assert_contains "$compose" '"127.0.0.1:3101:3101"'
assert_contains "$(render_dev_anywhere_compose image 3300 3301)" '"127.0.0.1:3301:3101"'
assert_not_contains "$compose" "dev-anywhere-web"
assert_not_contains "$compose" '"80:80"'
assert_not_contains "$compose" '"443:443"'
assert_not_contains "$compose" "container_name: dev-anywhere-nginx"

nginx="$(
  render_dev_anywhere_nginx_conf \
    "dev-anywhere.example.com" \
    "relay" \
    "3100"
)"
assert_contains "$nginx" "server_name dev-anywhere.example.com;"
assert_contains "$nginx" "listen 443 ssl http2;"
assert_not_contains "$nginx" "http2 on;"
assert_contains "$nginx" "ssl_certificate /etc/letsencrypt/live/relay/fullchain.pem;"
assert_contains "$nginx" "location ~ ^/(proxy|proxy-stream|proxy-preview|proxy-desktop|proxy-files|client|voice/realtime|voice/asr)$"
assert_contains "$nginx" 'proxy_set_header Upgrade $http_upgrade;'
assert_contains "$nginx" "proxy_pass http://127.0.0.1:3100;"
assert_not_contains "$nginx" "/voice/reference/"
assert_not_contains "$nginx" "voice/speaker"
assert_not_contains "$nginx" "voice/tts"
for config in "$nginx" "$(cat "$ROOT/apps/relay/nginx.conf")"; do
  downloads="$(awk 'index($0, "location ^~ /api/remote-files/ {"), $1 == "}"' <<<"$config")"
  assert_contains "$downloads" "proxy_buffering off;"
  assert_contains "$downloads" "proxy_cache off;"
  assert_contains "$downloads" "proxy_read_timeout 86400s;"
  assert_contains "$downloads" "proxy_send_timeout 86400s;"
done
assert_contains "$nginx" "location ^~ /api/remote-uploads/"
assert_contains "$nginx" $'location ^~ /api/remote-uploads/ {\n        client_max_body_size 0;'
assert_contains "$nginx" "proxy_request_buffering off;"
assert_contains "$nginx" "location ^~ /api/device-preview-streams/"
assert_contains "$nginx" "location ^~ /api/remote-desktop-streams/"
assert_contains "$nginx" "proxy_cache off;"
assert_not_contains "$nginx" "127.0.0.1:8080"
assert_contains "$nginx" "location /.well-known/acme-challenge/"

challenge="$(
  render_dev_anywhere_nginx_challenge_conf "dev-anywhere.example.com"
)"
assert_contains "$challenge" "server_name dev-anywhere.example.com;"
assert_contains "$challenge" "root /var/www/certbot;"
assert_not_contains "$challenge" "listen 443"

ip_nginx="$(
  render_dev_anywhere_nginx_conf \
    "203.0.113.10" \
    "relay" \
    "3100" \
    "/opt/dev-anywhere/certbot-ip/config/live"
)"
assert_contains "$ip_nginx" "server_name 203.0.113.10;"
assert_contains "$ip_nginx" "listen 443 ssl http2 default_server;"
assert_contains "$ip_nginx" "listen 8443 ssl http2;"
assert_contains "$ip_nginx" 'proxy_set_header Host $host:$server_port;'
assert_not_contains "$ip_nginx" "p1.preview."
assert_contains "$ip_nginx" \
  "ssl_certificate /opt/dev-anywhere/certbot-ip/config/live/relay/fullchain.pem;"
assert_contains "$ip_nginx" 'return 301 https://$host$request_uri;'
assert_not_contains "$ip_nginx" "dev-anywhere.example.com"

assert_not_contains "$nginx" "listen 443 ssl http2 default_server;"

capture_certbot() {
  printf '%s\n' "$@"
}

domain_certbot="$(
  request_dev_anywhere_certificate \
    capture_certbot \
    domain \
    "dev-anywhere.example.com" \
    "/var/www/certbot" \
    "relay"
)"
assert_contains "$domain_certbot" "-d"
assert_contains "$domain_certbot" "dev-anywhere.example.com"
assert_contains "$domain_certbot" "admin@dev-anywhere.example.com"
assert_not_contains "$domain_certbot" "--ip-address"
assert_not_contains "$domain_certbot" "shortlived"
assert_not_contains "$domain_certbot" "--config-dir"
assert_not_contains "$domain_certbot" "--work-dir"
assert_not_contains "$domain_certbot" "--logs-dir"

ip_certbot="$(
  request_dev_anywhere_certificate \
    capture_certbot \
    ip \
    "203.0.113.10" \
    "/var/www/certbot" \
    "relay" \
    "/opt/dev-anywhere/certbot-ip/config" \
    "/opt/dev-anywhere/certbot-ip/work" \
    "/opt/dev-anywhere/certbot-ip/logs"
)"
assert_contains "$ip_certbot" "--ip-address"
assert_contains "$ip_certbot" "203.0.113.10"
assert_contains "$ip_certbot" "--preferred-profile"
assert_contains "$ip_certbot" "shortlived"
assert_contains "$ip_certbot" "--register-unsafely-without-email"
assert_contains "$ip_certbot" "--config-dir"
assert_contains "$ip_certbot" "/opt/dev-anywhere/certbot-ip/config"
assert_contains "$ip_certbot" "--work-dir"
assert_contains "$ip_certbot" "--logs-dir"
assert_not_contains "$ip_certbot" $'\n-d\n'

(
  env_file="$(mktemp)"
  trap 'rm -f "$env_file"' EXIT
  host=relay.example.com
  unset DEV_ANYWHERE_PREVIEW_HTTPS_PORT DEV_ANYWHERE_RELAY_PORT DEV_ANYWHERE_PREVIEW_PORT
  dns_answer=203.0.113.10
  nic_address=203.0.113.10
  dig() {
    [ "$1" = +short ] && [[ "$2" =~ ^p[1-8]\.preview\."$host"$ ]] || return 1
    printf 'alias.example.com.\n203.0.113.1\n%s\n' "$dns_answer"
  }
  ip() { echo "2: eth0 inet $nic_address/24 scope global eth0"; }
  curl() { echo "203.0.113.11"; }
  getent() { [[ "$*" =~ ^ahosts\ p[1-8]\.preview\."$host"$ ]] && echo "$dns_answer STREAM host"; }
  dev_anywhere_configure_preview "$host" "$env_file"
  [ "$PREVIEW_MODE" = subdomain ] || fail "DNS on the local interface should enable slots"
  expected_origins=""
  names=""
  test_san="DNS:$host"
  for slot in {1..8}; do
    name="p$slot.preview.$host"
    expected_origins+="${expected_origins:+,}https://$name"
    names+="${names:+ }$name"
    test_san+=", DNS:$name"
  done
  [ "$PREVIEW_ORIGINS" = "$expected_origins" ] || fail "origin order"
  render_dev_anywhere_preview_env > "$env_file"
  assert_contains "$(cat "$env_file")" "PREVIEW_PORT=3101"
  assert_contains "$(cat "$env_file")" "PREVIEW_ORIGINS=$expected_origins"
  server="$(render_dev_anywhere_nginx_conf "$host" relay 3100 /certs "$PREVIEW_MODE" 3201 "$PREVIEW_HTTPS_PORTS")"
  assert_contains "$server" "server_name $host $names;"
  assert_contains "$(render_dev_anywhere_nginx_challenge_conf "$host" subdomain)" "server_name $host $names;"
  assert_not_contains "$server" "listen 8443"
  assert_contains "$server" "listen 443 ssl http2;"$'\n'"    server_name $names;"
  preview="$(sed -n '/server_name p1\.preview\./,$p' <<< "$server")"
  for directive in "proxy_pass http://127.0.0.1:3201;" "ssl_certificate /certs/relay/fullchain.pem;" \
    'proxy_set_header Upgrade $http_upgrade;' 'proxy_set_header Connection "upgrade";' \
    "proxy_buffering off;" "proxy_cache off;" "proxy_request_buffering off;" "client_max_body_size 0;"; do
    assert_contains "$preview" "$directive"
  done
  assert_not_contains "$preview" "127.0.0.1:3100"
  cert_args="$(request_dev_anywhere_certificate capture_certbot domain "$host" /webroot relay '' '' '' subdomain)"
  [ "$(grep -cx -- '-d' <<< "$cert_args")" = 9 ] || fail "expected 9 SAN arguments"
  for name in $host $names; do assert_contains "$cert_args" $'-d\n'"$name"$'\n'; done
  openssl() { echo "    $test_san"; }
  assert_success dev_anywhere_certificate_covers cert "$host" subdomain
  test_san="DNS:$host, DNS:p11.preview.$host"
  assert_failure dev_anywhere_certificate_covers cert "$host" subdomain
  assert_success dev_anywhere_certificate_covers cert "$host" port
  test_san="IP Address:203.0.113.10"
  assert_success dev_anywhere_certificate_covers cert "203.0.113.10" port
  assert_failure dev_anywhere_certificate_covers cert "203.0.113.1" port

  # NAT, resolver fallback and subsequent DNS changes must not pin an auto-generated pool.
  nic_address=10.0.0.1
  dns_answer=203.0.113.11
  dig() { return 1; }
  curl() {
    [[ "$*" == *"api.ipify.org"* ]] && return 7
    printf '203.0.113.11\n'
  }
  dev_anywhere_configure_preview "$host" "$env_file"
  [ "$PREVIEW_MODE" = subdomain ] || fail "getent or NAT fallback IP detection failed"
  dns_answer=203.0.113.12
  dev_anywhere_configure_preview "$host" "$env_file"
  [ "$PREVIEW_ORIGINS" = "https://$host:8443" ] || fail "wrong DNS must fall back"
  DEV_ANYWHERE_PREVIEW_HTTPS_PORT=9443
  dev_anywhere_configure_preview "203.0.113.10" "$env_file"
  [ "$PREVIEW_ORIGINS" = "https://203.0.113.10:9443" ] || fail "IP port override"
  render_dev_anywhere_preview_env > "$env_file"
  echo "PREVIEW_ORIGINS=https://$host:9444,https://$host:9555" >> "$env_file"
  dns_answer=203.0.113.11
  dev_anywhere_configure_preview "$host" "$env_file"
  [ "$PREVIEW_ORIGINS" = "https://$host:9444,https://$host:9555" ] || fail "custom pool was overwritten"
  assert_not_contains "$(render_dev_anywhere_preview_env)" "GENERATED"
  server="$(render_dev_anywhere_nginx_conf "$host" relay 3100 /certs "$PREVIEW_MODE" 3101 "$PREVIEW_HTTPS_PORTS")"
  assert_contains "$server" "listen 9444 ssl http2;"
  assert_contains "$server" "listen 9555 ssl http2;"
  assert_not_contains "$server" "p1.preview."
  for bad in "https://$host" "https://$host:443" "https://$host:99999" "https://$host:foo:9443" \
    "https://$host:8443,https://$host:8443" "https://$host:3101"; do
    echo "PREVIEW_ORIGINS=$bad" > "$env_file"
    assert_failure dev_anywhere_configure_preview "$host" "$env_file" 2>/dev/null
  done
  echo "PREVIEW_ORIGINS='https://$host:8444, https://$host:8445' # custom pool" > "$env_file"
  dev_anywhere_configure_preview "$host" "$env_file"
  [ "$PREVIEW_HTTPS_PORTS" = "8444 8445" ] || fail "quoted pool was not parsed"

  # Partial DNS (only p1 resolves) must fall back to port mode, whereas explicit custom p1 signs only p1:
  rm -f "$env_file"
  getent() { [ "$*" = "ahosts p1.preview.$host" ] && echo "203.0.113.11 STREAM host"; }
  dev_anywhere_configure_preview "$host" "$env_file"
  [ "$PREVIEW_MODE" = port ] || fail "partial p1-only DNS must not auto-request 8 SANs"
  echo "PREVIEW_ORIGINS=https://p1.preview.$host" > "$env_file"
  dev_anywhere_configure_preview "$host" "$env_file"
  [ "$PREVIEW_SUBDOMAIN_NAMES" = "p1.preview.$host" ] || fail "custom single subdomain SAN list"
  single_cert_args="$(request_dev_anywhere_certificate capture_certbot domain "$host" /webroot relay '' '' '' subdomain "$PREVIEW_SUBDOMAIN_NAMES")"
  [ "$(grep -cx -- '-d' <<< "$single_cert_args")" = 2 ] || fail "expected 2 SAN arguments for custom single subdomain"
)

deploy_hook="$(render_dev_anywhere_certbot_deploy_hook)"
assert_contains "$deploy_hook" "if ! nginx -t >/dev/null 2>&1; then"
assert_contains "$deploy_hook" "nginx -t"
assert_contains "$deploy_hook" "systemctl reload nginx || systemctl restart nginx"

renew_service="$(
  render_dev_anywhere_certbot_renew_service \
    "/opt/dev-anywhere/certbot-venv/bin/certbot" \
    "/opt/dev-anywhere/certbot-ip/config" \
    "/opt/dev-anywhere/certbot-ip/work" \
    "/opt/dev-anywhere/certbot-ip/logs" \
    "relay"
)"
assert_contains "$renew_service" "Type=oneshot"
assert_contains "$renew_service" \
  "ExecStart=/opt/dev-anywhere/certbot-venv/bin/certbot renew --quiet --no-random-sleep-on-renew --config-dir /opt/dev-anywhere/certbot-ip/config --work-dir /opt/dev-anywhere/certbot-ip/work --logs-dir /opt/dev-anywhere/certbot-ip/logs --cert-name relay"

renew_timer="$(render_dev_anywhere_certbot_renew_timer)"
assert_contains "$renew_timer" "OnActiveSec=12h"
assert_contains "$renew_timer" "OnUnitActiveSec=12h"
assert_contains "$renew_timer" "Persistent=true"
assert_contains "$renew_timer" "WantedBy=timers.target"

renew_cron="$(
  render_dev_anywhere_certbot_renew_cron \
    "/opt/dev-anywhere/certbot-venv/bin/certbot" \
    "/opt/dev-anywhere/certbot-ip/config" \
    "/opt/dev-anywhere/certbot-ip/work" \
    "/opt/dev-anywhere/certbot-ip/logs" \
    "relay"
)"
assert_contains "$renew_cron" \
  "17 */12 * * * root /opt/dev-anywhere/certbot-venv/bin/certbot renew --quiet --no-random-sleep-on-renew --config-dir /opt/dev-anywhere/certbot-ip/config --work-dir /opt/dev-anywhere/certbot-ip/work --logs-dir /opt/dev-anywhere/certbot-ip/logs --cert-name relay"

test_repository=registry.example/owner/dev-anywhere-relay
test_inspect_status=0
docker() {
  case "$*" in
    'ps --all --quiet')
      printf '%s\n' main-container running-peer stopped-peer
      ;;
    'inspect --type container --format {{.Image}} main-container running-peer stopped-peer')
      printf '%s\n' sha256:main sha256:peer sha256:stopped
      return "$test_inspect_status"
      ;;
    "image ls --no-trunc --format {{.Repository}} {{.Tag}} {{.ID}} $test_repository")
      printf '%s\n' \
        "$test_repository current sha256:main" \
        "$test_repository peer sha256:peer" \
        "$test_repository stopped sha256:stopped" \
        "$test_repository unused sha256:unused" \
        "$test_repository acquired sha256:acquired" \
        "registry.example/other/dev-anywhere-relay unrelated sha256:unrelated"
      ;;
    "image rm $test_repository:unused")
      printf 'removed %s\n' "$3"
      ;;
    "image rm $test_repository:acquired")
      return 1
      ;;
    *)
      printf 'unexpected Docker call: %s\n' "$*"
      return 99
      ;;
  esac
}

cleanup_output="$(cleanup_dev_anywhere_relay_images "$test_repository" 2>&1)"
assert_contains "$cleanup_output" "removed $test_repository:unused"
assert_contains "$cleanup_output" "warning: could not remove old Relay image $test_repository:acquired"
assert_not_contains "$cleanup_output" "unexpected Docker call"

test_inspect_status=1
cleanup_output="$(cleanup_dev_anywhere_relay_images "$test_repository" 2>&1)"
assert_contains "$cleanup_output" "skipping image cleanup because container references could not be checked"
assert_not_contains "$cleanup_output" "removed"
assert_not_contains "$cleanup_output" "unexpected Docker call"

# Exercise the installer itself, including upgrades. Redirect system paths into
# a disposable tree and run all service, DNS and network calls as shell stubs.
(
  sandbox="$(mktemp -d)"
  trap 'rm -rf -- "$sandbox"' EXIT
  host=relay.example.com
  site="$sandbox/nginx/site.conf"
  deploy="$sandbox/deployment"
  live="$sandbox/certbot/live/relay"
  mkdir -p "$deploy" "$live"
  sed -e 's|^INSTALL_DIR=.*|INSTALL_DIR="$deploy"|' \
    -e 's|^NGINX_SITE_PATH=.*|NGINX_SITE_PATH="$site"|' \
    -e 's|^CERTBOT_WEBROOT=.*|CERTBOT_WEBROOT="$sandbox/webroot"|' \
    -e 's|^CERTBOT_CONFIG_DIR=.*|CERTBOT_CONFIG_DIR="$sandbox/certbot"|' \
    "$ROOT/scripts/deploy/install-relay.sh" > "$sandbox/install.sh"
  id() { printf '0\n'; }
  sleep() { :; }
  systemctl() { :; }
  nginx() { test -s "$site"; }
  docker() {
    if [ "$*" = "ps --all --quiet" ]; then echo "main"; fi
  }
  dig() { echo "$dns"; }
  ip() { echo "2: eth0 inet 203.0.113.10/24 scope global eth0"; }
  curl() {
    case "$*" in
      *"/health") echo '{"deviceAuthEnabled":true,"deviceAuthRequired":true}' ;;
      *) echo "203.0.113.10" ;;
    esac
  }
  openssl() {
    if [ "$1" = "x509" ]; then cat "$3"; else echo "temporary-token"; fi
  }
  certbot() {
    if [ "$1" = "--version" ]; then echo "certbot 5.4.0"; return; fi
    cp "$site" "$sandbox/challenge"
    echo "$*" >> "$sandbox/orders"
    local cert=""
    while [ "$#" -gt 0 ]; do
      if [ "$1" = "-d" ]; then cert+="${cert:+, }DNS:$2"; fi
      shift
    done
    echo "$cert" > "$live/fullchain.pem"
  }
  install_fixture() (
    set -euo pipefail
    CERT_NAME=relay
    DEV_ANYWHERE_RELAY_PORT=3200
    DEV_ANYWHERE_PREVIEW_PORT=3201
    DEV_ANYWHERE_PREVIEW_HTTPS_PORT=9443
    source "$sandbox/install.sh" "$host"
  )
  printf 'RELAY_CLIENT_TOKEN=kept\nEXTRA=preserved\n' > "$deploy/.env"
  printf 'DNS:%s\n' "$host" > "$live/fullchain.pem"
  dns=203.0.113.10
  install_fixture > "$sandbox/log"
  assert_contains "$(< "$sandbox/challenge")" "server_name $host $(dev_anywhere_preview_names "$host");"
  assert_contains "$(< "$sandbox/orders")" "-d $host -d p1.preview.$host"
  assert_contains "$(< "$sandbox/orders")" "-d p8.preview.$host"
  assert_contains "$(< "$deploy/docker-compose.yml")" '"127.0.0.1:3201:3101"'
  assert_contains "$(< "$site")" "proxy_pass http://127.0.0.1:3201;"
  assert_contains "$(< "$deploy/.env")" "PREVIEW_ORIGINS=https://p1.preview.$host,"
  assert_contains "$(< "$deploy/.env")" "PREVIEW_PORT=3101"
  install_fixture > "$sandbox/log"
  [ "$(grep -c certonly "$sandbox/orders")" = 1 ] || fail "reissued a complete certificate"
  dns=203.0.113.20
  install_fixture > "$sandbox/log"
  assert_contains "$(< "$deploy/.env")" "PREVIEW_ORIGINS=https://$host:9443"
  assert_contains "$(< "$site")" "listen 9443 ssl http2;"
  assert_not_contains "$(< "$site")" "p1.preview."
  echo "PREVIEW_ORIGINS=https://$host:9444,https://$host:9445" >> "$deploy/.env"
  dns=203.0.113.10
  install_fixture > "$sandbox/log"
  assert_contains "$(< "$site")" "listen 9444 ssl http2;"
  assert_contains "$(< "$site")" "listen 9445 ssl http2;"
  assert_contains "$(< "$deploy/.env")" "PREVIEW_ORIGINS=https://$host:9444,https://$host:9445"
  assert_contains "$(< "$deploy/.env")" "RELAY_CLIENT_TOKEN=kept"
  assert_contains "$(< "$deploy/.env")" "EXTRA=preserved"
  [ "$(grep -c '^PREVIEW_ORIGINS=' "$deploy/.env")" = 1 ] || fail "duplicate origins"
  assert_not_contains "$(< "$deploy/.env")" "GENERATED_PREVIEW_ORIGINS"
)

echo "install-relay render tests passed"
