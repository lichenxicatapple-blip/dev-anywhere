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
    sessionControls = false,
    provider: "codex" | "grok" | "cursor" | "antigravity" = "codex",
  ) {
    const relay = createRelayConnectionFake();
    const permissionBroker = new PermissionBroker();
    const onPermissionResolved = vi.fn();
    const setSessionControls = vi.fn();
    const setProviderCommands = vi.fn();
    const touchSessionActivity = vi.fn(() => true);
    const sessionManager = createSessionManagerFake([
      {
        id: "s1",
        kind: "agent",
        mode: "json",
        provider,
        state: "idle",
        createdAt: 1,
        updatedAt: 1,
        cwd: "/tmp",
        pid: 1,
      },
    ]);
    const session = sessionManager.getSession("s1")!;
    const onTurnResult = vi.fn(() => {
      session.state = "idle";
    });
    const registry = new WorkerRegistry({
      sessionManager,
      setSessionControls,
      setProviderCommands,
      permissionBroker,
      hookEventRouter: { onPermissionResolved },
      relayConnection: relay.relayConnection,
      jsonObserver: createJsonObserverFake({
        onTurnResult,
        onTurnStart: (_id, options) => {
          session.state = options?.compacting ? "compacting" : "working";
        },
      }),
      touchSessionActivity,
      getProviderEnv: () => ({}),
    });
    const sock = await registry.connect("s1", sockPath);
    expect(sock).not.toBeNull();
    acceptedSocket?.write(
      sessionControls
        ? serializeWorkerMsg({
            type: "worker_protocol_hello",
            protocolVersion: 1,
            provider,
            pid: 1,
            sessionId: "s1",
            capabilities: { sessionControls: true },
          }) + serializeWorkerMsg(ready)
        : serializeWorkerHandshake("s1", 1, provider, ready),
    );
    await registry.waitForReady("s1", 1_000);
    return {
      registry,
      relay,
      permissionBroker,
      onPermissionResolved,
      onTurnResult,
      sessionManager,
      touchSessionActivity,
      session,
      setSessionControls,
      setProviderCommands,
      socket: sock!,
    };
  }

  const compact = {
    type: "session_compact_request",
    sessionId: "s1",
    requestId: "compact-1",
  } as const;
  const change = {
    type: "session_model_update",
    sessionId: "s1",
    requestId: "model-1",
    modelId: "astra",
    reasoningEffort: "high",
  } as const;

  it("keeps v1 workers without capabilities alive, never writing either new IPC type", async () => {
    const { registry, relay, socket, session } = await createConnectedRegistry();
    expect(WORKER_IPC_PROTOCOL_VERSION).toBe(1);
    const write = vi.spyOn(socket, "write");
    registry.requestControl(change);
    registry.requestControl(compact);
    expect(registry.send("s1", { type: "worker_compact", requestId: "manual" })).toBe(false);
    expect(write).not.toHaveBeenCalled();
    expect(session.state).toBe("idle");
    expect(relay.raw.map((raw) => JSON.parse(raw))).toMatchObject([
      { type: "session_model_update_response", success: false, errorCode: "PROVIDER_UNSUPPORTED" },
      { type: "session_compact_response", success: false, errorCode: "PROVIDER_UNSUPPORTED" },
    ]);
    expect(registry.send("s1", { type: "worker_input", content: "hello" })).toBe(true);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it("syncs native commands and settings, rejects busy requests and correlates replies", async () => {
    const { registry, relay, socket, session, setSessionControls, setProviderCommands } =
      await createConnectedRegistry(undefined, true);
    const controls = { models: [{ id: "astra", label: "Astra" }], canCompact: true };
    const commands = [{ name: "/run", source: "codex-skill", description: "Run" }];
    acceptedSocket?.write(serializeWorkerMsg({ type: "worker_controls_push", controls, commands }));
    await vi.waitFor(() => expect(setSessionControls).toHaveBeenCalledWith("s1", controls));
    expect(setProviderCommands).toHaveBeenCalledWith("s1", commands);
    expect(relay.raw.map((raw) => JSON.parse(raw))).toEqual([
      { type: "session_controls_push", sessionId: "s1", controls },
      { type: "command_list_push", sessionId: "s1", commands },
    ]);
    const write = vi.spyOn(socket, "write");
    session.state = "working";
    registry.requestControl(compact);
    expect(write).not.toHaveBeenCalled();
    expect(JSON.parse(relay.raw.pop()!)).toMatchObject({
      success: false,
      errorCode: "OPERATION_CONFLICT",
    });
    session.state = "idle";
    registry.requestControl(change);
    expect(JSON.parse(String(write.mock.calls[0][0]))).toEqual({
      type: "worker_set_model",
      requestId: "model-1",
      modelId: "astra",
      reasoningEffort: "high",
    });
    const response = {
      type: "worker_control_response",
      requestId: "model-1",
      success: true,
      action: "set_model",
      controls: { ...controls, currentModelId: "astra" },
    } as const;
    acceptedSocket?.write(
      serializeWorkerMsg({ ...response, requestId: "stale" }) +
        serializeWorkerMsg({ ...response, action: "compact" }) +
        serializeWorkerMsg(response),
    );
    await vi.waitFor(() => expect(relay.raw).toHaveLength(3));
    expect(JSON.parse(relay.raw[2])).toMatchObject({
      type: "session_model_update_response",
      requestId: "model-1",
      success: true,
      controls: response.controls,
    });
    expect(setSessionControls).toHaveBeenLastCalledWith("s1", response.controls);
  });

  it.each([true, false])(
    "finishes one Codex compaction once, even with both events (early ack %s)",
    async (earlyAck) => {
      const { registry, relay, session, onTurnResult, socket } = await createConnectedRegistry(
        undefined,
        true,
      );
      const write = vi.spyOn(socket, "write");
      registry.requestControl(compact);
      expect(session.state).toBe("compacting");
      expect(JSON.parse(String(write.mock.calls[0][0]))).toEqual({
        type: "worker_compact",
        requestId: "compact-1",
      });
      const ack = serializeWorkerMsg({
        type: "worker_control_response",
        requestId: "compact-1",
        action: "compact",
        success: true,
      });
      const events = [
        { method: "turn/started", params: { turn: { id: "turn-1" } } },
        {
          method: "item/completed",
          params: { turnId: "turn-1", item: { type: "contextCompaction" } },
        },
        { method: "thread/compacted", params: { turnId: "turn-1" } },
        { method: "turn/completed", params: { turn: { id: "turn-1", status: "completed" } } },
      ];
      if (!earlyAck) [events[1], events[2]] = [events[2], events[1]];
      const frames = events
        .map((event, seq) =>
          serializeWorkerMsg({
            type: "worker_event",
            seq,
            event: { type: "codex_app_server", ...event },
          }),
        )
        .join("");
      acceptedSocket?.write(earlyAck ? ack + frames : frames + ack);
      await vi.waitFor(() => expect(onTurnResult).toHaveBeenCalledTimes(1));
      expect(session.state).toBe("idle");
      expect(relay.envelopes).toMatchObject([
        { type: "assistant_message", payload: { text: "上下文压缩完成。", status: "completed" } },
      ]);
      expect(relay.raw.map((raw) => JSON.parse(raw))).toMatchObject([
        { type: "session_compact_response", requestId: "compact-1", success: true },
        { type: "turn_result", sessionId: "s1", success: true },
      ]);
    },
  );

  it("releases compacting immediately when the provider rejects the compact RPC", async () => {
    const { registry, relay, session, onTurnResult } = await createConnectedRegistry(
      undefined,
      true,
    );
    registry.requestControl(compact);
    acceptedSocket?.write(
      serializeWorkerMsg({
        type: "worker_control_response",
        requestId: "compact-1",
        action: "compact",
        success: false,
        error: "unsupported",
      }),
    );
    await vi.waitFor(() => expect(onTurnResult).toHaveBeenCalledTimes(1));
    expect(session.state).toBe("idle");
    expect(relay.envelopes).toEqual([]);
    expect(relay.raw.map((raw) => JSON.parse(raw))).toMatchObject([
      {
        type: "turn_result",
        success: false,
        isError: true,
        compactStartFailed: true,
        result: expect.stringContaining("unsupported"),
      },
      { type: "session_compact_response", success: false, error: "unsupported" },
    ]);
  });

  it("starts each compaction with a clean turn ID even without the previous turn/completed", async () => {
    const { registry, onTurnResult, session } = await createConnectedRegistry(undefined, true);
    for (const seq of [1, 2]) {
      registry.requestControl({ ...compact, requestId: "compact-" + seq });
      expect(session.state).toBe("compacting");
      acceptedSocket?.write(
        serializeWorkerMsg({
          type: "worker_event",
          seq,
          event: {
            type: "codex_app_server",
            method: "thread/compacted",
            params: { turnId: "reused" },
          },
        }),
      );
      await vi.waitFor(() => expect(onTurnResult).toHaveBeenCalledTimes(seq));
      expect(session.state).toBe("idle");
    }
  });

  it("consumes only one matching trailing turn/completed for an untagged compaction", async () => {
    const { registry, onTurnResult, relay } = await createConnectedRegistry(undefined, true);
    registry.requestControl(compact);
    const completed = { method: "turn/completed", params: { turn: { status: "completed" } } };
    const frames = [
      { method: "thread/compacted", params: {} },
      completed,
      { method: "turn/completed", params: { turn: { status: "failed", error: "next turn" } } },
    ];
    acceptedSocket?.write(
      frames
        .map((event, seq) =>
          serializeWorkerMsg({
            type: "worker_event",
            seq,
            event: { type: "codex_app_server", ...event },
          }),
        )
        .join(""),
    );
    await vi.waitFor(() => expect(onTurnResult).toHaveBeenCalledTimes(2));
    expect(relay.raw.map((raw) => JSON.parse(raw))).toMatchObject([
      { type: "session_compact_response", success: true },
      { type: "turn_result", success: true },
      { type: "turn_result", success: false, result: "next turn" },
    ]);
  });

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

  it("joins only a matching delivered denial and redacts independent command failures", async () => {
    const { relay, permissionBroker } = await createConnectedRegistry();
    permissionBroker.recordDecision("s1", {
      requestId: "rq",
      toolCallId: "manual",
      decisionKind: "tool_denied",
      decidedAt: 1,
    });
    for (const [index, id] of ["manual", "other"].entries()) {
      acceptedSocket?.write(
        serializeWorkerMsg({
          type: "worker_event",
          seq: 10 + index,
          event: {
            type: "codex_app_server",
            method: "item/completed",
            params: {
              threadId: "cx-1",
              turnId: "turn-1",
              item: {
                type: "commandExecution",
                id,
                status: "declined",
                aggregatedOutput: "stderr --token 'private'",
              },
            },
          },
        }),
      );
    }
    await vi.waitFor(() => expect(relay.envelopes).toHaveLength(2));
    expect(relay.envelopes[0]).toMatchObject({
      type: "tool_result",
      payload: { toolId: "manual", isError: true, denied: true, result: "" },
    });
    expect(relay.envelopes[1]).toMatchObject({
      type: "tool_result",
      payload: { toolId: "other", isError: true, result: "stderr --token [redacted]" },
    });
    expect(relay.envelopes[1]).not.toHaveProperty("payload.denied");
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
  it("withdraws only the cancelled worker request without sending a stale response", async () => {
    const { session, permissionBroker, onPermissionResolved, relay, socket } =
      await createConnectedRegistry();
    const write = vi.spyOn(socket, "write");
    session.state = "waiting_approval";
    for (const requestId of ["pending", "later"]) {
      acceptedSocket?.write(
        serializeWorkerMsg({
          type: "worker_approval_request",
          requestId,
          toolName: "AskQuestion",
          input: {},
          cursorPrompt: {
            type: "ask_question",
            questions: [{ id: "q", prompt: "Reply?", secret: true, options: [] }],
          },
        }),
      );
    }
    await vi.waitFor(() => expect(permissionBroker.listSession("s1")).toHaveLength(2));
    expect(permissionBroker.cancelWorkerRequest("other", "later")).toBeNull();
    const cancel = serializeWorkerMsg({
      type: "worker_approval_cancelled",
      requestId: "pending",
      reason: "resolved remotely",
    });
    acceptedSocket?.write(cancel + cancel);
    await vi.waitFor(() => expect(permissionBroker.listSession("s1")).toHaveLength(1));
    expect(onPermissionResolved).toHaveBeenCalledWith(
      "s1",
      "codex",
      "pending",
      "deny",
      expect.objectContaining({
        continuesPrompt: true,
        hasPendingApprovals: true,
      }),
    );
    expect(onPermissionResolved).toHaveBeenCalledTimes(1);
    expect(relay.raw.map((line) => JSON.parse(line))).toMatchObject([
      {
        type: "permission_decision_result",
        delivered: true,
        outcome: "deny",
        requestId: "pending",
        message: "resolved remotely",
      },
    ]);
    expect(write).not.toHaveBeenCalled();
    acceptedSocket?.write(
      serializeWorkerMsg({ type: "worker_approval_cancelled", requestId: "later" }),
    );
    await vi.waitFor(() => expect(permissionBroker.listSession("s1")).toHaveLength(0));
    expect(onPermissionResolved).toHaveBeenLastCalledWith(
      "s1",
      "codex",
      "later",
      "deny",
      expect.objectContaining({ continuesPrompt: true, hasPendingApprovals: false }),
    );
    expect(write).not.toHaveBeenCalled();
  });

  it.each(["antigravity", "grok", "cursor"] as const)(
    "keeps %s compacting until the tagged prompt finishes and respects capability withdrawal",
    async (provider) => {
      const { session, relay, onTurnResult, registry, setSessionControls } =
        await createConnectedRegistry(undefined, true, provider);
      registry.requestControl(compact);
      expect(JSON.parse(relay.raw.at(-1)!)).toMatchObject({
        type: "session_compact_response",
        success: false,
        errorCode: "PROVIDER_UNSUPPORTED",
      });
      const advertise = (canCompact: boolean) =>
        acceptedSocket?.write(
          serializeWorkerMsg({
            type: "worker_controls_push",
            controls: { models: [], canCompact },
          }),
        );
      advertise(true);
      await vi.waitFor(() =>
        expect(setSessionControls).toHaveBeenCalledWith("s1", { models: [], canCompact: true }),
      );
      registry.requestControl(compact);
      expect(session.state).toBe("compacting");
      acceptedSocket?.write(
        serializeWorkerMsg({ type: "worker_turn_started", compact: true }) +
          serializeWorkerMsg({
            type: "worker_control_response",
            requestId: compact.requestId,
            action: "compact",
            success: true,
          }),
      );
      await vi.waitFor(() =>
        expect(JSON.parse(relay.raw.at(-1)!)).toMatchObject({
          type: "session_compact_response",
          success: true,
        }),
      );
      expect(session.state).toBe("compacting");
      acceptedSocket?.write(
        serializeWorkerMsg({
          type: "worker_event",
          seq: 4,
          event: {
            type: provider + "_acp",
            method: "session/prompt/result",
            params: { compact: true, response: { stopReason: "end_turn" } },
          },
        }),
      );
      await vi.waitFor(() => expect(onTurnResult).toHaveBeenCalledTimes(1));
      expect(session.state).toBe("idle");
      expect(relay.envelopes).toMatchObject([
        { type: "assistant_message", payload: { role: "system", text: "上下文已压缩" } },
      ]);
      expect(JSON.parse(relay.raw.at(-1)!)).toMatchObject({ type: "turn_result", success: true });
      expect(relay.sendEnvelope.mock.invocationCallOrder[0]).toBeLessThan(
        relay.sendRaw.mock.invocationCallOrder.at(-1)!,
      );
      advertise(false);
      await vi.waitFor(() =>
        expect(setSessionControls).toHaveBeenCalledWith("s1", { models: [], canCompact: false }),
      );
      registry.requestControl(compact);
      expect(JSON.parse(relay.raw.at(-1)!)).toMatchObject({
        type: "session_compact_response",
        success: false,
      });
    },
  );

  it("completes Codex agentMessage snapshots on item/completed so replayAssistantSnapshot skips finished paragraphs", async () => {
    const { registry, relay } = await createConnectedRegistry();
    acceptedSocket?.write(
      serializeWorkerMsg({
        type: "worker_event",
        seq: 1,
        event: {
          type: "codex_app_server",
          method: "item/agentMessage/delta",
          params: { itemId: "msg-59", delta: "已确认候选配方要从 revision 58 升到 59。" },
        },
      }) +
        serializeWorkerMsg({
          type: "worker_event",
          seq: 2,
          event: {
            type: "codex_app_server",
            method: "item/completed",
            params: {
              item: {
                type: "agentMessage",
                id: "msg-59",
                text: "已确认候选配方要从 revision 58 升到 59。",
              },
            },
          },
        }),
    );
    await vi.waitFor(() => expect(relay.envelopes).toHaveLength(2));
    expect(relay.envelopes[0]).toMatchObject({
      type: "assistant_message",
      payload: { turnId: "msg-59", revision: 1, status: "streaming" },
    });
    expect(relay.envelopes[1]).toMatchObject({
      type: "assistant_message",
      payload: { turnId: "msg-59", revision: 2, status: "completed" },
    });

    registry.replayAssistantSnapshot("s1");
    expect(relay.envelopes).toHaveLength(2);
  });

  it("promotes an idle Codex JSON session to working on turn/started and mid-turn live activity", async () => {
    const { session, onTurnResult } = await createConnectedRegistry();
    expect(session.state).toBe("idle");

    // Case 1: Codex starts a new turn (e.g. queued delegation or internal subagent wakeup)
    // after the previous turn completed and moved the session back to idle.
    acceptedSocket?.write(
      serializeWorkerMsg({
        type: "worker_event",
        seq: 1,
        event: {
          type: "codex_app_server",
          method: "turn/started",
          params: { turn: { id: "turn-2" } },
        },
      }),
    );
    await vi.waitFor(() => expect(session.state).toBe("working"));

    acceptedSocket?.write(
      serializeWorkerMsg({
        type: "worker_event",
        seq: 2,
        event: {
          type: "codex_app_server",
          method: "turn/completed",
          params: { turn: { id: "turn-2", status: "completed" } },
        },
      }),
    );
    await vi.waitFor(() => expect(onTurnResult).toHaveBeenCalledTimes(1));
    expect(session.state).toBe("idle");

    // Case 2: A surviving pre-upgrade worker reconnects mid-turn and streams commandExecution
    // without re-sending turn/started; live tool execution promotes idle back to working.
    acceptedSocket?.write(
      serializeWorkerMsg({
        type: "worker_event",
        seq: 3,
        event: {
          type: "codex_app_server",
          method: "item/started",
          params: {
            item: {
              type: "commandExecution",
              id: "call-ps-1",
              command: "powershell.exe -Command Get-Date",
              cwd: "C:\\Work",
            },
          },
        },
      }),
    );
    await vi.waitFor(() => expect(session.state).toBe("working"));
  });
});
