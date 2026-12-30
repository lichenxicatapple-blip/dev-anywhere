# DEV Anywhere

Transparent local proxy for AI coding CLIs that bridges local sessions to a mobile/web SPA via a relay server.

## Install

```bash
npm install -g @dev-anywhere/proxy
```

Global installation and upgrades install the `dev-anywhere` command and sync the bundled `da-delegate` skill to the current user's supported agent skill directories.

Supported development machines: macOS, Linux, and native Windows 11. WSL is not required on Windows.

Requires Node.js >= 22.22.2 and at least one supported local AI coding CLI installed locally: Claude Code, Codex, Kimi Code, or Cursor CLI.

## Quick start

```bash
# 1. Pair this machine. Use your own Relay URL.
dev-anywhere login https://relay.example.com

# 2. Open the link in an enrolled browser. Compare both codes, then approve.

# 3. Start the daemon using the relay shown by login.
dev-anywhere serve start

# 4. Start or attach a terminal session from any directory
dev-anywhere claude
dev-anywhere codex
dev-anywhere kimi
dev-anywhere cursor

# 5. Open the web SPA served by your relay, pick your computer, create or resume a session
```

The Relay administrator provides a password for enrolling a new browser. Keep it off the development machine. If you already have a configured Relay, use `dev-anywhere login` or `dev-anywhere --profile work login --relay cloud --name "Office" --timeout 300 --no-open` to print the link without opening a browser. The approval request expires after five minutes.

A running Proxy on the same profile, Relay and Proxy ID reloads its credentials after login. Revocation disconnects it from the Relay while keeping local terminals and agents alive. Run `login` again and approve a fresh pairing to reconnect.

## Commands

```
dev-anywhere login [relay-url] [--relay name] [--name device-name] [--timeout seconds] [--no-open]
dev-anywhere serve start      # start background daemon
dev-anywhere serve stop       # stop daemon
dev-anywhere serve restart    # restart daemon using the selected profile's relay
dev-anywhere serve restart --relay cloud
dev-anywhere serve status     # show daemon status
dev-anywhere serve autostart enable  # start automatically at user login
dev-anywhere serve autostart disable # cancel automatic startup
dev-anywhere serve autostart status  # show automatic startup setting
dev-anywhere serve autostart enable --system --now # install and start before-login service; restart Proxy
dev-anywhere serve autostart status --system       # show system startup and service state
dev-anywhere serve autostart disable --system      # disable future boot startup; keep Proxy running
dev-anywhere init             # create default config at ~/.dev-anywhere/config.json
dev-anywhere attach           # choose a running PTY on this machine
dev-anywhere attach <target>  # session ID, unique ID prefix or case-insensitive name
dev-anywhere attach --list    # add --json for machine-readable session details
dev-anywhere tunnel           # temporary account-free Cloudflare Quick Tunnel
dev-anywhere claude [...args] # start/attach a Claude Code terminal session
dev-anywhere codex [...args]  # start/attach a Codex terminal session
dev-anywhere kimi [...args]   # start/attach a Kimi Code terminal session
dev-anywhere cursor [...args] # start/attach a Cursor CLI terminal session
dev-anywhere agent [...args]  # same as cursor; matches the native `agent` binary
dev-anywhere --help
```

The daemon connects to the relay server over WebSocket and manages local AI CLI sessions. A mobile/web client connected to the same relay can then see and drive those sessions.

Run `dev-anywhere --profile <name> attach` from an interactive local or SSH terminal
outside a managed session. It uses local IPC even while the Relay is offline.
`--list` and `--json` also work inside sessions and in scripts. Press **Ctrl+]** to
detach and leave the session running. **Ctrl+C** goes to the attached program.
Web-created PTYs follow your window size. A local terminal keeps its original
size. JSON chat sessions appear in the list with no terminal to attach to.

Login autostart is optional and applies to the selected profile. Enabling or disabling it does not start, restart, or stop the current Proxy. It is available on macOS, Linux with systemd user services, and Windows for the current user.

Add `--system` to run at boot without desktop login on macOS, systemd Linux, or Windows. Installation requires administrator authorization, and the service runs as your user account. Add `--now` to start it immediately and restart Proxy; otherwise it takes effect at the next boot. Create new Shell or Agent sessions after enabling the service to keep using them after desktop logout.

