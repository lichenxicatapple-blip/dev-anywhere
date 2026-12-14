<div align="center">
  <img src="./apps/web/public/brand-icon.svg" width="96" alt="DEV Anywhere logo">
  <h1>DEV Anywhere</h1>
  <p>Connect to your development machine from a browser and keep coding with AI from anywhere.</p>
  <p>
    <a href="./README.md">中文</a>
    ·
    <a href="#quick-start">Quick start</a>
    ·
    <a href="#agent-collaboration-across-sessions">Agent collaboration</a>
    ·
    <a href="#upgrading">Upgrading</a>
    ·
    <a href="./docs/DEPLOYMENT.md">VPS deployment (Chinese)</a>
  </p>
  <p>
    <a href="https://www.npmjs.com/package/@dev-anywhere/proxy"><img src="https://img.shields.io/npm/v/@dev-anywhere/proxy?label=npm" alt="npm version"></a>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license"></a>
    <img src="https://img.shields.io/badge/node-%3E%3D22.22.2-339933" alt="Node.js 22.22.2 or later">
  </p>
</div>

![DEV Anywhere desktop session interface](./docs/assets/readme-hero-web.gif)

## What it is

DEV Anywhere lets you work on your development machine from a browser on your computer, phone, or tablet. Chat with a coding agent, use the terminal, respond to tool approvals, and transfer files. You can also preview a local web app or interact with a running iOS Simulator or Android Emulator.

Start a session in the browser, or prefix your local agent command with `dev-anywhere` to use the same session from your terminal and the browser.

> **Why build this?**
>
> After stepping away from the computer, I still wanted to keep vibe coding through the coding agent on my development machine. I wanted to check coding agent progress over a meal 🍜, handle an approval from the toilet 🚽, and even use voice interaction 🎙️ to hear results and give instructions while driving with driver assistance. Being able to AI code from anywhere is why I started this project.

### Supported agents

- Claude Code
- Codex
- Kimi Code
- Cursor CLI
- Antigravity CLI
- Grok Build

## Quick start

### Prerequisites

Use a development machine running macOS, Linux, or Windows 11. Windows works natively without WSL.

