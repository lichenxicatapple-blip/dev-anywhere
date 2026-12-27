import { afterEach, describe, expect, it, vi } from "vitest";
import { HookRegistry } from "#src/serve/hook-registry.js";
import { HookServer, type AuthenticatedHookEvent } from "#src/serve/hook-server.js";
import { PermissionBroker } from "#src/serve/permission-broker.js";

const servers: HookServer[] = [];

async function createTestServer(
  onEvent?: (event: AuthenticatedHookEvent) => void,
  options?: { isSessionActive?: (sessionId: string) => boolean },
) {
  const registry = new HookRegistry();
  const permissionBroker = new PermissionBroker();
  const server = new HookServer({
    port: 0,
    registry,
    permissionBroker,
    isSessionActive: options?.isSessionActive,
    onEvent,
  });
  await server.start();
  servers.push(server);
  const port = server.getListeningPort();
  if (!port) throw new Error("Hook test server did not expose a port");
  return { server, registry, permissionBroker, url: `http://127.0.0.1:${port}/hook` };
}

async function waitForPendingPermission(
  permissionBroker: PermissionBroker,
  sessionId: string,
): Promise<void> {
  await vi.waitFor(() => expect(permissionBroker.listSession(sessionId)).toHaveLength(1));
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

describe("HookServer", () => {
  it("settles in-flight hook approvals when closing without discarding CLI credentials", async () => {
    const { server, registry, permissionBroker, url } = await createTestServer();
    const credentials = registry.registerSession("live-cli", "claude");
    const response = fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${credentials.token}`, "content-type": "application/json" },
      body: JSON.stringify({
        ...credentials,
        token: undefined,
        event: "PermissionRequest",
        requestId: "before-restart",
        payload: {},
      }),
    });
    await waitForPendingPermission(permissionBroker, "live-cli");
    await server.close();
    expect((await (await response).json()).hookSpecificOutput.decision.behavior).toBe("deny");
    expect(permissionBroker.listSession("live-cli")).toEqual([]);
    expect(registry.verify(credentials)).not.toBeNull();
  });
  it("accepts authenticated provider hook events", async () => {
    const events: AuthenticatedHookEvent[] = [];
    const { registry, url } = await createTestServer((event) => events.push(event));
    const credentials = registry.registerSession("s1", "claude");

    const response = await fetch(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${credentials.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        sessionId: credentials.sessionId,
        provider: credentials.provider,
        marker: credentials.marker,
        event: "SessionStart",
        payload: { cwd: "/tmp/project" },
      }),
    });

    await expect(response.text()).resolves.toBe("");
    expect(response.status).toBe(200);
    expect(events).toEqual([
      {
        sessionId: "s1",
        provider: "claude",
        event: "SessionStart",
        payload: { cwd: "/tmp/project" },
      },
    ]);
  });

  it("rejects hook events with invalid credentials", async () => {
    const { registry, url } = await createTestServer();
    const credentials = registry.registerSession("s1", "claude");

    const response = await fetch(url, {
      method: "POST",
      headers: {
        authorization: "Bearer wrong",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        sessionId: credentials.sessionId,
        provider: credentials.provider,
        marker: credentials.marker,
        event: "SessionStart",
      }),
    });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: "invalid_hook_credentials" });
  });

  it("acknowledges hooks for inactive preserved sessions without forwarding events", async () => {
    const events: AuthenticatedHookEvent[] = [];
    const { registry, url } = await createTestServer((event) => events.push(event), {
      isSessionActive: () => false,
    });
    const credentials = registry.registerSession("s1", "claude");

    const response = await fetch(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${credentials.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        sessionId: credentials.sessionId,
        provider: credentials.provider,
        marker: credentials.marker,
        event: "SessionStart",
        payload: { cwd: "/tmp/project" },
      }),
    });

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe("");
    expect(events).toEqual([]);
  });

  it("registers a PermissionRequest before notifying the UI and keeps both ids", async () => {
    const seen = vi.fn();
    const { registry, permissionBroker, url } = await createTestServer((event) =>
      seen(permissionBroker.get(event.requestId!)?.toolCallId),
    );
    const credentials = registry.registerSession("s1", "claude");

    const responsePromise = fetch(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${credentials.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        sessionId: credentials.sessionId,
        provider: credentials.provider,
        marker: credentials.marker,
        event: "PermissionRequest",
        requestId: "req-1",
        payload: { tool_use_id: "real-call", toolName: "Bash", input: { command: "pwd" } },
      }),
    });

    await waitForPendingPermission(permissionBroker, "s1");
    expect(permissionBroker.listSession("s1")).toHaveLength(1);
    expect(seen).toHaveBeenCalledWith("real-call");
    expect(permissionBroker.resolve("req-1", { behavior: "allow" })).toBe(true);

    const response = await responsePromise;
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: { behavior: "allow" },
      },
    });
  });

  it("observes Claude PreToolUse without overriding the native permission mode", async () => {
    const events: AuthenticatedHookEvent[] = [];
    const { registry, permissionBroker, url } = await createTestServer((event) =>
      events.push(event),
    );
    const credentials = registry.registerSession("s1", "claude");

    const response = await fetch(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${credentials.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        sessionId: credentials.sessionId,
        provider: credentials.provider,
        marker: credentials.marker,
        event: "PreToolUse",
        payload: {
          tool_name: "Bash",
          tool_input: { command: "pwd" },
          tool_use_id: "toolu-1",
        },
      }),
    });

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe("");
    expect(permissionBroker.listSession("s1")).toHaveLength(0);
    expect(events).toMatchObject([
      {
        sessionId: "s1",
        provider: "claude",
        event: "PreToolUse",
        requestId: "toolu-1",
      },
    ]);
  });

  it("returns empty stdout for neutral Codex PreToolUse hooks", async () => {
    const events: AuthenticatedHookEvent[] = [];
    const { registry, permissionBroker, url } = await createTestServer((event) =>
      events.push(event),
    );
    const credentials = registry.registerSession("s1", "codex");

    const response = await fetch(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${credentials.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        sessionId: credentials.sessionId,
        provider: credentials.provider,
        marker: credentials.marker,
        event: "PreToolUse",
        payload: {
          tool_name: "shell",
          tool_input: { command: "pwd" },
          tool_use_id: "call-1",
        },
      }),
    });

    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe("");
    expect(permissionBroker.listSession("s1")).toHaveLength(0);
    expect(events).toMatchObject([
      {
        sessionId: "s1",
        provider: "codex",
        event: "PreToolUse",
        requestId: "call-1",
      },
    ]);
  });

  it("returns empty stdout for neutral Claude lifecycle hooks", async () => {
    const events: AuthenticatedHookEvent[] = [];
    const { registry, url } = await createTestServer((event) => events.push(event));
    const credentials = registry.registerSession("s1", "claude");

    for (const event of ["SessionStart", "UserPromptSubmit", "Stop"]) {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${credentials.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          sessionId: credentials.sessionId,
          provider: credentials.provider,
          marker: credentials.marker,
          event,
          payload: { hook_event_name: event },
        }),
      });

      expect(response.status).toBe(200);
      await expect(response.text()).resolves.toBe("");
    }

    expect(events.map((event) => event.event)).toEqual([
      "SessionStart",
      "UserPromptSubmit",
      "Stop",
    ]);
  });
  it.each(["answered", "skipped", "malformed"] as const)(
    "passes only provider decision fields through the Claude permission hook (%s)",
    async (scenario) => {
      const events: AuthenticatedHookEvent[] = [];
      const { registry, permissionBroker, url } = await createTestServer((event) =>
        events.push(event),
      );
      const { token, sessionId, provider, marker } = registry.registerSession("s", "claude");
      const input =
        scenario === "malformed"
          ? { questions: [{ question: "Color?", options: [] }] }
          : {
              questions: [
                {
                  question: "Color?",
                  header: "Theme",
                  options: [{ label: "Indigo" }, { label: "Amber" }],
                },
              ],
            };
      const response = fetch(url, {
        method: "POST",
        headers: { authorization: "Bearer " + token, "content-type": "application/json" },
        body: JSON.stringify({
          sessionId,
          provider,
          marker,
          event: "PermissionRequest",
          requestId: "ask",
          payload: { tool_name: "AskUserQuestion", tool_use_id: "toolu-ask", tool_input: input },
        }),
      });
      await waitForPendingPermission(permissionBroker, "s");
      const prompt = permissionBroker.get("ask")?.cursorPrompt;
      if (scenario === "malformed") expect(prompt).toBeUndefined();
      else
        expect(prompt).toMatchObject({
          type: "ask_question",
          toolCallId: "toolu-ask",
          questions: [{ id: "q-0", prompt: "Color?", allowOther: true }],
        });
      expect(events[0].cursorPrompt).toEqual(prompt);
      permissionBroker.resolve("ask", {
        behavior: scenario === "skipped" ? "deny" : "allow",
        remember: true,
        optionId: "native",
        cursorAnswer: {
          type: "ask_question",
          outcome: scenario === "skipped" ? "skipped" : "answered",
          answers: [{ questionId: "q-0", selectedOptionIds: [], freeText: " Violet " }],
        },
      });
      const decision =
        scenario === "malformed"
          ? { behavior: "allow" }
          : scenario === "skipped"
            ? { behavior: "deny", message: "User skipped the question." }
            : { behavior: "allow", updatedInput: { ...input, answers: { "Color?": "Violet" } } };
      await expect((await response).json()).resolves.toEqual({
        hookSpecificOutput: { hookEventName: "PermissionRequest", decision },
      });
    },
  );
});
