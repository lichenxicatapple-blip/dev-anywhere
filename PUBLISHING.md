# Publishing DEV Anywhere

## Release artifacts

A single `vX.Y.Z` git tag produces three public artifacts:

| Kind   | Name                                                                                                         | What it's for                                                    |
| ------ | ------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------- |
| npm    | `@dev-anywhere/proxy`                                                                                        | Local proxy CLI, including the account-free Quick Tunnel command |
| npm    | `@dev-anywhere/relay`                                                                                        | Combined Relay and Web server                                    |
| Docker | `crpi-ibzynlurwxb2ye5w.cn-guangzhou.personal.cr.aliyuncs.com/lichenxicatapple-blip/dev-anywhere-relay:<tag>` | Production combined Relay and Web container                      |

`@dev-anywhere/shared` stays `private: true` and is bundled into the published npm packages via tsup `noExternal`.

## Release pipeline

通过 `bash scripts/release/release.sh X.Y.Z` 或等价的 `pnpm release X.Y.Z` 创建版本。脚本按以下顺序执行。

1. 确认当前分支是与 `origin/main` 一致的 `main`，并校验目标版本和 CHANGELOG。
2. 探测当前 main 提交的三平台升级验收，与本地发布检查、smoke、进程/网络 Chaos 和完整 Android Chrome 门禁并行等待。
3. 再次确认该提交的六项原生升级验收通过，复核远端、工作区和受测产物后同步五个 package 版本号。
4. 创建 release commit 和附注标签 `vX.Y.Z`，将 main 与标签原子推送。

所有贡献 PR 都会通过 `.github/workflows/ci.yml` 运行单元测试和发布包检查。普通改动推送到 `main` 后，`.github/workflows/main.yml` 会再次运行同一套 CI 和独立 Chaos 检查，但不会修改版本、创建 PR、创建 tag 或发布产物。

本地脚本推送 `vX.Y.Z` tag 后，`.github/workflows/release.yml` 会执行：

1. `publish-images` 构建 `dev-anywhere-relay`，向 GHCR 以及可选的阿里云 ACR 推送 `latest`、`vX.Y.Z`、`X.Y.Z`、`X.Y` 和 `X`。
2. `publish-npm` 构建 workspace，先发布 `@dev-anywhere/relay`，再发布依赖相同 Relay 版本的 `@dev-anywhere/proxy`。
3. `verify-npm` 在 20 分钟内并行检查两个公开包的目标版本和下载信息。若超时，使用 Actions 的 **Re-run failed jobs** 继续核验，避免再次提交已受理的包。
4. 镜像和 npm 验证均成功后，`ensure-github-release` 检查并补建缺失的 GitHub Release。

每个包的提交回执以 `npm-accepted-<包名>-<版本>` 保存 7 天。遇到 npm 已暂存版本或上传结果未知时，同样保留回执并等待公开仓库验证。回执只用于避免重复上传，两个包的版本、下载地址和完整性字段都通过校验后才算成功。若持续不可见，先核对该版本的 npm 发布记录及回执，避免盲目重发。

发布 workflow 的正常入口只有 `v*.*.*` tag push。恢复已有标签时，从最新 main 手动触发 `workflow_dispatch`。仅恢复镜像时关闭 `publish_npm`，两个 npm 包仍须通过只读验证。若已有更高正式标签，恢复只写精确版本镜像，保留现有的 `latest`、`X` 和 `X.Y`。

GHCR 使用 workflow 的 `GITHUB_TOKEN`；npm 发布需要 `NPM_TOKEN`。阿里云 ACR 发布需要 `ACR_REGISTRY`、`ACR_NAMESPACE`、`ACR_USERNAME` 和 `ACR_PASSWORD`。

## Preparing changes

提交和 PR 标题建议使用 Conventional Commits 格式，方便理解变更范围：

```text
fix(proxy): restore Codex session titles
feat(web): add attachment previews
```

发布前先决定明确的 `X.Y.Z` 版本，并在 `CHANGELOG.md` 添加 `## [X.Y.Z] - YYYY-MM-DD`。不要手工修改 package 版本或创建 tag，发布脚本会统一处理。

涉及移动端行为时，在正式发布前仍需完成 Android 或 iPad 对应验收。

发布开始后可以这样跟踪：

