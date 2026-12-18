#!/usr/bin/env bash

# Never inherit ownership of another process's listener.
SMOKE_STARTED_VITE_PID=""
SMOKE_STARTED_VITE_PORT=""
SMOKE_STARTED_VITE_LISTENER_PIDS=""

smoke_isolate_network() {
  # Playwright resolves HTTP CDP endpoints via proxy-from-env. curl --noproxy
  # alone does not protect the subsequent /json/version/ lookup.
  unset HTTP_PROXY http_proxy HTTPS_PROXY https_proxy ALL_PROXY all_proxy \
    NPM_CONFIG_PROXY npm_config_proxy NPM_CONFIG_HTTP_PROXY npm_config_http_proxy \
    NPM_CONFIG_HTTPS_PROXY npm_config_https_proxy NPM_CONFIG_ALL_PROXY npm_config_all_proxy
  export NO_PROXY="localhost,127.0.0.1,::1,[::1]"
  export no_proxy="$NO_PROXY" npm_config_no_proxy="$NO_PROXY" NPM_CONFIG_NO_PROXY="$NO_PROXY"
  export npm_config_noproxy="$NO_PROXY" NPM_CONFIG_NOPROXY="$NO_PROXY"
}

smoke_on_exit() {
  local rc=$? cleanup_rc=0
  trap - EXIT
  smoke_cleanup || cleanup_rc=$?
  if [[ "$rc" != 0 ]]; then exit "$rc"; fi
  exit "$cleanup_rc"
}

smoke_allocate_ports() {
  node - "$1" <<'NODE'
const net = require("node:net");
const servers = [];
const ports = [];

function allocate() {
  if (servers.length === Number(process.argv[2])) {
    process.stdout.write(`${ports.join(" ")}\n`);
    let pending = servers.length;
    for (const server of servers) server.close(() => --pending === 0 && process.exit(0));
    return;
  }

  const server = net.createServer();
  server.once("error", (error) => {
    process.stderr.write(`failed to allocate isolated release port: ${error.message}\n`);
    process.exit(1);
  });
  server.listen(0, "127.0.0.1", () => {
    servers.push(server);
    ports.push(server.address().port);
    allocate();
  });
}
allocate();
NODE
}

smoke_use_stable_node() {
  # Match the production and hosted-gate Node major when it is locally available.
  # Use the newest local Node 22: Proxy and Relay refuse to start below their
  # minimum version, so an older 22.x picked by glob order would fail every test.
  local node_bin newest=""
  while IFS= read -r node_bin; do
    if [[ -x "$node_bin/node" ]]; then
      newest="$node_bin"
    fi
  done < <(for dir in "$HOME"/.nvm/versions/node/v22*/bin; do [[ -d "$dir" ]] && printf '%s\n' "$dir"; done | sort -V)
  if [[ -n "$newest" ]]; then
    export PATH="$newest:$PATH"
  fi
}

