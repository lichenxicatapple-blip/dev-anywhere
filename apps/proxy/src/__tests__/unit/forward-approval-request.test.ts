import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createServer, type Server, type Socket } from "node:net";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { MessageEnvelopeSchema } from "@dev-anywhere/shared";
import { WorkerRegistry } from "#src/serve/worker-registry.js";
import { PermissionBroker } from "#src/serve/permission-broker.js";
import { serializeWorkerMsg } from "#src/ipc/ipc-protocol.js";
import {
  createJsonObserverFake,
  createRelayConnectionFake,
  createSessionManagerFake,
  serializeWorkerHandshake,
} from "./test-fakes.js";

// 拿真实 claude CLI control_request fixture 端到端验证 forwardApprovalRequest：
// 真实 tool_name + request.input 喂进去 → 检查出站 tool_use_request envelope shape 合法，
// 保证 CLI 吐出的 input（嵌套对象、特殊字符等）能原样搬进 MessageEnvelope 协议。
const FIXTURE_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  "../fixtures/stream-json/claude-2.1.116/control-request.jsonl",
);

function readFixtureControlRequest(): {
  request_id: string;
  request: { tool_name: string; input: Record<string, unknown> };
} {
  const events = readFileSync(FIXTURE_PATH, "utf-8")
    .split("\n")
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l));
  const req = events.find((e) => e && typeof e === "object" && e.type === "control_request");
  if (!req) throw new Error("fixture missing control_request event");
  return req;
}

describe("forwardApprovalRequest (real CLI control_request data)", () => {
  let server: Server;
  let acceptedSocket: Socket | null = null;
  let tempDir: string;
  let sockPath: string;

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "fwd-appr-"));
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

  it("emits a MessageEnvelope-valid tool_use_request that preserves tool_name/request_id/input", async () => {
    const fixtureReq = readFixtureControlRequest();
    const relay = createRelayConnectionFake();

    const permissionBroker = new PermissionBroker();
    const registry = new WorkerRegistry({
      sessionManager: createSessionManagerFake([
        {
          id: "session-real-data",
          kind: "agent",
          mode: "json",
          provider: "claude",
          state: "idle",
          createdAt: 1,
          updatedAt: 1,
          cwd: "/tmp",
          pid: 1,
        },
      ]),
      permissionBroker,
      relayConnection: relay.relayConnection,
      jsonObserver: createJsonObserverFake(),
      getProviderEnv: () => ({}),
      nextSeq: () => 1,
    });

    // 通过真实的 worker → serve socket 路径喂入审批请求，避免穿透 private 方法直接调用
    const sock = await registry.connect("session-real-data", sockPath);
    expect(sock).not.toBeNull();
    acceptedSocket?.write(
      serializeWorkerHandshake("session-real-data", 1, "claude", {
        type: "worker_ready",
        pid: 123,
      }),
    );
    await registry.waitForReady("session-real-data", 1_000);

    const ipcMsg = {
      type: "worker_approval_request" as const,
      requestId: fixtureReq.request_id,
      toolCallId: "real-call",
      toolName: fixtureReq.request.tool_name,
      input: fixtureReq.request.input,
    };
    acceptedSocket?.write(serializeWorkerMsg(ipcMsg));

    await vi.waitFor(() => expect(relay.envelopes).toHaveLength(1));
    expect(relay.envelopes).toHaveLength(1);

    // envelope 必须能通过 shared 端的 MessageEnvelopeSchema —— 任何字段漂移或 shape 不合法都会炸
    const parsed = MessageEnvelopeSchema.safeParse(relay.envelopes[0]);
    expect(parsed.success, parsed.success ? "" : JSON.stringify(parsed.error.issues)).toBe(true);
    if (!parsed.success) return;

    expect(parsed.data.type).toBe("tool_use_request");
    if (parsed.data.type !== "tool_use_request") return;

    expect(parsed.data.sessionId).toBe("session-real-data");
    expect(parsed.data.source).toBe("proxy");
    expect(parsed.data.payload.toolName).toBe(fixtureReq.request.tool_name);
    expect(parsed.data.payload.toolId).toBe(fixtureReq.request_id);
    expect(parsed.data.payload.toolCallId).toBe("real-call");
    // input 里 { file_path, content } 等 CLI 生成的嵌套结构必须原样 passthrough
    expect(parsed.data.payload.parameters).toEqual(fixtureReq.request.input);

    // 副作用：待审批条目已登记，后续 tool_approve/tool_deny 才能 resolve
    const pending = permissionBroker.listSession("session-real-data");
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      requestId: fixtureReq.request_id,
      toolCallId: "real-call",
      provider: "claude",
      source: "worker",
      toolName: fixtureReq.request.tool_name,
      input: fixtureReq.request.input,
    });
    vi.spyOn(registry, "send").mockReturnValue(false);
    expect(permissionBroker.resolve(fixtureReq.request_id, { behavior: "deny" })).toBe(false);
  });

  it("denies an approval request when its current session no longer exists", async () => {
    const relay = createRelayConnectionFake();
    const permissionBroker = new PermissionBroker();
    const sessionManager = createSessionManagerFake([
      {
        id: "removed-session",
        kind: "agent",
        mode: "json",
        provider: "claude",
        state: "idle",
        createdAt: 1,
        updatedAt: 1,
        cwd: "/tmp",
        pid: 123,
      },
    ]);
    const registry = new WorkerRegistry({
      sessionManager,
      permissionBroker,
      relayConnection: relay.relayConnection,
      jsonObserver: createJsonObserverFake(),
      getProviderEnv: () => ({}),
      nextSeq: () => 1,
    });
    const send = vi.spyOn(registry, "send");
    expect(await registry.connect("removed-session", sockPath)).not.toBeNull();
    acceptedSocket?.write(
      serializeWorkerHandshake("removed-session", 123, "claude", {
        type: "worker_ready",
        pid: 123,
      }),
    );
    await registry.waitForReady("removed-session", 1_000);
    vi.mocked(sessionManager.getSession).mockReturnValue(undefined);

    acceptedSocket?.write(
      serializeWorkerMsg({
        type: "worker_approval_request",
        requestId: "missing-session-request",
        toolName: "Bash",
        input: { command: "pwd" },
      }),
    );

    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith("removed-session", {
        type: "worker_approval_response",
        requestId: "missing-session-request",
        behavior: "deny",
        message: "Session no longer exists.",
      }),
    );
    expect(permissionBroker.listSession("removed-session")).toEqual([]);
    expect(relay.envelopes).toEqual([]);
  });
});
