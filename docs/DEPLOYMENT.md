# VPS 部署

本指南用于把 DEV Anywhere 长期运行在自己的 VPS 上。只想先体验功能时，使用 [Quick Tunnel](../README.md#方式一quick-tunnel体验) 即可，不需要 VPS、域名或 Cloudflare 账号。

## 准备工作

部署前需要：

- 一台有公网 IPv4 的 Linux VPS；
- VPS 的 root 账户，或能执行 `sudo` 的普通账户；
- 对公网开放的 `80` 和 `443` 端口；
- 直接在 VPS 部署时需要 Bash 和 `curl`；从本地部署时，macOS/Linux 使用 Bash、`curl` 和 SSH，Windows 使用原生 PowerShell 和 OpenSSH 客户端。

公网入口可以直接使用 VPS 的 IPv4 地址，也可以使用一个已经将 `A` 记录指向该 VPS 的域名。两种方式都只提供 HTTPS/WSS，不会把应用直接暴露在 HTTP 上。

无需安装 Git 或克隆仓库。macOS、Linux 和 Windows 都可以发起 SSH 部署；运行 Relay 的 VPS 仍须为 Linux。

部署脚本支持使用 `apt-get` 或 `yum` 的发行版。缺少 Docker、Nginx 或 Certbot 时会自动安装，Docker Compose 必须为 v2。公网 IP 模式需要 Certbot 5.4 或更高版本；系统版本过低时，脚本会在独立虚拟环境中安装新版本，这要求系统提供 Python 3.10 或更高版本。

使用域名时，先确认 DNS 已经生效：

```bash
dig +short dev-anywhere.example.com
```

输出应包含 VPS 的公网 IP。直接使用公网 IP 时不需要 DNS 或域名。

## 配置 SSH 免密登录

从本地发起部署前，需要确保本机可以通过 SSH 密钥登录 VPS。直接登录 VPS 部署时可跳过本节。下文使用 `203.0.113.10` 代表 VPS 的公网 IPv4，使用 `dev-anywhere.example.com` 代表指向 VPS 的域名。两者都是文档专用的示例地址；执行命令前必须替换为自己的实际地址。

如果本机还没有 SSH 密钥，先生成一对密钥：

```bash
ssh-keygen -t ed25519
```

将 `~/.ssh/id_ed25519.pub` 的内容添加到云服务商提供的 SSH 公钥配置中，或写入 VPS 登录账户的 `~/.ssh/authorized_keys`。系统提供 `ssh-copy-id` 时，也可以直接上传：

```bash
ssh-copy-id root@203.0.113.10
```

确认本地可以在不输入密码的情况下执行远程命令：

```bash
ssh -o BatchMode=yes root@203.0.113.10 'echo SSH ready'
```

看到 `SSH ready` 后即可继续。使用普通账户时，该账户还必须能够免交互执行 `sudo`。

## 部署 Relay

根据当前使用的终端，选择下面一种方式。最后的公网入口可使用域名，也可直接使用 VPS 的公网 IPv4。

### 直接在 VPS 上运行

以 root 登录 Linux VPS 后执行：

```bash
curl -fsSL https://raw.githubusercontent.com/lichenxicatapple-blip/dev-anywhere/main/install.sh | bash -s -- dev-anywhere.example.com
```

使用普通账户时，让 `sudo` 执行安装脚本：

```bash
curl -fsSL https://raw.githubusercontent.com/lichenxicatapple-blip/dev-anywhere/main/install.sh | sudo bash -s -- dev-anywhere.example.com
```

### 从 macOS 或 Linux 本地部署

在本地终端执行，替换 SSH 目标和公网入口：

```bash
curl -fsSL https://raw.githubusercontent.com/lichenxicatapple-blip/dev-anywhere/main/install.sh | bash -s -- --ssh root@203.0.113.10 dev-anywhere.example.com
```

也可以将 SSH 目标换成普通账户，例如 `deploy@203.0.113.10`，但该账户必须能够免交互执行 `sudo`。

### 从 Windows PowerShell 本地部署

在原生 PowerShell 中执行，无需 Bash 或 WSL：

```powershell
irm https://raw.githubusercontent.com/lichenxicatapple-blip/dev-anywhere/main/install.ps1 | iex
```

按提示输入 SSH 目标（例如 `root@203.0.113.10`）和公网域名/IP。也可以直接传入参数：

```powershell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/lichenxicatapple-blip/dev-anywhere/main/install.ps1))) -SshTarget root@203.0.113.10 -PublicHost dev-anywhere.example.com
```

### 确认部署结果

脚本会识别最后一个参数是域名还是公网 IP，配置 Docker、Nginx 与对应的 HTTPS 证书，启动 Relay 容器，并请求公网健康检查。Relay 只监听 VPS 的 `127.0.0.1:3100`，公网流量由 Nginx 通过 HTTPS 转发；`80` 端口仅响应证书验证并跳转到 HTTPS。

[公网 IP 证书](https://letsencrypt.org/2026/03/11/shorter-certs-certbot/)的有效期为六天。脚本会创建每天运行两次的续期任务，并在证书更新后重新加载 Nginx。域名证书沿用系统 Certbot 的状态目录；公网 IP 证书使用 `/opt/dev-anywhere/certbot-ip` 中的独立状态和续期任务，不会接管同一台 VPS 上其他站点的证书。

部署成功后，终端会打印：

- Web 地址；
- `RELAY_CLIENT_TOKEN`（新浏览器首次登录登记的管理员口令）；
- 开发机 `dev-anywhere login` 配对命令示例。

管理员口令保存在 VPS 的 `/opt/dev-anywhere/.env` 中，属于高权限访问凭据，不要公开传播。

## 连接开发机

开发机支持 macOS、Linux 和原生 Windows 11，Windows 无需安装 WSL。先确认开发机已安装 Node.js 22.22.2 或更高版本，再安装 Proxy 并执行设备配对：

```bash
npm install -g @dev-anywhere/proxy
dev-anywhere login https://203.0.113.10
```

使用域名时，将地址改为 `https://dev-anywhere.example.com`。终端会输出配对审批链接与 6 位核对码（桌面环境默认自动在浏览器打开）。在已登录的浏览器（或首次输入 `RELAY_CLIENT_TOKEN` 登录后）核对 6 位短码点击“批准”，开发机将自动在当前 profile 私有目录保存独立设备密钥并写入 Relay 地址。

让 Proxy 在后台连接 Relay：

```bash
dev-anywhere serve start
dev-anywhere serve status
```

`status` 应显示 Relay 已连接。默认 profile 的服务日志位于 `~/.dev-anywhere/logs/service.log`。

如果已经安装了 coding agent，但 Web 新建会话窗口仍提示“未找到”，可以在“CLI 路径”中填写或浏览选择开发机上的启动程序路径，然后点击“保存”。也可以直接将路径写入配置顶层：

```json
{
  "agentCli": {
    "claudeBin": "/absolute/path/to/claude",
    "codexBin": "/absolute/path/to/codex",
    "kimiBin": "/absolute/path/to/kimi",
    "cursorBin": "/absolute/path/to/agent",
    "grokBin": "/absolute/path/to/grok"
  }
}
```

也可以分别使用 `CLAUDE_BIN`、`CODEX_BIN`、`KIMI_BIN` 和 `CURSOR_BIN` 临时覆盖这些路径。Cursor CLI 探测 `agent` 或 `cursor-agent`，不会使用 Cursor IDE 的 `cursor` 命令名。

Kimi Code 同时支持终端与 ACP 聊天会话。可以运行 `dev-anywhere kimi ...` 接管原生终端，也可以在 Web 中新建终端或聊天会话；ACP 聊天支持流式输出、工具调用与审批、取消当前回合和恢复历史会话。

Cursor CLI 同时支持终端与 ACP 聊天会话。可以运行 `dev-anywhere cursor ...` 或 `dev-anywhere agent ...` 接管原生终端，也可以在 Web 中新建终端或聊天会话；ACP 聊天支持流式输出、工具调用与审批、提问、计划批准、取消当前回合和恢复历史会话。未登录时请先在本机运行 Cursor CLI 的 `agent login`，或设置 `CURSOR_API_KEY` / `CURSOR_AUTH_TOKEN`。

Grok Build 支持 `dev-anywhere grok ...`、Web 终端和 ACP 聊天。请用运行 Proxy 的系统账号登录 `grok`。需要指定可执行文件时，可设置 `agentCli.grokBin` 或通过 `GROK_BIN` 临时覆盖。

### 可选：登录后自动启动

配置好 Relay 后，可以设置登录系统时自动启动 Proxy：

```bash
dev-anywhere serve autostart enable
dev-anywhere serve autostart status
```

取消自动启动：

```bash
dev-anywhere serve autostart disable
```

这些设置只影响之后的登录，不会启动、重启或停止当前 Proxy。支持 macOS、提供 systemd 用户服务的 Linux，以及 Windows。使用其他 profile 时，将 `--profile 名称` 放在 `serve` 前。

### 可选：无需桌面登录的系统服务

macOS、systemd Linux 和 Windows 开发机可使用系统服务，在开机后、尚未登录桌面时连接 Relay：

```bash
dev-anywhere serve autostart enable --system --now
dev-anywhere serve autostart status --system
dev-anywhere serve status
```

请在平时使用 DEV Anywhere 的账户下执行，并按提示完成管理员授权。服务会以这个账户运行；Windows 首次设置还需要该账户的密码，不能使用 PIN。

`--now` 会立即重启 Proxy，省略时只设置下一次开机启动。需要在退出桌面后继续使用的会话，请在启用服务后新建。配置、验证和取消方式见[系统服务指南](./SYSTEM-SERVICE.md)。

## 连接浏览器

打开部署后的 Web 地址：

```text
https://203.0.113.10/
```

使用域名时打开 `https://dev-anywhere.example.com/`。

首次访问时输入部署输出的 `RELAY_CLIENT_TOKEN` 登录。当前浏览器会在本地生成不可导出的设备密钥对并建立安全会话 Cookie，口令明文不会长期保存在浏览器本地存储中。

在“设置 → 已授权设备”中可查看所有已配对的开发机与浏览器，并可单独移除任意不再使用的设备（被移除的开发机将立即断开并停止重连，需重新执行 `dev-anywhere login` 经批准后才可再次接入）。

## 验证部署

检查公网入口：

```bash
curl -fsS https://203.0.113.10/health
```

使用域名时将地址替换为自己的域名。响应应为 JSON，且 `status` 为 `ok`。

检查开发机连接：

```bash
dev-anywhere serve status
```

检查 VPS 容器：

```bash
ssh root@your-vps \
  'cd /opt/dev-anywhere && docker compose ps'
```

`dev-anywhere-relay` 应处于运行和健康状态。最后在 Web 中确认能够看到开发机，并创建一个 Shell 会话。

## 升级

> **历史版本迁移：** 仍使用 0.9.2 之前版本时，需要先用旧 CLI 在每台开发机执行 `dev-anywhere serve stop`，再升级 Relay，最后手动安装 `@dev-anywhere/proxy@latest` 并启动 Proxy。此次迁移会结束旧终端会话，更新后需重新启动。背景见 [0.9.2 升级说明](../CHANGELOG.md#092---2026-09-05)。

重新执行对应平台的 [部署命令](#部署-relay)，即可拉取最新发布的 Relay 镜像。SSH 目标与公网域名/IP 应与首次部署一致。例如从 macOS/Linux 本地升级：

```bash
curl -fsSL https://raw.githubusercontent.com/lichenxicatapple-blip/dev-anywhere/main/install.sh | bash -s -- --ssh root@203.0.113.10 dev-anywhere.example.com
```

Windows PowerShell 仍使用同一个入口，并填写原来的 SSH 目标与公网入口：

```powershell
irm https://raw.githubusercontent.com/lichenxicatapple-blip/dev-anywhere/main/install.ps1 | iex
```

脚本默认拉取 `latest` 镜像，并复用 `/opt/dev-anywhere/.env` 中已有的管理员口令。已完成 `dev-anywhere login` 配对且开启自动更新的全局 npm Proxy 会跟随 Relay 的新版本自动完成升级并重连；从 `0.21.x` 及更早静态 Token 版本首次升级时，需在各开发机一次性执行 `npm install -g @dev-anywhere/proxy@latest`、`dev-anywhere login https://你的域名` 与 `dev-anywhere serve restart` 完成设备密钥登记。完成后刷新浏览器，并运行 `dev-anywhere serve status` 确认版本及连接状态。

Proxy 和 Relay 要求 Node.js 22.22.2 或更高版本。开发机的 Node.js 低于该版本时，自动更新会失败并保留当前可用的版本，需要先自行升级 Node.js，再升级 Proxy；低于要求的 Node.js 启动 `dev-anywhere` 或 Relay 时会提示最低版本并退出。

如果开发机设置了 `"autoUpdate": false`，请在该开发机上先执行 `dev-anywhere serve stop`，再运行 `npm install -g @dev-anywhere/proxy@latest` 和 `dev-anywhere serve start --relay cloud`。

### 固定版本

将 `x.y.z` 替换为需要的发布版本。在 macOS/Linux 本地终端执行；`IMAGE_TAG` 必须传给管道右侧的安装脚本：

```bash
VERSION=x.y.z
curl -fsSL https://raw.githubusercontent.com/lichenxicatapple-blip/dev-anywhere/main/install.sh | env IMAGE_TAG="$VERSION" bash -s -- --ssh root@203.0.113.10 dev-anywhere.example.com
```

Windows PowerShell：

```powershell
$env:IMAGE_TAG = "x.y.z"
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/lichenxicatapple-blip/dev-anywhere/main/install.ps1))) -SshTarget root@203.0.113.10 -PublicHost dev-anywhere.example.com
Remove-Item Env:IMAGE_TAG
```

若需固定开发机版本，在 `~/.dev-anywhere/config.json` 顶层设置 `"autoUpdate": false`，然后停止 Proxy，运行 `npm install -g @dev-anywhere/proxy@x.y.z` 并重新启动。Proxy 自动更新只会升级，不会随 Relay 自动降级；回退版本时需要手动安装匹配的 Proxy。

## 文件传输

绑定开发机后，浏览器会在后台建立 WebRTC 直连。浏览器和开发机通过现有的 Relay 连接交换 ICE 候选地址，同机和局域网可以先连通。浏览器并行向 `stun:stun.chat.bilibili.com:3478`、`stun:stun.douyucdn.cn:18000` 和 `stun:stun.cloudflare.com:3478` 查询公网映射，以适应境内外流量分走不同出口的网络。开发机每次建连只使用一个 STUN 服务，优先使用国内节点，另有 `stun:stun.l.google.com:19302` 备用。拿到公网映射仍未连通时，下次建连优先尝试另一出口。未能取得映射的服务会暂时退避。STUN 只用于发现地址，文件内容不会经过它。无需在 Relay 上新增 UDP 监听端口。跨网直连取决于两端的 NAT、防火墙和 UDP 连通性。

图片、视频、上传和下载优先复用已就绪的直连。文件信息和传输请求在同一条直连上完成。浏览器未能建立直连或缺少所需的浏览器功能时，会立即使用 Relay。热连接打开文件时若 850 毫秒内没有收到就绪信号，浏览器会回退到 Relay 并复查连接。客户端断开、解绑或切换开发机时，Relay 会撤销旧连接的授权。授权无法续期时，开发机最多保留 30 秒。

Relay 上传首块为 256 KiB，后续分块按已确认的速度调整，单块最多 4 MiB。进度来自开发机已写入的字节数，收到最终文件路径后才显示 100%。直连中断时，Relay 使用同一个上传标识接管，等待开发机完成正在写入的数据，从确认的位置继续。分块请求中断时也会查询写入位置并在本次上传中自动续传。提交回执丢失时，重复确认会返回同一路径。

取消上传会通知开发机删除未提交的临时文件。未能送达取消通知时，开发机会在上传连续 5 分钟没有写入后清理临时文件。开发机重启时也会回收本配置遗留的临时文件。视频按需读取片段，支持拖动进度条。视频片段或浏览器已接管的直连下载中途断开时，可由 Relay 从已写入的位置继续读取。开发机会核对文件大小和修改时间，版本变化时会停止续读，避免拼接不同版本的文件。浏览器不会自动发起第二次下载。

经 Relay 中转的文件使用独立连接，默认按可用带宽传输。部署者可在 Relay 容器环境中将 `DEV_ANYWHERE_RELAY_FILE_BITS_PER_SECOND` 设为正整数，为所有中转文件启用共享的总速率上限，单位为 bit/s。

上传按开发机的可用磁盘空间接收。自行维护 Nginx 配置时，请允许 `/proxy-files` 的 WebSocket 升级。为 `/api/remote-uploads/` 设置 `client_max_body_size 0` 和 `proxy_request_buffering off`，为 `/api/remote-files/` 设置 `proxy_buffering off` 和 `proxy_cache off`。两个位置的 `proxy_read_timeout` 和 `proxy_send_timeout` 均设为 `86400s`。

## 原生私密网页预览

部署脚本会自动为 Relay 配置原生私密网页预览通道（无需在开发机安装 `cloudflared` 或 `cpolar`，仅已登录授权的设备可打开预览）：

- **标准 `443` 子域模式（推荐，零 DNS API Key）**：若使用域名（如 `dev-anywhere.example.com`），可在域名后台添加一条普通 `A` 记录 `*.preview`（即 `*.preview.dev-anywhere.example.com`）指向 VPS 的公网 IPv4。执行部署或升级脚本时会自动探测该解析，并通过既有 `80` 端口 HTTP-01 验证将 `p1.preview` 至 `p8.preview` 一并签入同一张证书，全程走标准 `443` 端口（最多同时开启 8 个隔离源私密预览，兼容企业防火墙）。
- **独立 `8443` 端口回退与外部隧道兜底**：未添加 `*.preview` 解析或使用裸公网 IPv4 时，Nginx 会复用现有证书监听 `:8443`（需云安全组放行 TCP `8443`）；若当前网络连不通原生预览入口，网页新建预览时会自动回退到可用的 Cloudflare Tunnel 或 Cpolar。

## 排障

查看 Relay 日志：

```bash
ssh root@your-vps \
  'cd /opt/dev-anywhere && sudo docker compose logs -f relay'
```

检查 Nginx：

```bash
ssh root@your-vps \
  'sudo nginx -t && sudo systemctl status nginx --no-pager'
```

查看开发机日志：

```bash
tail -f ~/.dev-anywhere/logs/service.log
```

Windows PowerShell 使用：

```powershell
Get-Content "$env:USERPROFILE\.dev-anywhere\logs\service.log" -Tail 50 -Wait
```

自动升级异常记录在 `~/.dev-anywhere/logs/auto-update.log`。

连接失败时依次检查：

1. 使用域名时，`dig` 是否返回正确的 VPS IP；
2. `curl https://域名或公网IP/health` 是否成功；
3. Relay 容器是否健康；
4. `dev-anywhere serve status` 是否连接到预期 Relay；
5. 开发机是否已运行 `dev-anywhere login` 完成配对，浏览器是否已在“设置 → 已授权设备”登记；
6. VPS 防火墙或云安全组是否开放 `80/443`。

## 数据与卸载

部署文件和 Token 位于 `/opt/dev-anywhere`，Relay 持久数据位于 Docker 的 `relay-data` volume。

停止服务并保留数据：

```bash
ssh root@your-vps \
  'cd /opt/dev-anywhere && sudo docker compose down'
```

删除容器和 Relay 数据：

```bash
ssh root@your-vps \
  'cd /opt/dev-anywhere && sudo docker compose down -v'
```

第二条命令会永久删除 Relay 数据。Nginx 配置和 Let's Encrypt 证书由宿主机管理，不会随 Docker volume 一起删除。域名证书通常位于 `/etc/letsencrypt`；公网 IP 证书位于 `/opt/dev-anywhere/certbot-ip`。

## 安全边界

- **端到端盲中继保护**：已配对浏览器与开发机之间的聊天、工具调用与审批、历史记录、会话目录、PTY 终端输入输出、终端粘贴剪贴板、远程桌面登录凭据/控制输入/H.264 视频帧，以及开发机之间的 `delegate` 消息与附件均采用设备密钥端到端加密，Relay 数据面内存与日志不持有上述明文。
- **Relay 信任与分级边界**：Relay 仍负责分发 Web 前端静态资源、维护设备公钥目录与最小路由/子会话拓扑元数据，并终结或桥接原生网页预览 HTTP/HMR 请求、实时语音、常规大文件流与设备预览入口，因此仍应部署在你自己控制的服务器上。实时语音默认不落盘诊断文件（仅显式设置 `RELAY_VOICE_DIAGNOSTICS=1` 时启用）。
- `RELAY_CLIENT_TOKEN` 用于批准新浏览器登记设备密钥；若口令泄露，请更新 VPS `/opt/dev-anywhere/.env` 并在“设置 → 已授权设备”中移除未知设备。单台开发机或浏览器遗失时，直接在“已授权设备”中单独移除即可即时吊销其接入权限。
- Proxy 以开发机当前用户的权限运行，远程操作具备该用户原有的文件和进程权限。
- `Always Yes` 与跳过审批模式会扩大误操作的影响范围。
- 不要把 Relay 的 `3100` 端口直接暴露到公网，公网入口应始终经过 HTTPS Nginx。
