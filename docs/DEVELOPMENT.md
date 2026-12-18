# 开发指南

本文面向准备修改 DEV Anywhere 本身的贡献者。安装和部署请从根目录 [README](../README.md) 开始。

## 本地启动

需要：

- Node.js 22.22.2 或更高版本（Cursor 历史依赖内置的 `node:sqlite`），与发布验证和 CI 一致；
- pnpm 9，与 CI 保持一致；
- macOS、Linux 或原生 Windows 11；
- 可选：已经登录的 Claude Code、Codex、Kimi Code、Cursor CLI，用于验证真实 coding agent 链路；
- 可选：`cloudflared`，用于验证 Quick Tunnel。

安装 pnpm 和项目依赖：

```bash
corepack enable
corepack prepare pnpm@9 --activate
pnpm install --frozen-lockfile
```

初始化本地配置。该命令只会在配置不存在时创建文件，不会覆盖已有配置：

```bash
pnpm --filter @dev-anywhere/proxy run dev -- init
```

默认配置包含指向 `ws://localhost:3100` 的 `local` profile。启动本地 Relay、Web 和 Proxy：

```bash
pnpm dev:restart -- --profile local --relay local
pnpm dev:health -- --profile local
```

脚本会打印 Web 地址和本轮日志位置。默认 Web 地址为 `http://localhost:5173`，Relay 地址为 `http://localhost:3100`。开发环境使用独立的 `local` profile，不会重启正在使用的 `default` profile。

`dev:restart`、`dev:web` 和 `dev:health` 支持直接在 Windows PowerShell 或 CMD 中运行，无需 Bash、WSL 或额外启动脚本。Windows 入口会直接使用项目已安装的 Node.js 工具；安装好依赖后，也可以使用 `npm run dev:restart`、`npm run dev:health` 和 `npm run dev:web -- --relay local --port 5173`。

省略 `--profile` 时，`dev:restart` 和 `dev:health` 会从配置中查找指向 `ws://localhost:<relay-port>` 的 Relay 和 profile，不依赖它们叫做 `local`。可用 `--relay-port`、`--web-port`、`--log-dir` 调整端口和日志位置；`dev:restart` 还支持 `--log-retention`（默认保留 50 轮，`0` 表示不清理）。显式指定 `--profile` 后，可通过 `RELAY_URL` 连接隔离 Relay；PowerShell 中设置环境变量使用 `$env:RELAY_URL = "ws://localhost:3101"`，恢复时使用 `Remove-Item Env:RELAY_URL`。

Windows 的 Relay 和 Web 在后台启动，不弹出控制台窗口。重启命令只会结束当前仓库由该入口记录并确认身份的进程；其他程序占用端口时会报错，可先停止占用程序或指定其他端口。进程记录位于 `.tmp/dev-services/`，每个仓库的日志使用独立文件名，避免清理其他仓库的日志。`dev:web` 保持前台运行，按 `Ctrl+C` 停止；指定端口被占用时会向后寻找可用端口。

其他仍调用 `.sh` 的测试、发布和故障注入命令依赖 Bash 及其平台工具；以上 Windows 支持覆盖本地预览和健康检查。

如果已有配置中没有 `local` profile，先在 `~/.dev-anywhere/config.json` 中增加一个指向 `ws://localhost:3100` 的 Relay，并让 `local` profile 使用它。

## 常用开发命令

重启完整本地链路：

```bash
pnpm dev:restart -- --profile local --relay local
```

只重启 Relay：

```bash
pnpm dev:relay:restart
```

只启动 Web 开发服务器，需要已有 Relay 可供连接：

```bash
pnpm dev:web -- --relay local --port 5173
```

检查 Proxy 状态：

```bash
pnpm --filter @dev-anywhere/proxy run dev -- \
  --profile local \
  serve status
```

启动一个可被本地 Web 接管的 Claude Code 会话：

```bash
pnpm --filter @dev-anywhere/proxy run dev -- \
  --profile local \
  claude
```

Codex：

```bash
pnpm --filter @dev-anywhere/proxy run dev -- \
  --profile local \
  codex
```

Kimi Code：

```bash
pnpm --filter @dev-anywhere/proxy run dev -- \
  --profile local \
  kimi
```

Kimi Code 同时接入 PTY 终端与 ACP 聊天链路：可以用上面的命令启动并接管终端，也可以在 Web 中新建终端或聊天会话。ACP 聊天测试应覆盖流式输出、工具调用与审批、取消当前回合，以及从历史会话恢复。

Cursor CLI：

```bash
pnpm --filter @dev-anywhere/proxy run dev -- \
  --profile local \
  cursor
```

Cursor CLI 同样接入 PTY 终端与 ACP 聊天链路。ACP 聊天测试应覆盖流式输出、工具调用与审批、提问、计划批准、取消当前回合，以及用 native session id 恢复（`session/load` 失败时应如实报错，不自动新建会话）。

测试 coding agent 创建流程时，不要让它修改当前仓库。可以在 Web 中选择临时目录，或者为终端命令指定一次性工作目录：