smoke_is_local_url() {
  local url="$1"
  [[ "$url" =~ ^http://(localhost|127\.0\.0\.1)(:[0-9]+)?(/|$) ]] ||
    [[ "$url" =~ ^http://\[::1\](:[0-9]+)?(/|$) ]]
}

smoke_require_local_base_url() {
  local url="$1"
  local label="$2"

  if smoke_is_local_url "$url"; then
    return
  fi

  echo "ERROR: $label is local-first and refuses remote WEB_BASE_URL: $url" >&2
  echo "Use http://127.0.0.1:5173, or run a separate release/cloud check after deployment." >&2
  exit 2
}

smoke_check_web_entry() {
  local web_base_url="$1"
  local entry_url="${web_base_url%/}/src/app.tsx"
  local body

  if ! body="$(curl --noproxy '*' -fsS "$entry_url" 2>/dev/null)"; then
    return 2
  fi

  if printf '%s\n' "$body" | grep -qE 'Internal Server Error|Failed to resolve import|vite:import-analysis|ErrorOverlay'; then
    return 1
  fi

  return 0
}

smoke_report_web_entry_error() {
  local web_base_url="$1"
  local artifact_dir="$2"
  local entry_url="${web_base_url%/}/src/app.tsx"

  mkdir -p "$artifact_dir"
  curl --noproxy '*' -sS "$entry_url" >"$artifact_dir/web-entry-error.html" 2>/dev/null || true
  echo "ERROR: Web dev server responds at $web_base_url but cannot compile the app entry." >&2
  echo "Saved the Vite error response to: $artifact_dir/web-entry-error.html" >&2
  echo "Restart the stale dev server, or pass --base-url with a clean local port." >&2
}

smoke_vite_listener_pids() {
  local web_port="$1"
  lsof -tiTCP:"$web_port" -sTCP:LISTEN 2>/dev/null | sort -u
}

smoke_pid_is_self_or_descendant() {
  local candidate="$1"
  local owner="$2"
  local parent=""
  local depth=0

  [[ "$candidate" =~ ^[0-9]+$ && "$owner" =~ ^[0-9]+$ ]] || return 1
  while [[ "$candidate" -gt 1 && "$depth" -lt 64 ]]; do
    [[ "$candidate" == "$owner" ]] && return 0
    parent="$(ps -o ppid= -p "$candidate" 2>/dev/null | awk 'NR == 1 { gsub(/[[:space:]]/, ""); print }')"
    [[ "$parent" =~ ^[0-9]+$ && "$parent" != "$candidate" ]] || return 1
    candidate="$parent"
    depth=$((depth + 1))
  done
  return 1
}

smoke_capture_started_vite_ownership() {
  local listener_pid
  local listener_pids

  [[ -n "$SMOKE_STARTED_VITE_PID" && -n "$SMOKE_STARTED_VITE_PORT" ]] || return 1
  if ! kill -0 "$SMOKE_STARTED_VITE_PID" 2>/dev/null; then
    echo "ERROR: started Vite process $SMOKE_STARTED_VITE_PID exited before ownership validation" >&2
    return 1
  fi

  listener_pids="$(smoke_vite_listener_pids "$SMOKE_STARTED_VITE_PORT")"
  if [[ -z "$listener_pids" ]]; then
    echo "ERROR: no listener found for started Vite on port $SMOKE_STARTED_VITE_PORT" >&2
    return 1
  fi
  for listener_pid in $listener_pids; do
    if ! smoke_pid_is_self_or_descendant "$listener_pid" "$SMOKE_STARTED_VITE_PID"; then
      echo "ERROR: Vite port $SMOKE_STARTED_VITE_PORT is owned by unrelated pid $listener_pid, not started pid $SMOKE_STARTED_VITE_PID" >&2
      return 1
    fi
  done
  SMOKE_STARTED_VITE_LISTENER_PIDS="$listener_pids"
}

smoke_discard_unverified_vite_process() {
  local started_pid="$SMOKE_STARTED_VITE_PID"
  if [[ -n "$started_pid" ]] && kill -0 "$started_pid" 2>/dev/null; then
    kill "$started_pid" 2>/dev/null || true
    wait "$started_pid" 2>/dev/null || true
  fi
  SMOKE_STARTED_VITE_PID=""
  SMOKE_STARTED_VITE_PORT=""
  SMOKE_STARTED_VITE_LISTENER_PIDS=""
}

smoke_start_vite_if_needed() {
  local root="$1"
  local artifact_dir="$2"
  local web_base_url="$3"
  local web_port="${4:-}"
  local vite_host="${5:-127.0.0.1}"
  local policy="${6:-reuse}"

  if curl --noproxy '*' -fsS "$web_base_url" >/dev/null 2>&1; then
    if [[ "$policy" == "own" ]]; then
      echo "ERROR: release tests require a private Vite listener at $web_base_url" >&2
      return 1
    fi
    if [[ -n "${RELEASE_VITE_OWNER:-}" ]]; then
      local listeners pid
      listeners="$(smoke_vite_listener_pids "${web_base_url##*:}")" || return 1
      [[ -n "$listeners" ]] || return 1
      for pid in $listeners; do
        smoke_pid_is_self_or_descendant "$pid" "$RELEASE_VITE_OWNER" || return 1
      done
    fi
    if smoke_check_web_entry "$web_base_url"; then
      return
    fi
    smoke_report_web_entry_error "$web_base_url" "$artifact_dir"
    exit 1
  fi

  if [[ -n "${RELEASE_VITE_OWNER:-}" ]]; then
    echo "ERROR: release Vite listener disappeared at $web_base_url" >&2
    return 1
  fi

  if ! smoke_is_local_url "$web_base_url"; then
    echo "ERROR: Web server is not reachable at $web_base_url" >&2
    exit 1
  fi

  if [[ "$web_base_url" =~ :([0-9]+)(/|$) ]]; then
    web_port="${BASH_REMATCH[1]}"
  fi
  web_port="${web_port:-5173}"

  if lsof -nP -iTCP:"$web_port" -sTCP:LISTEN >/dev/null 2>&1; then
    echo "ERROR: Port $web_port is already in use, but $web_base_url is not healthy." >&2
    echo "Pass --base-url with a clean local port." >&2
    exit 1
  fi

  mkdir -p "$artifact_dir"
  if ! pnpm --dir "$root/packages/shared" run build >"$artifact_dir/shared-build.log" 2>&1; then
    echo "ERROR: Failed to build @dev-anywhere/shared before starting Vite." >&2
    tail -n 80 "$artifact_dir/shared-build.log" >&2 || true
    exit 1
  fi
  pnpm --dir "$root/apps/web" exec vite --host "$vite_host" --port "$web_port" --strictPort \
    >"$artifact_dir/vite.log" 2>&1 &
  SMOKE_STARTED_VITE_PID="$!"
  SMOKE_STARTED_VITE_PORT="$web_port"

  for _ in {1..40}; do
    if smoke_check_web_entry "$web_base_url"; then
      if smoke_capture_started_vite_ownership; then
        return
      fi
      smoke_discard_unverified_vite_process
      return 1
    fi
    sleep 0.25
  done

  if curl --noproxy '*' -fsS "$web_base_url" >/dev/null 2>&1; then
    smoke_report_web_entry_error "$web_base_url" "$artifact_dir"
  else
    echo "ERROR: Vite did not respond at $web_base_url" >&2
  fi
  tail -n 80 "$artifact_dir/vite.log" 2>/dev/null || true
  exit 1
}

smoke_require_local_real_chain() {
  local root="$1"
  local relay_port="${2:-3100}"
  local profile="${3:-local}"
  local relay="${4:-local}"
  local status

  if ! curl --noproxy '*' -fsS "http://127.0.0.1:$relay_port/health" >/dev/null 2>&1; then
    echo "ERROR: local relay is not healthy at http://127.0.0.1:$relay_port/health" >&2
    echo "Run: pnpm dev:restart" >&2
    exit 1
  fi

  if ! status="$(
    INIT_CWD="$root" pnpm --filter @dev-anywhere/proxy run dev -- --profile "$profile" serve status 2>&1
  )"; then
    echo "ERROR: proxy serve status failed" >&2
    printf '%s\n' "$status" >&2
    exit 1
  fi

  if ! printf '%s\n' "$status" | grep -q "Service: ready"; then
    echo "ERROR: local proxy serve daemon is not running" >&2
    printf '%s\n' "$status" >&2
    echo "Run: pnpm dev:restart" >&2
    exit 1
  fi

  if ! printf '%s\n' "$status" | grep -qE "Relay:[[:space:]]+$relay[[:space:]]+\\("; then
    echo "ERROR: proxy serve is not using relay $relay" >&2
    printf '%s\n' "$status" >&2
    echo "Run: INIT_CWD=\"$root\" pnpm --filter @dev-anywhere/proxy run dev --" >&2
    echo "       --profile $profile serve restart --relay $relay" >&2
    exit 1
  fi

  if ! printf '%s\n' "$status" | grep -q "Relay:   connected"; then
    echo "ERROR: proxy serve is not connected to the local relay" >&2
    printf '%s\n' "$status" >&2
    exit 1
  fi
}

smoke_cleanup() {
  local rc=0
  if [[ -n "$SMOKE_STARTED_VITE_PID" ]]; then
    local listener_pid
    local owned_listener_pids=""
    for listener_pid in $SMOKE_STARTED_VITE_LISTENER_PIDS; do
      if smoke_pid_is_self_or_descendant "$listener_pid" "$SMOKE_STARTED_VITE_PID"; then
        owned_listener_pids="$owned_listener_pids $listener_pid"
      fi
    done
    kill "$SMOKE_STARTED_VITE_PID" 2>/dev/null || true
    for listener_pid in $owned_listener_pids; do
      if [[ "$listener_pid" != "$SMOKE_STARTED_VITE_PID" ]]; then
        kill "$listener_pid" 2>/dev/null || true
      fi
    done
    # A following gate may immediately probe the same port. Do not let it see
    # the dying Vite process as healthy and then inherit an ownerless server.
    wait "$SMOKE_STARTED_VITE_PID" 2>/dev/null || true
    SMOKE_STARTED_VITE_PID=""
    if [[ -n "$SMOKE_STARTED_VITE_PORT" ]]; then
      for _ in $(seq 1 50); do
        if ! lsof -nP -iTCP:"$SMOKE_STARTED_VITE_PORT" -sTCP:LISTEN >/dev/null 2>&1; then
          break
        fi
        sleep 0.1
      done
      if lsof -nP -iTCP:"$SMOKE_STARTED_VITE_PORT" -sTCP:LISTEN >/dev/null 2>&1; then
        echo "ERROR: Vite port $SMOKE_STARTED_VITE_PORT did not close during cleanup" >&2
        rc=1
      fi
      SMOKE_STARTED_VITE_PORT=""
    fi
    SMOKE_STARTED_VITE_LISTENER_PIDS=""
  fi
  return "$rc"
}
