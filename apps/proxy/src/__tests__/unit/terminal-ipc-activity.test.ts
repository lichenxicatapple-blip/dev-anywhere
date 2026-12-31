import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  decodeBinaryFrame,
  providerValues,
  ptyOwnerValues,
  SessionState,
  type PtySemanticState,
} from "@dev-anywhere/shared";
import {
  encodeBinaryIpcFrame,
  serializeIpc,
  TERMINAL_IPC_PROTOCOL_VERSION,
} from "#src/ipc/ipc-protocol.js";
import { getSeqCounterFor, disposeSeqCounter } from "#src/common/seq-counter.js";
import { PtySemanticTracker } from "#src/common/pty-semantic-tracker.js";
import { AgentStatusRegistry } from "#src/serve/agent-status-registry.js";
import { HookEventRouter } from "#src/serve/hook-event-router.js";
import { HookRegistry } from "#src/serve/hook-registry.js";
import { RelayInputHandlers } from "#src/serve/relay-input-handlers.js";
import { handleTerminalConnection } from "#src/serve/terminal-ipc.js";
import { SessionManager } from "#src/serve/session-manager.js";
import {
  createJsonObserverFake,
  createWorkerRegistryFake,
  createWritableSocketFake,
} from "./test-fakes.js";

// Captured Codex quota-footer repaint (weekly remaining changed from 80 to 79).
// This fixture contains only terminal controls and the displayed quota number.
const QUOTA_REDRAW = Buffer.from(
  "\x1b[?2026h\x1b[?25l\x1b[27;80H\x1b[38;2;233;144;169;49m79\x1b[39m\x1b[49m\x1b[0m\x1b[25;3H\x1b[?25h\x1b[?2026l",
);
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const agentCases = providerValues.flatMap((provider) =>
  ptyOwnerValues.map((ptyOwner) => ({ kind: "agent" as const, provider, ptyOwner })),
);
type HarnessIdentity =
  | (typeof agentCases)[number]
  | { kind: "terminal"; provider: "claude"; ptyOwner: "proxy-hosted" };

