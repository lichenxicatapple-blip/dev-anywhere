import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type Server, type Socket } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { RelayControlSchema } from "@dev-anywhere/shared";
import { WORKER_IPC_PROTOCOL_VERSION, serializeWorkerMsg } from "#src/ipc/ipc-protocol.js";
import { WorkerRegistry } from "#src/serve/worker-registry.js";
import { PermissionBroker } from "#src/serve/permission-broker.js";
import {
  createJsonObserverFake,
  createRelayConnectionFake,
  createSessionManagerFake,
  serializeWorkerHandshake,
} from "./test-fakes.js";

describe("WorkerRegistry Codex app-server events", () => {
  let server: Server;
  let acceptedSocket: Socket | null = null;
  let tempDir: string;
  let sockPath: string;

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "worker-codex-"));
    sockPath = join(tempDir, "worker.sock");
    server = createServer((sock) => {
      acceptedSocket = sock;
    });
    await new Promise<void>((resolve) => server.listen(sockPath, () => resolve()));
  });

  afterEach(async () => {
    acceptedSocket?.destroy();
    acceptedSocket = null;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(tempDir, { recursive: true, force: true });
  });

  async function createConnectedRegistry(
    ready: Parameters<typeof serializeWorkerHandshake>[3] = {
      type: "worker_ready",
      pid: 123,
    },
  ) {
    const relay = createRelayConnectionFake();
    const onTurnResult = vi.fn();
    const touchSessionActivity = vi.fn(() => true);
    const sessionManager = createSessionManagerFake([
      {
        id: "s1",
        kind: "agent",
        mode: "json",
        provider: "codex",
        state: "idle",
        createdAt: 1,
        updatedAt: 1,
        cwd: "/tmp",
        pid: 1,
      },
    ]);
    const registry = new WorkerRegistry({
      sessionManager,
      permissionBroker: new PermissionBroker(),
      relayConnection: relay.relayConnection,
      jsonObserver: createJsonObserverFake({ onTurnResult }),
      touchSessionActivity,
      getProviderEnv: () => ({}),
    });
    const sock = await registry.connect("s1", sockPath);
    expect(sock).not.toBeNull();
    acceptedSocket?.write(serializeWorkerHandshake("s1", 1, "codex", ready));
    await registry.waitForReady("s1", 1_000);
    return { relay, onTurnResult, sessionManager, touchSessionActivity };
  }

  it("only updates cwd from settings of the active Codex thread", async () => {
    const { sessionManager } = await createConnectedRegistry();
    sessionManager.getSession("s1")!.historySessionId = "main";
    const update = vi.fn(() => false);
    sessionManager.updateSessionCwd = update;
    for (const [threadId, cwd] of [
      ["other", "/foreign"],
      ["main", "/after"],
    ]) {
      acceptedSocket?.write(
        serializeWorkerMsg({
          type: "worker_event",
          seq: 1,
          event: {
            type: "codex_app_server",
            method: "thread/settings/updated",
            params: { threadId, threadSettings: { cwd } },
          },
        }),
      );
    }
    await vi.waitFor(() => expect(update.mock.calls).toEqual([["s1", "/after"]]));
  });

  it("forwards Codex agent message deltas as assistant messages", async () => {
    const { relay, touchSessionActivity } = await createConnectedRegistry();

    acceptedSocket?.write(
      serializeWorkerMsg({
        type: "worker_event",
        seq: 11,
        event: {
          type: "codex_app_server",
          method: "item/agentMessage/delta",
          params: { threadId: "cx-1", turnId: "turn-1", itemId: "msg-1", delta: "OK" },
        },
      }),
    );

    await vi.waitFor(() => expect(relay.envelopes).toHaveLength(1));
    expect(touchSessionActivity).toHaveBeenCalledExactlyOnceWith("s1");
    expect(relay.envelopes[0]).toMatchObject({
      type: "assistant_message",
      sessionId: "s1",
      seq: 11,
      payload: {
        turnId: "msg-1",
        revision: 1,
        text: "OK",
        status: "streaming",
      },
    });
  });

  it("does not count rate limits, unknown notifications, or empty deltas as activity", async () => {
    const { relay, onTurnResult, touchSessionActivity } = await createConnectedRegistry();
    const notifications = [
      { method: "account/rateLimits/updated", params: { rateLimits: { weekly: 79 } } },
      { method: "thread/tokenUsage/updated", params: { threadId: "cx-1" } },
      { method: "future/notification", params: {} },
      { method: "item/agentMessage/delta", params: { delta: "" } },
      { method: "turn/completed", params: { turn: { status: "completed" } } },
    ];
    for (const [seq, notification] of notifications.entries()) {
      acceptedSocket?.write(
        serializeWorkerMsg({
          type: "worker_event",
          seq,
          event: { type: "codex_app_server", ...notification },
        }),
      );
    }

    // The final result proves all preceding notifications have been processed.
    await vi.waitFor(() => expect(onTurnResult).toHaveBeenCalledWith("s1"));
    expect(relay.envelopes).toHaveLength(0);
    expect(touchSessionActivity).toHaveBeenCalledExactlyOnceWith("s1");
  });

  it("sends growing full snapshots for the same Codex message", async () => {
    const { relay } = await createConnectedRegistry();
    for (const [seq, delta] of [
      [11, "完整"],
      [12, "回复"],
    ] as const) {
      acceptedSocket?.write(
        serializeWorkerMsg({
          type: "worker_event",
          seq,
          event: {
            type: "codex_app_server",
            method: "item/agentMessage/delta",
            params: { threadId: "cx-1", turnId: "turn-1", itemId: "msg-1", delta },
          },
        }),
      );
    }

    await vi.waitFor(() => expect(relay.envelopes).toHaveLength(2));
    expect(relay.envelopes.map((message) => (message as { payload: unknown }).payload)).toEqual([
      { turnId: "msg-1", revision: 1, text: "完整", status: "streaming" },
      { turnId: "msg-1", revision: 2, text: "完整回复", status: "streaming" },
    ]);
  });

  it("turns Codex turn/completed into a JSON turn_result", async () => {
    const { relay, onTurnResult } = await createConnectedRegistry();

    acceptedSocket?.write(
      serializeWorkerMsg({
        type: "worker_event",
        seq: 12,
        event: {
          type: "codex_app_server",
          method: "turn/completed",
          params: {
            threadId: "cx-1",
            turn: { id: "turn-1", status: "completed", error: null },
          },
        },
      }),
    );

    await vi.waitFor(() => expect(relay.raw).toHaveLength(1));
    expect(RelayControlSchema.parse(JSON.parse(relay.raw[0]))).toMatchObject({
      type: "turn_result",
      sessionId: "s1",
      success: true,
      isError: false,
    });
    expect(onTurnResult).toHaveBeenCalledWith("s1");
  });

  it("maps Codex commandExecution items to tool use and tool result envelopes", async () => {
    const { relay, touchSessionActivity } = await createConnectedRegistry();

    const item = {
      type: "commandExecution",
      id: "cmd-1",
      command: "pwd",
      cwd: "/tmp/project",
      status: "completed",
      aggregatedOutput: "/tmp/project\n",
      exitCode: 0,
    };
    acceptedSocket?.write(
      serializeWorkerMsg({
        type: "worker_event",
        seq: 13,
        event: {
          type: "codex_app_server",
          method: "item/started",
          params: { threadId: "cx-1", turnId: "turn-1", item },
        },
      }),
    );
    acceptedSocket?.write(
      serializeWorkerMsg({
        type: "worker_event",
        seq: 14,
        event: {
          type: "codex_app_server",
          method: "item/completed",
          params: { threadId: "cx-1", turnId: "turn-1", item },
        },
      }),
    );

    await vi.waitFor(() => expect(relay.envelopes).toHaveLength(2));
    expect(touchSessionActivity).toHaveBeenCalledTimes(2);
    expect(relay.envelopes[0]).toMatchObject({
      type: "assistant_tool_use",
      sessionId: "s1",
      seq: 13,
      payload: {
        toolName: "Bash",
        toolId: "cmd-1",
        parameters: { command: "pwd", cwd: "/tmp/project" },
      },
    });
    expect(relay.envelopes[1]).toMatchObject({
      type: "tool_result",
      sessionId: "s1",
      seq: 14,
      payload: { toolId: "cmd-1", result: "/tmp/project\n", isError: false },
    });
  });

  it("maps Codex fileChange items to patch activity envelopes", async () => {
    const { relay } = await createConnectedRegistry();

    const item = {
      type: "fileChange",
      id: "patch-1",
      status: "completed",
      changes: [
        {
          path: "/tmp/project/a.txt",
          kind: { type: "update", move_path: null },
          diff: "@@ -1 +1 @@\n-old\n+new\n",
        },
      ],
    };
    acceptedSocket?.write(
      serializeWorkerMsg({
        type: "worker_event",
        seq: 15,
        event: {
          type: "codex_app_server",
          method: "item/completed",
          params: { threadId: "cx-1", turnId: "turn-1", item },
        },
      }),
    );

    await vi.waitFor(() => expect(relay.envelopes).toHaveLength(2));
    expect(relay.envelopes[0]).toMatchObject({
      type: "assistant_tool_use",
      sessionId: "s1",
      seq: 15,
      payload: {
        toolName: "Patch",
        toolId: "patch-1",
        parameters: {
          file_path: "/tmp/project/a.txt",
          content: "@@ -1 +1 @@\n-old\n+new\n",
          changes: [
            {
              path: "/tmp/project/a.txt",
              kind: "update",
              diff: "@@ -1 +1 @@\n-old\n+new\n",
            },
          ],
        },
      },
    });
    expect(relay.envelopes[1]).toMatchObject({
      type: "tool_result",
      sessionId: "s1",
      seq: 15,
      payload: { toolId: "patch-1", result: "completed", isError: false },
    });
  });

  it("stores Codex native thread id as history session id", async () => {
    const { sessionManager } = await createConnectedRegistry();

    acceptedSocket?.write(
      serializeWorkerMsg({
        type: "worker_native_session_id",
        provider: "codex",
        sessionId: "cx-thread-1",
      }),
    );

    await vi.waitFor(() =>
      expect(sessionManager.setHistorySessionId).toHaveBeenCalledWith("s1", "cx-thread-1"),
    );
  });

  it("stores the Codex thread id atomically with worker readiness", async () => {
    const { sessionManager } = await createConnectedRegistry({
      type: "worker_ready",
      pid: 123,
      nativeSession: { provider: "codex", sessionId: "cx-ready-thread-1" },
    });

    await vi.waitFor(() =>
      expect(sessionManager.setHistorySessionId).toHaveBeenCalledWith("s1", "cx-ready-thread-1"),
    );
  });

  it("holds the Codex thread id until a pending session is published", async () => {
    const relay = createRelayConnectionFake();
    const pendingSession = {
      id: "pending",
      kind: "agent" as const,
      mode: "json" as const,
      provider: "codex" as const,
      state: "idle" as const,
      createdAt: 1,
      updatedAt: 1,
      cwd: "/tmp",
      pid: 123,
    };
    const sessionManager = createSessionManagerFake([pendingSession]);
    const registry = new WorkerRegistry({
      sessionManager,
      permissionBroker: new PermissionBroker(),
      relayConnection: relay.relayConnection,
      jsonObserver: createJsonObserverFake(),
      getProviderEnv: () => ({}),
    });
    expect(await registry.connect("pending", sockPath)).not.toBeNull();

    acceptedSocket?.write(
      serializeWorkerMsg({
        type: "worker_protocol_hello",
        protocolVersion: WORKER_IPC_PROTOCOL_VERSION,
        sessionId: "pending",
        provider: "codex",
        pid: 123,
      }),
    );
    acceptedSocket?.write(
      serializeWorkerMsg({
        type: "worker_native_session_id",
        provider: "codex",
        sessionId: "handshake-confirmed",
      }),
    );
    await vi.waitFor(() =>
      expect(sessionManager.setHistorySessionId).toHaveBeenCalledWith(
        "pending",
        "handshake-confirmed",
      ),
    );
    vi.mocked(sessionManager.setHistorySessionId).mockClear();
    vi.mocked(sessionManager.getSession).mockReturnValue(undefined);
    acceptedSocket?.write(
      serializeWorkerMsg({
        type: "worker_ready",
        pid: 456,
        nativeSession: { provider: "codex", sessionId: "cx-pending-thread" },
      }),
    );

    await registry.waitForReady("pending", 1_000);
    expect(registry.takePendingNativeSession("pending")).toEqual({
      provider: "codex",
      sessionId: "cx-pending-thread",
    });
    expect(sessionManager.setHistorySessionId).not.toHaveBeenCalled();
  });
});
