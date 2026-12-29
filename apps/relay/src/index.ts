import "./node-runtime-guard.js";
import { createLogger, flushLogger } from "@dev-anywhere/shared/logger";
import { createRelayServer } from "./server.js";
import { loadRelayRuntimeEnv } from "./runtime-env.js";
import { RELAY_VERSION } from "./version.js";

function printHelp(): void {
  console.log(`DEV Anywhere Relay and Web Server

Usage:
  dev-anywhere-relay [options]

The bundled Web client, HTTP API, and WebSocket endpoints share the same port.

Options:
  -h, --help       Show this help message
  -v, --version    Print version

Environment:
  PORT                 HTTP/WebSocket listen port (default: 3100)
  PREVIEW_PORT         Separate preview listener (default: 3101 when configured)
  PREVIEW_ORIGINS      Comma-separated preview origins (empty disables previews)
  RELAY_CLIENT_TOKEN   Bootstrap password for enrolling browser devices
  RELAY_REQUIRE_DEVICE_AUTH  Set to 1 to require device authentication and persistent DATA_DIR
  RELAY_PROXY_TOKEN    Deprecated. Its presence enables device auth but it cannot authenticate
  DATA_DIR             Relay persistence directory; empty disables persistence
  LOG_LEVEL            Log level (default: info)
  HEARTBEAT_INTERVAL   Proxy/client heartbeat interval in ms (default: 30000)
  VOLCENGINE_APP_ID        Voice Pilot application ID
  VOLCENGINE_ACCESS_TOKEN  Server-side Doubao access token
  VOLCENGINE_OPENAPI_AK    Optional OpenAPI access key ID for voice sync and Ark cleanup
  VOLCENGINE_OPENAPI_SK    Optional OpenAPI signing secret for voice sync and Ark cleanup
  VOLCENGINE_SPEAKER       Optional official or custom speaker ID
  VOLCENGINE_RESOURCE_ID   Doubao ASR resource (default: volc.seedasr.sauc.duration)
`);
}

const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  printHelp();
  process.exit(0);
}
if (args.includes("--version") || args.includes("-v")) {
  console.log(RELAY_VERSION);
  process.exit(0);
}

const env = loadRelayRuntimeEnv();

const logger = createLogger({
  name: "relay",
  level: env.logLevel,
  stdout: true,
});

const relay = createRelayServer({
  port: env.port,
  previewPort: env.previewPort,
  previewOrigins: env.previewOrigins,
  logger,
  dataDir: env.dataDir,
  heartbeatInterval: env.heartbeatInterval,
  proxyToken: env.proxyToken,
  clientToken: env.clientToken,
  allowedOrigins: env.allowedOrigins,
  chaos: env.chaos,
  voiceDefaults: env.voiceDefaults,
  voiceAppId: env.voiceAppId,
  voiceAccessToken: env.voiceAccessToken,
  voiceOpenApiAccessKeyId: env.voiceOpenApiAccessKeyId,
  voiceOpenApiSecretKey: env.voiceOpenApiSecretKey,
});

relay.httpServer.listen(env.port, () => {
  const addr = relay.httpServer.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : env.port;
  logger.info({ port: actualPort }, "Relay server started");
});

async function shutdown(): Promise<void> {
  logger.info("Shutting down relay server");
  await relay.close();
  await flushLogger(logger);
  process.exit(0);
}

process.on("SIGTERM", () => {
  shutdown();
});
process.on("SIGINT", () => {
  shutdown();
});
