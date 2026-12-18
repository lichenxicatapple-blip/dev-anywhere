#!/usr/bin/env bash
# Fast, deterministic release gate. Keep environment-heavy checks in deep.sh so
# Android/ADB/provider/process faults do not make every version cut unpredictable.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
source "$ROOT/scripts/lib/smoke-common.sh"
source "$ROOT/scripts/lib/stage-timing.sh"

ARTIFACT_DIR="${RELEASE_SMOKE_ARTIFACT_DIR:-$ROOT/artifacts/release-smoke}"
TIMING_REPORT="$ARTIFACT_DIR/timing.tsv"

mkdir -p "$ARTIFACT_DIR"
stage_timing_init "$TIMING_REPORT"
smoke_use_stable_node
smoke_isolate_network
trap smoke_on_exit EXIT

run_timed_stage "unit" pnpm test:unit
ports="$(smoke_allocate_ports 2)"
read -r web_port relay_port <<<"$ports"
BASE_URL="http://127.0.0.1:$web_port"
export DEV_ANYWHERE_WEB_RELAY_TARGET="http://127.0.0.1:$relay_port"
run_timed_stage "vite-start" smoke_start_vite_if_needed "$ROOT" "$ARTIFACT_DIR" "$BASE_URL" "$web_port" 127.0.0.1 own
[[ -n "$SMOKE_STARTED_VITE_PID" && -n "$SMOKE_STARTED_VITE_LISTENER_PIDS" ]] || exit 1
export RELEASE_VITE_OWNER="$SMOKE_STARTED_VITE_PID"
run_timed_stage "layout-e2e" env WEB_BASE_URL="$BASE_URL" pnpm test:layout
# Full fake-relay desktop coverage is fast and deterministic enough to remain blocking.
# Do not list a second subset here: that previously reran six specs already covered by test:pc.
# Native input, focus and animation checks share the machine's compositor. Match CI's serial
# default instead of deriving concurrency from CPU count; faster hosts can opt into more workers.
run_timed_stage "desktop-e2e" env WEB_BASE_URL="$BASE_URL" pnpm test:pc --workers="${RELEASE_PC_WORKERS:-1}"

print_stage_timing_summary
echo "release smoke passed"
