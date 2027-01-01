import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { createRelayServer, type RelayServer } from "@dev-anywhere/relay/server";
import {
  startE2ee,
  ControlErrorCode,
  E2eeSelectionSchema,
  RELAY_CONTROL_PROTOCOL_VERSION,
  RelayCloseCode,
  buildMessage,
  encodeBinaryFrame,
  encodeClipboardChunk,
  readE2eeFrame,
  RelayControlSchema,
  serializeControl,
} from "@dev-anywhere/shared";
import { saveIdentity } from "#src/common/device-identity.js";
import { localApprover } from "#src/common/local-pairing.js";
import { pairDevice } from "#src/common/pair-device.js";
import { RelayConnection } from "#src/serve/relay-connection.js";
import { RelayRouter } from "#src/serve/relay-router.js";
import { FileUploadReceiver } from "#src/serve/file-upload-receiver.js";
import { SessionManager } from "#src/serve/session-manager.js";
import { broadcastSessionList, broadcastSessionSync } from "#src/serve/session-broadcast.js";
import { enrollBrowser, observeRelay, TestBrowser } from "./e2ee-fixture.js";
import { gitIn, isolateGit } from "../source-control-fixture.js";

const canary = {
  prompt: "CHAT-prompt_f6714fa3",
  stream: "ANSWER_PART_ceeb20",
  command: "echo PTY_INPUT_f313d",
  output: "PTY_OUTPUT_a2ec88",
  snapshot: "SNAPSHOT_334ba0",
  cwd: "/tmp/SECRET_DIR_24959",
  title: "PROJECT_NAME_68d43",
  parent: "PARENT_TITLE_787aa",
  approval: "APPROVAL_REQUEST_d157bc",
  option: "APPROVAL_CHOICE_31b18",
  summary: "APPROVAL_SUMMARY_71f00",
  parameters: "TOOL_PARAMETER_014574",
  result: "TOOL_OUTPUT_f23cc3",
  decision: "TOOL_DENIAL_7492a2",
  history: "HISTORY_TITLE_276cdf",
  page: "HISTORY_TEXT_81b15",
  cursor: "PAGE_CURSOR_8adedd",
  rpc: "PRIVATE_RPC_ID_6202b",
  home: "/Users/PRIVATE_HOME_498a",
  resource: "RESOURCE_COMMAND_d3305",
  clipboard: "Clipboard-image-binary_d2535",
  fileName: "Pasted_image_97fac0.png",
};