Install [Node.js 22.22.2 or later](https://nodejs.org/en/download) on the development machine. npm is included with Node.js. Verify the environment with:

```bash
node --version
npm --version
```

Install and sign in to the [coding agent](#supported-agents) you want to use. For [Grok Build](https://docs.grok.com/build/overview), run `grok login`. You can skip this step if you only need Shell sessions.

### 1. Install DEV Anywhere

Install DEV Anywhere's local program (the Proxy) on the development machine:

```bash
npm install -g @dev-anywhere/proxy
```

### 2. Establish a connection

Choose one of the following ways to connect to your development machine:

| Option                            | Best for                     | Requirements                       |
| --------------------------------- | ---------------------------- | ---------------------------------- |
| Quick Tunnel                      | Evaluation and temporary use | Node.js 22.22.2+, `cloudflared`    |
| [VPS Relay](./docs/DEPLOYMENT.md) | Long-term, stable access     | Linux VPS with a public IP address |

#### Option 1: Quick Tunnel for evaluation

Quick Tunnel lets you try DEV Anywhere without a VPS or Cloudflare account. It generates a temporary HTTPS address for remote access to your development machine.

On macOS, install `cloudflared` with Homebrew:

```bash
brew install cloudflared
```

For other platforms, follow Cloudflare's [`cloudflared` installation guide](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/).

Once installed, run this on the development machine:

```bash
dev-anywhere tunnel
```

The first run configures everything automatically. When the terminal prints an access URL, open it in a browser on another device to use DEV Anywhere. The URL includes an access credential, so keep it private.

Keep the command running while you use it. Pressing `Ctrl+C` ends the connection and invalidates the URL. Each run generates a random address, and the connection may be unreliable; for regular use, choose VPS Relay below.

#### Option 2: VPS Relay for regular use

For regular use, deploy the Relay on a Linux VPS (cloud server) to connect browsers with your development machine. You can use the VPS's public IPv4 address or a domain pointing to it; the deployment script configures HTTPS automatically.

You can deploy the Relay to a Linux VPS from a macOS, Linux, or Windows computer without cloning the repository. Set up [SSH key access](./docs/DEPLOYMENT.md#配置-ssh-免密登录) before running the commands below, or [log in to the VPS and run the installer there](./docs/DEPLOYMENT.md#直接在-vps-上运行).

Run the command below from a local macOS or Linux terminal. `203.0.113.10` is an example IP; replace it with your VPS's public IPv4 address. Replace `root` with your SSH username and `dev-anywhere.example.com` with the VPS's domain or public IPv4 address:

```bash
curl -fsSL https://raw.githubusercontent.com/lichenxicatapple-blip/dev-anywhere/main/install.sh | bash -s -- --ssh root@203.0.113.10 dev-anywhere.example.com
```

On Windows, run this in PowerShell, then enter the VPS's SSH login address and domain or public IPv4 address when prompted:

```powershell
irm https://raw.githubusercontent.com/lichenxicatapple-blip/dev-anywhere/main/install.ps1 | iex
```

After deploying the Relay, initialize DEV Anywhere on the development machine:

```bash
dev-anywhere init
```

Edit `~/.dev-anywhere/config.json` (`%USERPROFILE%\.dev-anywhere\config.json` on Windows) with the Relay URL and the `RELAY_PROXY_TOKEN` printed by the deployment script:

```json
{
  "defaultProfile": "default",
  "profiles": {
    "default": {
      "relay": "cloud"
    }
  },
  "relays": {
    "cloud": {
      "url": "wss://203.0.113.10",
      "proxyToken": "RELAY_PROXY_TOKEN from deployment output"
    }
  }
}
```

Replace `url` with `wss://YOUR_VPS_PUBLIC_IP` or `wss://your-domain`; do not use the example IP as-is. The deployment script also prints a configuration example using the domain or IP you supplied.

Save the configuration, then connect the development machine to the Relay:

```bash
dev-anywhere serve start --relay cloud
dev-anywhere serve status
```

Once the status shows that the Relay is connected, open the Web URL printed by the deployment script and enter `RELAY_CLIENT_TOKEN` under Settings → Relay Token to complete the initial connection.

See the [VPS deployment guide](./docs/DEPLOYMENT.md) for deployment, upgrades, and troubleshooting. The guide is currently maintained in Chinese only.

### 3. Start a session

Once connected, you can start a session from a terminal on the development machine or from the DEV Anywhere Web interface.

#### Start from the Web interface

Select a development machine, click New, choose a coding agent or Shell, and set the working directory. Coding agent sessions also let you choose a permission mode and a terminal or chat view.

If a coding agent is installed but reported as not found, enter or browse for its executable path on the development machine under **CLI 路径** (CLI path) in the new-session dialog, then click **保存** (Save).

> **macOS folder permissions:** Accessing Desktop, Documents, Downloads, and other protected folders may require approval on the Mac. Grant access before working remotely; see [folder access settings](./docs/SYSTEM-SERVICE.md#macos-文件夹访问) (Chinese).

#### Start from a terminal on the development machine

With a VPS Relay, prefix your usual CLI command with `dev-anywhere`, as in `dev-anywhere claude --permission-mode plan`. For Cursor CLI, use `dev-anywhere agent` or `dev-anywhere cursor`.

With Quick Tunnel, keep `dev-anywhere tunnel` running. In another terminal, add `--profile quick-tunnel` to the launch command.

```bash
dev-anywhere --profile quick-tunnel grok
```

Once the session starts, you can keep working in your local terminal or open the DEV Anywhere Web interface and select that session from the session list to continue your work.

## Automatic startup

After connecting successfully through a VPS Relay, you can set the development machine to connect automatically. Keep it powered on, connected to the network, and awake.

### Start at login

Run these commands on the development machine:

```bash
dev-anywhere serve autostart enable
dev-anywhere serve autostart status
```

DEV Anywhere will connect to the Relay the next time you log in. To disable this, run `dev-anywhere serve autostart disable`. These commands change future startup behavior without starting or stopping the current Proxy. Supported on macOS, Linux with systemd user services, and Windows.

### Start at boot, before login

To connect to the Relay at boot without logging in to the desktop, enable the system service. Run this from the account you normally use for DEV Anywhere and approve the administrator authorization prompt:

```bash
dev-anywhere serve autostart enable --system --now
```

The service runs under that account, and `--now` restarts the Proxy immediately. Create new sessions after enabling the service if you need them to remain available after logout. Supported on macOS, Linux with systemd, and Windows. Initial setup on Windows also requires the account password, not a PIN.

See the [system service guide](./docs/SYSTEM-SERVICE.md) (Chinese) for disabling the service, verification, and troubleshooting.

> **macOS startup unlock:** With FileVault enabled, you must enter a password to unlock the disk after restarting your Mac before DEV Anywhere can start. To connect automatically after a restart, turn off FileVault and enable the system service; automatic login is not required. Turning off FileVault removes the disk protection provided by your login password. See the [system service guide](./docs/SYSTEM-SERVICE.md) (Chinese) for instructions.

## Upgrading

Before upgrading, check that Node.js on the development machine meets the required version. DEV Anywhere's automatic updater does not upgrade Node.js.

### Quick Tunnel

Press `Ctrl+C` to stop the running Quick Tunnel, then update the local Proxy and start it again:

```bash
npm install -g @dev-anywhere/proxy@latest
dev-anywhere tunnel
```

### VPS Relay

Rerun the deployment command to pull the latest published Relay image. On macOS or Linux:

```bash
curl -fsSL https://raw.githubusercontent.com/lichenxicatapple-blip/dev-anywhere/main/install.sh | bash -s -- --ssh root@203.0.113.10 dev-anywhere.example.com
```

On Windows PowerShell:

```powershell
irm https://raw.githubusercontent.com/lichenxicatapple-blip/dev-anywhere/main/install.ps1 | iex
```

Use the same SSH login address and domain or public IPv4 address as the initial deployment. The installer preserves existing tokens. Globally npm-installed Proxies with automatic updates enabled follow new Relay releases and reconnect after updating. Refresh the page once the update finishes.

Verify the version and connection on the development machine:

```bash
dev-anywhere --version
dev-anywhere serve status
```

For pinned versions, disabled automatic updates, or migration from a release older than 0.9.2, see the [VPS deployment guide](./docs/DEPLOYMENT.md#升级). For connection problems, see [troubleshooting](./docs/DEPLOYMENT.md#排障).

## Main features

### Session management

- Create coding agent or Shell sessions in a directory of your choice; coding agent sessions also offer permission and interaction modes.
- Continue interacting with sessions started locally through `dev-anywhere` in the Web interface, or resume previous coding agent sessions.
- Rename, terminate, or detach sessions; sessions started from a local terminal can reconnect after a Proxy restart.
- Switch between development machines and manage connected clients and offline machines.

![Creating a real coding agent session from the browser](./docs/assets/readme-create-session.gif)

### Agent collaboration across sessions

The `da-delegate` skill lets agents exchange messages across DEV Anywhere sessions.

For example, to request a code review from an agent in another session, give your current agent the target session ID and your review instructions, and ask it to send the request with `da-delegate`. The receiving agent reviews the code, runs the requested tests, and replies with `da-delegate`. DEV Anywhere automatically routes and delivers the request and the reply. The agents can be of different types (such as Codex and Antigravity) and can even run on different development machines.

This gives you room to try other ways of working together. Have two agents review each other's work, or let one agent coordinate several others toward a shared goal.

[![Codex and Antigravity review code across sessions with da-delegate](./docs/assets/readme-agent-collaboration.webp)](./docs/assets/readme-agent-collaboration.mp4)

[Watch the collaboration demo](./docs/assets/readme-agent-collaboration.mp4)

**Example prompt**

> Use `da-delegate` to send a task to the agent in session `<session ID>`<sup>\*</sup>. Ask it to review the changes in `src/timeline/range.mjs`, run the relevant tests, and send back the test results, findings, and suggested fixes with `da-delegate`.

<sub>\* To get the full session ID, choose **复制会话 ID** (Copy session ID) from the target session's **⋯** menu.</sub>

Provide multiple session IDs to send the same task to several agents.

Global npm installs and upgrades of DEV Anywhere, including automatic upgrades, sync the bundled [`da-delegate` skill](./skills/da-delegate/). To install it manually, run `npx skills add lichenxicatapple-blip/dev-anywhere --skill da-delegate --global` on the machine where the agent runs, or copy the entire `skills/da-delegate` directory into the agent's skills directory so it contains `<skills directory>/da-delegate/SKILL.md`.

<details>
<summary>Connection requirements and delivery</summary>

Sessions need to be online and connected to the same Relay server. You get a delivery status for each target. Offline or ended sessions return a failure. In terminal mode, the task goes into the target agent's input box and is submitted automatically. Any existing draft is submitted with it, so avoid typing or editing the input while a message is being forwarded.

</details>

### Terminal and chat views

The **terminal view** preserves the CLI interface and keyboard controls for users comfortable with a terminal. The **chat view** presents responses, tool calls, and approvals as messages that are easier to read and operate by touch.

All [supported agents](#supported-agents) offer both views. Chat sessions that use ACP support streaming replies, tool approvals, cancellation, and resumption. Cursor chat also supports questions, plan approval, and todo lists.

![DEV Anywhere terminal and chat views](./docs/assets/readme-session-modes.gif)

### Web and mobile device simulator previews

Select Preview from the New menu to view a web app on the development machine or interact with a running iOS Simulator or Android Emulator.

![Creating a preview and opening the web app](./docs/assets/readme-previews.gif)

- **Web previews** create a temporary HTTPS link for a local website (such as `http://localhost`), an HTML file, or a web directory on the development machine. Open the link on another device or share it with others. Stopping the preview invalidates the link.
- **Mobile device simulator previews** let you view and operate a simulator directly in the browser. They support basic touch actions such as tap, long-press, and swipe, as well as rotation, Home, Android Back, and pasting text. In the preview list, open **⋯** and choose **Stop preview** to end sharing or **Shut down simulator** to power off that simulator on the development machine.

Updating or restarting the Proxy preserves web-preview links, and simulator video resumes after reconnection. To end sharing, stop the preview itself; stopping only the Proxy does not invalidate the shared link.

![Creating an iPhone simulator preview and launching Settings](./docs/assets/readme-ios-simulator.gif)

- Web previews require `cloudflared` or `cpolar`; Cpolar must also be authenticated before use.
- iOS Simulator previews require a Mac with Apple silicon and Xcode 26 or later. DEV Anywhere downloads the simulator controls the first time you open a preview.
- Android Emulator previews require `adb`.

### Approvals, search, and files

- See whether a session is working, awaiting approval, or idle, along with the development machine's connection status.
- Handle tool approvals in the page, or enable `Always Yes` for sessions that support it. Codex terminal sessions require manual confirmation or an approval policy chosen at creation.
- Enable session idle notifications to receive a browser alert when a coding agent finishes work and becomes idle.
- Search terminal and chat history with `Cmd/Ctrl + F` or the menu, then jump to a match.
- Upload images and files through the file picker, drag and drop, or the clipboard. Click a file path in coding agent output to preview the image or download the file directly in the browser.

![Approvals, search, and file downloads in a PTY session](./docs/assets/readme-workflow.gif)

### Voice Pilot

In **Settings → Voice Pilot**, enter the AppID and Access Token for your Volcengine speech application. Four built-in official voices work out of the box, or you can enter a cloned speaker ID manually. Expand the optional cloned-voice sync section and enter your Volcengine API AccessKey ID and SecretAccessKey to both refresh trained cloned voices under **我的音色** and automatically enable Volcengine Ark speech polishing and intent classification—no separate Ark API key is required. Choose a daily broadcast tone (four gender-adapted styles covering natural, gentle, playful, and serious, with a female/male toggle for cloned voices), audition unsaved changes with **测试**, and save.

In a chat session, tap the headphones button beside the composer. A translucent frosted-glass voice capsule floats above the bottom of the chat while clicks and scrolling pass through around it. The dock expands while waiting for the agent and collapses into a compact pill when replies stream in, speech playback starts, or an approval/todo tray opens, with an arrow button to expand or collapse manually. Chat history remains readable for copying code, inspecting tool calls, or tapping approval cards.

As you speak, your streaming draft appears with permanent **取消** and **发送** buttons. Pause mid-thought and continue across breaths—incomplete phrases stay held and merge naturally. Tap **发送** anytime (even mid-sentence) to send immediately, or tap **取消** to discard bystander chatter or a false start. Once a complete request is ready, Voice Pilot dispatches it silently to the agent and plays a soft confirmation chime when submitted or queued.

Voice Pilot strictly handles dictation, polishing, forwarding, and readback—never hijacking your prompt with a conversational chatbot. After Doubao two-pass streaming ASR transcribes your speech, the Volcengine Ark lightweight model strips stutters, self-corrected false starts, navigation prompts, and ambient noise, fixes obvious homophone errors using recent context, and preserves your full meaning and code identifiers without summarizing. You can answer tool approvals or numbered prompts by voice (“允许”, “始终允许”, “拒绝”, “选第二项”), ask to stop a running turn, or request a one-shot reply tone by voice (applying once to the current turn's reply before returning to your daily tone).

Tap **浮窗** (or navigate back to the session list) to keep your voice session active while browsing other chats, using a terminal, or viewing a simulator preview; commands and playback stay bound to the original session. Drag the floating pill to either screen edge and tap its waveform or title to return. Supported desktop browsers open an always-on-top Document Picture-in-Picture window where you can monitor the live draft and tap **取消** or **发送** directly.

Speak during playback to interrupt (brief single-syllable ambient bumps are filtered to prevent accidental cutoffs). Speech playback gain is gently attenuated for mobile call-audio routing so hardware volume keys can lower playback to a quiet whisper. Tap the waveform area to pause microphone capture and clear playback, and tap again to resume; **结束语音** releases the microphone without stopping the coding agent. Android Chrome exposes lock-screen and headset media controls, and iOS attempts automatic microphone recovery when returning to the foreground (tap **重试** if prompted).

While active, the Relay forwards microphone audio, approval prompts, and condensed agent replies to Volcengine, and background audio may be uploaded before filtering. Use a trusted Relay and HTTPS/WSS on public deployments. Clients connected to the same Relay share voice settings. See [Relay configuration](./apps/relay/README.md#voice-pilot) and the [duplex audio guide](./docs/VOICE-PILOT-AUDIO.md).

### Access across devices

DEV Anywhere works on computers, Android phones, iPhones, and iPads. The mobile interface supports touch selection, soft keyboards, and terminal helper keys. You can also use a Magic Keyboard to operate DEV Anywhere on an iPad.

<table>
  <tr>
    <td width="56%"><strong>iPad · Safari</strong></td>
    <td width="22%"><strong>Android · Chrome</strong></td>
    <td width="22%"><strong>iPhone · Safari</strong></td>
  </tr>
  <tr>
    <td><img src="./docs/assets/readme-ipad-safari.png" alt="DEV Anywhere in Safari on iPad" /></td>
    <td><img src="./docs/assets/readme-android-chrome.jpg" alt="DEV Anywhere in Chrome on Android" /></td>
    <td><img src="./docs/assets/readme-iphone-safari.png" alt="A DEV Anywhere PTY session in Safari on iPhone" /></td>
  </tr>
</table>

## How it works

```mermaid
flowchart LR
  subgraph clients["Browsers"]
    direction TB
    desktop["Desktop"]
    phone["Phone"]
    tablet["Tablet"]
  end

  relay["Relay<br/>Web · authentication · real-time routing<br/>files · voice"]

  subgraph machine["Development machine"]
    direction TB
    proxy["Proxy<br/>sessions · terminals · files"]
    agent["Coding agent"]
    shell["Shell"]
    local["Repositories · CLI configuration · local permissions"]

    proxy --> agent
    proxy --> shell
    agent --> local
    shell --> local
  end

  desktop -->|"HTTPS / WSS"| relay
  phone -->|"HTTPS / WSS"| relay
  tablet -->|"HTTPS / WSS"| relay
  relay <-->|"sessions, files, and device-preview data"| proxy
```

- The **Web interface** is where you interact with sessions, files, and previews remotely.
- The **Relay** serves the Web interface, authenticates connections, and forwards data between browsers and development machines.
- The **Proxy** runs on the development machine, starts coding agents and Shells, manages sessions, and handles file and preview operations.

Coding agents and Shells run on the development machine using its local environment and files. Web previews use Cloudflare Tunnel or Cpolar for access, so their pages and assets bypass the Relay; preview creation and status updates still go through it.

## Browser platform support

The table below covers devices used to access the Web interface. Development machines running coding agents support macOS, Linux, and Windows 11.

| Platform | OS version | Browsers                                       |
| -------- | ---------- | ---------------------------------------------- |
| macOS    | 26+        | Chrome, Edge, Safari                           |
| Windows  | 11+        | Chrome, Edge                                   |
| Android  | 16+        | Chrome, Edge                                   |
| iPhone   | iOS 26+    | Safari, Chrome, Edge                           |
| iPad     | iPadOS 26+ | Safari; third-party browsers are not supported |

## Security boundaries

- Coding agents and Shells use the permissions of the account running the Proxy and can access its files and processes. DEV Anywhere does not add a sandbox.
- Public access must use HTTPS/WSS, but the application does not provide end-to-end encryption. The Relay can read forwarded sessions, files, voice, simulator video and interactions, and web-preview settings and status. Deploy it on infrastructure you trust.
- `RELAY_PROXY_TOKEN` and `RELAY_CLIENT_TOKEN` authenticate development machines and browsers respectively. Keep both private: do not share token-bearing links or commit `~/.dev-anywhere/config.json` to a project repository. Replace credentials if they leak.
- Removing an offline machine from the list does not revoke its access. If a machine is lost, sold, or transferred, replace the Relay's Proxy Token and update the other development machines.
- Tool approvals ask for confirmation before an operation that needs authorization. Enabling `Always Yes` or bypassing approvals reduces those confirmations and may increase the impact of mistakes.
- Web preview links are not protected by the Relay Token. Anyone with a link can access it. When you select an HTML file, other non-hidden files in its folder may also be available through the preview link; when you select a directory, every file that the preview server can serve from that directory may be accessible. Preview only content you are willing to expose, and stop the preview when you are done.

## Development

If you want to work on the project itself, follow the [development guide](./docs/DEVELOPMENT.md) to install dependencies and set up local configuration. Then run `pnpm dev:restart` to start the development environment and `pnpm dev:health` to check the connection.

Local development supports macOS, Linux, and native Windows 11. The default Web URL is `http://localhost:5173`. The development guide also covers the repository layout, debugging, tests, and releases, and is currently maintained in Chinese only.

## Acknowledgements

- [Ryan Yeung](https://github.com/Yangxulight)

## License

[MIT License](./LICENSE)
