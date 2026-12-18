#!/usr/bin/env bash
# 唯一发布入口: 验证发布源分支 → 验证 CHANGELOG → release:check → 快速 release:smoke
# → Chaos 门禁 → Android Chrome 门禁 → 同步 5 个 package.json → commit/tag/push。
#
# 发布必须基于 main，并且本地 main 必须与 origin/main 完全一致。
#
# CHANGELOG.md 必须在跑脚本前写好 ## [X.Y.Z] - YYYY-MM-DD entry。脚本只校验存在,
# 不替你写——发布说明是创意工作, 自动生成不靠谱。
#
# 用法:
#   bash scripts/release/release.sh 0.2.2
#   bash scripts/release/release.sh --fresh 0.2.2
#   bash scripts/release/release.sh --emergency 0.2.2
#
# 正常发布运行 release:smoke、Chaos 与 Android Chrome 全部门禁。
# 紧急发布跳过所有测试和 CLI 运行型 smoke，仅运行格式、lint、类型、语法、构建与包检查。
# 两种模式都验证版本、发布源、CHANGELOG、工作区和 tag；真实文件链路仍按需运行。
# 也可以用 RELEASE_EMERGENCY=1 bash scripts/release/release.sh 0.2.2。
# 幂等: 失败重跑会检测 commit / tag 是否已存在并跳过, 不会创建重复 commit。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"

# Keep network settings for Git, gh, install and publishing. Only the local
# test children sanitize their environment.
source "$ROOT/scripts/lib/smoke-common.sh"
smoke_use_stable_node
exec node scripts/release/release.mjs "$@"
