import { File as NodeFile } from "node:buffer";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DirectFileChannel,
  CLIPBOARD_CHUNK_BYTES,
  decodeClipboardChunk,
  RELAY_CONTROL_PROTOCOL_VERSION,
  type PreviewScope,
  type RelayProtocolRejectReasonType,
} from "@dev-anywhere/shared";
import { useAppStore } from "@/stores/app-store";
import { STORAGE_KEYS } from "@/lib/storage-keys";
import { RelayClient } from "./relay-client";

class FakeWebSocketManager {
  sent: string[] = [];
  admissionSent: string[] = [];
  connected = true;
  e2eeActive = false;
  secureDesktopTransport = false;
  closed = false;
  permanentFailure: RelayProtocolRejectReasonType | null = null;
  protocolReadyCount = 0;
  private messageHandlers = new Set<(data: string) => void>();
  private statusHandlers = new Set<(connected: boolean) => void>();

  send(data: string): boolean {
    this.sent.push(data);
    return this.connected;
  }

  sendAdmission(data: string): boolean {
    this.sent.push(data);
    this.admissionSent.push(data);
    return this.connected;
  }

  close(): void {
    this.closed = true;
    this.connected = false;
  }

  failPermanently(reason: RelayProtocolRejectReasonType): void {
    this.permanentFailure = reason;
    this.close();
  }

  markProtocolReady(): void {
    this.protocolReadyCount += 1;
  }

  onMessage(handler: (data: string) => void): () => void {
    this.messageHandlers.add(handler);
    return () => this.messageHandlers.delete(handler);
  }

  onStatusChange(handler: (connected: boolean) => void): () => void {
    this.statusHandlers.add(handler);
    return () => this.statusHandlers.delete(handler);
  }

  emit(payload: unknown): void {
    const data = JSON.stringify(payload);
    this.messageHandlers.forEach((handler) => handler(data));
  }

  setConnected(connected: boolean): void {
    this.connected = connected;
    this.statusHandlers.forEach((handler) => handler(connected));
  }
}

function sentRequestId(ws: FakeWebSocketManager, index = 0): string {
  const msg = JSON.parse(ws.sent[index] ?? "{}") as { requestId?: string };
  if (!msg.requestId) throw new Error(`missing requestId in sent message ${index}`);
  return msg.requestId;
}

function createClient(registered = true): { relay: RelayClient; ws: FakeWebSocketManager } {
  const ws = new FakeWebSocketManager();
  const relay = new RelayClient(ws, "client-1");
  if (registered) {
    relay.register();
    ws.emit({
      type: "client_register_response",
      protocolVersion: RELAY_CONTROL_PROTOCOL_VERSION,
      status: "new",
    });
    ws.sent.length = 0;
  }
  return { relay, ws };
}

function restorePreviewScope(
  relay: RelayClient,
  ws: FakeWebSocketManager,
  proxyId = "proxy-a",
  bindingId = "binding-a-1",
): PreviewScope {
  ws.emit({
    type: "client_register_response",
    protocolVersion: RELAY_CONTROL_PROTOCOL_VERSION,
    status: "restored",
    proxyId,
    bindingId,
  });
  const scope = relay.getPreviewScope();
  if (!scope) throw new Error("expected restored preview scope");
  return scope;
}

