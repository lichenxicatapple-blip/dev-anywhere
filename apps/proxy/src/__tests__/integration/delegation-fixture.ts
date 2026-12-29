import { createHmac, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { WebSocket } from "ws";
import { createRelayServer, type RelayServer } from "@dev-anywhere/relay/server";
import { createLogger } from "@dev-anywhere/shared/logger";
import {
  RELAY_CONTROL_PROTOCOL_VERSION,
  RelayControlSchema,
  serializeControl,
} from "@dev-anywhere/shared";
import { requestProxyTicket } from "#src/common/device-auth.js";
import { localApprover } from "#src/common/local-pairing.js";
import { pairDevice } from "#src/common/pair-device.js";
import { localIpcEndpointPath } from "#src/common/paths.js";
import { startServiceControl, type DelegationInput } from "#src/common/service-control.js";
import { AgentDelegation } from "#src/serve/agent-delegation.js";
import { DelegationReplies } from "#src/serve/delegation-replies.js";
import { FileUploadReceiver } from "#src/serve/file-upload-receiver.js";
import { RelayFileChannel } from "#src/serve/relay-file-channel.js";
import { RelayInputHandlers } from "#src/serve/relay-input-handlers.js";
import {
  createJsonObserverFake,
  createRelayConnectionFake,
  createSessionManagerFake,
  createWorkerRegistryFake,
} from "../unit/test-fakes.js";

export function paths(prompt: string) {
  return prompt
    .split("\n")
    .filter((line) => line.startsWith("- "))
    .map((line) => line.slice(2));
}

export function useDelegationHarness({
  relayOnly = false,
  paired = false,
  bitsPerSecond = 0,
} = {}) {
  let admin: Awaited<ReturnType<typeof localApprover>> | undefined;
  const password = "delegation-test-only";
  let root: string;
  let url: string;
  let relay: RelayServer;
  const close: (() => void)[] = [];
  beforeEach(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "da-d-")));
    vi.stubEnv(
      "DEV_ANYWHERE_RELAY_FILE_BITS_PER_SECOND",
      bitsPerSecond ? String(bitsPerSecond) : undefined,
    );
    relay = createRelayServer({
      clientToken: paired ? password : undefined,
      webAssetDir: false,
      heartbeatInterval: 60_000,
      dataDir: join(root, "data"),
      logger: createLogger({ name: "delegation-test", silent: true }),
    });
    relay.httpServer.listen(0, "127.0.0.1");
    await once(relay.httpServer, "listening");
    const address = relay.httpServer.address();
    if (!address || typeof address === "string") throw new Error("Missing test address");
    url = "ws://127.0.0.1:" + address.port;
    if (paired) admin = await localApprover(url, password);
  });

  afterEach(async () => {
    vi.useRealTimers();
    for (const cleanup of close.splice(0).reverse()) cleanup();
    await relay?.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  async function proxy(id: string, ids: string[]) {
    const identity =
      admin &&
      (await pairDevice({
        relayUrl: url,
        requestedProxyId: id,
        deviceName: "Test Proxy " + id,
        osName: process.platform,
        timeoutMs: 5000,
        onPending: admin.approve,
      }));
    const headers = identity ? { "x-proxy-ticket": await requestProxyTicket(identity) } : undefined;
    const ws = new WebSocket(url + "/proxy", { headers });
    close.push(() => ws.terminate());
    await once(ws, "open");
    ws.send(
      serializeControl({
        type: "proxy_register",
        proxyId: id,
        proxyVersion: "0.18.4",
        protocolVersion: RELAY_CONTROL_PROTOCOL_VERSION,
      }),
    );
    const [raw] = await once(ws, "message");
    expect(JSON.parse(raw.toString()).type).toBe("proxy_register_response");
    const key = randomBytes(32);
    const dir = join(root, "uploads-" + id);
    const uploads = new FileUploadReceiver(dir);
    const sessions = createSessionManagerFake(
      ids.map((sessionId) => ({
        id: sessionId,
        kind: "agent",
        mode: "json",
        provider: "claude",
        state: "idle",
        createdAt: 1,
        updatedAt: 1,
        cwd: root,
        pid: 1,
      })),
    );
    const replies = new DelegationReplies(key, join(root, "replies-" + id));
    const control = vi.fn((message: string) => {
      if (ws.readyState !== WebSocket.OPEN) return false;
      ws.send(message);
      return true;
    });
    const agent = new AgentDelegation(
      key,
      sessions,
      { getProxyId: () => id, sendRawNow: control, ...(identity && { deviceIdentity: identity }) },
      replies,
      uploads,
    );
    if (relayOnly) vi.spyOn(agent.peers, "offer").mockReturnValue(undefined);
    const channel = new RelayFileChannel(url, { sendRawNow: control }, sessions, uploads, agent);
    const worker = vi.fn((_id: string, _message: { content: string }) => true);
    const canSend = vi.fn((_id: string) => true);
    const observer = createJsonObserverFake();
    const echo = createRelayConnectionFake();
    if (identity) {
      echo.sendEnvelope.mockImplementation((message: unknown) => {
        echo.envelopes.push(message);
        ws.send(JSON.stringify(message));
      });
    }
    const handlers = new RelayInputHandlers({
      workerRegistry: createWorkerRegistryFake({ send: worker, canSend }),
      sessionManager: sessions,
      terminalSockets: new Map(),
      jsonObserver: observer,
      relayConnection: echo.relayConnection,
    });
    ws.on("message", (data) => {
      const msg = RelayControlSchema.parse(JSON.parse(data.toString()));
      if (msg.type === "remote_file_channel_response") channel.open(msg.ticket);
      else agent.handle(msg, handlers);
    });
    const disconnect = () => {
      agent.disconnect();
      channel.close();
    };
    ws.on("close", disconnect);
    close.push(disconnect);
    ws.send(
      serializeControl({
        type: "session_sync",
        sessions: ids.map((sessionId) => ({
          id: sessionId,
          kind: "agent",
          mode: "json",
          provider: "claude",
          state: "idle",
          cwd: root,
        })),
      }),
    );
    const connected = vi.spyOn(agent.sender, "connected");
    channel.request();
    await vi.waitFor(() => expect(connected).toHaveBeenCalledOnce(), { interval: 10 });
    expect(relay.registry.getSessionsForProxy(id)).toEqual(ids);
    const input = (files: string[], targets = ["target"]): DelegationInput => ({
      sessionId: ids[0],
      proof: createHmac("sha256", key).update("session\0").update(ids[0]).digest("base64url"),
      text: "",
      files,
      mode: "directive",
      destination: { kind: "targets", ids: targets },
    });
    return {
      agent,
      identity,
      fileSocket: connected.mock.calls[0][0],
      dir,
      uploads,
      replies,
      channel,
      sessions,
      worker,
      canSend,
      observer,
      echo: { envelopes: echo.envelopes },
      control,
      input,
      ws,
    };
  }

  async function serve(agent: AgentDelegation) {
    const socketPath = localIpcEndpointPath(join(root, "d.sock"));
    const ipc = await startServiceControl({
      socketPath,
      getStatus: () => {
        throw new Error("unexpected status");
      },
      onStop: vi.fn(),
      delegate: (input, context) => agent.send(input, context),
    });
    close.push(() => ipc.close());
    return socketPath;
  }

  function file(name: string, bytes: Buffer | string) {
    const path = join(root, name);
    writeFileSync(path, bytes);
    return path;
  }

  return {
    proxy,
    serve,
    file,
    close,
    get admin() {
      return admin;
    },
    get url() {
      return url;
    },
    get root() {
      return root;
    },
    get relay() {
      return relay;
    },
  };
}
