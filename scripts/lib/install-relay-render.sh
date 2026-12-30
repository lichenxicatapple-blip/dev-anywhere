#!/usr/bin/env bash

dev_anywhere_is_ipv4_address() {
  local candidate="$1"
  local first second third fourth octet

  [[ "$candidate" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || return 1
  IFS=. read -r first second third fourth <<< "$candidate"
  for octet in "$first" "$second" "$third" "$fourth"; do
    ((10#$octet >= 0 && 10#$octet <= 255)) || return 1
  done
}

dev_anywhere_is_domain_name() {
  local candidate="$1"
  local label last_label
  local labels=()

  ((${#candidate} > 0 && ${#candidate} <= 253)) || return 1
  [[ "$candidate" =~ ^[A-Za-z0-9.-]+$ ]] || return 1
  [[ "$candidate" != .* && "$candidate" != *. && "$candidate" != *..* ]] || return 1

  IFS=. read -r -a labels <<< "$candidate"
  ((${#labels[@]} >= 2)) || return 1
  for label in "${labels[@]}"; do
    ((${#label} > 0 && ${#label} <= 63)) || return 1
    [[ "$label" != -* && "$label" != *- ]] || return 1
  done

  last_label="${labels[${#labels[@]} - 1]}"
  [[ "$last_label" =~ [A-Za-z] ]]
}

dev_anywhere_public_host_kind() {
  local public_host="$1"

  if dev_anywhere_is_ipv4_address "$public_host"; then
    printf 'ip\n'
  elif dev_anywhere_is_domain_name "$public_host"; then
    printf 'domain\n'
  else
    return 1
  fi
}

dev_anywhere_valid_port() {
  [[ "$1" =~ ^[1-9][0-9]{0,4}$ ]] && (( $1 <= 65535 ))
}

dev_anywhere_preview_names() {
  local host="$1" slot names=""
  for slot in {1..8}; do
    names+="${names:+ }p$slot.preview.$host"
  done
  printf '%s\n' "$names"
}

dev_anywhere_name_resolves_to_ip() {
  local name="$1" target_ip="$2" answers=""
  if command -v dig >/dev/null 2>&1; then
    answers="$(dig +short "$name" A +time=3 +tries=1 2>/dev/null || true)"
  fi
  if [ -z "$answers" ] && command -v getent >/dev/null 2>&1; then
    answers="$(getent ahosts "$name" 2>/dev/null | awk '{ print $1 }' || true)"
  fi
  [ -n "$answers" ] && grep -Fxq "$target_ip" <<< "$answers"
}

dev_anywhere_preview_resolves_here() {
  local host="$1" addresses="" ip candidate="" name
  local public_ips=()
  dev_anywhere_is_domain_name "p1.preview.$host" || return 1
  if command -v ip >/dev/null 2>&1; then
    addresses="$(ip -o -4 addr show scope global 2>/dev/null | awk '{split($4,a,"/"); print a[1]}' || true)"
  fi
  # Cloud instances behind NAT may only have a private address on the NIC.
  for ip in $addresses; do
    if dev_anywhere_is_ipv4_address "$ip" &&
      ! [[ "$ip" =~ ^(10\.|127\.|169\.254\.|172\.(1[6-9]|2[0-9]|3[01])\.|192\.168\.|100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.) ]]; then
      public_ips+=("$ip")
    fi
  done
  local probe_url
  for probe_url in \
    "https://api.ipify.org" \
    "http://100.100.100.200/latest/meta-data/eipv4" \
    "https://icanhazip.com" \
    "https://checkip.amazonaws.com" \
    "https://ifconfig.me/ip"; do
    ip="$(curl -4fsS --max-time 3 "$probe_url" 2>/dev/null | tr -d '[:space:]' || true)"
    if dev_anywhere_is_ipv4_address "$ip"; then
      public_ips+=("$ip")
      break
    fi
  done
  [ "${#public_ips[@]}" -gt 0 ] || return 1
  for candidate in "${public_ips[@]}"; do
    local all_ok=1
    for name in $(dev_anywhere_preview_names "$host"); do
      if ! dev_anywhere_name_resolves_to_ip "$name" "$candidate"; then
        all_ok=0
        break
      fi
    done
    if [ "$all_ok" -eq 1 ]; then
      return 0
    fi
  done
  return 1
}

dev_anywhere_add_preview_port() {
  local port="$1"
  if ! dev_anywhere_valid_port "$port" || [ "$port" = 80 ] || [ "$port" = 443 ] ||
    [ "$port" = "${DEV_ANYWHERE_RELAY_PORT:-3100}" ] || [ "$port" = "${DEV_ANYWHERE_PREVIEW_PORT:-3101}" ] ||
    [[ " $PREVIEW_HTTPS_PORTS " == *" $port "* ]]; then
    echo "error: invalid, duplicate or conflicting preview HTTPS port '$port'" >&2
    return 1
  fi
  PREVIEW_HTTPS_PORTS+="${PREVIEW_HTTPS_PORTS:+ }$port"
}

# Detect before stopping the old deployment. Never source the operator's .env as root.
dev_anywhere_configure_preview() {
  local host="$1" env_file="$2" saved="" generated="" name origin names
  local pool=()
  PREVIEW_MODE=port
  PREVIEW_ORIGINS=""
  PREVIEW_HTTPS_PORTS=""
  PREVIEW_SUBDOMAIN_NAMES=""
  PREVIEW_AUTO=1
  if [ -f "$env_file" ]; then
    saved="$(sed -n 's/^[[:space:]]*PREVIEW_ORIGINS[[:space:]]*=[[:space:]]*//p' "$env_file" | tail -n 1)"
    saved="$(printf '%s\n' "$saved" | sed 's/[[:space:]]#.*$//' | tr -d "\"'[:space:]")"
    generated="$(sed -n 's/^# DEV_ANYWHERE_GENERATED_PREVIEW_ORIGINS=//p' "$env_file" | tail -n 1)"
  fi
  if [ -n "$saved" ] && [ "$saved" != "$generated" ]; then
    PREVIEW_AUTO=0
    PREVIEW_ORIGINS="$saved"
    names="$(dev_anywhere_preview_names "$host")"
    IFS=, read -r -a pool <<< "$saved"
    for origin in "${pool[@]}"; do
      origin="${origin%/}"
      if [[ "$origin" == "https://$host:"* ]]; then
        dev_anywhere_add_preview_port "${origin#"https://$host:"}" || return 1
      elif [ "$origin" = "https://$host" ] || [ -z "$origin" ]; then
        echo "error: PREVIEW_ORIGINS must contain separate, non-empty origins" >&2
        return 1
      elif dev_anywhere_is_domain_name "$host" && [[ "$origin" == https://* && " $names " == *" ${origin#https://} "* ]]; then
        PREVIEW_MODE=subdomain
        local sub="${origin#https://}"
        if [[ " $PREVIEW_SUBDOMAIN_NAMES " != *" $sub "* ]]; then
          PREVIEW_SUBDOMAIN_NAMES+="${PREVIEW_SUBDOMAIN_NAMES:+ }$sub"
        fi
      else
        echo "==> custom preview origin $origin requires an operator-managed HTTPS route" >&2
      fi
    done
  elif dev_anywhere_is_domain_name "$host" && dev_anywhere_preview_resolves_here "$host"; then
    PREVIEW_MODE=subdomain
    PREVIEW_SUBDOMAIN_NAMES="$(dev_anywhere_preview_names "$host")"
    for name in $PREVIEW_SUBDOMAIN_NAMES; do
      PREVIEW_ORIGINS+="${PREVIEW_ORIGINS:+,}https://$name"
    done
  else
    dev_anywhere_add_preview_port "${DEV_ANYWHERE_PREVIEW_HTTPS_PORT:-8443}" || return 1
    PREVIEW_ORIGINS="https://$host:$PREVIEW_HTTPS_PORTS"
  fi
}

render_dev_anywhere_preview_env() {
  printf 'PREVIEW_PORT=3101\nPREVIEW_ORIGINS=%s\n' "$PREVIEW_ORIGINS"
  if [ "$PREVIEW_AUTO" = 1 ]; then
    printf '# DEV_ANYWHERE_GENERATED_PREVIEW_ORIGINS=%s\n' "$PREVIEW_ORIGINS"
  fi
}

dev_anywhere_certificate_covers() {
  local cert_path="$1" host="$2" mode="$3" custom_subdomains="${4:-}" names="$2" san name
  # Some OpenSSL versions report a -checkhost mismatch on stdout but exit successfully.
  san="$(openssl x509 -in "$cert_path" -noout -ext subjectAltName 2>/dev/null | tr ',' '\n' | sed 's/^[[:space:]]*//')" || return 1
  if dev_anywhere_is_ipv4_address "$host"; then
    grep -Fxiq "IP Address:$host" <<< "$san"
    return
  fi
  if [ "$mode" = subdomain ]; then
    names+=" ${custom_subdomains:-$(dev_anywhere_preview_names "$host")}"
  fi
  for name in $names; do
    grep -Fxiq "DNS:$name" <<< "$san" || return 1
  done
}

cleanup_dev_anywhere_relay_images() {
  local repository="$1"
  local container_ids container_id keep_ids candidates name tag image_id
  local containers=()

  echo "==> cleaning old DEV Anywhere images"
  if ! container_ids="$(docker ps --all --quiet)" || [ -z "$container_ids" ]; then
    echo "warning: skipping image cleanup because container references could not be checked" >&2
    return 0
  fi
  while read -r container_id; do
    containers+=("$container_id")
  done <<< "$container_ids"
  if ! keep_ids="$(docker inspect --type container --format '{{.Image}}' "${containers[@]}")"; then
    echo "warning: skipping image cleanup because container references could not be checked" >&2
    return 0
  fi
  if ! candidates="$(docker image ls --no-trunc --format '{{.Repository}} {{.Tag}} {{.ID}}' "$repository")"; then
    echo "warning: skipping image cleanup because the Relay images could not be listed" >&2
    return 0
  fi

  while read -r name tag image_id; do
    if [ "$name" != "$repository" ] || [ "$tag" = "<none>" ] || [ -z "$image_id" ]; then
      continue
    fi
    if grep -Fxq "$image_id" <<< "$keep_ids"; then
      continue
    fi
    # Docker still checks references if a container starts after the inspection.
    if ! docker image rm "$name:$tag"; then
      echo "warning: could not remove old Relay image $name:$tag" >&2
    fi
  done <<< "$candidates"
}

dev_anywhere_certbot_supports_ip_certificates() {
  local version="${1#certbot }"
  local major minor

  version="${version%% *}"
  major="${version%%.*}"
  version="${version#*.}"
  minor="${version%%.*}"

  [[ "$major" =~ ^[0-9]+$ && "$minor" =~ ^[0-9]+$ ]] || return 1
  ((major > 5 || (major == 5 && minor >= 4)))
}

request_dev_anywhere_certificate() {
  local certbot_bin="$1"
  local target_kind="$2"
  local public_host="$3"
  local certbot_webroot="$4"
  local cert_name="$5"
  local certbot_config_dir="${6:-}"
  local certbot_work_dir="${7:-}"
  local certbot_logs_dir="${8:-}"
  local preview_mode="${9:-port}" custom_subdomains="${10:-}" name
  local domains=(-d "$public_host")

  if [ "$target_kind" = "ip" ]; then
    "$certbot_bin" certonly \
      --config-dir "$certbot_config_dir" \
      --work-dir "$certbot_work_dir" \
      --logs-dir "$certbot_logs_dir" \
      --preferred-profile shortlived \
      --webroot \
      --webroot-path "$certbot_webroot" \
      --ip-address "$public_host" \
      --non-interactive \
      --agree-tos \
      --register-unsafely-without-email \
      --cert-name "$cert_name" \
      --force-renewal
    return
  fi

  if [ "$preview_mode" = subdomain ]; then
    for name in ${custom_subdomains:-$(dev_anywhere_preview_names "$public_host")}; do
      domains+=(-d "$name")
    done
  fi
  "$certbot_bin" certonly \
    --webroot \
    --webroot-path "$certbot_webroot" \
    "${domains[@]}" \
    --non-interactive \
    --agree-tos \
    --email "admin@$public_host" \
    --cert-name "$cert_name" \
    --force-renewal
}

render_dev_anywhere_certbot_deploy_hook() {
  cat <<'EOF'
#!/bin/sh
if ! nginx -t >/dev/null 2>&1; then
  nginx -t
  exit 1
fi
if command -v systemctl >/dev/null 2>&1; then
  systemctl reload nginx || systemctl restart nginx
else
  nginx -s reload
fi
EOF
}

render_dev_anywhere_certbot_renew_service() {
  local certbot_bin="$1"
  local certbot_config_dir="$2"
  local certbot_work_dir="$3"
  local certbot_logs_dir="$4"
  local cert_name="$5"

  cat <<EOF
[Unit]
Description=Renew DEV Anywhere public IP certificate

[Service]
Type=oneshot
ExecStart=$certbot_bin renew --quiet --no-random-sleep-on-renew --config-dir $certbot_config_dir --work-dir $certbot_work_dir --logs-dir $certbot_logs_dir --cert-name $cert_name
EOF
}

render_dev_anywhere_certbot_renew_timer() {
  cat <<'EOF'
[Unit]
Description=Renew DEV Anywhere public IP certificate twice daily

[Timer]
OnActiveSec=12h
OnUnitActiveSec=12h
RandomizedDelaySec=30min
Persistent=true

[Install]
WantedBy=timers.target
EOF
}

render_dev_anywhere_certbot_renew_cron() {
  local certbot_bin="$1"
  local certbot_config_dir="$2"
  local certbot_work_dir="$3"
  local certbot_logs_dir="$4"
  local cert_name="$5"

  printf '17 */12 * * * root %s renew --quiet --no-random-sleep-on-renew --config-dir %s --work-dir %s --logs-dir %s --cert-name %s\n' \
    "$certbot_bin" \
    "$certbot_config_dir" \
    "$certbot_work_dir" \
    "$certbot_logs_dir" \
    "$cert_name"
}

render_dev_anywhere_compose() {
  local relay_image="$1"
  local relay_port="$2"
  local preview_port="${3:-3101}"

  cat <<EOF
services:
  relay:
    image: $relay_image
    container_name: dev-anywhere-relay
    restart: unless-stopped
    env_file: .env
    ports:
      - "127.0.0.1:$relay_port:3100"
      - "127.0.0.1:$preview_port:3101"
    volumes:
      - relay-data:/data
    healthcheck:
      test: ["CMD", "wget", "-qO-", "http://localhost:3100/health"]
      interval: 30s
      timeout: 5s
      retries: 3

volumes:
  relay-data:
EOF
}

render_dev_anywhere_nginx_challenge_conf() {
  local public_host="$1" preview_mode="${2:-port}" custom_subdomains="${3:-}"
  if [ "$preview_mode" = subdomain ]; then
    public_host+=" ${custom_subdomains:-$(dev_anywhere_preview_names "$1")}"
  fi

  cat <<EOF
server {
    listen 80;
    server_name $public_host;

    location /.well-known/acme-challenge/ {
        root /var/www/certbot;
    }

    location / {
        return 404;
    }
}
EOF
}

render_dev_anywhere_nginx_conf() {
  local public_host="$1"
  local cert_name="$2"
  local relay_port="$3"
  local cert_live_root="${4:-/etc/letsencrypt/live}"
  local preview_mode="${5:-port}" preview_port="${6:-3101}" preview_ports="${7-8443}" custom_subdomains="${8:-}"
  local challenge_names="$public_host" preview_names="" port
  local https_listen="listen 443 ssl http2;"

  if dev_anywhere_is_ipv4_address "$public_host"; then
    https_listen="listen 443 ssl http2 default_server;"
  fi
  if [ "$preview_mode" = subdomain ]; then
    preview_names="${custom_subdomains:-$(dev_anywhere_preview_names "$public_host")}"
    challenge_names+=" $preview_names"
    if [ "$#" -lt 7 ]; then preview_ports=""; fi
  fi

  cat <<EOF
server {
    listen 80;
    server_name $challenge_names;

    location /.well-known/acme-challenge/ {
        root /var/www/certbot;
    }

    location / {
        return 301 https://\$host\$request_uri;
    }
}

server {
    $https_listen
    server_name $public_host;

    ssl_certificate $cert_live_root/$cert_name/fullchain.pem;
    ssl_certificate_key $cert_live_root/$cert_name/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;
    ssl_ciphers HIGH:!aNULL:!MD5;

    client_max_body_size 20m;

    location ~ ^/(proxy|proxy-stream|proxy-preview|proxy-desktop|proxy-files|client|voice/realtime|voice/asr)$ {
        proxy_pass http://127.0.0.1:$relay_port;
        proxy_http_version 1.1;
        proxy_set_header Upgrade \$http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host \$http_host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_read_timeout 86400s;
        proxy_send_timeout 86400s;
        proxy_buffering off;
    }

    location ^~ /api/remote-files/ {
        proxy_pass http://127.0.0.1:$relay_port;
        proxy_http_version 1.1;
        proxy_set_header Host \$http_host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 86400s;
        proxy_send_timeout 86400s;
    }

    location ^~ /api/remote-uploads/ {
        client_max_body_size 0;
        proxy_pass http://127.0.0.1:$relay_port;
        proxy_http_version 1.1;
        proxy_set_header Host \$http_host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_request_buffering off;
        proxy_buffering off;
        proxy_read_timeout 86400s;
        proxy_send_timeout 86400s;
    }

    location ^~ /api/remote-desktop-streams/ {
        proxy_pass http://127.0.0.1:$relay_port;
        proxy_http_version 1.1;
        proxy_set_header Host \$http_host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 86400s;
        proxy_send_timeout 86400s;
    }

    location ^~ /api/device-preview-streams/ {
        proxy_pass http://127.0.0.1:$relay_port;
        proxy_http_version 1.1;
        proxy_set_header Host \$http_host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 86400s;
        proxy_send_timeout 86400s;
    }

    location / {
        proxy_pass http://127.0.0.1:$relay_port;
        proxy_http_version 1.1;
        proxy_set_header Host \$http_host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
    }
}
EOF
  if [ -n "$preview_names" ]; then
    render_dev_anywhere_preview_server "$preview_names" 443 "$cert_live_root/$cert_name" "$preview_port"
  fi
  for port in $preview_ports; do
    render_dev_anywhere_preview_server "$public_host" "$port" "$cert_live_root/$cert_name" "$preview_port"
  done
}

render_dev_anywhere_preview_server() {
  local names="$1" port="$2" cert="$3" preview_port="$4" authority='$host'
  if [ "$port" != 443 ]; then authority='$host:$server_port'; fi
  cat <<EOF

server {
    listen $port ssl http2;
    server_name $names;

    ssl_certificate $cert/fullchain.pem;
    ssl_certificate_key $cert/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;
    ssl_ciphers HIGH:!aNULL:!MD5;
    client_max_body_size 0;

    location / {
        proxy_pass http://127.0.0.1:$preview_port;
        proxy_http_version 1.1;
        proxy_set_header Host $authority;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_set_header X-Forwarded-Port \$server_port;
        proxy_set_header Upgrade \$http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_buffering off;
        proxy_request_buffering off;
        proxy_cache off;
        proxy_read_timeout 86400s;
        proxy_send_timeout 86400s;
    }
}
EOF
}