```bash
gh run list --workflow "Main Verification" --limit 5
gh run list --workflow Release --limit 5
gh run watch <run-id> --exit-status
```

如果发布 workflow 失败，可在 GitHub Actions 中重新运行失败任务；发布步骤会跳过已经存在的 npm 版本。不要移动或覆盖已经公开的 tag。

## Local release

补充 CHANGELOG 条目后，在与远端一致的本地 `main` 运行：

```bash
pnpm release X.Y.Z
```

遇到中断，修复原因后在相同 checkout 重跑同一命令。只有 `CHANGELOG.md` 可以预先修改。每次从源提交开始都会执行 `release:check`，并在两小时内复用输入一致、完整通过且清理成功的 smoke、Chaos、Android 结果。Android 续跑会启动专用模拟器核对系统和 Chrome 版本。变更提交、依赖、测试环境或构建产物会使结果失效。使用 `bash scripts/release/release.sh --fresh X.Y.Z` 强制从头验证。

本地记录和互斥锁位于 Git 公共目录下的 `dev-anywhere-release/`。若发布提交已经创建，重跑时会校验其父提交、文件树、附注标签与远端引用后继续推送。若只有一个引用更新或远端已分叉，先核实两个引用，切勿强推或改写已有标签。若进程异常终止且锁仍在，先检查 `lock/owner` 对应的进程及其子进程已退出，再移除该锁。

仅在用户明确授权紧急发布时才可使用 `--emergency`。它跳过测试、CLI 运行检查、Chaos 和 Android 门禁，保留格式、lint、类型、脚本语法、构建与包检查。

```bash
pnpm run release -- --emergency X.Y.Z
```

### Releasing from Windows

正常发布的进程 Chaos 和 Android 门禁依赖 Linux/POSIX 工具。目前 Windows 开发机通过 WSL Ubuntu 运行完整发布流程；本地预览仍可直接使用 PowerShell 或 CMD。

在 WSL 的 Linux 文件系统中建立独立 checkout，使用 Node.js 22.22.2、pnpm 9，并安装 `build-essential`、`screen`、`lsof`、Playwright Chromium 及其依赖。不要复用 Windows checkout 的 `node_modules`，其中的原生模块与 Linux 不兼容。

Android 门禁默认使用 Android 17 QPR2（API 37.2）的 Google Play 16 KB 系统镜像。Linux 需要 Android SDK 和可访问的 `/dev/kvm`。安装 `system-images;android-37.2;google_apis_playstore_ps16k;<ABI>`，其中 x86_64 主机使用 `x86_64`，ARM64 主机使用 `arm64-v8a`。设置 `ANDROID_HOME` 并将 SDK 的 `platform-tools` 加入 `PATH` 后，仍使用同一个 `pnpm release X.Y.Z` 入口。

## First-time repo setup

1. 在 GitHub 仓库 Settings -> Secrets and variables -> Actions 中添加 `NPM_TOKEN`，它需要能够发布两个 npm 包。
2. GitHub Actions 默认保持只读；只有 Release workflow 的 npm、镜像和 GitHub Release 步骤使用所需的最小写权限。
3. 阿里云 ACR 发布需要 `ACR_REGISTRY`、`ACR_NAMESPACE`、`ACR_USERNAME` 和 `ACR_PASSWORD`。
4. 保持阿里云 ACR 仓库公开，VPS 才能在未登录时执行 `docker pull`。
5. 第一次发布会创建 GHCR package；如果要通过 `REGISTRY_BASE=ghcr.io/lichenxicatapple-blip` 使用它，需要将 package 设为公开。

## Version policy

- DEV Anywhere 只使用一个产品版本；本地发布脚本会同步根 package、Proxy、Relay、Web 和 Shared 的版本。
- Pre-`1.0.0`: minor bumps may include breaking changes. Document user-facing breakage in release notes or the changelog.

## VPS deploy

Production deploys must use published images. Do not deploy from local-only images or installer bypasses.

The installer defaults to Aliyun ACR:

```bash
IMAGE_TAG=X.Y.Z ./scripts/deploy/install-relay.sh --ssh ubuntu@dev-anywhere.example.com dev-anywhere.example.com
```

To deploy from GHCR explicitly, pass `REGISTRY_BASE=ghcr.io/lichenxicatapple-blip`.

