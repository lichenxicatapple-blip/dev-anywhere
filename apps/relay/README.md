# @dev-anywhere/relay

Combined Relay and Web server for [`@dev-anywhere/proxy`](https://www.npmjs.com/package/@dev-anywhere/proxy). It serves the DEV Anywhere Web/PWA client and bridges local AI CLI proxies to remote clients over WebSocket.

## Install

```bash
npm install -g @dev-anywhere/relay
```

This installs the `dev-anywhere-relay` command globally.

Requires Node.js >= 22.22.2.

## Quick start

```bash
# Minimal, plaintext WS on port 3100:
PORT=3100 dev-anywhere-relay

# With auth tokens (recommended for any public relay):
RELAY_PROXY_TOKEN="$(openssl rand -hex 24)" \
RELAY_CLIENT_TOKEN="$(openssl rand -hex 24)" \
PORT=3100 dev-anywhere-relay
```

Open `http://localhost:3100/` to load the bundled Web client.

## Endpoints

| Path                                         | Purpose                                             |
| -------------------------------------------- | --------------------------------------------------- |
| `/`                                          | Bundled Web/PWA client and SPA routes               |
| `/health`                                    | HTTP GET — health probe                             |
| `/status`                                    | HTTP GET — proxy/client counts                      |
| `/api/*`                                     | HTTP API, remote files, and uploads                 |
| `/proxy`                                     | WS — proxy daemon connection                        |
| `/client`                                    | WS — Web/PWA client connection                      |
| `/voice/asr`, `/voice/tts`, `/voice/speaker` | WS — speech recognition, synthesis and speaker lock |
| `/voice/reference/<random>.wav`              | GET — temporary speaker recording                   |

## Environment variables

| Variable             | Default                         | Notes                                              |
| -------------------- | ------------------------------- | -------------------------------------------------- |
| `PORT`               | `3100`                          | HTTP + WSS listen port                             |
| `DATA_DIR`           | `~/.dev-anywhere/relay-data`    | Persistent state. Set to empty string to disable.  |
| `HEARTBEAT_INTERVAL` | `30000` (ms)                    | WS ping cadence                                    |
| `RELAY_PROXY_TOKEN`  | unset (open `/proxy` endpoint)  | When set, `/proxy` rejects connections without it  |
| `RELAY_CLIENT_TOKEN` | unset (open `/client` endpoint) | When set, `/client` rejects connections without it |
| `LOG_LEVEL`          | `info`                          | pino log level                                     |

**Production warning:** always set both `RELAY_PROXY_TOKEN` and `RELAY_CLIENT_TOKEN`. Without a client token, anyone who can reach the relay can connect to `/client`, list proxies, and attempt to bind to a proxy.

For the bundled web client, open the app URL, then paste `RELAY_CLIENT_TOKEN` in Settings -> Relay Token. The token is stored in browser-local storage and appended to `/client` WebSocket connections.

## Voice Pilot

Set `DASHSCOPE_API_KEY` on the Relay for a server-side Bailian key. A key saved in Voice Pilot takes precedence. Clearing the saved key restores the environment key. The Relay never copies the environment key into `voice-config.json` or returns it to the browser. Voice settings and access to the configured account are shared by clients of this Relay.

Live playback uses the Qwen WebSocket endpoint at `/api-ws/v1/inference` and forwards 24 kHz mono PCM frames to the browser. If streaming is unavailable before the first audio frame, Relay can fall back to HTTP synthesis. Voice previews also use HTTP.

Optional speaker lock uses the same key for phrase verification and Qwen Audio 3.1 Realtime Flash. Forward WebSocket upgrades for `/voice/speaker` with the original Host and Origin. Bailian also needs public HTTPS GET access to `/voice/reference/<random>.wav`. Disable caching and access logs on this route. The random URL grants access to the recording until registration completes, the connection closes or the 25-second lease expires. Relay holds the WAV in memory only. The bundled installer configures both routes. Clients can opt into storing the original recording in browser IndexedDB for reuse.

For Beijing, Qwen synthesis and custom voice discovery use `https://dashscope.aliyuncs.com/api/v1` by default. If your workspace requires a dedicated endpoint, set `DASHSCOPE_TTS_BASE_URL` to `https://<WorkspaceId>.cn-beijing.maas.aliyuncs.com/api/v1`. Choose a key with access to the same workspace as the voice.

Voice Pilot lists ready voices for the selected model. To display local VoiceCloner names for Beijing Qwen Audio 3.1 TTS Plus voices, optionally put a JSON object mapping aliases to full voice IDs in `$DATA_DIR/voice-aliases.json` on the Relay.

```json
{
  "demo-v1": "qwen-audio-3.1-tts-plus-demo-0123456789abcdef0123456789abcdef"
}
```

Without a key, local aliases appear as unverified. When a key is available, refresh the list to match aliases against the account catalog. Only the full ID goes to Bailian.

## TLS

This package serves the complete application over plain HTTP + WS. For production, put it behind nginx / Caddy / Cloudflare for TLS termination. To install or upgrade the turnkey setup (one Docker container + nginx + certbot), run this as root on a Linux VPS, replacing the public domain/IP:

```bash
curl -fsSL https://raw.githubusercontent.com/lichenxicatapple-blip/dev-anywhere/main/install.sh | bash -s -- dev-anywhere.example.com
```

The installer pulls the latest published image and preserves existing tokens. For deployment from macOS, Linux, or native Windows PowerShell, see the [VPS deployment guide](https://github.com/lichenxicatapple-blip/dev-anywhere/blob/main/docs/DEPLOYMENT.md). No repository clone is needed.

## Using the embedded server programmatically

```ts
import { createRelayServer } from "@dev-anywhere/relay/server";
import pino from "pino";

const relay = createRelayServer({
  port: 3100,
  logger: pino(),
  proxyToken: process.env.RELAY_PROXY_TOKEN,
  clientToken: process.env.RELAY_CLIENT_TOKEN,
});
```

## License

MIT © catli