```bash
DEV_ANYWHERE_CWD="$(mktemp -d)" \
  pnpm --filter @dev-anywhere/proxy run dev -- \
  --profile local \
  claude
```

## 仓库结构

```text
apps/
  proxy/    开发机服务、PTY、coding agent 适配、文件与会话管理
  relay/    Relay、Web 托管、认证、文件和语音端点
  web/      React 界面、终端与聊天视图
packages/
  shared/   Proxy、Relay 与 Web 共用的协议、类型和日志能力
scripts/
  deploy/   VPS 部署
  dev/      本地开发环境与健康检查
  quality/  格式、静态检查和单元测试
  release/  发布检查、打包和发版
  test/     浏览器、移动端与集成测试
docs/       长期维护的中文文档和 README 媒体资源
```

`shared` 不依赖应用。Proxy、Relay 和 Web 通过共享协议协作，不直接读取彼此的内部状态。

## 深入文档

- [PTY 网络同步设计](./PTY-NETWORK-SYNC.md)：系统模型、消息协议、一致性约束与故障恢复策略。

## 配置

用户配置位于 `~/.dev-anywhere/config.json`，顶层字段包括：

- `defaultProfile`
- `profiles`
- `relays`
- `agentCli`
- `logLevel`

`profiles` 选择 Relay，`relays` 保存 URL 与 Proxy Token。`agentCli` 可以通过 `claudeBin`、`codexBin`、`kimiBin` 和 `cursorBin` 指定 Claude Code、Codex、Kimi Code、Cursor CLI 的绝对路径；对应的 `CLAUDE_BIN`、`CODEX_BIN`、`KIMI_BIN` 和 `CURSOR_BIN` 可以临时覆盖配置。Cursor CLI 探测顺序为 `CURSOR_BIN` → `agent` → `cursor-agent`，不会把 Cursor IDE 的 `cursor` 可执行文件当成 Cursor CLI。

配置由 Zod schema 校验。新增字段时应同时修改 schema、默认配置、相关测试和用户文档。

## Agent CLI 兼容处理

本地命令和网页创建、恢复 Codex 终端会话时，连接方式和后台 App Server 的生命周期由 Codex CLI 决定。DEV Anywhere 不会启动常驻的 `codex app-server --listen unix://`、强制添加 `--remote`，也不会更新或重启已有 daemon。用户显式传入的 `--remote`、`--no-daemon` 仍由 CLI 处理。聊天模式继续通过每个会话独立的 `stdio://` 子进程交换消息。

终端通过 Codex 的 `current-dir` 和 `session-id` 标题字段跟踪工作目录。如果目录被截断，Proxy 只尝试通过 `codex app-server proxy` 查询已加载的对应线程。无法确认路径时保留上次已知的目录。排查模型列表差异时，可以用 `codex app-server daemon version` 查看 CLI 和后台服务的版本，并在新终端的 `/model` 中验证可用模型。

通过本地 `dev-anywhere` 命令或网页创建、恢复 Codex 终端会话时，DEV Anywhere 会关闭星芒特效（`tui.whimsy=false`），以避免终端显示问题。直接运行 `codex` 时仍使用用户自己的设置。已有 Codex 进程需要退出并重新启动或恢复会话，才能应用这个设置；刷新网页不会生效。

Codex 的 `Action Required` 标题也用于普通提问，不能用来可靠识别权限审批。为避免误提交普通提问，Codex 终端会话不提供 `Always yes` 自动回车。用户仍可在终端内确认，或在启动会话时选择审批策略。

Cursor ACP 聊天模式不支持“智能自动”审批，因此创建会话时不提供该选项。

## 测试

开发启动工具和 Vite 连接容错回归可直接在 Windows、macOS 或 Linux 运行：

```bash
pnpm test:dev
```

Vite 6.4.2 的重连探测缺少 WebSocket 错误处理；`patches/vite@6.4.2.patch` 通过 pnpm 自动应用，避免异常关闭帧使开发服务器退出。升级 Vite 时，应重新检查补丁并运行这项回归。

### 静态检查与单元测试

```bash
pnpm quality:check
```

该命令并行运行格式检查、ESLint、TypeScript、Knip 和单元测试。需要单独定位问题时，可以运行：

```bash
pnpm format:check
pnpm lint
pnpm typecheck
pnpm knip
pnpm test:unit
```

验证全部 workspace 能否构建：

```bash
pnpm build
```

### 桌面浏览器

```bash
pnpm test:pc
```

桌面 E2E 覆盖会话创建、聊天与 PTY、文件、审批、设置和布局。观察目标用例时可以使用 Playwright headed 模式：

```bash
pnpm --filter @dev-anywhere/web exec playwright test \
  e2e/pc/functional-walkthrough.spec.ts \
  --headed
```

### 移动端

串行运行完整移动端门禁：

```bash
pnpm test:mobile
```