The installer reuses `/opt/dev-anywhere/.env` when relay tokens already exist, pulls the requested image tag, restarts Docker Compose, and verifies:

```bash
curl -fsS https://dev-anywhere.example.com/health
```

Direct VPS mode is also supported:

```bash
sudo ./scripts/deploy/install-relay.sh dev-anywhere.example.com
```

The installer prints two credentials:

- `RELAY_PROXY_TOKEN`: put this in each developer machine's `~/.dev-anywhere/config.json` as `relays.cloud.proxyToken`.
- `RELAY_CLIENT_TOKEN`: open `https://dev-anywhere.example.com/`, then paste this value in Settings -> Relay Token.

## Automatic update acceptance

Normal releases require six automatic update checks on the same main commit.
Linux and Windows run daemon and system service modes in separate jobs. One
macOS runner checks service registration, then runs both upgrades in isolated
profiles. Missing or skipped steps block release.

The jobs install the published `0.9.8` baseline, then build the candidate Proxy and
Relay into two higher versions served only by a registry bound to localhost.
Nothing is published. The first upgrade verifies migration from the old release;
the second exercises the new updater. Both use real npm, native modules, OS
services and shells. Each job checks:

- Two consecutive Relay-directed upgrades with the original terminal still usable.
- A stalled package download, local package recovery and the old daemon staying available.
- Success after the configured retry interval, without manually installing the
  target version or restarting Proxy.
- The system service host and terminal worker keeping their original process identities.

CI sets `DEV_ANYWHERE_AUTO_UPDATE_RETRY_INITIAL_MS=10000` so failure recovery waits
10 seconds before retrying. The acceptance script uses the same default; set the
variable to override it. This changes only the waiting interval: the real timer,
npm download, package recovery and service restart still run. Production defaults
to 15 minutes, with exponential backoff capped at six hours; unit tests verify
those defaults without waiting in real time.

Windows system service acceptance uses a disposable ordinary account without a
desktop login. Workflow artifacts retain service and updater logs. A failed,
cancelled or missing platform result does not satisfy the release gate.

## Verify the published update

For a regular release, publish both npm packages and the Docker image, deploy the
new version to the VPS, then let the running local Proxy update to the Relay's
version. Keep the local installation on its previous version until this happens.

1. Before deploying the VPS, run `dev-anywhere serve status` and confirm the local
   Proxy is connected to `cloud` with `Updates: automatic (follows Relay)`.
2. Deploy the published VPS image and confirm `/health` reports the target version.
3. Wait for the local Proxy to install and restart itself. Check
   `dev-anywhere serve status` and `dev-anywhere --version`: both must report the
   target version, the Relay must be connected, and existing sessions must remain.
4. If it does not update, inspect the newest nonempty `auto-update-*.log` and
   `service-*.log` files in the profile's log directory. For the default profile,
   this is `~/.dev-anywhere/logs` (`%USERPROFILE%\.dev-anywhere\logs` on Windows).
   Record the failure and observe the scheduled retry; the first retry is after
   15 minutes.

Do not manually install the target version or restart the local service before
observing the automatic update. Manual installation bypasses this release check.

When verifying changes to the updater, the starting Proxy must already contain
the new updater code. A successful upgrade into that version only verifies the
previous updater. To verify failure recovery in a real environment, observe a
failed download, the old version remaining usable, and a later automatic retry
reaching the Relay version after downloads work again. Record which of these
outcomes were actually observed.

### Manual recovery

Use manual installation when automatic updates are disabled or unsupported, or
when a diagnosed failure requires restoring service. Preserve the update logs
and record this as manual recovery, not a successful automatic update:

```bash
npm install -g @dev-anywhere/proxy@X.Y.Z
dev-anywhere serve restart --relay cloud
dev-anywhere serve status
```

### First-time local setup

For first-time local setup:

```bash
npm install -g @dev-anywhere/proxy
dev-anywhere init
# edit ~/.dev-anywhere/config.json: set relays.cloud.url and relays.cloud.proxyToken
dev-anywhere serve start --relay cloud
```

## Standalone Relay And Web Without TLS

For local development only:

```bash
npm install -g @dev-anywhere/relay
RELAY_PROXY_TOKEN=$(openssl rand -hex 24) \
RELAY_CLIENT_TOKEN=$(openssl rand -hex 24) \
PORT=3100 dev-anywhere-relay
```
