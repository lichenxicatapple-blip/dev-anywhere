#!/usr/bin/env bash
# Vitest wrapper: prefer local Node 22 for stable jsdom/localStorage behavior.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
source "$ROOT/scripts/lib/smoke-common.sh"

smoke_use_stable_node
unset NO_COLOR FORCE_COLOR
# Unit tests must not inherit provider overrides from the developer's active shell/session.
# Tests that exercise custom binaries set these variables explicitly inside their own process.
unset CLAUDE_BIN CODEX_BIN KIMI_BIN CURSOR_BIN AGY_BIN GROK_BIN
# Tests launched inside an Agent session must not inherit its delegation identity.
unset DEV_ANYWHERE_DELEGATE_CONTEXT DEV_ANYWHERE_DELEGATE_SOCKET \
  DEV_ANYWHERE_DELEGATE_SESSION DEV_ANYWHERE_DELEGATE_PROOF
exec vitest run "$@"