该入口始终只使用一台模拟器，机器上即使还有其他在线设备也不会自动并行，避免第二台模拟器影响宿主机图形、CDP 与键盘时序。正式发布门禁也只允许使用这个串行入口。
发布门禁还固定使用软件 GPU 渲染，避免 macOS host GPU/MoltenVK 波动；可通过
`RELEASE_MOBILE_GPU_MODE` 显式覆盖。

只有需要主动评估并行吞吐或资源竞争时，才显式运行：

```bash
TEST_MOBILE_PARALLEL_WORKERS=2 pnpm test:mobile:parallel
```

并行入口不会由发布流程调用；依赖真实 Android IME 与 `visualViewport` 的 spec
仍会在普通分片结束后独占一台模拟器串行执行。

Android 测试环境管理：

```bash
pnpm test:mobile:emulators:list
pnpm test:mobile:emulators:create
pnpm test:mobile:emulators:start
pnpm test:mobile:emulators:stop
```

调试工具：

```bash
pnpm tools:emu-debug
pnpm tools:ipad-debug
```

Playwright 的移动 viewport 可以验证响应式布局。软键盘、系统输入法、音频路由和实体键盘还需要在对应操作系统与浏览器中验证。

### 集成与稳定性

```bash
pnpm test:integration
pnpm dev:chaos
```

集成测试覆盖 Relay 与 Proxy 的真实连接。Chaos 测试覆盖进程退出、重连、PTY 和 coding agent 生命周期，运行时间与资源开销更高。

提交前至少运行与改动范围对应的测试。修改共享协议、Relay 鉴权、PTY 生命周期、移动输入或 Voice Pilot 时，不能只依赖单个单元测试。

## 调试与产物

先取得可复现步骤、DOM 状态、事件 trace 或 Proxy/Relay 日志，再修改实现。

- 不用设备尺寸常量推断软键盘、实体键盘或浏览器工具栏；使用浏览器实际暴露的 viewport、focus 和输入事件。
- PTY 滚动、触摸与键盘行为由状态机和控制器统一管理，避免在多个事件回调中增加互相覆盖的例外。
- 会重启服务、清理会话或注入故障的测试只能使用隔离 profile。
- 临时探针和诊断产物放入 `artifacts/` 或系统临时目录，不进入正式产品路由。

常用日志与测试产物：

```text
~/.dev-anywhere/logs/
~/.dev-anywhere/profiles/local/logs/
artifacts/
apps/web/test-results/
apps/web/artifacts/
```

默认 profile 的 Proxy 服务日志位于：

```text
~/.dev-anywhere/logs/service.log
```

浏览器诊断包可能包含会话 ID、开发机名称和布局信息。提交 issue 或公开测试产物前，先检查其中是否包含 Token 或其他敏感内容。

## 发布

本节供维护者使用。发布前先在 `CHANGELOG.md` 中增加目标版本，提交普通改动，并确保本地 `main` 与 `origin/main` 一致。

执行完整发布流程：

```bash
pnpm release <version>
```

脚本会运行发布检查、快速 smoke 门禁、进程/网络 Chaos 和完整 Android Chrome 门禁，随后更新 package 版本、创建 release commit 和 tag，然后推送。快速门禁只保留确定性的单测、布局和完整桌面浏览器测试，用于开发阶段快速反馈；Chaos 与 Android 都是每次正式发布的阻断条件。需要单独执行快速门禁时使用：

```bash
pnpm release:check
pnpm release:smoke
```

真实上传下载链路、进程/网络 Chaos 和完整 Android Chrome 测试由深度门禁承载：

```bash
pnpm release:deep
```

也可以只跑与改动相关的慢速层：

```bash
RELEASE_DEEP_SCOPE=real pnpm release:deep
RELEASE_DEEP_SCOPE=chaos pnpm release:deep
RELEASE_DEEP_SCOPE=mobile pnpm release:deep
```

其中 `chaos` 和 `mobile` scope 都会由本地 `pnpm release` 自动执行并阻塞打 tag。Android Chrome 依赖开发机上的专用模拟器，因此只作为本地发布门禁。GitHub 的 Main Verification 保留普通 CI 与独立 Chaos 检查，但不会创建版本、tag 或发布 PR；只有本地发布脚本推送的 tag 才会触发产物发布。`real` 文件链路保持按需运行：

- Relay/Proxy 重连与进程生命周期：Chaos 每次正式发布必跑；真实文件链路按需运行。
- Android E2E：每次正式发布必跑；移动端软键盘、触摸、长按选区、横竖屏或 Voice Pilot 改动还应在开发过程中提前运行。
- 测试基础设施、Playwright fixture、发布与部署脚本：完整 `release:deep`。

`release:smoke` 和 `release:deep` 分别把各阶段耗时写入 `artifacts/release-smoke/timing.tsv` 和 `artifacts/release-deep/timing-<scope>.tsv`。正式发布中断后可重跑同一命令，复用规则见 [发布流程](../PUBLISHING.md#local-release)。

tag 推送后，GitHub Actions 发布 `@dev-anywhere/proxy`、`@dev-anywhere/relay` 和 Relay Docker 镜像。发布完成后还应验证一次 Quick Tunnel，并用现有 Token 执行一次 VPS 幂等升级。