Windows also requires your account password on first installation. See the [system service guide](https://github.com/lichenxicatapple-blip/dev-anywhere/blob/main/docs/SYSTEM-SERVICE.md) for setup, verification, and switching back.

Arguments after `claude`, `codex`, `kimi`, `cursor`, or `agent` are passed through to the real CLI:

```bash
dev-anywhere claude -c
dev-anywhere codex --model gpt-5.5
dev-anywhere kimi --auto
dev-anywhere cursor --mode=plan
```

Kimi Code supports both terminal sessions and structured ACP chat. You can start
a terminal with `dev-anywhere kimi ...`, create either mode from the Web UI, and
resume Kimi sessions from the historical session list.

Cursor CLI supports both terminal sessions and structured ACP chat. Use
`dev-anywhere cursor ...` (or `dev-anywhere agent ...`, matching the native binary) to wrap a local terminal,
or create either mode from the Web UI. ACP chat streams output, tool calls,
approvals, questions, and plan confirmation. DEV Anywhere looks up `CURSOR_BIN`,
then `agent`, then `cursor-agent`; it does not use the Cursor IDE binary named
`cursor`. Log in first with Cursor CLI's `agent login`, or set `CURSOR_API_KEY` /
`CURSOR_AUTH_TOKEN`.

## Relay server

For a temporary evaluation without a VPS, install `cloudflared` and run:

```bash
dev-anywhere tunnel
```

The command starts an isolated local Relay, Web client, and Proxy profile, then prints a random `trycloudflare.com` URL. Keep it running while testing. Quick Tunnels are not intended for production.

For regular use, follow the [Relay setup guide](https://www.npmjs.com/package/@dev-anywhere/relay) to deploy the Relay and bundled Web client behind HTTPS. Set a browser enrollment password and persist the Relay data directory. Anyone with a Quick Tunnel link containing a browser enrollment password can authorize devices. Share that link only with people you trust.

## Configuration

Config file: `~/.dev-anywhere/config.json` (`%USERPROFILE%\.dev-anywhere\config.json` on Windows).

```json
{
  "defaultProfile": "default",
  "autoUpdate": true,
  "profiles": {
    "default": {
      "relay": "cloud"
    },
    "local": {
      "relay": "local"
    }
  },
  "relays": {
    "cloud": {
      "url": "wss://dev-anywhere.example.com"
    },
    "local": {
      "url": "ws://localhost:3100"
    }
  }
}
```

Each profile stores a separate identity per Relay under `<profileDir>/identity/`. Keep these private key files on their own machine. Older configuration files can still contain `proxyToken`, which is ignored. Use `dev-anywhere login --relay cloud` to pair the selected profile. Supplying a new URL adds a Relay target without changing an existing profile's selection.

`dev-anywhere serve start --relay cloud` and `dev-anywhere serve restart --relay cloud` use a named relay without editing the file each time.

On macOS, the installed Proxy uses `caffeinate -s` to keep the Mac awake on AC power, including while reconnecting. This defaults to off for loopback Relays and `quick-tunnel`. It allows the display to sleep and cannot wake a sleeping Mac. Set the top-level `"keepAwakeOnAc": false` and restart the service to opt out. `DEV_ANYWHERE_KEEP_AWAKE_ON_AC` (`0`/`1` or `false`/`true`) overrides the setting in the daemon's environment. For a system service, use the config file.

`autoUpdate` defaults to `true` and runs after this machine connects to the Relay. Set `autoUpdate` to `false` and restart the service to keep the installed version.

When moving from a static-token installation to a protected Relay, upgrade the CLI manually on every machine. A pre-pairing Proxy cannot reach the automatic updater. After updating the Relay, run the following commands for the configured target.

```bash
npm install -g @dev-anywhere/proxy@latest
dev-anywhere login --relay cloud
dev-anywhere serve restart --relay cloud
```

A daemon that predates device login needs this one-time restart. Save any work in running sessions before updating an older installation.

If DEV Anywhere cannot detect an agent CLI automatically, set its persistent
path under the top-level `agentCli` object:

```json
{
  "agentCli": {
    "claudeBin": "/absolute/path/to/claude",
    "codexBin": "/absolute/path/to/codex",
    "kimiBin": "/absolute/path/to/kimi",
    "cursorBin": "/absolute/path/to/agent"
  }
}
```

Environment variables are reserved for temporary overrides:

- `RELAY_URL` — relay WebSocket URL
- `CLAUDE_BIN` — Claude Code CLI path; overrides `agentCli.claudeBin`
- `CODEX_BIN` — Codex CLI path; overrides `agentCli.codexBin`
- `KIMI_BIN` — Kimi Code CLI path; overrides `agentCli.kimiBin`
- `CURSOR_BIN` — Cursor CLI path (`agent` / `cursor-agent`); overrides `agentCli.cursorBin`

## How it works

- Local daemon wraps Claude Code, Codex, Kimi Code, and Cursor CLI sessions with `node-pty` for transparent terminal control. Claude Code and Codex also support structured chat-message mode; Kimi Code and Cursor CLI support ACP chat with streaming output, tool calls and interactive approvals, turn cancellation, and history resume. Cursor ACP also surfaces questions, plan approval, and todos.
- Local terminal attachment uses a Unix-domain socket on macOS/Linux or a named pipe on Windows.
- Terminal bytes + structured control messages are forwarded to relay over WebSocket.
- Relay serves the Web client and routes live traffic; session state remains on the proxy side.

## License

[MIT + NO CLAUDE License (MITNC-1.0)](./LICENSE) © catli