describe("blind Browser / Proxy Relay", () => {
  let root: string;
  let relay: RelayServer;
  let proxy: RelayConnection;
  let sessions: SessionManager;
  let observed: ReturnType<typeof observeRelay>;
  const clients: TestBrowser[] = [];
  afterEach(async () => {
    for (const client of clients.splice(0)) client.socket.terminate();
    sessions?.stopReaper();
    proxy?.close();
    await relay?.close();
    observed?.restore();
    rmSync(root, { recursive: true, force: true });
  });
  async function start(protectedRelay: boolean) {
    root = mkdtempSync(join(tmpdir(), "da-blind-"));
    observed = observeRelay(root);
    const clientToken = protectedRelay ? "isolated-test-enrollment" : undefined;
    relay = createRelayServer({
      dataDir: join(root, "relay"),
      clientToken,
      webAssetDir: false,
      logger: observed.logger,
    });
    relay.httpServer.listen(0, "127.0.0.1");
    await once(relay.httpServer, "listening");
    const address = relay.httpServer.address();
    if (!address || typeof address === "string") throw new Error("No port");
    const relayUrl = "ws://127.0.0.1:" + address.port;
    const admin = await localApprover(relayUrl, clientToken ?? "open");
    const identity = await pairDevice({
      relayUrl,
      deviceName: "Encrypted Proxy",
      osName: "macOS",
      requestedProxyId: "isolated-e2ee",
      timeoutMs: 5000,
      onPending: admin.approve,
    });
    const proxyIdPath = join(root, "proxy-id");
    saveIdentity(proxyIdPath, identity);
    sessions = new SessionManager({
      persistPath: join(root, "sessions.json"),
      allowSessionRuntimeHandover: { terminal: true, worker: true },
    });
    const uploads = new FileUploadReceiver(join(root, "pasted"));
    proxy = new RelayConnection(relayUrl, { proxyIdPath, clipboard: { sessions, uploads } });
    expect(proxy.deviceIdentity?.deviceId).toBe(identity.deviceId);
    const incoming: Record<string, unknown>[] = [];
    proxy.on("message", (msg) => incoming.push(msg));
    const ready = once(proxy, "connected", { signal: AbortSignal.timeout(5000) });
    proxy.connect();
    await ready;
    const enroll = () => enrollBrowser(relayUrl, clientToken);
    const connect = async (id: string, device = enroll()) => {
      const browser = await device;
      const socket = new WebSocket(relayUrl + "/client", { headers: browser.headers });
      const client = new TestBrowser(socket, browser);
      clients.push(client);
      await client.init(id, identity.proxyId);
      expect(client.secure.secure).toBe(true);
      expect(client.received.find((msg) => msg.bindingId)).toMatchObject({
        e2eeRequired: true,
        clientDeviceId: browser.deviceId,
        networkId: identity.networkId,
        peerDevice: {
          deviceId: identity.deviceId,
          ed25519PublicKey: identity.ed25519PublicKey,
          x25519PublicKey: identity.x25519PublicKey,
        },
      });
      return client;
    };
    const session = sessions.createSession(
      "agent",
      "json",
      "codex",
      canary.cwd,
      process.pid,
      canary.title,
    );
    return { identity, connect, incoming, session, enroll, relayUrl };
  }

  it("routes Git RPCs through E2EE to the originating binding even with identical client request IDs", async () => {
    const { session, connect, incoming } = await start(true);
    const alice = await connect("git-a");
    const bob = await connect("git-b");
    isolateGit(root);
    const repo = join(root, "PRIVATE_REPO_19549");
    const path = "PRIVATE_FILE_a57ff.txt";
    const subject = "PRIVATE_COMMIT_b61cb";
    const oldText = "PRIVATE_BEFORE_fca11";
    const newText = "PRIVATE_AFTER_cbbb4";
    gitIn(root, "init", "-q", "-b", "main", repo);
    writeFileSync(join(repo, path), oldText);
    gitIn(repo, "add", "--", path);
    gitIn(repo, "commit", "-qm", subject);
    const oid = gitIn(repo, "rev-parse", "HEAD");
    writeFileSync(join(repo, path), newText);
    expect(sessions.updateSessionCwd(session.id, repo)).toBe(true);

    const router = new RelayRouter({
      sessionManager: sessions,
      relayConnection: proxy,
      relaySend: (raw: string) => proxy.sendRaw(raw),
    } as ConstructorParameters<typeof RelayRouter>[0]);
    const gitMessage = (msg: Record<string, unknown>) =>
      String(msg.type).startsWith("source_control_");
    const route = (msg: Record<string, unknown>) => {
      if (gitMessage(msg)) router.handle(msg);
    };
    proxy.on("message", route);
    try {
      for (const [client, sessionId] of [
        [alice, session.id],
        [bob, "missing-git-session"],
      ] as const) {
        const rpc = { requestId: canary.rpc, sessionId };
        client.send(
          serializeControl({ type: "source_control_status_request", ...rpc, includeStats: true }),
        );
        client.send(serializeControl({ type: "source_control_commit_files_request", ...rpc, oid }));
        client.send(
          serializeControl({
            type: "source_control_diff_request",
            ...rpc,
            target: { kind: "unstaged" },
            path,
          }),
        );
      }
      await vi.waitFor(
        () => {
          for (const client of [alice, bob])
            expect(client.received.filter(gitMessage)).toHaveLength(3);
        },
        { timeout: 5000 },
      );
      const tokens = incoming.filter(gitMessage).map((msg) => msg.requestId);
      expect(new Set(tokens).size).toBe(6);
      for (const token of tokens) expect(token).toMatch(/^e2-/u);
      const replies = alice.received.filter(gitMessage).map((msg) => RelayControlSchema.parse(msg));
      for (const reply of replies) {
        expect(reply).toMatchObject({ requestId: canary.rpc, sessionId: session.id });
      }
      expect(replies).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: "source_control_status_response",
            available: true,
            unstaged: [expect.objectContaining({ path, additions: 1 })],
          }),
          expect.objectContaining({
            type: "source_control_commit_files_response",
            oid,
            commit: expect.objectContaining({ subject }),
          }),
          expect.objectContaining({
            type: "source_control_diff_response",
            path,
            diff: expect.objectContaining({ oldText, newText }),
          }),
        ]),
      );
      for (const reply of bob.received.filter(gitMessage)) {
        expect(RelayControlSchema.parse(reply)).toMatchObject({
          sessionId: "missing-git-session",
          requestId: canary.rpc,
          errorCode: ControlErrorCode.SESSION_NOT_FOUND,
        });
      }
      expect(proxy.sendRawNow(JSON.stringify({ ...replies[0], requestId: tokens[0] }))).toBe(false);
      expect(proxy.sendRawNow(JSON.stringify({ ...replies[0], requestId: undefined }))).toBe(false);
      observed.assertBlind([
        "source_control_",
        canary.rpc,
        "PRIVATE_REPO_19549",
        path,
        oid,
        subject,
        oldText,
        newText,
      ]);
    } finally {
      proxy.off("message", route);
      router.destroy();
    }
  }, 15_000);

  it("retires a superseded live browser and its keys when restoring the same client ID", async () => {
    const { connect, enroll } = await start(true);
    const device = enroll();
    const original = await connect("same-tab", device);
    const closed = once(original.socket, "close", { signal: AbortSignal.timeout(3000) });
    const replacement = await connect("same-tab", device);
    expect((await closed)[0]).toBe(RelayCloseCode.CLIENT_KICKED);
    expect(original.secure.secure).toBe(false);
    expect(replacement.scope.bindingId).not.toBe(original.scope.bindingId);
    expect(replacement.secure.secure).toBe(true);
  });

  it("rotates after browser restore and Proxy reconnect, discarding late replies for old bindings", async () => {
    const { identity, session, connect, enroll, incoming } = await start(true);
    const device = enroll();
    const first = await connect("tab", device);
    const request = serializeControl({ type: "session_history_request", requestId: "same" });
    first.send(request);
    const history = () => incoming.filter((msg) => msg.type === "session_history_request");
    await vi.waitFor(() => expect(history()).toHaveLength(1));
    const oldFrame = first.sent.find((f) => f instanceof Uint8Array)!;
    const closed = once(first.socket, "close");
    first.close();
    await closed;
    expect(first.secure.secure).toBe(false);
    const restored = await connect("tab", device);
    expect(restored.received[0]).toMatchObject({ status: "restored" });
    const before = restored.scope;
    expect(before.bindingId).not.toBe(first.scope.bindingId);
    restored.send(request);
    await vi.waitFor(() => expect(history()).toHaveLength(2));
    const reply = (i: number) =>
      proxy.sendRawNow(
        serializeControl({
          type: "session_history_response",
          success: true,
          requestId: String(history()[i].requestId),
          sessions: [
            {
              id: session.id,
              provider: "codex",
              projectDir: canary.cwd,
              updatedAt: i,
              title: canary.title,
            },
          ],
        }),
      );
    expect(reply(0)).toBe(false);
    expect(reply(1)).toBe(true);
    await vi.waitFor(() =>
      expect(restored.received.filter((m) => m.type === "session_history_response")).toHaveLength(
        1,
      ),
    );
    const offlineSeen = restored.next("proxy_offline");
    const reconnected = once(proxy, "connected", { signal: AbortSignal.timeout(5000) });
    relay.registry.getProxy(identity.proxyId)!.terminate();
    await offlineSeen;
    await reconnected;
    await vi.waitFor(() => {
      expect(restored.secure.secure).toBe(true);
      expect(restored.scope.bindingId).not.toBe(before.bindingId);
    });
    const ephemeral = [...first.sent, ...restored.sent].flatMap((f) => {
      if (typeof f !== "string") return [];
      const msg = JSON.parse(f);
      return msg.type === "e2ee_init" ? [msg.clientEphemeralX25519] : [];
    });
    expect(new Set(ephemeral).size).toBe(3);
    restored.socket.send(oldFrame);
    restored.send(
      serializeControl({ type: "remote_input_raw", sessionId: session.id, data: canary.command }),
    );
    await vi.waitFor(() =>
      expect(incoming).toContainEqual(expect.objectContaining({ data: canary.command })),
    );
    expect(readE2eeFrame(restored.sent.at(-1) as Uint8Array).seq).toBe(1n);
    expect(restored.received.filter((m) => m.type === "relay_error")).toHaveLength(1);
    observed.assertBlind(Object.values(canary));
  }, 10000);

  it("blocks cleartext before the first init and tears down the binding on invalid client proof", async () => {
    const { relayUrl, enroll, identity, session, incoming } = await start(true);
    const device = await enroll();
    const socket = new WebSocket(relayUrl + "/client", { headers: device.headers });
    await once(socket, "open");
    const roundTrip = async (raw: string) => {
      const message = once(socket, "message", { signal: AbortSignal.timeout(3000) });
      socket.send(raw);
      return JSON.parse((await message)[0].toString());
    };
    try {
      await roundTrip(
        serializeControl({
          type: "client_register",
          protocolVersion: RELAY_CONTROL_PROTOCOL_VERSION,
          clientId: "bad-proof",
          osName: "macOS",
          browserName: "Test",
          deviceKind: "desktop",
        }),
      );
      const selection = E2eeSelectionSchema.parse(
        await roundTrip(serializeControl({ type: "proxy_select", proxyId: identity.proxyId })),
      );
      expect(selection.clientDeviceId).toBe(device.deviceId);
      expect(selection.peerDevice.authEpoch).toBeGreaterThan(0);
      const input = serializeControl({
        type: "remote_input_raw",
        sessionId: session.id,
        data: "plaintext-probe",
      });
      expect(await roundTrip(input)).toMatchObject({ type: "relay_error" });
      expect(
        await roundTrip(
          serializeControl({
            type: "remote_desktop_request",
            scope: { proxyId: selection.proxyId, bindingId: selection.bindingId },
            requestId: "downgrade",
            remoteDesktopVersions: [6],
            action: {
              kind: "auth",
              method: "system_password",
              username: "test",
              password: "rejection-probe",
              quality: "auto",
            },
          }),
        ),
      ).toMatchObject({ type: "relay_error" });
      const { init } = await startE2ee(selection, () => "A".repeat(86));
      expect(await roundTrip(JSON.stringify({ ...init, clientDeviceId: "forged" }))).toMatchObject({
        type: "relay_error",
      });
      expect(
        await roundTrip(JSON.stringify({ ...init, peerDevice: selection.peerDevice })),
      ).toMatchObject({ type: "relay_error" });
      const closed = once(socket, "close", { signal: AbortSignal.timeout(3000) });
      socket.send(serializeControl(init));
      const [code, reason] = await closed;
      expect(code).toBe(RelayCloseCode.CLIENT_PROTOCOL_REJECTED);
      expect(reason.toString()).toBe("e2ee_failed");
      expect(incoming.some((msg) => msg.type === "remote_input_raw")).toBe(false);
      expect(incoming.some((msg) => msg.type === "remote_desktop_command")).toBe(false);
    } finally {
      socket.terminate();
    }
  });

  it.each([true, false])(
    "keeps both directions private, scopes RPCs and rejects downgrade and replay (auth.required=%s)",
    async (protectedRelay) => {
      const { incoming, session, connect, identity } = await start(protectedRelay);
      const alice = await connect("alice");
      const bob = await connect("bob");
      expect(bob.scope.bindingId).not.toBe(alice.scope.bindingId);
      const sessionId = session.id;
      const all = (type: string) => incoming.filter((msg) => msg.type === type);
      const responses = (client: TestBrowser, type: string) =>
        client.received.filter((m) => m.type === type);
      const request = (input: unknown) => serializeControl(RelayControlSchema.parse(input));

      // Equal request IDs from different clients must never be coalesced or broadcast.
      for (const client of [alice, bob]) {
        client.send(request({ type: "session_subscribe", sessionId, requestId: canary.rpc }));
        client.send(request({ type: "session_history_request", requestId: canary.rpc }));
      }
      await vi.waitFor(() => expect(all("session_history_request")).toHaveLength(2));
      for (const type of ["session_subscribe", "session_history_request"]) {
        const routes = all(type);
        expect(new Set(routes.map((msg) => msg.requestId)).size).toBe(2);
        for (const [i, { requestId }] of routes.entries()) {
          expect(requestId).not.toBe(canary.rpc);
          proxy.sendRaw(
            request(
              type === "session_subscribe"
                ? {
                    type: "session_snapshot",
                    requestId,
                    sessionId,
                    cols: 120,
                    rows: 33,
                    data: canary.snapshot + i,
                    outputSeq: 67,
                  }
                : {
                    type: "session_history_response",
                    requestId,
                    success: true,
                    sessions: [
                      {
                        id: sessionId,
                        provider: "codex",
                        title: canary.history + i,
                        projectDir: canary.cwd,
                        updatedAt: 99123,
                      },
                    ],
                  },
            ),
          );
        }
      }
      alice.send(
        JSON.stringify(
          buildMessage(
            "user_input",
            sessionId,
            1,
            { text: canary.prompt, messageId: "a1" },
            "client",
          ),
        ),
      );
      alice.send(request({ type: "remote_input_raw", sessionId, data: canary.command }));
      alice.send(request({ type: "terminal_resize_request", sessionId, cols: 134, rows: 49 }));
      alice.send(
        request({ type: "permission_request_delivered", sessionId, requestId: canary.approval }),
      );
      alice.send(
        request({
          type: "tool_approve",
          sessionId,
          payload: { toolId: canary.approval, optionId: canary.option },
        }),
      );
      alice.send(
        request({
          type: "tool_deny",
          sessionId,
          payload: { toolId: "t", reason: canary.decision },
        }),
      );
      alice.send(
        request({
          type: "session_messages_request",
          sessionId,
          requestId: canary.rpc,
          before: canary.cursor,
          limit: 1,
        }),
      );
      alice.send(
        request({
          type: "dir_list_request",
          path: canary.cwd,
          includeHidden: true,
          requestId: canary.rpc,
        }),
      );
      alice.send(request({ type: "session_resources_request", sessionId, requestId: canary.rpc }));
      alice.send(request({ type: "proxy_info_request", requestId: canary.rpc }));
      await vi.waitFor(() => expect(all("proxy_info_request")).toHaveLength(1));
      expect(all("user_input")[0].payload).toMatchObject({ text: canary.prompt });
      expect(all("remote_input_raw")[0].data).toBe(canary.command);
      expect(all("terminal_resize_request")[0]).toMatchObject({ cols: 134, rows: 49 });
      expect(all("permission_request_delivered")[0].requestId).toBe(canary.approval);
      expect(all("tool_approve")[0].payload).toMatchObject({
        toolId: canary.approval,
        optionId: canary.option,
      });
      expect(all("tool_deny")[0].payload).toMatchObject({ reason: canary.decision });
      expect(all("dir_list_request")[0].path).toBe(canary.cwd);
      expect(all("session_messages_request")[0].before).toBe(canary.cursor);
      for (const [type, response] of Object.entries({
        session_messages_request: {
          type: "session_history_messages",
          sessionId,
          messages: [{ role: "user", text: canary.page }],
          hasMore: true,
          nextBefore: canary.cursor,
        },
        dir_list_request: {
          type: "dir_list_response",
          path: canary.cwd,
          includeHidden: true,
          entries: [],
        },
        session_resources_request: {
          type: "session_resources_response",
          sessionId,
          commands: [{ name: canary.resource, description: "x", source: "test" }],
          groups: [],
        },
        proxy_info_request: { type: "proxy_info", homePath: canary.home, agentCli: {} },
      }))
        proxy.sendRaw(request({ ...response, requestId: all(type)[0].requestId }));

      Object.assign(sessions.getSession(sessionId)!, {
        parentSessionId: "parent-session",
        parentProxyId: "parent-proxy",
        parentName: canary.parent,
        parentMode: "json",
      });
      broadcastSessionSync(proxy, sessions);
      broadcastSessionList(proxy, sessions);
      proxy.sendRaw(
        request({
          type: "pending_approvals_push",
          sessionId,
          approvals: [
            { requestId: canary.approval, toolName: "Test", input: { command: canary.parameters } },
          ],
        }),
      );
      proxy.sendRaw(
        request({
          type: "permission_decision_result",
          sessionId,
          requestId: canary.approval,
          outcome: "allow",
          delivered: true,
          summary: canary.summary,
        }),
      );
      proxy.sendEnvelope(
        buildMessage("user_input", sessionId, 1, { text: canary.prompt }, "proxy"),
      );
      proxy.sendEnvelope(
        buildMessage(
          "assistant_message",
          sessionId,
          2,
          { turnId: "answer", revision: 1, status: "streaming", text: canary.stream },
          "proxy",
        ),
      );
      proxy.sendEnvelope(
        buildMessage(
          "tool_use_request",
          sessionId,
          3,
          { toolId: "t", toolName: "Test", parameters: { path: canary.parameters } },
          "proxy",
        ),
      );
      proxy.sendEnvelope(
        buildMessage(
          "tool_result",
          sessionId,
          4,
          { toolId: "t", result: canary.result, isError: false },
          "proxy",
        ),
      );
      const output = encodeBinaryFrame(sessionId, 68, Buffer.from(canary.output));
      proxy.sendBinary(output);
      for (const client of [alice, bob]) {
        await vi.waitFor(() => expect(client.binary).toHaveLength(1));
        expect(client.binary[0]).toEqual(output);
        expect(responses(client, "session_snapshot")).toEqual([
          expect.objectContaining({
            requestId: canary.rpc,
            data: expect.stringContaining(canary.snapshot),
          }),
        ]);
        expect(responses(client, "session_history_response")).toHaveLength(1);
        expect(responses(client, "session_list")[0].payload).toMatchObject({
          sessions: [{ name: canary.title, cwd: canary.cwd, parentName: canary.parent }],
        });
        expect(responses(client, "pending_approvals_push")[0]).toMatchObject({
          approvals: [{ requestId: canary.approval, input: { command: canary.parameters } }],
        });
        expect(responses(client, "permission_decision_result")[0]).toMatchObject({
          requestId: canary.approval,
          summary: canary.summary,
        });
        for (const value of [
          canary.prompt,
          canary.stream,
          canary.parameters,
          canary.result,
          canary.history,
        ])
          expect(JSON.stringify(client.received)).toContain(value);
      }
      expect(responses(alice, "session_snapshot")[0].data).not.toEqual(
        responses(bob, "session_snapshot")[0].data,
      );
      for (const type of [
        "proxy_info",
        "session_history_messages",
        "session_resources_response",
        "dir_list_response",
      ]) {
        expect(responses(alice, type)[0].requestId).toBe(canary.rpc);
        expect(responses(bob, type)).toEqual([]);
      }
      for (const value of [canary.page, canary.cursor, canary.home, canary.resource])
        expect(JSON.stringify(alice.received)).toContain(value);

      // A file pasted in the terminal must not enter the HTTP upload bridge.
      const content = Buffer.from(canary.clipboard);
      const upload = {
        uploadId: crypto.randomUUID(),
        sessionId,
        kind: "clipboard_image" as const,
        mimeType: "image/png",
        fileName: canary.fileName,
        size: content.length,
      };
      const append = encodeClipboardChunk(
        { ...upload, offset: 0, requestId: "chunk", action: "append" },
        new Uint8Array(content),
      );
      expect(alice.secure.sendBinary(bob.scope, append)).toBe(false);
      expect(alice.secure.sendBinary(alice.scope, append)).toBe(true);
      const results = () => responses(alice, "clipboard_upload_result");
      await vi.waitFor(() =>
        expect(results()[0]).toMatchObject({
          success: true,
          offset: content.length,
          requestId: "chunk",
        }),
      );
      const finish = encodeClipboardChunk({
        ...upload,
        offset: content.length,
        requestId: "publish",
        action: "finish",
      });
      expect(alice.secure.sendBinary(alice.scope, finish)).toBe(true);
      await vi.waitFor(() =>
        expect(results()[1]).toMatchObject({
          success: true,
          offset: content.length,
          requestId: "publish",
        }),
      );
      const path = String(results()[1].path);
      expect(readFileSync(path)).toEqual(content);
      expect(responses(bob, "clipboard_upload_result")).toHaveLength(0);
      const sends = observed.sends;
      const registration = sends.mock.calls.findIndex(
        ([data]) => typeof data === "string" && JSON.parse(data).type === "proxy_register",
      );
      const proxySocket = sends.mock.contexts[registration] as WebSocket;
      const proxyFrames = sends.mock.calls
        .filter((_, i) => sends.mock.contexts[i] === proxySocket)
        .map(([data]) => data);
      const sync = proxyFrames.find(
        (data) => typeof data === "string" && JSON.parse(data).type === "session_sync",
      );
      expect(JSON.parse(String(sync)).sessions).toEqual([
        {
          id: sessionId,
          instanceId: session.instanceId,
          kind: "agent",
          mode: "json",
          parentSessionId: "parent-session",
          parentProxyId: "parent-proxy",
        },
      ]);
      const fanout = proxyFrames.filter(
        (f): f is Uint8Array => f instanceof Uint8Array && readE2eeFrame(f).binary,
      );
      expect(fanout).toHaveLength(2);
      const ciphertext = fanout.map((data) => data.subarray(readE2eeFrame(data).headerLength));
      expect(ciphertext[0]).not.toEqual(ciphertext[1]);
      const record = alice.sent.find((data) => data instanceof Uint8Array)!;
      // Send via raw sockets to bypass the honest endpoint gates. Keep deliberate
      // plaintext probes distinct from the secrets whose absence is measured.
      alice.socket.send(record);
      bob.socket.send(record);
      alice.socket.send(request({ type: "remote_input_raw", sessionId, data: "downgrade" }));
      proxySocket.send(
        JSON.stringify({
          type: "session_sync",
          sessions: [
            {
              id: "foreign",
              mode: "json",
              kind: "agent",
              provider: "codex",
              cwd: "/downgrade",
              state: "idle",
            },
          ],
        }),
      );
      proxySocket.send(fanout[0]);
      proxySocket.send(encodeBinaryFrame(sessionId, 77, Buffer.from("downgrade")));
      proxySocket.send(
        JSON.stringify(
          buildMessage(
            "assistant_message",
            sessionId,
            6,
            { turnId: "a", text: "downgrade", revision: 1, status: "streaming" },
            "proxy",
          ),
        ),
      );
      await vi.waitFor(() => {
        expect(responses(alice, "relay_error")).toHaveLength(2);
        expect(responses(bob, "relay_error")).toHaveLength(1);
        expect(all("relay_error")).toHaveLength(4);
      });
      expect(relay.registry.getSessionsForProxy(identity.proxyId)).toEqual([sessionId]);
      expect(all("session_subscribe")).toHaveLength(2);
      expect(all("remote_input_raw")).toHaveLength(1);
      expect(alice.binary).toHaveLength(1);
      expect(responses(alice, "assistant_message")).toHaveLength(1);
      const { bindingId } = alice.scope;
      await alice.select(identity.proxyId);
      expect(alice.scope.bindingId).not.toBe(bindingId);
      alice.socket.send(record);
      await vi.waitFor(() => expect(responses(alice, "relay_error")).toHaveLength(3));
      observed.assertBlind([...Object.values(canary), path]);
    },
    15000,
  );

  it("replays queued turn_result across Proxy reconnect and restores open-dev unpaired Proxy online bindings for enrolled browsers", async () => {
    const { connect, identity } = await start(false);
    const alice = await connect("alice-reconnect");
    await alice.select(identity.proxyId);

    // 1. Proxy disconnects, queues turn_result while 0 bindings exist, then reconnects:
    (proxy as unknown as { ws: WebSocket | null }).ws?.terminate();
    await once(proxy, "disconnected", { signal: AbortSignal.timeout(5000) });
    proxy.sendRaw(
      serializeControl({
        type: "turn_result",
        sessionId: "s-offline-turn",
        success: true,
        isError: false,
      }),
    );
    await once(proxy, "connected", { signal: AbortSignal.timeout(5000) });
    await vi.waitFor(() => {
      expect(
        alice.received.some((m) => m.type === "turn_result" && m.sessionId === "s-offline-turn"),
      ).toBe(true);
    });

    // 2. Open-dev enrolled browser reconnects while an unpaired local Proxy is offline, then Proxy comes online:
    const relayUrl = `ws://127.0.0.1:${(relay.httpServer.address() as { port: number }).port}`;
    const unpairedDir = join(root, "unpaired-profile");
    mkdirSync(unpairedDir, { recursive: true });
    const unpairedIdPath = join(unpairedDir, "proxy-id");
    const unpaired = new RelayConnection(relayUrl, { proxyIdPath: unpairedIdPath });
    const unpairedReady = once(unpaired, "connected", { signal: AbortSignal.timeout(5000) });
    unpaired.connect();
    await unpairedReady;
    const unpairedId = unpaired.getProxyId();

    const browser = await enrollBrowser(relayUrl, undefined);
    const devTab1 = await connect("dev-unpaired-client", Promise.resolve(browser));
    const selectedUnpaired = devTab1.next("proxy_select_response");
    devTab1.send(serializeControl({ type: "proxy_select", proxyId: unpairedId }));
    expect(await selectedUnpaired).toMatchObject({
      type: "proxy_select_response",
      success: true,
      proxyId: unpairedId,
      e2eeRequired: false,
    });
    const assignedClientId = String(devTab1.received[0]?.clientId ?? "dev-unpaired-client");
    devTab1.socket.terminate();
    (unpaired as unknown as { ws: WebSocket | null }).ws?.terminate();
    // Prevent an automatic redial before the browser restores its offline binding.
    unpaired.close();
    await vi.waitFor(() => expect(relay.registry.isProxyOnline(unpairedId)).toBe(false));

    const socket2 = new WebSocket(relayUrl + "/client", { headers: browser.headers });
    const devTab2 = new TestBrowser(socket2, browser);
    clients.push(devTab2);
    await once(socket2, "open");
    const reg2 = devTab2.next("client_register_response");
    devTab2.send(
      serializeControl({
        type: "client_register",
        protocolVersion: RELAY_CONTROL_PROTOCOL_VERSION,
        clientId: assignedClientId,
        browserName: "Test",
        osName: "macOS",
        deviceKind: "desktop",
      }),
    );
    expect(await reg2).toMatchObject({
      type: "client_register_response",
      status: "proxy_offline",
      proxyId: unpairedId,
    });

    const unpaired2 = new RelayConnection(relayUrl, { proxyIdPath: unpairedIdPath });
    try {
      const ready2 = once(unpaired2, "connected", { signal: AbortSignal.timeout(5000) });
      unpaired2.connect();
      await ready2;
      await vi.waitFor(() => {
        expect(
          devTab2.received.some(
            (m) =>
              m.type === "proxy_online" &&
              m.proxyId === unpairedId &&
              typeof m.bindingId === "string" &&
              m.e2eeRequired === false,
          ),
        ).toBe(true);
      });
      expect(() => devTab2.send(serializeControl({ type: "session_list_request" }))).not.toThrow();
    } finally {
      unpaired2.close();
    }
  });
});
