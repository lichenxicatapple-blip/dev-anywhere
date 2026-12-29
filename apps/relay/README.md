# @dev-anywhere/relay

Combined Relay and Web server for [`@dev-anywhere/proxy`](https://www.npmjs.com/package/@dev-anywhere/proxy). It serves the DEV Anywhere Web/PWA client and bridges local AI CLI proxies to remote clients over WebSocket.

## Install

```bash
npm install -g @dev-anywhere/relay
```

This installs the `dev-anywhere-relay` command globally.

Requires Node.js >= 22.22.2.

## Quick start

For an isolated development environment, run `PORT=3100 dev-anywhere-relay` and open `http://localhost:3100/`. With no authentication settings, anyone who can reach the server can access its machines. Keep port 3100 private.

For a public deployment, put the Relay behind HTTPS, set a strong `RELAY_CLIENT_TOKEN` in your secret manager and start the Relay with a persistent data directory.

```bash
export DATA_DIR="$HOME/.dev-anywhere/relay-data"
mkdir -p -m 700 "$DATA_DIR"
: "${RELAY_CLIENT_TOKEN:?Set the browser enrollment password first}"
export RELAY_CLIENT_TOKEN RELAY_REQUIRE_DEVICE_AUTH=1
PORT=3100 dev-anywhere-relay
```

1. Open the HTTPS site and use the password to enroll your browser. Subsequent sessions use the browser's device key and an HttpOnly session cookie.
2. On each development machine, install the current Proxy and run `dev-anywhere login https://relay.example.com`. Open the approval link in the enrolled browser and compare the six characters on both screens before approving.
3. Run `dev-anywhere serve start` on that machine. Use the Web device list to revoke a machine or browser. Signing out retires the current browser identity.

Keep `$DATA_DIR/identity.sqlite` and its SQLite WAL on the same persistent volume. Losing this database loses the network identity, enrolled keys and sessions. When upgrading a token-based deployment, rotate the browser enrollment password and manually update and pair each Proxy once. Older Proxies cannot join the new protected Relay to upgrade themselves.

## Endpoints

| Path                            | Purpose                                                 |
| ------------------------------- | ------------------------------------------------------- |
| `/`                             | Bundled Web/PWA client and SPA routes                   |
| `/health`                       | HTTP GET — health probe                                 |
| `/status`                       | HTTP GET — proxy/client counts                          |
| `/api/*`                        | HTTP API, remote files, and uploads                     |
| `/proxy`                        | WS — proxy daemon connection                            |
| `/proxy-stream`                 | WS — device preview with a fresh device ticket          |
| `/proxy-preview`                | WS — private Web preview data channel                   |
| `/api/preview/open`             | POST — issue a single-use Web preview ticket            |
| `/client`                       | WS — Web/PWA client connection                          |
| `/voice/realtime`, `/voice/asr` | WS — duplex Voice Pilot session and compatibility alias |

## Environment variables

| Variable                    | Default                      | Notes                                                                                     |
| --------------------------- | ---------------------------- | ----------------------------------------------------------------------------------------- |
| `PORT`                      | `3100`                       | HTTP + WSS listen port                                                                    |
| `PREVIEW_PORT`              | `3101`                       | Internal Web preview HTTP and WebSocket listener when origins are configured              |
| `PREVIEW_ORIGINS`           | unset                        | Comma-separated public preview origins. Leave empty to disable native previews.           |
| `DATA_DIR`                  | `~/.dev-anywhere/relay-data` | Persistent state. Set to empty string to disable.                                         |
| `HEARTBEAT_INTERVAL`        | `30000` (ms)                 | WS ping cadence                                                                           |
| `RELAY_REQUIRE_DEVICE_AUTH` | unset                        | Set to `1` to require device authentication and an existing writable data directory       |
| `RELAY_CLIENT_TOKEN`        | unset                        | Administrator password for enrolling a new browser key. Enables device authentication     |
| `RELAY_PROXY_TOKEN`         | unset                        | Legacy configuration flag. A nonempty value enables protection but grants no access       |
| `ALLOWED_ORIGINS`           | unset                        | Comma-separated browser origins allowed to upgrade                                        |
| `VOLCENGINE_APP_ID`         | unset                        | Volcengine speech application ID                                                          |
| `VOLCENGINE_ACCESS_TOKEN`   | unset                        | Server-side speech access token                                                           |
| `VOLCENGINE_OPENAPI_AK`     | unset                        | Optional Volcengine OpenAPI access key ID for cloned voice sync and Ark speech polishing  |
| `VOLCENGINE_OPENAPI_SK`     | unset                        | Optional Volcengine OpenAPI signing secret for cloned voice sync and Ark speech polishing |
| `VOLCENGINE_SPEAKER`        | `zh_female_vv_uranus_bigtts` | Official or custom cloned speaker ID                                                      |
| `VOLCENGINE_RESOURCE_ID`    | `volc.seedasr.sauc.duration` | Streaming ASR resource ID (falls back to `volc.bigasr.sauc.duration` on `403`)            |
| `LOG_LEVEL`                 | `info`                       | pino log level                                                                            |

Any of the three authentication settings above enables protection. With protection enabled and no enrollment password, existing devices can sign in but new browser keys cannot enroll. Only a registered browser session can approve a pairing. Static tokens in query strings and Bearer headers cannot authenticate clients or Proxies.

Forward the original `Host` (including a nonstandard port) and `Origin`, and overwrite `X-Forwarded-Proto` with the public scheme at the trusted reverse proxy. Browser WebSockets and authenticated mutations require the same origin. Proxy control, device preview and version probes each consume a separate short-lived ticket.

## Private Web previews

The VPS installer checks whether `p1.preview.<domain>` resolves to the VPS IPv4 address. Point a wildcard A record for `*.preview.<domain>` at the VPS to enable eight independent HTTPS origins on port 443. The installer uses HTTP-01 for the main domain and the eight slot names on one certificate. No DNS API credentials are needed.

Without that record, or with a public IPv4 address, the installer uses HTTPS port 8443 on the same host. Allow the selected public port through your firewall. To change it, set `DEV_ANYWHERE_PREVIEW_HTTPS_PORT` when installing. For a pool, set `PREVIEW_ORIGINS=https://relay.example.com:8443,https://relay.example.com:9443` in `/opt/dev-anywhere/.env` and rerun the installer. Manually edited origins survive upgrades. Remove the setting to resume automatic detection.

Keep the internal preview listener private. The installer publishes it on loopback only, with `DEV_ANYWHERE_PREVIEW_PORT` overriding the host port. Forward each preview origin's entire path space, including WebSocket upgrades, to this listener. Preserve the public host and port, overwrite the forwarded scheme, and turn off request and response buffering. Keep the main Web UI, API and `/proxy-preview` on the main listener.

For local development, run `PREVIEW_PORT=3101 PREVIEW_ORIGINS=http://127.0.0.1:3101 dev-anywhere-relay`. Plain HTTP origins are restricted to loopback. A credential-free GET to `/.well-known/da-preview/ping` on a preview origin reports reachability and mode. Open previews through the Web UI to exchange a 30-second ticket for a host-only, HttpOnly session. Closing a preview or disconnecting its Proxy invalidates the lease. A new lease requires a fresh exchange.

## Voice Pilot

Set `VOLCENGINE_APP_ID` and `VOLCENGINE_ACCESS_TOKEN` together on the Relay or enter them in **Settings → Voice Pilot**. All clients on the same Relay share these settings. The coding agent answers the user. The Relay handles speech in three stages.

1. **Transcription.** Doubao streaming ASR (SAUC `bigmodel_async`) returns live drafts and a second pass over each finalized segment. With the default configuration, a `403` during the handshake makes the Relay try `volc.seedasr.sauc.concurrent`, `volc.bigasr.sauc.duration`, then `volc.bigasr.sauc.concurrent`. The Relay remembers the working resource for that app and resource ID in memory.
2. **Optional speech polishing and intent classification.** The Relay uses `VOLCENGINE_OPENAPI_AK` and `VOLCENGINE_OPENAPI_SK` to sign `GetApiKey` and cache a temporary Ark token in memory. Each request to `doubao-seed-2-1-lite-260915` contains the current transcript and a small amount of session context, including up to 800 code points from the latest completed agent reply and any pending approval. No separate Ark API key is required. Without the key pair, the Relay waits 1,200 ms after a finalized segment for more speech and forwards the transcript directly. Use the on-screen controls for approvals and stopping tasks in this mode.
3. **Readback.** Doubao bidirectional streaming TTS 2.0 uses `seed-tts-2.0` for the four official `uranus` voices and `seed-icl-2.0` for cloned voices. Choose a daily tone from natural (default), gentle, playful, or serious. Official voices supply their own gender. For a clone, select female or male to adapt the tone labels and synthesis instructions. A spoken tone request applies once to the final reply for that turn. Approval prompts and progress updates use the daily tone.

The same optional OpenAPI credentials sign `ListMegaTTSTrainStatus` for the current AppID. Refreshing the voice list shows active or successfully trained clones. The bundled voices and manual speaker IDs also work without OpenAPI credentials. **测试** previews the draft settings without saving them.

Saved settings take precedence over environment defaults. You can clear the two credential pairs independently to restore their environment values. Clients can see the AppID, access key ID, and whether each secret is set. The Relay never returns either secret to clients. It writes saved settings to `$DATA_DIR/voice-config.json` (`0600`) and keeps environment secrets out of the file. On read, old `jupiter` presets map to their `uranus` equivalents and the retired `auto` tone becomes `natural`. Custom speaker IDs are preserved.

**Transport and access.** Forward WebSocket upgrades for `/voice/realtime`. The legacy path `/voice/asr` accepts the same duplex protocol. JSON text frames carry controls, transcripts, and actions. Binary frames carry mono `pcm_s16le` at 16 kHz upstream and 24 kHz downstream. Use HTTPS/WSS, require a browser device session on both paths, and set `ALLOWED_ORIGINS` to the exact browser origins you trust. When the list is configured, the Relay rejects missing or unlisted origins.

**Recordings and privacy.** Microphone audio, including bystander speech, can reach Volcengine before filtering. The Relay also sends approval prompts and condensed replies for synthesis. With a data directory enabled, the Relay records unpaused microphone audio by default. Discarding a draft does not erase audio already recorded.

- `$DATA_DIR/voice-turns.ndjson` (`0600`) links transcripts and actions to the relative `wavFile` path when available. At 2 MiB the Relay rotates the log on the next write and keeps one previous file (`.1`).
- `$DATA_DIR/voice-captures/` (`0700`) contains paired 16 kHz `.wav` recordings and `.frames.ndjson` timelines (`0600`). At the start of each capture, the Relay prunes the oldest inactive pairs to keep up to 30 pairs and 64 MiB in total. Active captures can temporarily exceed these limits.

The CLI defaults to `~/.dev-anywhere/relay-data`. Set `DATA_DIR=""` explicitly to disable disk persistence for the Relay, including voice settings and recordings. This leaves existing files in place. See the [duplex audio guide](../../docs/VOICE-PILOT-AUDIO.md) for verification and troubleshooting.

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
  logger: pino(),
  dataDir: process.env.DATA_DIR,
  clientToken: process.env.RELAY_CLIENT_TOKEN,
});
relay.httpServer.listen(3100, "127.0.0.1");
```

## License

[MIT + NO CLAUDE License (MITNC-1.0)](./LICENSE) © catli