describe("terminal IPC activity timestamps", () => {
  let now: number;
  const cleanups: Array<() => Promise<void>> = [];

  beforeEach(() => {
    now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
  });

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) await cleanup();
    vi.restoreAllMocks();
  });

  async function connect(identity: HarnessIdentity, reconnectDuringHook = false) {
    const dir = mkdtempSync(join(tmpdir(), "terminal-ipc-activity-"));
    const persistPath = join(dir, "sessions.json");
    const manager = new SessionManager({
      persistPath,
      historyMetadataPath: join(dir, "history.json"),
      allowSessionRuntimeHandover: { terminal: true, worker: true },
    });
    const session = manager.claimPtySession({
      ...identity,
      cwd: dir,
      pid: process.pid,
    }).session;
    const socket = new Duplex({
      read() {},
      write(_chunk, _encoding, done) {
        done();
      },
    }) as unknown as Socket;
    const terminalSockets = new Map<string, Socket>();
    const attachHub = {
      consumeSnapshot: vi.fn((msg: { requestId: string }) => msg.requestId === "local-only"),
      onPtyOutput: vi.fn(),
      closeSession: vi.fn(),
    };
    const relay = {
      sendRaw: vi.fn(),
      sendBinary: vi.fn(),
      sendEnvelope: vi.fn(),
      getStatus: () => ({ connected: true }),
    };
    getSeqCounterFor(session.id, dir);
    const hookEventRouter = new HookEventRouter({
      relayConnection: relay as never,
      agentStatusRegistry: new AgentStatusRegistry(),
      changeSessionState: (id, next) => manager.updateState(id, next),
      getSessionMode: () => "pty",
    });
    cleanups.push(async () => {
      disposeSeqCounter(session.id);
      socket.destroy();
      await tick();
      manager.stopReaper();
      rmSync(dir, { recursive: true, force: true });
    });
    if (reconnectDuringHook) {
      hookEventRouter.handle({
        sessionId: session.id,
        provider: "cursor",
        event: "PreToolUse",
        payload: {},
      });
      manager.releasePtyBinding(session.id, session.pid);
      relay.sendRaw.mockClear();
    }
    handleTerminalConnection(
      socket,
      {
        attachHub,
        sessionManager: manager,
        terminalSockets,
        terminalClaims: new Map(),
        terminalSubscriptionBacklog: { take: () => [], delete: vi.fn() },
        relayConnection: relay,
        permissionBroker: { listSession: () => [] },
        hookEventRouter,
        hookRegistry: new HookRegistry(),
        createHookContext: () => undefined,
        emitAgentStatus: vi.fn(),
        updateTerminalCwd: () => false,
        resolveInterruptedApprovals: vi.fn(),
      } as never,
      {
        clientKind: identity.ptyOwner === "local-terminal" ? "local-terminal" : "terminal-worker",
        sessionId: session.id,
      },
    );
    socket.push(
      serializeIpc({
        type: "session_create_request",
        protocolVersion: TERMINAL_IPC_PROTOCOL_VERSION,
        mode: "pty",
        ...(identity.kind === "terminal"
          ? { kind: "terminal" as const, provider: "claude" as const }
          : { kind: "agent" as const, provider: identity.provider }),
        cwd: session.cwd,
        pid: session.pid,
        sessionId: session.id,
      }),
    );
    socket.push(serializeIpc({ type: "pty_register", sessionId: session.id, pid: session.pid }));
    await tick();
    expect(terminalSockets.get(session.id)).toBe(socket);
    const registration = relay.sendRaw.mock.calls.map(([raw]) => JSON.parse(raw));
    relay.sendEnvelope.mockClear();
    relay.sendRaw.mockClear();

    let sequence = 0;
    return {
      session: manager.getSession(session.id)!,
      registration,
      manager,
      attachHub,
      socket,
      relay,
      hookEventRouter,
      persistedUpdatedAt: () =>
        JSON.parse(readFileSync(persistPath, "utf8"))[0].updatedAt as number,
      async output(data: Buffer) {
        const outputSeq = ++sequence;
        socket.push(encodeBinaryIpcFrame(session.id, data, outputSeq));
        await tick();
        const forwarded = decodeBinaryFrame(relay.sendBinary.mock.lastCall![0]);
        expect(forwarded).toEqual({ sessionId: session.id, outputSeq, data: new Uint8Array(data) });
      },
      async semantic(
        state: PtySemanticState,
        seq = ++sequence,
        source?: "authoritative" | "idle_timeout",
      ) {
        socket.push(
          serializeIpc({
            type: "pty_semantic_event",
            sessionId: session.id,
            state,
            seq,
            source,
          }),
        );
        await tick();
      },
    };
  }

  it.each(ptyOwnerValues)(
    "honors explicit completion without Stop but filters legacy and timed-out guesses (%s)",
    async (ptyOwner) => {
      const h = await connect({ kind: "agent", provider: "claude", ptyOwner });
      const sessionId = h.session.id;
      const start = () =>
        h.hookEventRouter.handle({
          sessionId,
          provider: "claude",
          event: "PreToolUse",
          payload: {},
        });
      start();
      h.relay.sendRaw.mockClear();
      await h.semantic("turn_complete");
      await h.semantic("turn_complete", 2, "idle_timeout");
      expect(h.session.state).toBe(SessionState.WORKING);
      expect(h.hookEventRouter.isHookTurnActive(sessionId)).toBe(true);
      expect(h.relay.sendRaw).not.toHaveBeenCalled();

      await h.semantic("turn_complete", 3, "authoritative");
      expect(h.session.state).toBe(SessionState.IDLE);
      expect(h.hookEventRouter.isHookTurnActive(sessionId)).toBe(false);
      const states = h.relay.sendRaw.mock.calls
        .map(([raw]) => JSON.parse(raw))
        .filter((msg) => msg.type === "pty_state");
      expect(states).toEqual([
        {
          type: "pty_state",
          sessionId,
          payload: { state: "turn_complete", seq: expect.any(Number) },
        },
      ]);
      await h.semantic("working", 4);
      await h.semantic("turn_complete", 5, "idle_timeout");
      expect(h.session.state).toBe(SessionState.IDLE);
      start();
      await h.semantic("turn_complete", 6, "idle_timeout");
      expect(h.session.state).toBe(SessionState.WORKING);
    },
  );

  it("recovers a silent Claude turn after Esc, unless another hook confirms continued work", async () => {
    const h = await connect({ kind: "agent", provider: "claude", ptyOwner: "proxy-hosted" });
    const sessionId = h.session.id;
    const hook = (event: string) =>
      h.hookEventRouter.handle({ sessionId, provider: "claude", event, payload: {} });
    let seq = 0;
    const tracker = new PtySemanticTracker(
      "claude",
      (state, meta) => {
        h.socket.push(
          serializeIpc({ type: "pty_semantic_event", sessionId, state, seq: ++seq, ...meta }),
        );
      },
      vi.fn(),
    );
    const terminal = createWritableSocketFake((raw: string) =>
      tracker.onInput(JSON.parse(raw).data),
    );
    const input = new RelayInputHandlers({
      sessionManager: h.manager,
      terminalSockets: new Map([[sessionId, terminal.socket]]),
      hookEventRouter: h.hookEventRouter,
      relayConnection: h.relay as never,
      workerRegistry: createWorkerRegistryFake(),
      jsonObserver: createJsonObserverFake(),
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      // A tool hook can open a turn without a local Enter, even on a legacy CLI.
      hook("PreToolUse");
      input.sendPtyInput(sessionId, "\x1b");
      expect(h.hookEventRouter.isHookTurnActive(sessionId)).toBe(false);
      await vi.advanceTimersByTimeAsync(3_000);
      await tick();
      expect(h.session.state).toBe(SessionState.IDLE);

      input.sendPtyInput(sessionId, "next\r");
      hook("UserPromptSubmit");
      await vi.advanceTimersByTimeAsync(3_000);
      await tick();
      expect(h.session.state).toBe(SessionState.WORKING);
      input.sendPtyInput(sessionId, "\x03");
      hook("PostToolUse");
      await vi.advanceTimersByTimeAsync(3_000);
      await tick();
      expect(h.session.state).toBe(SessionState.WORKING);
      input.sendPtyInput(sessionId, "\x1b");
      await vi.advanceTimersByTimeAsync(3_000);
      await tick();
      expect(h.session.state).toBe(SessionState.IDLE);
    } finally {
      tracker.stop();
      input.ptyDelegations.destroy();
      vi.useRealTimers();
    }
  });

  it("reclaims an active hook turn across a dropped terminal socket before accepting an idle replay", async () => {
    const h = await connect(
      { kind: "agent", provider: "cursor", ptyOwner: "local-terminal" },
      true,
    );
    expect(h.session.state).toBe(SessionState.WORKING);
    expect(h.registration).toContainEqual(
      expect.objectContaining({
        type: "pty_state",
        sessionId: h.session.id,
        payload: expect.objectContaining({ state: "working" }),
      }),
    );
    await h.semantic("turn_complete");
    expect(h.session.state).toBe(SessionState.WORKING);
    h.hookEventRouter.handle({
      sessionId: h.session.id,
      provider: "cursor",
      event: "Stop",
      payload: {},
    });
    expect(h.session.state).toBe(SessionState.IDLE);
  });

  it.each(["cursor", "claude"] as const)(
    "protects an active %s hook turn and sequences approvals and Stop after terminal events",
    async (provider) => {
      const h = await connect({ kind: "agent", provider, ptyOwner: "proxy-hosted" });
      const hook = (event: string) =>
        h.hookEventRouter.handle({
          sessionId: h.session.id,
          provider,
          event,
          payload: {},
        });
      // A live 0.22.2 terminal may already be ahead of the Proxy's persisted sequence.
      await h.semantic("working", 20_000);
      hook("PreToolUse");
      const first = h.relay.sendRaw.mock.calls
        .map(([raw]) => JSON.parse(raw))
        .filter((msg) => msg.type === "pty_state");
      expect(first.map((msg) => msg.payload.seq)).toEqual([20_000, 20_001]);
      now += 6_000;
      h.relay.sendRaw.mockClear();
      h.relay.sendEnvelope.mockClear();
      await h.semantic("turn_complete");
      expect(h.session.state).toBe(SessionState.WORKING);
      expect(h.relay.sendEnvelope).not.toHaveBeenCalled();
      expect(h.relay.sendRaw).not.toHaveBeenCalled();
      await h.semantic("approval_wait");
      expect(h.session.state).toBe(SessionState.WAITING_APPROVAL);
      hook("PostToolUseFailure");
      expect(h.session.state).toBe(SessionState.WORKING);
      await h.semantic("turn_complete");
      expect(h.session.state).toBe(SessionState.WORKING);
      hook("Stop");
      expect(h.session.state).toBe(SessionState.IDLE);
      await h.semantic("working");
      await h.semantic("turn_complete");
      expect(h.session.state).toBe(SessionState.IDLE);
      const statuses = h.relay.sendRaw.mock.calls
        .map(([raw]) => JSON.parse(raw))
        .filter((msg) => msg.type === "pty_state")
        .map((msg) => msg.payload);
      expect(statuses[0].seq).toBeGreaterThan(20_001);
      expect(statuses.map((msg) => msg.state)).toEqual([
        "approval_wait",
        "working",
        "turn_complete",
        "working",
        "turn_complete",
      ]);
      for (let i = 1; i < statuses.length; i++)
        expect(statuses[i].seq).toBeGreaterThan(statuses[i - 1].seq);
    },
  );

  it("keeps local snapshots off the Relay while sharing output and Web subscriptions", async () => {
    const h = await connect({ kind: "terminal", provider: "claude", ptyOwner: "proxy-hosted" });
    for (const requestId of ["local-only", "from-web"]) {
      h.socket.push(
        serializeIpc({
          type: "pty_snapshot",
          sessionId: h.session.id,
          cols: 90,
          rows: 25,
          requestId,
          outputSeq: 0,
          data: requestId,
        }),
      );
    }
    await tick();
    expect(h.attachHub.consumeSnapshot).toHaveBeenCalledTimes(2);
    expect(h.relay.sendRaw).toHaveBeenCalledOnce();
    expect(JSON.parse(h.relay.sendRaw.mock.calls[0][0])).toMatchObject({
      type: "session_snapshot",
      requestId: "from-web",
      data: "from-web",
    });
    await h.output(QUOTA_REDRAW);
    expect(h.attachHub.onPtyOutput).toHaveBeenCalledWith(h.session.id, QUOTA_REDRAW, 1);
    h.socket.destroy();
    await tick();
    expect(h.attachHub.closeSession).toHaveBeenCalledWith(h.session.id, "terminal_disconnected");
  });

  it.each(agentCases)(
    "preserves idle lastActive while forwarding quota redraws ($provider, $ptyOwner)",
    async (identity) => {
      const h = await connect(identity);
      const idleAt = h.session.updatedAt;

      for (const elapsed of [60_000, 300_000]) {
        now += elapsed;
        await h.output(QUOTA_REDRAW);
        expect(h.session.state).toBe(SessionState.IDLE);
        expect(h.session.updatedAt).toBe(idleAt);
        expect(h.persistedUpdatedAt()).toBe(idleAt);
        expect(h.relay.sendEnvelope).not.toHaveBeenCalled();
      }
      expect(h.relay.sendBinary).toHaveBeenCalledTimes(2);
    },
  );

  it.each(agentCases)(
    "tracks task start, working output and completion without refreshing repeated states ($provider, $ptyOwner)",
    async (identity) => {
      const h = await connect(identity);
      now += 1_000;
      await h.semantic("working");
      const startedAt = now;
      expect(h.session.state).toBe(SessionState.WORKING);
      expect(h.session.updatedAt).toBe(startedAt);
      expect(h.relay.sendEnvelope).toHaveBeenLastCalledWith(
        expect.objectContaining({
          type: "session_status",
          payload: { sessionId: h.session.id, state: SessionState.WORKING, lastActive: startedAt },
        }),
      );
      h.relay.sendEnvelope.mockClear();

      now += 16_000;
      await h.semantic("working");
      expect(h.session.updatedAt).toBe(startedAt);
      expect(h.relay.sendEnvelope).not.toHaveBeenCalled();

      await h.output(Buffer.from("Processing the submitted task\r\n"));
      const outputAt = now;
      expect(h.session.updatedAt).toBe(outputAt);
      expect(h.persistedUpdatedAt()).toBe(outputAt);
      expect(h.relay.sendEnvelope).toHaveBeenCalledOnce();
      expect(h.relay.sendEnvelope).toHaveBeenLastCalledWith(
        expect.objectContaining({
          type: "session_status",
          payload: { sessionId: h.session.id, state: SessionState.WORKING, lastActive: outputAt },
        }),
      );
      h.relay.sendEnvelope.mockClear();

      now += 1_000;
      await h.output(Buffer.from("More task output\r\n"));
      expect(h.session.updatedAt).toBe(outputAt);
      expect(h.relay.sendEnvelope).not.toHaveBeenCalled();

      await h.semantic("turn_complete");
      const completedAt = now;
      expect(h.session.state).toBe(SessionState.IDLE);
      expect(h.session.updatedAt).toBe(completedAt);
      expect(h.persistedUpdatedAt()).toBe(completedAt);
      expect(h.relay.sendEnvelope).toHaveBeenLastCalledWith(
        expect.objectContaining({
          type: "session_status",
          payload: { sessionId: h.session.id, state: SessionState.IDLE, lastActive: completedAt },
        }),
      );
      h.relay.sendEnvelope.mockClear();

      now += 60_000;
      await h.semantic("turn_complete");
      await h.output(QUOTA_REDRAW);
      expect(h.session.updatedAt).toBe(completedAt);
      expect(h.persistedUpdatedAt()).toBe(completedAt);
      expect(h.relay.sendEnvelope).not.toHaveBeenCalled();
      expect(h.relay.sendBinary).toHaveBeenCalledTimes(3);
    },
  );

  it.each([SessionState.WAITING_APPROVAL, SessionState.ERROR, SessionState.TERMINATED])(
    "forwards remaining output without refreshing a %s agent",
    async (state) => {
      const h = await connect({ kind: "agent", provider: "codex", ptyOwner: "local-terminal" });
      if (state === SessionState.ERROR) {
        // ERROR is not normally reachable by the PTY FSM; exercise a residual frame defensively.
        h.session.state = state;
      } else {
        expect(h.manager.updateState(h.session.id, state)).toBe(true);
      }
      const inactiveAt = h.session.updatedAt;
      now += 60_000;

      await h.output(QUOTA_REDRAW);

      expect(h.session.state).toBe(state);
      expect(h.session.updatedAt).toBe(inactiveAt);
      expect(h.persistedUpdatedAt()).toBe(inactiveAt);
      expect(h.relay.sendEnvelope).not.toHaveBeenCalled();
      expect(h.relay.sendBinary).toHaveBeenCalledOnce();
    },
  );

  it("retains activity updates and throttling for ordinary shell output", async () => {
    const h = await connect({ kind: "terminal", provider: "claude", ptyOwner: "proxy-hosted" });
    now += 60_000;

    await h.output(Buffer.from("shell output\r\n"));
    const outputAt = now;
    expect(h.session.state).toBe(SessionState.IDLE);
    expect(h.session.updatedAt).toBe(outputAt);
    expect(h.persistedUpdatedAt()).toBe(outputAt);
    expect(h.relay.sendEnvelope).toHaveBeenCalledOnce();
    expect(h.relay.sendEnvelope).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: "session_status",
        payload: { sessionId: h.session.id, state: SessionState.IDLE, lastActive: outputAt },
      }),
    );

    now += 1_000;
    await h.output(Buffer.from("more shell output\r\n"));
    expect(h.session.updatedAt).toBe(outputAt);
    expect(h.relay.sendEnvelope).toHaveBeenCalledOnce();
    expect(h.relay.sendBinary).toHaveBeenCalledTimes(2);
  });

  it.each<HarnessIdentity>([
    { kind: "agent", provider: "codex", ptyOwner: "proxy-hosted" },
    { kind: "terminal", provider: "claude", ptyOwner: "proxy-hosted" },
  ])("does not count an empty output frame as activity for $kind sessions", async (identity) => {
    const h = await connect(identity);
    if (identity.kind === "agent") await h.semantic("working");
    h.relay.sendEnvelope.mockClear();
    const activeAt = h.session.updatedAt;
    now += 60_000;

    await h.output(Buffer.alloc(0));

    expect(h.session.updatedAt).toBe(activeAt);
    expect(h.persistedUpdatedAt()).toBe(activeAt);
    expect(h.relay.sendEnvelope).not.toHaveBeenCalled();
  });
});