describe("RelayClient source control", () => {
  const status = {
    type: "source_control_status_response",
    sessionId: "s1",
    available: true,
    staged: [],
    unstaged: [],
    totalChangedCount: 0,
    commits: [],
  };
  const oid = "12345678";

  function pairedClient() {
    const client = createClient();
    client.ws.e2eeActive = true;
    return client;
  }

  it("rejects all three Git reads before sending or starting timers on an unpaired binding", async () => {
    vi.useFakeTimers();
    try {
      const { relay, ws } = createClient();
      restorePreviewScope(relay, ws);
      const before = vi.getTimerCount();
      const requests = [
        relay.requestSourceControlStatus("s1"),
        relay.requestSourceControlCommitFiles("s1", oid),
        relay.requestSourceControlDiff("s1", { target: { kind: "unstaged" }, path: "a.ts" }),
      ];
      expect(ws.sent).toEqual([]);
      expect(vi.getTimerCount()).toBe(before);
      for (const request of requests) await expect(request).rejects.toThrow("端到端加密");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps simultaneous probes separate by request and session", async () => {
    const { relay, ws } = pairedClient();
    const probe = relay.requestSourceControlStatus("s1", { includeStats: false, commitLimit: 0 });
    const full = relay.requestSourceControlStatus("s1", { includeStats: true });
    const requestId = sentRequestId(ws);
    expect(JSON.parse(ws.sent[0])).toEqual({
      type: "source_control_status_request",
      sessionId: "s1",
      requestId,
      includeStats: false,
      commitLimit: 0,
    });
    ws.emit({ ...status, requestId, sessionId: "s2", totalChangedCount: 10 });
    ws.emit({ ...status, requestId: sentRequestId(ws, 1), totalChangedCount: 2 });
    ws.emit({ ...status, requestId, totalChangedCount: 1 });
    await expect(full).resolves.toMatchObject({ totalChangedCount: 2 });
    await expect(probe).resolves.toMatchObject({ totalChangedCount: 1 });
  });

  it("validates commit identities and the complete file target before returning the diff", async () => {
    const { relay, ws } = pairedClient();
    const commit = relay.requestSourceControlCommitFiles("s1", oid);
    const files = {
      type: "source_control_commit_files_response",
      sessionId: "s1",
      requestId: sentRequestId(ws),
      oid,
      files: [],
    };
    expect(JSON.parse(ws.sent[0])).toEqual({
      type: "source_control_commit_files_request",
      sessionId: "s1",
      requestId: files.requestId,
      oid,
    });
    ws.emit({ ...files, oid: "76543210", error: "other commit" });
    ws.emit({ ...files, sessionId: "s2", error: "other session" });
    ws.emit({
      ...files,
      commit: {
        oid: "abcdef12",
        shortOid: "abcd",
        subject: "",
        authorName: "",
        authoredAt: 0,
        parentOids: [],
      },
      error: "mismatch",
    });
    ws.emit(files);
    await expect(commit).resolves.toEqual(files);

    const req = {
      target: { kind: "commit", oid },
      path: "新.ts",
      oldPath: "旧.ts",
      status: "renamed",
    } as const;
    const pending = relay.requestSourceControlDiff("s1", req);
    const requestId = sentRequestId(ws, 1);
    expect(JSON.parse(ws.sent[1])).toEqual({
      type: "source_control_diff_request",
      requestId,
      sessionId: "s1",
      ...req,
    });
    const reply = { type: "source_control_diff_response", requestId, sessionId: "s1", ...req };
    for (const mismatch of [
      { requestId: "another" },
      { sessionId: "s2" },
      { path: "a" },
      { oldPath: "b" },
      { status: "modified" },
      { target: { kind: "staged" } },
      { target: { kind: "commit", oid: "abcdef12" } },
    ])
      ws.emit({ ...reply, ...mismatch, error: "wrong file" });
    const diff = { contentKind: "binary", newBytes: 4 };
    ws.emit({ ...reply, diff });
    await expect(pending).resolves.toEqual(diff);
  });

  it("rejects errors, missing payloads, disconnects and replies after a rebind", async () => {
    const { relay, ws } = pairedClient();
    restorePreviewScope(relay, ws);
    const pending = relay.requestSourceControlStatus("s1");
    restorePreviewScope(relay, ws, "proxy-a", "new-binding");
    ws.emit({ ...status, requestId: sentRequestId(ws) });
    await expect(pending).rejects.toThrow("绑定");
    const req = { target: { kind: "unstaged" }, path: "a" } as const;
    const missing = relay.requestSourceControlDiff("s1", req);
    ws.emit({
      type: "source_control_diff_response",
      sessionId: "s1",
      ...req,
      requestId: sentRequestId(ws, 1),
    });
    await expect(missing).rejects.toThrow("未收到文件差异");
    const failed = relay.requestSourceControlCommitFiles("s1", oid);
    ws.emit({
      type: "source_control_commit_files_response",
      sessionId: "s1",
      oid,
      files: [],
      requestId: sentRequestId(ws, 2),
      error: "git failed",
    });
    await expect(failed).rejects.toThrow("git failed");
    const disconnected = relay.requestSourceControlStatus("s1");
    ws.setConnected(false);
    await expect(disconnected).rejects.toThrow("连接已断开");
  });
});

describe("RelayClient request handling", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("does not send desktop requests to an old Relay, a stale binding or an insecure connection", async () => {
    const { relay, ws } = createClient();
    const scope = restorePreviewScope(relay, ws);
    expect(await relay.requestDesktop(scope, { kind: "probe" })).toMatchObject({
      code: "unsupported",
    });
    const registered = {
      type: "client_register_response",
      protocolVersion: RELAY_CONTROL_PROTOCOL_VERSION,
      status: "restored",
      ...scope,
      remoteDesktopVersions: [6],
    };
    ws.emit(registered);
    expect(await relay.requestDesktop(scope, { kind: "probe" })).toMatchObject({
      code: "insecure",
    });
    ws.secureDesktopTransport = true;
    expect(
      await relay.requestDesktop({ ...scope, bindingId: "other" }, { kind: "probe" }),
    ).toMatchObject({ code: "disconnected" });
    expect(ws.sent).toHaveLength(0);
    const response = relay.requestDesktop(scope, { kind: "probe" });
    expect(JSON.parse(String(ws.sent.at(-1))).remoteDesktopVersions).toEqual([6]);
    const reply = {
      type: "remote_desktop_response",
      requestId: sentRequestId(ws),
      scope,
      result: {
        kind: "probe",
        platform: "darwin",
        authMethods: ["system_password"],
        state: "ready",
        username: "user",
      },
    };
    ws.emit({
      ...reply,
      scope: { ...scope, bindingId: "stale" },
      result: { kind: "error", code: "forbidden" },
    });
    ws.emit(reply);
    expect(await response).toEqual(reply.result);
    restorePreviewScope(relay, ws);
    expect(await relay.requestDesktop(scope, { kind: "probe" })).toMatchObject({
      code: "unsupported",
    });
    expect(ws.sent).toHaveLength(1);
  });

  it("advertises the negotiated desktop subprotocol only to capable Relay sockets", async () => {
    const { relay, ws } = createClient();
    const scope = restorePreviewScope(relay, ws);
    ws.secureDesktopTransport = true;
    const advertise = (remoteDesktopVersions: number[]) =>
      ws.emit({
        type: "client_register_response",
        protocolVersion: RELAY_CONTROL_PROTOCOL_VERSION,
        status: "restored",
        ...scope,
        remoteDesktopVersions,
      });
    const action = {
      kind: "display_ack",
      source: "relay",
      displayGeneration: 1,
      sequence: 2,
      leaseId: "one",
    } as const;
    for (const versions of [[1, 2, 3, 4], [5], [7], []]) {
      advertise(versions);
      expect(await relay.requestDesktop(scope, action)).toMatchObject({ code: "unsupported" });
      expect(await relay.requestDesktop(scope, { kind: "probe" })).toMatchObject({
        code: "unsupported",
      });
    }
    expect(ws.sent).toHaveLength(0);
    advertise([1, 2, 3, 4, 5, 6]);
    const pending = relay.requestDesktop(scope, action);
    expect(JSON.parse(String(ws.sent.at(-1)))).toMatchObject({
      action,
      remoteDesktopVersions: [6],
    });
    ws.emit({
      type: "remote_desktop_response",
      requestId: sentRequestId(ws),
      scope,
      result: { kind: "ok" },
    });
    expect(await pending).toEqual({ kind: "ok" });
    const scroll = {
      kind: "input",
      leaseId: "one",
      grantEpoch: 1,
      inputSeq: 1,
      displayGeneration: 1,
      input: { kind: "scroll", buttons: 0, x: 0.3, y: 1, dx: -2, dy: 47 },
    } as const;
    advertise([1, 2, 3, 4]);
    const before = ws.sent.length;
    expect(await relay.requestDesktop(scope, scroll)).toMatchObject({ code: "unsupported" });
    expect(ws.sent).toHaveLength(before);
    advertise([1, 2, 3, 4, 5, 6]);
    const sent = relay.requestDesktop(scope, scroll);
    expect(JSON.parse(String(ws.sent.at(-1)))).toMatchObject({
      action: scroll,
      remoteDesktopVersions: [6],
    });
    ws.emit({
      type: "remote_desktop_response",
      requestId: sentRequestId(ws, before),
      scope,
      result: { kind: "ok" },
    });
    expect(await sent).toEqual({ kind: "ok" });
  });

  it("registers a device descriptor for client management", () => {
    vi.stubGlobal("navigator", {
      userAgent:
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/26.5 Safari/605.1.15",
      platform: "MacIntel",
      maxTouchPoints: 5,
    });
    const { relay, ws } = createClient(false);

    relay.register();

    expect(JSON.parse(ws.sent[0] ?? "{}")).toMatchObject({
      type: "client_register",
      protocolVersion: RELAY_CONTROL_PROTOCOL_VERSION,
      remoteDesktopVersions: [6],
      clientId: "client-1",
      allowDistinctClientId: true,
      platform: "MacIntel",
      maxTouchPoints: 5,
      browserName: "Safari",
      osName: "iPad",
      deviceKind: "tablet",
    });
    expect(ws.admissionSent).toEqual(ws.sent);
  });

  it.each([
    ["missing", { type: "client_register_response", status: "new" }],
    ["mismatched", { type: "client_register_response", protocolVersion: 0, status: "new" }],
  ])(
    "fails permanently when the Relay registration response protocol is %s",
    (_label, response) => {
      const { relay, ws } = createClient(false);
      const handler = vi.fn();
      relay.onMessage(handler);
      relay.register();

      ws.emit(response);

      expect(ws.closed).toBe(true);
      expect(ws.permanentFailure).toBe("protocol_mismatch");
      expect(ws.protocolReadyCount).toBe(0);
      expect(handler).not.toHaveBeenCalled();
    },
  );

  it("marks the transport ready only after a valid registration response", () => {
    const { relay, ws } = createClient(false);
    relay.register();

    expect(ws.protocolReadyCount).toBe(0);
    ws.emit({
      type: "client_register_response",
      protocolVersion: RELAY_CONTROL_PROTOCOL_VERSION,
      status: "new",
    });

    expect(ws.protocolReadyCount).toBe(1);
    expect(ws.permanentFailure).toBeNull();
  });

  it("keeps the Relay-assigned tab ID for reloads and reconnects", () => {
    const { relay, ws } = createClient(false);
    const previousId = useAppStore.getState().clientId;
    const previousStored = sessionStorage.getItem(STORAGE_KEYS.clientId);
    useAppStore.getState().setClientId("client-1");
    try {
      relay.register();
      ws.emit({
        type: "client_register_response",
        protocolVersion: RELAY_CONTROL_PROTOCOL_VERSION,
        status: "restored",
        clientId: "separate-tab",
        proxyId: "proxy-a",
        bindingId: "binding-a",
      });
      expect(useAppStore.getState().clientId).toBe("separate-tab");
      expect(sessionStorage.getItem(STORAGE_KEYS.clientId)).toBe("separate-tab");
      expect(relay.getPreviewScope()).toEqual({ proxyId: "proxy-a", bindingId: "binding-a" });

      relay.register();
      expect(JSON.parse(ws.admissionSent.at(-1) ?? "{}")).toMatchObject({
        type: "client_register",
        clientId: "separate-tab",
      });
    } finally {
      useAppStore.setState({ clientId: previousId });
      if (previousStored === null) sessionStorage.removeItem(STORAGE_KEYS.clientId);
      else sessionStorage.setItem(STORAGE_KEYS.clientId, previousStored);
    }
  });

  it.each(["new", "restored", "proxy_offline"] as const)(
    "accepts extra registration descriptions for %s without exposing them to consumers",
    (status) => {
      const { relay, ws } = createClient(false);
      const handler = vi.fn();
      relay.onMessage(handler);
      relay.register();
      const response = {
        type: "client_register_response",
        protocolVersion: RELAY_CONTROL_PROTOCOL_VERSION,
        status,
        ...(status === "new" ? {} : { proxyId: "proxy-a", bindingId: "binding-a" }),
      };

      ws.emit({ ...response, relayDescription: { name: "Development Relay" } });

      expect(ws.protocolReadyCount).toBe(1);
      expect(ws.closed).toBe(false);
      expect(ws.permanentFailure).toBeNull();
      expect(handler).toHaveBeenCalledExactlyOnceWith(response);
      expect(relay.getPreviewScope()).toEqual(
        status === "new" ? null : { proxyId: "proxy-a", bindingId: "binding-a" },
      );
    },
  );

  it.each([
    ["missing status", {}],
    ["unknown status", { status: "ready" }],
    ["non-string status", { status: 1 }],
    ["new client with a proxy binding", { status: "new", proxyId: "proxy-a" }],
    ["new client with a binding id", { status: "new", bindingId: "binding-a" }],
    ["missing restored binding", { status: "restored", proxyId: "proxy-a" }],
    ["missing offline proxy", { status: "proxy_offline", bindingId: "binding-a" }],
    ["invalid proxy type", { status: "restored", proxyId: 1, bindingId: "binding-a" }],
    ["empty binding", { status: "proxy_offline", proxyId: "proxy-a", bindingId: "" }],
  ])(
    "rejects a registration response with %s even alongside extra descriptions",
    (_label, fields) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const { relay, ws } = createClient(false);
        const handler = vi.fn();
        relay.onMessage(handler);
        relay.register();

        ws.emit({
          type: "client_register_response",
          protocolVersion: RELAY_CONTROL_PROTOCOL_VERSION,
          ...fields,
          relayDescription: { name: "Development Relay" },
        });

        expect(ws.permanentFailure).toBe("protocol_mismatch");
        expect(ws.protocolReadyCount).toBe(0);
        expect(handler).not.toHaveBeenCalled();
        expect(relay.getPreviewScope()).toBeNull();
      } finally {
        warn.mockRestore();
      }
    },
  );

  it("does not enter the normal message flow before registration succeeds", () => {
    const { relay, ws } = createClient(false);
    const handler = vi.fn();
    relay.onMessage(handler);
    relay.register();

    ws.emit({ type: "proxy_list_response", proxies: [] });

    expect(ws.closed).toBe(true);
    expect(ws.permanentFailure).toBe("protocol_mismatch");
    expect(handler).not.toHaveBeenCalled();
  });

  it("preserves a session list envelope", () => {
    const { relay, ws } = createClient();
    const handler = vi.fn();
    relay.onMessage(handler);

    ws.emit({
      type: "session_list",
      seq: 0,
      timestamp: 1,
      source: "proxy",
      version: "1.0",
      payload: { sessions: [] },
    });

    expect(handler).toHaveBeenCalledWith({
      type: "session_list",
      seq: 0,
      timestamp: 1,
      source: "proxy",
      version: "1.0",
      payload: { sessions: [] },
    });
  });

  it("drops a session list when any session omits its kind", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { relay, ws } = createClient();
      const handler = vi.fn();
      relay.onMessage(handler);
      handler.mockClear();

      ws.emit({
        type: "session_list",
        seq: 0,
        timestamp: 1,
        source: "proxy",
        version: "1.0",
        payload: {
          sessions: [
            {
              sessionId: "session-without-kind",
              state: "idle",
              mode: "pty",
              provider: "kimi",
              ptyOwner: "proxy-hosted",
              cwd: "/tmp/project",
              lastActive: 1,
            },
          ],
        },
      });

      expect(handler).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        "RelayClient: malformed inbound message dropped",
        expect.objectContaining({ type: "session_list" }),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("drops an unscoped preview push before it can be buffered or dispatched", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { relay, ws } = createClient();

      ws.emit({
        type: "preview_state_push",
        epoch: "preview-epoch",
        revision: 1,
        preview: {
          previewId: "preview-one",
          name: "Docs",
          source: { kind: "local", url: "http://localhost:5173" },
          state: "starting",
          tunnelProvider: "cloudflare",
          createdAt: 1,
          updatedAt: 1,
        },
      });

      const handler = vi.fn();
      relay.onMessage(handler);
      handler.mockClear();

      expect(handler).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        "RelayClient: malformed inbound message dropped",
        expect.objectContaining({ type: "preview_state_push" }),
      );
      expect(JSON.stringify(warn.mock.calls[0]).length).toBeLessThan(1_000);
    } finally {
      warn.mockRestore();
    }
  });

  it("does not resolve a pending request from a malformed success payload", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { relay, ws } = createClient();
      const scope = restorePreviewScope(relay, ws);
      const operationId = "malformed-create-operation";
      const promise = relay.createWebPreview(
        scope,
        { kind: "local", url: "http://localhost:5173" },
        { tunnelProvider: "cloudflare", operationId, timeoutMs: 100 },
      );
      const assertion = expect(promise).rejects.toThrow("创建网页预览超时");
      const requestId = sentRequestId(ws);

      ws.emit({
        type: "preview_create_response",
        requestId,
        scope,
        operationId,
        accepted: true,
      });

      expect(warn).toHaveBeenCalledWith(
        "RelayClient: malformed inbound message dropped",
        expect.objectContaining({ type: "preview_create_response" }),
      );
      await vi.advanceTimersByTimeAsync(100);
      await assertion;
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it("resolves proxy list requests from the matching response", async () => {
    const { relay, ws } = createClient();
    const promise = relay.requestProxyList();
    const requestId = sentRequestId(ws);

    ws.emit({
      type: "proxy_list_response",
      requestId,
      proxies: [{ proxyId: "proxy-1", version: "0.9.0", online: true, sessions: ["s1"] }],
    });

    await expect(promise).resolves.toEqual([
      { proxyId: "proxy-1", version: "0.9.0", online: true, sessions: ["s1"] },
    ]);
    expect(JSON.parse(ws.sent[0] ?? "{}")).toMatchObject({ type: "proxy_list_request" });
  });

  it("removes an offline proxy with a request-scoped response", async () => {
    const { relay, ws } = createClient();
    const promise = relay.removeOfflineProxy("proxy-offline");
    const requestId = sentRequestId(ws);

    ws.emit({
      type: "proxy_remove_response",
      requestId: "another-request",
      proxyId: "proxy-offline",
      success: true,
    });
    ws.emit({
      type: "proxy_remove_response",
      requestId,
      proxyId: "proxy-offline",
      success: true,
    });

    await expect(promise).resolves.toEqual({
      proxyId: "proxy-offline",
      success: true,
      error: undefined,
      errorCode: undefined,
    });
    expect(JSON.parse(ws.sent[0] ?? "{}")).toMatchObject({
      type: "proxy_remove",
      requestId,
      proxyId: "proxy-offline",
    });
  });

  it("returns the Relay rejection when a proxy came back online before removal", async () => {
    const { relay, ws } = createClient();
    const promise = relay.removeOfflineProxy("proxy-1");
    const requestId = sentRequestId(ws);

    ws.emit({
      type: "proxy_remove_response",
      requestId,
      proxyId: "proxy-1",
      success: false,
      errorCode: "PROXY_ONLINE",
      error: "开发机 proxy-1 仍在线，无法删除",
    });

    await expect(promise).resolves.toMatchObject({
      proxyId: "proxy-1",
      success: false,
      errorCode: "PROXY_ONLINE",
    });
  });

  it("times out an unanswered offline proxy removal", async () => {
    vi.useFakeTimers();
    try {
      const { relay } = createClient();
      const promise = relay.removeOfflineProxy("proxy-1", 100);
      const assertion = expect(promise).rejects.toThrow("移除开发机超时");

      await vi.advanceTimersByTimeAsync(100);

      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it("times out unanswered requests instead of leaving the UI pending forever", async () => {
    vi.useFakeTimers();
    try {
      const { relay } = createClient();
      const promise = relay.requestProxyList(100);
      const assertion = expect(promise).rejects.toThrow("请求开发机列表超时");

      await vi.advanceTimersByTimeAsync(100);

      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects immediately when a request cannot be sent on a disconnected socket", async () => {
    const { relay, ws } = createClient();
    ws.connected = false;

    await expect(relay.selectProxy("proxy-1")).rejects.toThrow("连接已断开");
  });

  it("waits for the matching directory create response", async () => {
    const { relay, ws } = createClient();
    const promise = relay.createDirectory("/home/dev/new-project");
    const requestId = sentRequestId(ws);

    ws.emit({
      type: "dir_create_response",
      requestId: "other-request",
      path: "/home/dev/new-project",
      success: true,
    });
    ws.emit({
      type: "dir_create_response",
      requestId,
      path: "/home/dev/new-project",
      success: true,
    });

    await expect(promise).resolves.toEqual({
      path: "/home/dev/new-project",
      success: true,
      error: undefined,
      errorCode: undefined,
    });
  });

  it("correlates filesystem roots with the selected host request", async () => {
    const { relay, ws } = createClient();
    const promise = relay.requestFileSystemRoots();
    const requestId = sentRequestId(ws);
    expect(JSON.parse(ws.sent.at(-1) ?? "{}")).toEqual({
      type: "filesystem_roots_request",
      requestId,
    });
    ws.emit({
      type: "filesystem_roots_response",
      requestId: "unrelated",
      roots: [{ name: "wrong", path: "/wrong" }],
    });
    ws.emit({
      type: "filesystem_roots_response",
      requestId,
      roots: [{ name: "D:\\", path: "D:\\" }],
    });
    await expect(promise).resolves.toMatchObject({ roots: [{ name: "D:\\", path: "D:\\" }] });
  });

  it("waits for the matching directory list response", async () => {
    const { relay, ws } = createClient();
    const promise = relay.requestDirectoryList("/home/dev", { includeHidden: true });
    const requestId = sentRequestId(ws);
    expect(JSON.parse(ws.sent.at(-1) ?? "{}")).toMatchObject({
      type: "dir_list_request",
      path: "/home/dev",
      includeHidden: true,
    });

    ws.emit({
      type: "dir_list_response",
      requestId: "other-request",
      path: "/home/dev",
      includeHidden: true,
      entries: [{ name: "wrong", isDir: true }],
    });
    ws.emit({
      type: "dir_list_response",
      requestId,
      path: "/home/dev",
      includeHidden: true,
      entries: [{ name: "workspace", isDir: true }],
    });

    await expect(promise).resolves.toEqual({
      path: "/home/dev",
      includeHidden: true,
      entries: [{ name: "workspace", isDir: true }],
      error: undefined,
      errorCode: undefined,
    });
  });

  it("sends the normal-tree policy explicitly when hidden entries are not requested", async () => {
    const { relay, ws } = createClient();
    const promise = relay.requestDirectoryList("/home/dev");
    const requestId = sentRequestId(ws);

    expect(JSON.parse(ws.sent.at(-1) ?? "{}")).toMatchObject({
      type: "dir_list_request",
      path: "/home/dev",
      includeHidden: false,
    });
    ws.emit({
      type: "dir_list_response",
      requestId,
      path: "/home/dev",
      includeHidden: false,
      entries: [{ name: "workspace", isDir: true }],
    });

    await expect(promise).resolves.toMatchObject({
      path: "/home/dev",
      includeHidden: false,
      entries: [{ name: "workspace", isDir: true }],
    });
  });

  it.each(["image", "file", "cancel"])(
    "encrypts pasted %s chunks with receipt backpressure and never falls back to a URL",
    async (kind) => {
      const { relay, ws } = createClient();
      const scope = restorePreviewScope(relay, ws);
      const chunks: ReturnType<typeof decodeClipboardChunk>[] = [];
      const send = (binding: PreviewScope, payload: Uint8Array) => {
        expect(binding).toEqual(scope);
        chunks.push(decodeClipboardChunk(payload));
        return true;
      };
      Object.assign(ws, { clipboardTransport: send });
      const bytes = new Uint8Array(CLIPBOARD_CHUNK_BYTES + 21).fill(43);
      const file = new NodeFile([bytes], "screenshot.png", {
        type: "image/png",
      }) as unknown as File;
      const abort = new AbortController();
      const onProgress = vi.fn();
      const options = { signal: abort.signal, onProgress };
      const result =
        kind === "file"
          ? relay.uploadFile("s1", file, { ...options, clipboard: true })
          : relay.uploadClipboardImage("s1", file, options);
      await vi.waitFor(() => expect(chunks).toHaveLength(1));
      expect(chunks[0]!.data.length).toBe(CLIPBOARD_CHUNK_BYTES);
      expect(chunks[0]!.request).toMatchObject({
        offset: 0,
        action: "append",
        kind: kind === "file" ? "file" : "clipboard_image",
      });
      if (kind === "cancel") {
        abort.abort();
        await expect(result).rejects.toMatchObject({ name: "AbortError" });
        expect(chunks[1]!.request.action).toBe("discard");
      } else {
        for (const [i, offset] of [CLIPBOARD_CHUNK_BYTES, bytes.length, bytes.length].entries()) {
          await vi.waitFor(() => expect(chunks).toHaveLength(i + 1));
          const { request } = chunks[i]!;
          expect(request.uploadId).toBe(chunks[0]!.request.uploadId);
          expect(request.action).toBe(i === 2 ? "finish" : "append");
          ws.emit({
            type: "clipboard_upload_result",
            requestId: request.requestId,
            offset,
            success: true,
            ...(i === 2 ? { path: "/private/image" } : {}),
          });
        }
        expect(await result).toEqual({ sessionId: "s1", success: true, path: "/private/image" });
        expect(onProgress).toHaveBeenLastCalledWith(bytes.length, bytes.length);
      }
      expect(ws.sent.join("")).not.toContain("remote_file_upload_url_request");
    },
  );
  it("retains the clipboard upload URL for unpaired development fixtures", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ success: true, offset: 3 }))
      .mockResolvedValueOnce(
        Response.json({
          sessionId: "s1",
          success: true,
          offset: 3,
          path: ".dev-anywhere/clipboard/s1/shot.png",
        }),
      );
    vi.stubGlobal("fetch", fetchMock);
    const { relay, ws } = createClient();
    const file = new File([new Uint8Array([1, 2, 3])], "shot.png", { type: "image/png" });
    const promise = relay.uploadClipboardImage("s1", file);
    const requestId = sentRequestId(ws);

    ws.emit({
      type: "remote_file_upload_url_response",
      requestId: "other-request",
      sessionId: "s1",
      success: true,
      uploadUrl: "/api/remote-uploads/wrong",
    });
    ws.emit({
      type: "remote_file_upload_url_response",
      requestId,
      sessionId: "other-session",
      success: true,
      uploadUrl: "/api/remote-uploads/wrong-session",
    });
    ws.emit({
      type: "remote_file_upload_url_response",
      requestId,
      sessionId: "s1",
      success: true,
      uploadUrl: "/api/remote-uploads/token-1",
      expiresAt: 123,
    });

    expect(JSON.parse(ws.sent[0] ?? "{}")).toMatchObject({
      type: "remote_file_upload_url_request",
      requestId,
      sessionId: "s1",
      kind: "clipboard_image",
      mimeType: "image/png",
      fileName: "shot.png",
      size: 3,
    });
    await expect(promise).resolves.toEqual({
      sessionId: "s1",
      success: true,
      path: ".dev-anywhere/clipboard/s1/shot.png",
      error: undefined,
      errorCode: undefined,
    });
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      "/api/remote-uploads/token-1",
      expect.objectContaining({
        method: "PUT",
        headers: { "Content-Type": "image/png", "Upload-Offset": "0" },
        body: expect.objectContaining({ size: 3 }),
      }),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      "/api/remote-uploads/token-1/finish",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it.each([false, true])(
    "waits for the saved path before reporting 100%% and explicitly discards on cancellation (abort=%s)",
    async (abort) => {
      let finish!: (response: Response) => void;
      const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
        if (init.method === "PUT") return Response.json({ success: true, offset: 10 });
        if (init.method === "DELETE") return Response.json({ success: true, offset: 0 });
        return new Promise<Response>((resolve, reject) => {
          finish = resolve;
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        });
      });
      vi.stubGlobal("fetch", fetchMock);
      const { relay, ws } = createClient();
      const file = new File(["abcdefghij"], "progress.bin");
      const controller = new AbortController();
      const onProgress = vi.fn();
      const pending = relay.uploadFile("s1", file, { signal: controller.signal, onProgress });
      ws.emit({
        type: "remote_file_upload_url_response",
        requestId: sentRequestId(ws),
        sessionId: "s1",
        success: true,
        uploadUrl: "/api/remote-uploads/progress",
      });
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
      expect(onProgress).not.toHaveBeenCalled();
      if (abort) {
        controller.abort();
        await expect(pending).rejects.toMatchObject({ name: "AbortError" });
        expect(fetchMock).toHaveBeenLastCalledWith(
          "/api/remote-uploads/progress",
          expect.objectContaining({
            method: "DELETE",
            signal: expect.objectContaining({ aborted: false }),
          }),
        );
        expect(onProgress).not.toHaveBeenCalled();
      } else {
        finish(Response.json({ success: true, offset: 10, path: "/tmp/progress.bin" }));
        await expect(pending).resolves.toMatchObject({ success: true, path: "/tmp/progress.bin" });
        expect(onProgress).toHaveBeenCalledExactlyOnceWith(10, 10);
        controller.abort();
        expect(fetchMock).toHaveBeenCalledTimes(2);
      }
    },
  );

  it.each([1, 4_000_000, 4_000_001])(
    "tries a ready peer before a Relay upload of %i bytes",
    async (size) => {
      const { relay, ws } = createClient();
      const open = vi.spyOn(relay.fileDirect, "open").mockResolvedValue(undefined);
      vi.spyOn(relay.fileDirect, "ready", "get").mockReturnValue(true);
      let offset = 0;
      const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
        if (init.method === "GET") return Response.json({ success: true, offset });
        if (init.method === "PUT") {
          expect(new Headers(init.headers).get("Upload-Offset")).toBe(String(offset));
          offset += (init.body as Blob).size;
          return Response.json({ success: true, offset });
        }
        return Response.json({ success: true, path: "/tmp/saved", offset });
      });
      vi.stubGlobal("fetch", fetchMock);
      const onTransport = vi.fn();
      const file = new File([new Uint8Array(size)], "file.bin");
      const saved = relay.uploadFile("s1", file, { onTransport });
      expect(ws.sent).toHaveLength(0);
      await vi.waitFor(() => expect(ws.sent).toHaveLength(1));
      const upload = open.mock.calls[0]![1];
      expect(JSON.parse(ws.sent[0]!)).toMatchObject({ uploadId: expect.any(String) });
      expect(upload).toMatchObject({ uploadId: JSON.parse(ws.sent[0]!).uploadId });
      ws.emit({
        type: "remote_file_upload_url_response",
        requestId: sentRequestId(ws),
        sessionId: "s1",
        success: true,
        uploadUrl: "/api/remote-uploads/file",
      });
      await expect(saved).resolves.toMatchObject({ success: true, path: "/tmp/saved" });
      expect(open).toHaveBeenCalledBefore(fetchMock);
      expect(fetchMock).toHaveBeenNthCalledWith(
        1,
        "/api/remote-uploads/file",
        expect.objectContaining({
          method: "GET",
          headers: { "Upload-Takeover": "direct" },
        }),
      );
      expect(fetchMock).toHaveBeenNthCalledWith(
        2,
        "/api/remote-uploads/file",
        expect.objectContaining({
          method: "PUT",
          body: expect.objectContaining({ size: Math.min(size, 256 * 1024) }),
        }),
      );
      expect(offset).toBe(size);
      expect(onTransport).toHaveBeenCalledExactlyOnceWith("relay");
    },
  );

  it.each(["send failed", "receipt lost", "saved"] as const)(
    "recovers a missing direct receipt with the same upload identity (%s)",
    async (outcome) => {
      const { relay, ws } = createClient();
      const channel = new DirectFileChannel((value) => {
        expect(value).toBe(JSON.stringify({ type: "finish" }));
        if (outcome === "send failed") throw new Error("not queued");
        if (outcome === "receipt lost") channel.close();
        else channel.receive(JSON.stringify({ type: "saved", path: "/tmp/empty" }));
      });
      vi.spyOn(relay.fileDirect, "ready", "get").mockReturnValue(true);
      vi.spyOn(relay.fileDirect, "open").mockResolvedValue({
        channel,
        size: 0,
        signal: new AbortController().signal,
        close: vi.fn(),
      });
      const fetchMock = vi.fn(async () =>
        Response.json({ success: true, offset: 0, path: "/tmp/retried" }),
      );
      vi.stubGlobal("fetch", fetchMock);
      const onTransport = vi.fn();
      const saved = relay.uploadFile("s1", new File([], "empty"), { onTransport });
      if (outcome !== "saved") {
        await vi.waitFor(() => expect(ws.sent).toHaveLength(1));
        ws.emit({
          type: "remote_file_upload_url_response",
          requestId: sentRequestId(ws),
          sessionId: "s1",
          success: true,
          uploadUrl: "/api/remote-uploads/file",
        });
        await expect(saved).resolves.toMatchObject({ success: true, path: "/tmp/retried" });
        expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
          "/api/remote-uploads/file",
          expect.objectContaining({ method: "GET" }),
        );
        expect(onTransport.mock.calls).toEqual([["direct"], ["relay"]]);
        return;
      }
      await expect(saved).resolves.toMatchObject({ success: true, path: "/tmp/empty" });
      expect(ws.sent).toHaveLength(0);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(onTransport).toHaveBeenCalledExactlyOnceWith("direct");
    },
  );

  it("only discards when cancellation races a direct failure before ready", async () => {
    const { relay, ws } = createClient();
    const controller = new AbortController();
    const cancelled = new Error("user cancelled");
    const discard = vi.spyOn(relay.fileDirect, "discard").mockResolvedValue(true);
    vi.spyOn(relay.fileDirect, "ready", "get").mockReturnValue(true);
    vi.spyOn(relay.fileDirect, "open").mockImplementation(async () => {
      controller.abort(cancelled);
      throw new Error("connection closed");
    });
    const fetchMock = vi.fn(async () => Response.json({ success: true, offset: 0 }));
    vi.stubGlobal("fetch", fetchMock);
    const onTransport = vi.fn();
    const pending = relay.uploadFile("s1", new File(["x"], "file.txt"), {
      signal: controller.signal,
      onTransport,
    });
    await expect(pending).rejects.toBe(cancelled);
    expect(onTransport).not.toHaveBeenCalled();
    expect(ws.sent).toHaveLength(0);
    expect(discard).toHaveBeenCalledExactlyOnceWith(
      "s1",
      expect.objectContaining({ uploadId: expect.any(String) }),
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns upload URL failures without issuing an HTTP upload", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { relay, ws } = createClient();
    const file = new File([new Uint8Array([1])], "large.png", { type: "image/png" });
    const promise = relay.uploadFile("s1", file);
    const requestId = sentRequestId(ws);

    ws.emit({
      type: "remote_file_upload_url_response",
      requestId,
      sessionId: "s1",
      success: false,
      error: "当前未连接开发机",
    });

    await expect(promise).resolves.toEqual({
      sessionId: "s1",
      success: false,
      error: "当前未连接开发机",
      errorCode: undefined,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("waits for matching session rename responses", async () => {
    const { relay, ws } = createClient();
    const promise = relay.renameSession("s1", "Release checklist");
    const requestId = sentRequestId(ws);

    ws.emit({
      type: "session_rename_response",
      requestId: "other-request",
      sessionId: "s1",
      success: true,
      name: "wrong",
    });
    ws.emit({
      type: "session_rename_response",
      requestId,
      sessionId: "other-session",
      success: true,
      name: "wrong-session",
    });
    ws.emit({
      type: "session_rename_response",
      requestId,
      sessionId: "s1",
      success: true,
      name: "Release checklist",
    });

    expect(JSON.parse(ws.sent[0] ?? "{}")).toMatchObject({
      type: "session_rename",
      requestId,
      sessionId: "s1",
      name: "Release checklist",
    });
    await expect(promise).resolves.toEqual({
      sessionId: "s1",
      success: true,
      name: "Release checklist",
      error: undefined,
      errorCode: undefined,
    });
  });

  it("issues image grants only for explicit image inline reads, and isolates cached blobs by binding", async () => {
    const { relay, ws } = createClient();
    const scope = restorePreviewScope(relay, ws);
    const ticket = {
      type: "remote_file_url_response",
      sessionId: "s1",
      path: "/real/art.png",
      success: true,
      size: 550000,
      mimeType: "image/png",
      mtimeMs: 321.345,
      url: "/api/remote-files/image",
      previewUrl: "/api/remote-files/image?variant=art",
    };
    const open = async () => {
      ws.sent.length = 0;
      const result = relay.requestRemoteFileUrl("s1", "art.png", "inline");
      expect(JSON.parse(ws.sent[0]!)).toMatchObject({
        type: "remote_file_url_request",
        imageSnapshot: true,
      });
      ws.emit({ ...ticket, requestId: sentRequestId(ws) });
      return (await result).snapshot!;
    };
    const first = await open();
    expect(first).toMatchObject({
      proxyId: scope.proxyId,
      path: ticket.path,
      size: ticket.size,
      mtimeMs: ticket.mtimeMs,
    });
    expect((await open()).loader).toBe(first.loader);
    restorePreviewScope(relay, ws, scope.proxyId, "new-binding");
    const next = await open();
    expect(next.loader).not.toBe(first.loader);
    relay.clearImages(scope);
    expect((await open()).loader).toBe(next.loader);
    relay.clearImages({ ...scope, bindingId: "new-binding" });
    expect(() => next.loader.acquire(next, vi.fn())).toThrow();
    expect((await open()).loader).not.toBe(next.loader);
    expect(() => first.loader.acquire(first, vi.fn())).toThrow();
    await expect(first.relay(new AbortController().signal)).rejects.toThrow("连接已切换");
    for (const [path, disposition] of [
      ["art.png", "download"],
      ["file.mov", "inline"],
      ["song.mp3", "inline"],
    ] as const) {
      ws.sent.length = 0;
      const controller = new AbortController();
      const pending = relay.requestRemoteFileUrl(
        "s1",
        path,
        disposition,
        undefined,
        controller.signal,
      );
      expect(JSON.parse(ws.sent[0]!)).not.toHaveProperty("imageSnapshot");
      controller.abort();
      await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    }
  });

  it("issues no Relay image request until a direct read needs a pinned fallback", async () => {
    const { relay, ws } = createClient();
    const { bindingId } = restorePreviewScope(relay, ws);
    ws.sent.length = 0;
    const version = { size: 400000, mtimeMs: 100.001 };
    const path = "/a/b.jpg";
    vi.spyOn(relay.fileDirect, "ready", "get").mockReturnValue(true);
    vi.spyOn(relay.fileDirect, "metadata").mockResolvedValue({
      sessionId: "s1",
      path,
      size: version.size,
      mimeType: "image/jpeg",
      success: true,
      direct: { sessionId: "s1", bindingId, version, path },
    });
    const { snapshot } = await relay.requestRemoteFileUrl("s1", "b.jpg", "inline");
    expect(snapshot).toMatchObject({ path, ...version });
    expect(ws.sent).toHaveLength(0);
    const controller = new AbortController();
    const fallback = snapshot!.relay(controller.signal);
    expect(JSON.parse(ws.sent[0]!)).toMatchObject({
      type: "remote_file_url_request",
      path,
      version,
      imageSnapshot: true,
    });
    const grant = { url: "/api/remote-files/t", previewUrl: "/api/remote-files/t?variant=art" };
    ws.emit({
      ...grant,
      type: "remote_file_url_response",
      path,
      success: true,
      sessionId: "s1",
      requestId: sentRequestId(ws),
      mimeType: "image/jpeg",
      ...version,
    });
    expect(await fallback).toEqual(grant);
    expect(await snapshot!.relay(controller.signal)).toEqual(grant);
    expect(ws.sent).toHaveLength(1);
  });

  it("pins a widget's deferred Relay download to the direct version and cancels a pending ticket", async () => {
    const { relay, ws } = createClient();
    const { bindingId } = restorePreviewScope(relay, ws);
    ws.sent.length = 0;
    const version = { size: 54, mtimeMs: 100.5 };
    const path = "/a/chart.html";
    vi.spyOn(relay.fileDirect, "ready", "get").mockReturnValue(true);
    vi.spyOn(relay.fileDirect, "metadata").mockResolvedValue({
      sessionId: "s1",
      path,
      size: version.size,
      mimeType: "text/html",
      success: true,
      direct: { sessionId: "s1", bindingId, version, path },
    });
    const info = await relay.requestRemoteFileUrl("s1", "chart.html", "download");
    expect(info).toMatchObject({ path, ...version });
    expect(ws.sent).toHaveLength(0);
    const controller = new AbortController();
    const pending = info.relayUrl!(controller.signal);
    expect(JSON.parse(ws.sent[0]!)).toMatchObject({
      type: "remote_file_url_request",
      path,
      version,
      disposition: "download",
    });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    const retry = info.relayUrl!();
    ws.emit({
      type: "remote_file_url_response",
      requestId: sentRequestId(ws, 1),
      path,
      sessionId: "s1",
      success: true,
      url: "/api/remote-files/html",
      ...version,
    });
    expect(await retry).toBe("/api/remote-files/html");
    expect(ws.sent).toHaveLength(2);
  });

  it("waits for matching remote file URL responses", async () => {
    const { relay, ws } = createClient();
    const promise = relay.requestRemoteFileUrl("s1", "build/out.tar.gz", "download");
    const requestId = sentRequestId(ws);

    ws.emit({
      type: "remote_file_url_response",
      requestId: "other-request",
      sessionId: "s1",
      success: true,
      url: "/api/remote-files/wrong",
    });
    ws.emit({
      type: "remote_file_url_response",
      requestId,
      sessionId: "other-session",
      success: true,
      url: "/api/remote-files/wrong-session",
    });
    ws.emit({
      type: "remote_file_url_response",
      requestId,
      sessionId: "s1",
      path: "build/out.tar.gz",
      success: true,
      url: "/api/remote-files/token-1",
      size: 12345,
      expiresAt: 123,
    });

    expect(JSON.parse(ws.sent[0] ?? "{}")).toMatchObject({
      type: "remote_file_url_request",
      requestId,
      sessionId: "s1",
      path: "build/out.tar.gz",
      disposition: "download",
    });
    await expect(promise).resolves.toEqual({
      sessionId: "s1",
      success: true,
      path: "build/out.tar.gz",
      url: "/api/remote-files/token-1",
      size: 12345,
      expiresAt: 123,
      error: undefined,
      errorCode: undefined,
    });
  });

  it("waits for matching proxy info responses", async () => {
    const { relay, ws } = createClient();
    const promise = relay.requestProxyInfo();
    const requestId = sentRequestId(ws);
    const agentCli = {
      claude: { available: true, command: "/usr/local/bin/claude" },
      codex: { available: false, error: "codex not found" },
      kimi: { available: false, error: "kimi not found" },
      cursor: { available: false, error: "cursor not found" },
      antigravity: { available: true, command: "/home/dev/.local/bin/agy" },
      grok: { available: true, command: "/home/dev/.local/bin/grok" },
    };

    ws.emit({
      type: "proxy_info",
      requestId: "other-request",
      homePath: "/tmp",
      agentCli,
    });
    ws.emit({
      type: "proxy_info",
      requestId,
      homePath: "/home/dev",
      agentCli,
    });

    await expect(promise).resolves.toEqual({
      homePath: "/home/dev",
      agentCli,
    });
  });

  it("preserves Windows shell choices in proxy info", async () => {
    const { relay, ws } = createClient();
    const promise = relay.requestProxyInfo();
    const terminalShells = [
      { id: "powershell", label: "PowerShell 7" },
      { id: "cmd", label: "CMD" },
    ];
    ws.emit({
      type: "proxy_info",
      requestId: sentRequestId(ws),
      homePath: "C:/Users/dev",
      agentCli: {
        claude: { available: false },
        codex: { available: false },
        kimi: { available: false },
        cursor: { available: false },
      },
      terminalShells,
    });
    await expect(promise).resolves.toMatchObject({ terminalShells });
  });

  it("updates an Agent CLI path through the selected proxy", async () => {
    const { relay, ws } = createClient();
    const promise = relay.updateAgentCliPath("claude", "/home/dev/.local/bin/claude");
    const requestId = sentRequestId(ws);
    const agentCli = {
      claude: { available: true, command: "/home/dev/.local/bin/claude" },
      codex: { available: true, command: "/usr/local/bin/codex" },
      kimi: { available: true, command: "/usr/local/bin/kimi" },
      cursor: { available: true, command: "/usr/local/bin/agent" },
      antigravity: { available: true, command: "/home/dev/.local/bin/agy" },
      grok: { available: true, command: "/home/dev/.local/bin/grok" },
    };

    ws.emit({
      type: "agent_cli_config_update_response",
      requestId,
      provider: "claude",
      agentCli,
    });

    await expect(promise).resolves.toEqual({ provider: "claude", agentCli });
  });

  it("updates the Kimi CLI path through the selected proxy", async () => {
    const { relay, ws } = createClient();
    const promise = relay.updateAgentCliPath("kimi", "/home/dev/.local/bin/kimi");
    const requestId = sentRequestId(ws);
    const agentCli = {
      claude: { available: true, command: "/usr/local/bin/claude" },
      codex: { available: true, command: "/usr/local/bin/codex" },
      kimi: { available: true, command: "/home/dev/.local/bin/kimi" },
      cursor: { available: true, command: "/home/dev/.local/bin/agent" },
      antigravity: { available: true, command: "/home/dev/.local/bin/agy" },
      grok: { available: true, command: "/home/dev/.local/bin/grok" },
    };

    expect(JSON.parse(ws.sent[0] ?? "{}")).toMatchObject({
      type: "agent_cli_config_update",
      provider: "kimi",
      path: "/home/dev/.local/bin/kimi",
    });

    ws.emit({
      type: "agent_cli_config_update_response",
      requestId,
      provider: "kimi",
      agentCli,
    });

    await expect(promise).resolves.toEqual({ provider: "kimi", agentCli });
  });

  const voiceConfig = {
    provider: "volcengine-doubao",
    configured: true,
    appId: "example",
    hasAccessToken: true,
    openApiAccessKeyId: "test-ak",
    hasOpenApiSecretKey: true,
    speaker: "S_demo",
    speakerGender: "female",
    speechStyle: "natural",
    idleTimeoutMinutes: 5,
    botName: "小助",
    resourceId: "volc.seedasr.sauc.duration",
  };

  it("serializes spoken question answers using the same array as the Cursor card", () => {
    const { relay, ws } = createClient();
    relay.sendControl({
      type: "tool_approve",
      sessionId: "session",
      payload: {
        toolId: "request",
        cursorAnswer: {
          type: "ask_question",
          outcome: "answered",
          answers: { q: { selectedOptionIds: ["two"], freeText: "另一个" } },
        },
      },
    });
    expect(JSON.parse(ws.sent[0])).toEqual({
      type: "tool_approve",
      sessionId: "session",
      payload: {
        toolId: "request",
        cursorAnswer: {
          type: "ask_question",
          outcome: "answered",
          answers: [{ questionId: "q", selectedOptionIds: ["two"], freeText: "另一个" }],
        },
      },
    });
  });

  it("reads the matching relay-local Voice Pilot config", async () => {
    const { relay, ws } = createClient();
    const promise = relay.requestVoiceConfig();
    const requestId = sentRequestId(ws);
    ws.emit({
      type: "voice_config_response",
      requestId: "other-request",
      config: { ...voiceConfig, configured: false },
    });
    ws.emit({ type: "voice_config_response", requestId, config: voiceConfig });
    expect(JSON.parse(ws.sent[0])).toEqual({ type: "voice_config_request", requestId });
    await expect(promise).resolves.toMatchObject({ config: voiceConfig });
  });

  it("saves voice settings without echoing secrets", async () => {
    const { relay, ws } = createClient();
    const config = { accessToken: "test-token", openApiSecretKey: "test-only" };
    const promise = relay.updateVoiceConfig(config);
    const requestId = sentRequestId(ws);
    ws.emit({
      type: "voice_config_update_response",
      requestId,
      success: true,
      config: voiceConfig,
    });
    expect(JSON.parse(ws.sent[0])).toEqual({ type: "voice_config_update", requestId, config });
    await expect(promise).resolves.toEqual({ success: true, config: voiceConfig });
  });

  it("previews custom voices with temporary OpenAPI settings", async () => {
    const { relay, ws } = createClient();
    const config = { appId: "demo", openApiAccessKeyId: "preview", openApiSecretKey: "test-only" };
    const promise = relay.requestVoiceCapabilities(config);
    const requestId = sentRequestId(ws);
    const capabilities = {
      voices: [{ value: "S_demo", label: "豆姐", source: "custom" }],
      supportsCustomSpeaker: true,
    };
    ws.emit({ type: "voice_capabilities_response", requestId, capabilities });
    expect(JSON.parse(ws.sent[0])).toEqual({
      type: "voice_capabilities_request",
      requestId,
      config,
    });
    await expect(promise).resolves.toMatchObject({ capabilities });
  });

  it("tests unsaved voice settings and returns real PCM metadata", async () => {
    const { relay, ws } = createClient();
    const config = { appId: "demo", accessToken: "test-only", speaker: "ICL_zh_demo" };
    const promise = relay.testVoiceConfig(config);
    const requestId = sentRequestId(ws);
    const result = {
      success: true,
      audioBase64: "AQI=",
      audioSampleRate: 24000,
      audioEncoding: "pcm_s16le",
      transcript: "你好，豆包实时语音已就绪。",
    };
    ws.emit({ type: "voice_config_test_response", requestId, ...result });
    expect(JSON.parse(ws.sent[0])).toEqual({ type: "voice_config_test", requestId, config });
    await expect(promise).resolves.toEqual(result);
  });

  it("waits for matching session history responses", async () => {
    const { relay, ws } = createClient();
    const promise = relay.requestSessionHistory();
    const requestId = sentRequestId(ws);

    ws.emit({
      type: "session_history_response",
      requestId: "other-request",
      success: true,
      sessions: [{ id: "old", title: "old", projectDir: "/old", updatedAt: 1, provider: "claude" }],
    });
    ws.emit({
      type: "session_history_response",
      requestId,
      success: true,
      sessions: [{ id: "new", title: "new", projectDir: "/new", updatedAt: 2, provider: "claude" }],
    });

    await expect(promise).resolves.toEqual([
      { id: "new", title: "new", projectDir: "/new", updatedAt: 2, provider: "claude" },
    ]);
  });

  it("rejects an explicit session history scan failure instead of treating it as empty", async () => {
    const { relay, ws } = createClient();
    const promise = relay.requestSessionHistory();
    const requestId = sentRequestId(ws);

    ws.emit({
      type: "session_history_response",
      requestId,
      success: false,
      sessions: [],
      errorCode: "UNKNOWN",
      error: "历史会话扫描失败",
    });

    await expect(promise).rejects.toThrow("历史会话扫描失败");
  });

  it("rejects a history read failure instead of replacing the conversation with an empty page", async () => {
    const { relay, ws } = createClient();
    const request = relay.requestSessionMessagesPage("s1");
    ws.emit({
      type: "session_history_messages",
      requestId: sentRequestId(ws),
      sessionId: "s1",
      messages: [],
      hasMore: false,
      error: "消息加载失败",
    });
    await expect(request).rejects.toThrow("消息加载失败");
  });

  it("waits for matching session message responses", async () => {
    const { relay, ws } = createClient();
    const promise = relay.requestSessionMessages("s1");
    const requestId = sentRequestId(ws);

    ws.emit({
      type: "session_history_messages",
      requestId: "other-request",
      sessionId: "s1",
      messages: [{ role: "user", text: "wrong" }],
    });
    ws.emit({
      type: "session_history_messages",
      requestId,
      sessionId: "other-session",
      messages: [{ role: "user", text: "wrong session" }],
    });
    ws.emit({
      type: "session_history_messages",
      requestId,
      sessionId: "s1",
      messages: [{ role: "assistant", text: "hello" }],
    });

    await expect(promise).resolves.toEqual([{ role: "assistant", text: "hello" }]);
  });

  it("requests paginated session message pages", async () => {
    const { relay, ws } = createClient();
    const promise = relay.requestSessionMessagesPage("s1", { limit: 25, before: "b:2000" });
    const request = JSON.parse(ws.sent[0] ?? "{}") as {
      type?: string;
      limit?: number;
      before?: string;
      requestId?: string;
    };

    expect(request).toMatchObject({
      type: "session_messages_request",
      limit: 25,
      before: "b:2000",
    });

    ws.emit({
      type: "session_history_messages",
      requestId: request.requestId,
      sessionId: "s1",
      before: "b:2000",
      hasMore: true,
      nextBefore: "b:1200",
      messages: [{ role: "user", text: "older", cursor: "b:1500" }],
    });

    await expect(promise).resolves.toEqual({
      messages: [{ role: "user", text: "older", cursor: "b:1500" }],
      hasMore: true,
      nextBefore: "b:1200",
      before: "b:2000",
    });
  });

  it("waits for matching agent status snapshots", async () => {
    const { relay, ws } = createClient();
    const promise = relay.requestAgentStatuses("s1");
    const requestId = sentRequestId(ws);

    ws.emit({ type: "agent_status_response", requestId: "other-request", statuses: [] });
    ws.emit({
      type: "agent_status_response",
      requestId,
      statuses: [
        {
          sessionId: "s1",
          payload: {
            provider: "claude",
            phase: "thinking",
            seq: 1,
            updatedAt: 1760000000000,
          },
        },
      ],
    });

    await expect(promise).resolves.toEqual([
      {
        sessionId: "s1",
        payload: {
          provider: "claude",
          phase: "thinking",
          seq: 1,
          updatedAt: 1760000000000,
        },
      },
    ]);
  });

  it("matches native control responses by request and session, including server refusals", async () => {
    const { relay, ws } = createClient();
    const promise = relay.updateSessionModel("s1", "astra", "high");
    const requestId = sentRequestId(ws);
    expect(JSON.parse(ws.sent.at(-1)!)).toEqual({
      type: "session_model_update",
      requestId,
      sessionId: "s1",
      modelId: "astra",
      reasoningEffort: "high",
    });
    const controls = {
      models: [{ id: "astra", label: "Astra" }],
      currentModelId: "astra",
      canCompact: true,
    };
    const response = {
      type: "session_model_update_response",
      requestId,
      sessionId: "s1",
      success: true,
      controls,
    };
    ws.emit({ ...response, sessionId: "s2", success: false });
    ws.emit({ ...response, requestId: "stale", success: false });
    ws.emit(response);
    await expect(promise).resolves.toEqual(controls);
    const compact = relay.compactSession("s1");
    const compactId = sentRequestId(ws, 1);
    expect(JSON.parse(ws.sent.at(-1)!)).toEqual({
      type: "session_compact_request",
      requestId: compactId,
      sessionId: "s1",
    });
    ws.emit({
      type: "session_compact_response",
      requestId: compactId,
      sessionId: "s2",
      success: true,
    });
    ws.emit({
      type: "session_compact_response",
      requestId: compactId,
      sessionId: "s1",
      success: false,
      error: "会话正忙",
    });
    await expect(compact).rejects.toThrow("会话正忙");
  });

  it("waits for matching session resource snapshots", async () => {
    const { relay, ws } = createClient();
    const promise = relay.requestSessionResources("s1");
    const requestId = sentRequestId(ws);

    ws.emit({
      type: "session_resources_response",
      requestId: "other-request",
      sessionId: "s1",
      commands: [],
      groups: [],
    });
    ws.emit({
      type: "session_resources_response",
      requestId,
      sessionId: "other-session",
      commands: [],
      groups: [],
    });
    ws.emit({
      type: "session_resources_response",
      requestId,
      sessionId: "s1",
      commands: [{ name: "/review", description: "Review", source: "codex-skill" }],
      controls: { models: [], canCompact: true },
      groups: [{ path: "/tmp", entries: [{ name: "src", isDir: true }] }],
    });

    await expect(promise).resolves.toEqual({
      sessionId: "s1",
      commands: [{ name: "/review", description: "Review", source: "codex-skill" }],
      controls: { models: [], canCompact: true },
      groups: [{ path: "/tmp", entries: [{ name: "src", isDir: true }] }],
      error: undefined,
      errorCode: undefined,
    });
  });

  it("rejects pending request immediately when relay_error carries the same requestId", async () => {
    const { relay, ws } = createClient();
    const promise = relay.requestProxyList(60_000);
    const requestId = sentRequestId(ws);

    ws.emit({
      type: "relay_error",
      code: "INVALID_MESSAGE",
      message: "Message matches neither RelayControl nor MessageEnvelope",
      requestId,
    });

    // 不等 timeout, 立刻拒掉, 错误信息带上 relay 给的原因
    await expect(promise).rejects.toThrow(
      /Relay 服务器拒绝请求.*Message matches neither RelayControl nor MessageEnvelope/,
    );
  });

  it("ignores relay_error whose requestId does not match the pending request", async () => {
    vi.useFakeTimers();
    try {
      const { relay, ws } = createClient();
      const promise = relay.requestProxyList(100);
      sentRequestId(ws);

      ws.emit({
        type: "relay_error",
        code: "INVALID_MESSAGE",
        message: "for someone else",
        requestId: "unrelated-request",
      });

      const assertion = expect(promise).rejects.toThrow("请求开发机列表超时");
      await vi.advanceTimersByTimeAsync(100);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it("correlates concurrent session create responses by requestId", async () => {
    const { relay, ws } = createClient();
    const first = relay.createSession({
      kind: "agent",
      cwd: "/one",
      provider: "claude",
      mode: "pty",
    });
    const second = relay.createSession({
      kind: "agent",
      cwd: "/two",
      provider: "codex",
      mode: "pty",
    });
    const firstRequestId = sentRequestId(ws, 0);
    const secondRequestId = sentRequestId(ws, 1);

    ws.emit({
      type: "session_create_response",
      requestId: secondRequestId,
      success: true,
      sessionId: "second-session",
      cwd: "/two",
      lastActive: 2,
      kind: "agent",
      mode: "pty",
      provider: "codex",
      ptyOwner: "proxy-hosted",
    });
    ws.emit({
      type: "session_create_response",
      requestId: firstRequestId,
      success: true,
      sessionId: "first-session",
      cwd: "/one",
      lastActive: 1,
      kind: "agent",
      mode: "pty",
      provider: "claude",
      ptyOwner: "proxy-hosted",
    });

    await expect(first).resolves.toMatchObject({ sessionId: "first-session" });
    await expect(second).resolves.toMatchObject({ sessionId: "second-session" });
  });

  it("adds a QR-safe adaptive geometry to PTY session creation", async () => {
    const { relay, ws } = createClient();
    const promise = relay.createSession({
      kind: "agent",
      cwd: "/tmp/project",
      provider: "codex",
      mode: "pty",
    });
    const requestId = sentRequestId(ws);
    const sent = JSON.parse(ws.sent[0] ?? "{}") as {
      cols?: number;
      rows?: number;
    };

    expect(sent.cols).toBeGreaterThanOrEqual(80);
    expect(sent.rows).toBeGreaterThanOrEqual(24);

    ws.emit({
      type: "session_create_response",
      requestId,
      success: true,
      sessionId: "adaptive-session",
      cwd: "/tmp/project",
      lastActive: 1,
      kind: "agent",
      mode: "pty",
      provider: "codex",
      ptyOwner: "proxy-hosted",
    });
    await expect(promise).resolves.toMatchObject({ sessionId: "adaptive-session" });
  });

  it("does not add terminal geometry to JSON session creation", async () => {
    const { relay, ws } = createClient();
    const promise = relay.createSession({
      kind: "agent",
      cwd: "/tmp/project",
      provider: "claude",
      mode: "json",
    });
    const requestId = sentRequestId(ws);
    const sent = JSON.parse(ws.sent[0] ?? "{}") as {
      cols?: number;
      rows?: number;
    };

    expect(sent.cols).toBeUndefined();
    expect(sent.rows).toBeUndefined();

    ws.emit({
      type: "session_create_response",
      requestId,
      success: true,
      sessionId: "json-session",
      cwd: "/tmp/project",
      lastActive: 1,
      kind: "agent",
      mode: "json",
      provider: "claude",
    });
    await expect(promise).resolves.toMatchObject({ sessionId: "json-session" });
  });

  it("measures Web to Relay latency by requestId", async () => {
    const { relay, ws } = createClient();
    const promise = relay.measureWebRelayLatency();
    const requestId = sentRequestId(ws);

    expect(JSON.parse(ws.sent[0] ?? "{}")).toMatchObject({
      type: "latency_web_relay_ping",
      requestId,
    });

    ws.emit({ type: "latency_web_relay_pong", requestId });

    await expect(promise).resolves.toMatchObject({
      success: true,
      rttMs: expect.any(Number),
    });
  });

  it("measures Relay to proxy latency from relay response payload", async () => {
    const { relay, ws } = createClient();
    const promise = relay.measureRelayProxyLatency();
    const requestId = sentRequestId(ws);

    expect(JSON.parse(ws.sent[0] ?? "{}")).toMatchObject({
      type: "latency_relay_proxy_request",
      requestId,
    });

    ws.emit({
      type: "latency_relay_proxy_response",
      requestId,
      success: true,
      rttMs: 24.5,
    });

    await expect(promise).resolves.toEqual({
      success: true,
      rttMs: 24.5,
      error: undefined,
    });
  });

  it("measures Web to proxy latency by requestId", async () => {
    const { relay, ws } = createClient();
    const promise = relay.measureWebProxyLatency();
    const requestId = sentRequestId(ws);

    expect(JSON.parse(ws.sent[0] ?? "{}")).toMatchObject({
      type: "latency_web_proxy_ping",
      requestId,
    });

    ws.emit({ type: "latency_web_proxy_pong", requestId });

    await expect(promise).resolves.toMatchObject({
      success: true,
      rttMs: expect.any(Number),
    });
  });

  it("sends scoped session edits and ignores acknowledgements for other bindings", async () => {
    const { relay, ws } = createClient();
    const scope = restorePreviewScope(relay, ws);
    const change = {
      kind: "move_session",
      sessionId: "s1",
      destination: { kind: "pinned", side: "after" },
    } as const;
    const promise = relay.updateSessionLayout(scope, change);
    const requestId = sentRequestId(ws);
    expect(JSON.parse(ws.sent[0] ?? "{}")).toEqual({
      type: "session_layout_update",
      scope,
      requestId,
      change,
    });
    const response = {
      type: "session_layout_update_response",
      scope,
      requestId,
      success: true,
      revision: 2,
      layout: { pinnedSessionIds: ["s1"], groups: [], order: [] },
    };
    ws.emit({ ...response, revision: 99, scope: { ...scope, bindingId: "other" } });
    ws.emit(response);
    await expect(promise).resolves.toMatchObject(response);
    relay.clearBoundProxy();
    await expect(relay.updateSessionLayout(scope, change)).rejects.toThrow("开发机连接已切换");
    expect(ws.sent).toHaveLength(1);
  });

  it("requests scoped Web preview capability with explicit PATH refresh", async () => {
    const { relay, ws } = createClient();
    const scope = restorePreviewScope(relay, ws);
    const promise = relay.requestWebPreviewCapability(scope, true);
    const requestId = sentRequestId(ws);

    expect(JSON.parse(ws.sent[0] ?? "{}")).toEqual({
      type: "preview_capability_request",
      requestId,
      scope,
      refreshPath: true,
    });

    ws.emit({
      type: "preview_capability_response",
      requestId,
      scope,
      success: true,
      capability: {
        cloudflared: { available: true, command: "/opt/homebrew/bin/cloudflared" },
        cpolar: { available: false, error: "cpolar not found" },
      },
    });

    await expect(promise).resolves.toEqual({
      success: true,
      capability: {
        cloudflared: { available: true, command: "/opt/homebrew/bin/cloudflared" },
        cpolar: { available: false, error: "cpolar not found" },
      },
    });
  });

  it("returns strict capability failures and cancels scoped capability requests", async () => {
    const { relay, ws } = createClient();
    const scope = restorePreviewScope(relay, ws);
    const failed = relay.requestWebPreviewCapability(scope, false);
    const failedRequestId = sentRequestId(ws);
    expect(JSON.parse(ws.sent[0] ?? "{}")).toMatchObject({
      type: "preview_capability_request",
      scope,
      refreshPath: false,
    });
    ws.emit({
      type: "preview_capability_response",
      requestId: failedRequestId,
      scope,
      success: false,
      error: "detection failed",
      errorCode: "UNKNOWN",
    });
    await expect(failed).resolves.toEqual({
      success: false,
      error: "detection failed",
      errorCode: "UNKNOWN",
    });

    const abort = new AbortController();
    const cancelled = relay.requestWebPreviewCapability(scope, false, { signal: abort.signal });
    abort.abort();
    await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
  });

  it("requests Device preview capability with the same strict result contract", async () => {
    const { relay, ws } = createClient();
    const scope = restorePreviewScope(relay, ws);
    const promise = relay.requestDevicePreviewCapability(scope, false);
    const requestId = sentRequestId(ws);
    expect(JSON.parse(ws.sent[0] ?? "{}")).toEqual({
      type: "device_preview_capability_request",
      requestId,
      scope,
      refreshPath: false,
    });
    ws.emit({
      type: "device_preview_capability_response",
      requestId,
      scope,
      success: true,
      capability: {
        ios: {
          supported: true,
          available: true,
          interactive: true,
          command: "/usr/bin/xcrun",
        },
        android: {
          supported: true,
          available: false,
          interactive: false,
          error: "adb not found",
        },
      },
    });
    await expect(promise).resolves.toMatchObject({
      success: true,
      capability: { ios: { available: true } },
    });
  });

  it("inspects static previews in the active scope with request correlation", async () => {
    const { relay, ws } = createClient();
    const scope = restorePreviewScope(relay, ws);
    const promise = relay.inspectStaticWebPreview(scope, "/home/dev/site");
    const requestId = sentRequestId(ws);

    expect(JSON.parse(ws.sent[0] ?? "{}")).toEqual({
      type: "preview_static_inspect_request",
      requestId,
      scope,
      path: "/home/dev/site",
    });
    ws.emit({
      type: "preview_static_inspect_response",
      requestId: "other-request",
      scope,
      success: true,
      entryPath: "wrong.html",
      htmlEntries: ["wrong.html"],
    });
    ws.emit({
      type: "preview_static_inspect_response",
      requestId,
      scope,
      success: true,
      htmlEntries: ["home.html", "pages/docs.html"],
    });

    await expect(promise).resolves.toEqual({
      success: true,
      entryPath: undefined,
      htmlEntries: ["home.html", "pages/docs.html"],
    });
  });

  it("creates a web preview with a required operation id and echoes the matching ACK", async () => {
    const { relay, ws } = createClient();
    const scope = restorePreviewScope(relay, ws);
    const operationId = "web-create-operation-1";
    const promise = relay.createWebPreview(
      scope,
      { kind: "local", url: "http://localhost:5173/admin" },
      { tunnelProvider: "cloudflare", name: "Project docs", operationId },
    );
    const requestId = sentRequestId(ws);

    expect(JSON.parse(ws.sent[0] ?? "{}")).toEqual({
      type: "preview_create_request",
      requestId,
      scope,
      operationId,
      source: { kind: "local", url: "http://localhost:5173/admin" },
      tunnelProvider: "cloudflare",
      name: "Project docs",
    });
    ws.emit({
      type: "preview_create_response",
      requestId,
      scope: { ...scope, bindingId: `${scope.bindingId}-stale` },
      operationId,
      accepted: true,
      previewId: "stale-preview",
    });
    ws.emit({
      type: "preview_create_response",
      requestId,
      scope,
      operationId: "wrong-operation",
      accepted: true,
      previewId: "wrong-preview",
    });
    ws.emit({
      type: "preview_create_response",
      requestId,
      scope,
      operationId,
      accepted: true,
      previewId: "preview-1",
    });

    await expect(promise).resolves.toEqual({
      operationId,
      accepted: true,
      previewId: "preview-1",
    });
  });

  it("preserves a caller operation id for an idempotent web preview retry", async () => {
    const { relay, ws } = createClient();
    const scope = restorePreviewScope(relay, ws);
    const operationId = "preview-operation-cpolar-stable";
    const promise = relay.createWebPreview(
      scope,
      { kind: "local", url: "http://localhost:4173" },
      { tunnelProvider: "cpolar", operationId },
    );
    const requestId = sentRequestId(ws);

    expect(JSON.parse(ws.sent[0] ?? "{}")).toEqual({
      type: "preview_create_request",
      requestId,
      scope,
      operationId,
      source: { kind: "local", url: "http://localhost:4173" },
      tunnelProvider: "cpolar",
    });
    ws.emit({
      type: "preview_create_response",
      requestId,
      scope,
      operationId,
      accepted: true,
      previewId: "preview-stable",
    });

    await expect(promise).resolves.toMatchObject({
      operationId,
      accepted: true,
      previewId: "preview-stable",
    });
  });

  it("renames a web preview only from the matching operation response", async () => {
    const { relay, ws } = createClient();
    const scope = restorePreviewScope(relay, ws);
    const operationId = "web-rename-operation-1";
    const promise = relay.renameWebPreview(scope, "preview-1", "Project docs", { operationId });
    const requestId = sentRequestId(ws);

    expect(JSON.parse(ws.sent[0] ?? "{}")).toEqual({
      type: "preview_rename_request",
      requestId,
      scope,
      operationId,
      previewId: "preview-1",
      name: "Project docs",
    });
    ws.emit({
      type: "preview_rename_response",
      requestId,
      scope,
      operationId: "wrong-operation",
      previewId: "preview-1",
      success: true,
    });
    ws.emit({
      type: "preview_rename_response",
      requestId,
      scope,
      operationId,
      previewId: "preview-1",
      success: true,
    });

    await expect(promise).resolves.toEqual({
      operationId,
      previewId: "preview-1",
      success: true,
    });
  });

  it("creates and renames a device preview with scope and operation correlation", async () => {
    const { relay, ws } = createClient();
    const scope = restorePreviewScope(relay, ws);
    const createOperationId = "device-create-operation-1";
    const createPromise = relay.createDevicePreview(scope, "emulator-5554", {
      name: "Pixel checkout",
      operationId: createOperationId,
    });
    const createRequestId = sentRequestId(ws);

    expect(JSON.parse(ws.sent[0] ?? "{}")).toEqual({
      type: "device_preview_create_request",
      requestId: createRequestId,
      scope,
      operationId: createOperationId,
      targetId: "emulator-5554",
      name: "Pixel checkout",
    });
    ws.emit({
      type: "device_preview_create_response",
      requestId: createRequestId,
      scope,
      operationId: "wrong-operation",
      accepted: true,
      previewId: "wrong-preview",
    });
    ws.emit({
      type: "device_preview_create_response",
      requestId: createRequestId,
      scope,
      operationId: createOperationId,
      accepted: true,
      previewId: "device-preview-1",
    });
    await expect(createPromise).resolves.toMatchObject({
      operationId: createOperationId,
      accepted: true,
      previewId: "device-preview-1",
    });

    const renameOperationId = "device-rename-operation-1";
    const renamePromise = relay.renameDevicePreview(scope, "device-preview-1", "Checkout phone", {
      operationId: renameOperationId,
    });
    const renameRequestId = sentRequestId(ws, 1);
    expect(JSON.parse(ws.sent[1] ?? "{}")).toEqual({
      type: "device_preview_rename_request",
      requestId: renameRequestId,
      scope,
      operationId: renameOperationId,
      previewId: "device-preview-1",
      name: "Checkout phone",
    });
    ws.emit({
      type: "device_preview_rename_response",
      requestId: renameRequestId,
      scope,
      operationId: "wrong-operation",
      previewId: "device-preview-1",
      success: true,
    });
    ws.emit({
      type: "device_preview_rename_response",
      requestId: renameRequestId,
      scope,
      operationId: renameOperationId,
      previewId: "device-preview-1",
      success: true,
    });
    await expect(renamePromise).resolves.toEqual({
      operationId: renameOperationId,
      previewId: "device-preview-1",
      success: true,
    });
  });

  it("loads and mutates web previews through scoped, operation-correlated messages", async () => {
    const { relay, ws } = createClient();
    const scope = restorePreviewScope(relay, ws);
    const listPromise = relay.requestWebPreviewList(scope);
    const listRequestId = sentRequestId(ws);
    expect(JSON.parse(ws.sent[0] ?? "{}")).toEqual({
      type: "preview_list_request",
      requestId: listRequestId,
      scope,
    });
    ws.emit({
      type: "preview_list_response",
      requestId: listRequestId,
      scope,
      epoch: "epoch-a",
      revision: 3,
      previews: [],
    });
    await expect(listPromise).resolves.toEqual({
      epoch: "epoch-a",
      revision: 3,
      previews: [],
    });

    const reconnectOperationId = "web-reconnect-operation-1";
    const reconnectPromise = relay.reconnectWebPreview(scope, "preview-1", {
      operationId: reconnectOperationId,
    });
    const reconnectRequestId = sentRequestId(ws, 1);
    expect(JSON.parse(ws.sent[1] ?? "{}")).toEqual({
      type: "preview_reconnect_request",
      requestId: reconnectRequestId,
      scope,
      operationId: reconnectOperationId,
      previewId: "preview-1",
    });
    ws.emit({
      type: "preview_reconnect_response",
      requestId: reconnectRequestId,
      scope,
      operationId: "wrong-operation",
      previewId: "preview-1",
      success: true,
    });
    ws.emit({
      type: "preview_reconnect_response",
      requestId: reconnectRequestId,
      scope,
      operationId: reconnectOperationId,
      previewId: "preview-1",
      success: true,
    });
    await expect(reconnectPromise).resolves.toEqual({
      operationId: reconnectOperationId,
      previewId: "preview-1",
      success: true,
    });

    const closeOperationId = "web-close-operation-1";
    const closePromise = relay.closeWebPreview(scope, "preview-1", {
      operationId: closeOperationId,
    });
    const closeRequestId = sentRequestId(ws, 2);
    expect(JSON.parse(ws.sent[2] ?? "{}")).toEqual({
      type: "preview_close_request",
      requestId: closeRequestId,
      scope,
      operationId: closeOperationId,
      previewId: "preview-1",
    });
    ws.emit({
      type: "preview_close_response",
      requestId: closeRequestId,
      scope,
      operationId: "wrong-operation",
      previewId: "preview-1",
      success: true,
    });
    ws.emit({
      type: "preview_close_response",
      requestId: closeRequestId,
      scope,
      operationId: closeOperationId,
      previewId: "preview-1",
      success: true,
    });
    await expect(closePromise).resolves.toEqual({
      operationId: closeOperationId,
      previewId: "preview-1",
      success: true,
    });
  });

  it("loads and mutates device previews through scoped, operation-correlated messages", async () => {
    const { relay, ws } = createClient();
    const scope = restorePreviewScope(relay, ws);
    const listPromise = relay.requestDevicePreviewList(scope);
    const listRequestId = sentRequestId(ws);
    expect(JSON.parse(ws.sent[0] ?? "{}")).toEqual({
      type: "device_preview_list_request",
      requestId: listRequestId,
      scope,
    });
    ws.emit({
      type: "device_preview_list_response",
      requestId: listRequestId,
      scope,
      epoch: "device-epoch-a",
      revision: 3,
      previews: [],
    });
    await expect(listPromise).resolves.toEqual({
      epoch: "device-epoch-a",
      revision: 3,
      previews: [],
    });

    const reconnectOperationId = "device-reconnect-operation-1";
    const reconnectPromise = relay.reconnectDevicePreview(scope, "device-preview-1", {
      operationId: reconnectOperationId,
    });
    const reconnectRequestId = sentRequestId(ws, 1);
    expect(JSON.parse(ws.sent[1] ?? "{}")).toEqual({
      type: "device_preview_reconnect_request",
      requestId: reconnectRequestId,
      scope,
      operationId: reconnectOperationId,
      previewId: "device-preview-1",
    });
    ws.emit({
      type: "device_preview_reconnect_response",
      requestId: reconnectRequestId,
      scope,
      operationId: "wrong-operation",
      previewId: "device-preview-1",
      success: true,
    });
    ws.emit({
      type: "device_preview_reconnect_response",
      requestId: reconnectRequestId,
      scope,
      operationId: reconnectOperationId,
      previewId: "device-preview-1",
      success: true,
    });
    await expect(reconnectPromise).resolves.toEqual({
      operationId: reconnectOperationId,
      previewId: "device-preview-1",
      success: true,
    });

    const closeOperationId = "device-close-operation-1";
    const closePromise = relay.closeDevicePreview(scope, "device-preview-1", {
      operationId: closeOperationId,
    });
    const closeRequestId = sentRequestId(ws, 2);
    expect(JSON.parse(ws.sent[2] ?? "{}")).toEqual({
      type: "device_preview_close_request",
      requestId: closeRequestId,
      scope,
      operationId: closeOperationId,
      previewId: "device-preview-1",
    });
    ws.emit({
      type: "device_preview_close_response",
      requestId: closeRequestId,
      scope,
      operationId: "wrong-operation",
      previewId: "device-preview-1",
      success: true,
    });
    ws.emit({
      type: "device_preview_close_response",
      requestId: closeRequestId,
      scope,
      operationId: closeOperationId,
      previewId: "device-preview-1",
      success: true,
    });
    await expect(closePromise).resolves.toEqual({
      operationId: closeOperationId,
      previewId: "device-preview-1",
      success: true,
    });
  });

  it("sends shutdown only to the selected preview and matches its shutdown response", async () => {
    const { relay, ws } = createClient();
    const scope = restorePreviewScope(relay, ws);
    const result = relay.shutdownDevicePreview(scope, "device-1", { operationId: "shutdown-1" });
    const ids = {
      requestId: sentRequestId(ws),
      scope,
      operationId: "shutdown-1",
      previewId: "device-1",
    };
    expect(JSON.parse(ws.sent[0] ?? "{}")).toEqual({
      type: "device_preview_shutdown_request",
      ...ids,
    });
    ws.emit({ type: "device_preview_close_response", ...ids, success: true });
    ws.emit({
      type: "device_preview_shutdown_response",
      ...ids,
      success: true,
      previewId: "other",
    });
    ws.emit({
      type: "device_preview_shutdown_response",
      ...ids,
      success: false,
      error: "Simulator unavailable",
      errorCode: "UNKNOWN",
    });
    await expect(result).resolves.toEqual({
      operationId: "shutdown-1",
      previewId: "device-1",
      success: false,
      error: "Simulator unavailable",
      errorCode: "UNKNOWN",
    });
  });

  it("scopes Device Preview stream, input, and control traffic to one binding", async () => {
    const { relay, ws } = createClient();
    const scope = restorePreviewScope(relay, ws);
    const signal = new AbortController().signal;
    const streamPromise = relay.requestDevicePreviewStream(
      scope,
      "device-preview-1",
      { format: "jpeg", maxFps: 15 },
      { timeoutMs: 500, signal },
    );
    const streamRequestId = sentRequestId(ws);
    expect(JSON.parse(ws.sent[0] ?? "{}")).toEqual({
      type: "device_preview_stream_url_request",
      requestId: streamRequestId,
      scope,
      previewId: "device-preview-1",
      profile: { format: "jpeg", maxFps: 15 },
    });
    ws.emit({
      type: "device_preview_stream_url_response",
      requestId: streamRequestId,
      scope,
      previewId: "device-preview-1",
      success: true,
      url: "/api/device-preview-streams/token-1",
      leaseId: "lease-1",
      expiresAt: Date.now() + 20_000,
      controlMode: "controller",
      grantEpoch: 1,
    });
    await expect(streamPromise).resolves.toMatchObject({ success: true, leaseId: "lease-1" });

    const inputPromise = relay.sendDevicePreviewInput(
      scope,
      "lease-1",
      { kind: "button", button: "home" },
      { grantEpoch: 1, timeoutMs: 500, signal },
    );
    expect(JSON.parse(ws.sent[1] ?? "{}")).toEqual({
      type: "device_preview_input",
      grantEpoch: 1,
      scope,
      leaseId: "lease-1",
      inputSeq: 1,
      input: { kind: "button", button: "home" },
    });
    ws.emit({
      type: "device_preview_input_ack",
      grantEpoch: 1,
      scope,
      leaseId: "lease-1",
      inputSeq: 1,
      success: true,
    });
    await expect(inputPromise).resolves.toMatchObject({ success: true, leaseId: "lease-1" });

    const claimPromise = relay.claimDevicePreviewControl(scope, "lease-1", {
      timeoutMs: 500,
      signal,
    });
    const claimRequestId = sentRequestId(ws, 2);
    expect(JSON.parse(ws.sent[2] ?? "{}")).toEqual({
      type: "device_preview_control_claim_request",
      requestId: claimRequestId,
      scope,
      leaseId: "lease-1",
    });
    ws.emit({
      type: "device_preview_control_claim_response",
      requestId: claimRequestId,
      scope,
      leaseId: "lease-1",
      success: true,
      controlMode: "controller",
      grantEpoch: 1,
    });
    await expect(claimPromise).resolves.toMatchObject({
      success: true,
      controlMode: "controller",
      grantEpoch: 1,
    });
  });

  it("rejects all Device Preview data-plane calls from an obsolete binding", async () => {
    const { relay, ws } = createClient();
    const oldScope = restorePreviewScope(relay, ws, "proxy-a", "binding-a-1");
    restorePreviewScope(relay, ws, "proxy-a", "binding-a-2");
    const signal = new AbortController().signal;

    await expect(
      relay.requestDevicePreviewStream(
        oldScope,
        "device-preview-1",
        { format: "jpeg" },
        { signal },
      ),
    ).rejects.toThrow("预览上下文已失效");
    await expect(
      relay.sendDevicePreviewInput(
        oldScope,
        "lease-1",
        { kind: "button", button: "home" },
        { grantEpoch: 1, signal },
      ),
    ).rejects.toThrow("预览上下文已失效");
    await expect(relay.claimDevicePreviewControl(oldScope, "lease-1", { signal })).rejects.toThrow(
      "预览上下文已失效",
    );
    expect(ws.sent).toEqual([]);
  });

  it("cancels a pending Device Preview stream URL request", async () => {
    const { relay, ws } = createClient();
    const scope = restorePreviewScope(relay, ws);
    const abort = new AbortController();
    const pending = relay.requestDevicePreviewStream(
      scope,
      "device-preview-1",
      { format: "jpeg" },
      { signal: abort.signal },
    );
    expect(ws.sent).toHaveLength(1);

    abort.abort();

    await expect(pending).rejects.toMatchObject({ name: "AbortError", message: "请求已取消" });
  });

  it("rejects an obsolete binding after A -> B -> A and sends only the current scope", async () => {
    const { relay, ws } = createClient();
    const oldAScope = restorePreviewScope(relay, ws, "proxy-a", "binding-a-1");
    restorePreviewScope(relay, ws, "proxy-b", "binding-b-1");
    const currentAScope = restorePreviewScope(relay, ws, "proxy-a", "binding-a-2");

    await expect(relay.requestWebPreviewList(oldAScope)).rejects.toThrow("预览上下文已失效");
    expect(ws.sent).toEqual([]);

    const promise = relay.requestWebPreviewList(currentAScope);
    const requestId = sentRequestId(ws);
    expect(JSON.parse(ws.sent[0] ?? "{}")).toEqual({
      type: "preview_list_request",
      requestId,
      scope: { proxyId: "proxy-a", bindingId: "binding-a-2" },
    });
    ws.emit({
      type: "preview_list_response",
      requestId,
      scope: currentAScope,
      epoch: "current-a",
      revision: 1,
      previews: [],
    });
    await expect(promise).resolves.toMatchObject({ epoch: "current-a", revision: 1 });
  });

  it("cancels an in-flight scoped preview request with AbortSignal", async () => {
    const { relay, ws } = createClient();
    const scope = restorePreviewScope(relay, ws);
    const controller = new AbortController();
    const cancelled = relay.requestWebPreviewList(scope, { signal: controller.signal });
    const cancelledRequestId = sentRequestId(ws);

    controller.abort();
    await expect(cancelled).rejects.toMatchObject({ name: "AbortError", message: "请求已取消" });

    ws.emit({
      type: "preview_list_response",
      requestId: cancelledRequestId,
      scope,
      epoch: "stale",
      revision: 99,
      previews: [],
    });
    const current = relay.requestWebPreviewList(scope);
    const currentRequestId = sentRequestId(ws, 1);
    ws.emit({
      type: "preview_list_response",
      requestId: currentRequestId,
      scope,
      epoch: "current",
      revision: 1,
      previews: [],
    });
    await expect(current).resolves.toMatchObject({ epoch: "current", revision: 1 });
  });
});
