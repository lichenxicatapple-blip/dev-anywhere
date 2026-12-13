import { describe, expect, it } from "vitest";
import { createVoicePilotSessionMachine } from "./voice-pilot-session-machine";

describe("VoicePilotSessionMachine", () => {
  it.each(["listening", "waiting", "speaking", "approval"] as const)(
    "enters standby from %s, ignores stale callbacks and reconnects only on resume",
    (phase) => {
      const machine = createVoicePilotSessionMachine();
      machine.hydrateReadyForTest(phase);
      expect(machine.send({ type: "standbyRequested" })).toEqual({
        phase: "standby",
        effects: [{ type: "cancelTurnBuffer" }, { type: "enterStandby" }],
      });
      for (const event of [
        { type: "asrFinal", text: "允许" },
        { type: "approvalArrived", requestId: "r1" },
        { type: "providerError", error: "socket closed" },
        { type: "agentBecameIdle" },
        { type: "ttsFinished" },
        { type: "enableRequested" },
      ] as const) {
        expect(machine.send(event)).toEqual({ phase: "standby", effects: [] });
      }
      expect(machine.send({ type: "resumeRequested" }).phase).toBe("starting");
      expect(machine.send({ type: "ttsReady" }).phase).toBe("starting");
    },
  );

  it("suspends local wake listening when backgrounded and stays suspended on remount", () => {
    const machine = createVoicePilotSessionMachine();
    machine.hydrateReadyForTest("standby");
    expect(machine.send({ type: "suspendRequested" })).toMatchObject({
      phase: "suspended",
      effects: expect.arrayContaining([{ type: "releaseWakeLock" }, { type: "suspendRuntime" }]),
    });
    const restored = createVoicePilotSessionMachine("suspended");
    expect(restored.send({ type: "enableRequested" })).toEqual({ phase: "suspended", effects: [] });
    expect(restored.send({ type: "resumeRequested" }).phase).toBe("starting");
  });

  it("starts capture after ASR and TTS are ready", () => {
    const machine = createVoicePilotSessionMachine();

    expect(machine.send({ type: "enableRequested" })).toEqual({
      phase: "starting",
      effects: [
        { type: "loadConfig" },
        { type: "requestMicPermission" },
        { type: "requestWakeLock" },
      ],
    });
    expect(machine.send({ type: "configReady" }).effects).toEqual([]);
    expect(machine.send({ type: "micPermissionGranted" }).effects).toEqual([]);
    expect(machine.send({ type: "asrReady" }).effects).toEqual([]);

    const result = machine.send({ type: "ttsReady" });

    expect(result.phase).toBe("listening");
    expect(result.effects).toEqual([{ type: "beginListening" }]);
  });

  it("buffers ASR final text without leaving listening", () => {
    const machine = createVoicePilotSessionMachine();
    machine.hydrateReadyForTest("listening");

    const result = machine.send({ type: "asrFinal", text: "帮我看报错" });

    expect(result.phase).toBe("listening");
    expect(result.effects).toEqual([{ type: "appendFinalToTurnBuffer", text: "帮我看报错" }]);
  });

  it("buffers ASR final text while waiting for an approval command", () => {
    const machine = createVoicePilotSessionMachine();
    machine.hydrateReadyForTest("approval");

    const result = machine.send({ type: "asrFinal", text: "批准这次" });

    expect(result.phase).toBe("approval");
    expect(result.effects).toEqual([{ type: "appendFinalToTurnBuffer", text: "批准这次" }]);
  });

  it("submits after turn idle and user-end cue", () => {
    const machine = createVoicePilotSessionMachine();
    machine.hydrateReadyForTest("listening");

    expect(machine.send({ type: "turnIdleElapsed" })).toEqual({
      phase: "submitting",
      effects: [{ type: "stopCapture" }, { type: "playCue", cue: "user-end" }],
    });

    expect(machine.send({ type: "userEndCueDone", text: "嗯。", messageId: "m-uec" })).toEqual({
      phase: "waiting",
      effects: [{ type: "submitText", text: "嗯。", messageId: "m-uec" }],
    });
  });

  it("stops capture while speaking and waits for agent idle before listening", () => {
    const machine = createVoicePilotSessionMachine();
    machine.hydrateReadyForTest("waiting");

    expect(
      machine.send({ type: "assistantTextReady", text: "我来处理。", messageId: "m1" }),
    ).toEqual({
      phase: "speaking",
      effects: [
        { type: "stopCapture" },
        { type: "speakText", text: "我来处理。", messageId: "m1" },
      ],
    });

    expect(machine.send({ type: "ttsFinished" })).toEqual({
      phase: "speaking",
      effects: [{ type: "playCue", cue: "assistant-end" }],
    });

    expect(machine.send({ type: "assistantEndCueDone" })).toEqual({
      phase: "waiting",
      effects: [],
    });

    expect(machine.send({ type: "agentBecameIdle" })).toEqual({
      phase: "listening",
      effects: [{ type: "beginListening" }],
    });
  });

  it("suspends any active phase and requires an explicit resume", () => {
    const machine = createVoicePilotSessionMachine();
    machine.hydrateReadyForTest("listening");

    expect(machine.send({ type: "suspendRequested" })).toEqual({
      phase: "suspended",
      effects: [
        { type: "releaseWakeLock" },
        { type: "cancelTurnBuffer" },
        { type: "suspendRuntime" },
      ],
    });
    expect(machine.send({ type: "agentBecameIdle" })).toEqual({
      phase: "suspended",
      effects: [],
    });
    expect(machine.send({ type: "resumeRequested" })).toEqual({
      phase: "starting",
      effects: [
        { type: "loadConfig" },
        { type: "requestMicPermission" },
        { type: "requestWakeLock" },
      ],
    });
  });

  it.each([
    "starting",
    "suspended",
    "listening",
    "submitting",
    "waiting",
    "speaking",
    "approval",
    "error",
  ] as const)("disables and cleans up from %s", (phase) => {
    const machine = createVoicePilotSessionMachine();
    machine.hydrateReadyForTest(phase);

    expect(machine.send({ type: "disableRequested" })).toEqual({
      phase: "idle",
      effects: [{ type: "stopCapture" }, { type: "releaseWakeLock" }, { type: "cleanup" }],
    });
  });

  it("moves from listening to waiting and cancels buffered speech when the agent becomes busy", () => {
    const machine = createVoicePilotSessionMachine();
    machine.hydrateReadyForTest("listening");

    expect(machine.send({ type: "agentBecameBusy" })).toEqual({
      phase: "waiting",
      effects: [{ type: "stopCapture" }, { type: "cancelTurnBuffer" }],
    });
  });

  it("enters approval phase when approvalArrived fires", () => {
    const machine = createVoicePilotSessionMachine();
    machine.hydrateReadyForTest("listening");

    expect(machine.send({ type: "approvalArrived", requestId: "toolu_1" })).toEqual({
      phase: "approval",
      effects: [{ type: "stopCapture" }, { type: "cancelTurnBuffer" }],
    });
  });

  it("enters approval phase when approval arrives while a turn is submitting", () => {
    const machine = createVoicePilotSessionMachine();
    machine.hydrateReadyForTest("submitting");

    expect(machine.send({ type: "approvalArrived", requestId: "toolu_1" })).toEqual({
      phase: "approval",
      effects: [{ type: "stopCapture" }, { type: "cancelTurnBuffer" }],
    });
  });

  it("returns to waiting when an external approval resolution clears the pending request", () => {
    const machine = createVoicePilotSessionMachine();
    machine.hydrateReadyForTest("approval");

    expect(machine.send({ type: "approvalCleared", requestId: "toolu_1" })).toEqual({
      phase: "waiting",
      effects: [{ type: "stopCapture" }, { type: "cancelTurnBuffer" }],
    });
  });

  it("returns to waiting on approvalResolved approve", () => {
    const machine = createVoicePilotSessionMachine();
    machine.hydrateReadyForTest("approval");

    expect(
      machine.send({ type: "approvalResolved", action: "approve", requestId: "toolu_1" }),
    ).toEqual({
      phase: "waiting",
      effects: [
        { type: "stopCapture" },
        { type: "cancelTurnBuffer" },
        { type: "approveTool", requestId: "toolu_1", whitelistTool: false },
        { type: "playCue", cue: "user-end" },
      ],
    });
  });

  it("returns to waiting on approvalResolved approve_always", () => {
    const machine = createVoicePilotSessionMachine();
    machine.hydrateReadyForTest("approval");

    expect(
      machine.send({ type: "approvalResolved", action: "approve_always", requestId: "toolu_1" }),
    ).toEqual({
      phase: "waiting",
      effects: [
        { type: "stopCapture" },
        { type: "cancelTurnBuffer" },
        { type: "approveTool", requestId: "toolu_1", whitelistTool: true },
        { type: "playCue", cue: "user-end" },
      ],
    });
  });

  it("returns to waiting on approvalResolved deny", () => {
    const machine = createVoicePilotSessionMachine();
    machine.hydrateReadyForTest("approval");

    expect(
      machine.send({ type: "approvalResolved", action: "deny", requestId: "toolu_1" }),
    ).toEqual({
      phase: "waiting",
      effects: [
        { type: "stopCapture" },
        { type: "cancelTurnBuffer" },
        { type: "denyTool", requestId: "toolu_1" },
        { type: "playCue", cue: "user-end" },
      ],
    });
  });

  it("submits user text directly via userTextRecognized", () => {
    const machine = createVoicePilotSessionMachine();
    machine.hydrateReadyForTest("submitting");

    expect(
      machine.send({ type: "userTextRecognized", text: "请检查项目状态", messageId: "m-utx" }),
    ).toEqual({
      phase: "waiting",
      effects: [{ type: "submitText", text: "请检查项目状态", messageId: "m-utx" }],
    });
  });

  it("allows assistantTextReady from non-waiting phases for ad-hoc speak", () => {
    const fromListening = createVoicePilotSessionMachine();
    fromListening.hydrateReadyForTest("listening");
    expect(
      fromListening.send({ type: "assistantTextReady", text: "状态聆听中。", messageId: "" }),
    ).toEqual({
      phase: "speaking",
      effects: [
        { type: "stopCapture" },
        { type: "speakText", text: "状态聆听中。", messageId: "" },
      ],
    });

    // 审批状态内的播报不切换 phase，等待用户回应。
    const fromApproval = createVoicePilotSessionMachine();
    fromApproval.hydrateReadyForTest("approval");
    expect(
      fromApproval.send({ type: "assistantTextReady", text: "审批提示。", messageId: "" }),
    ).toEqual({
      phase: "approval",
      effects: [{ type: "stopCapture" }, { type: "speakText", text: "审批提示。", messageId: "" }],
    });
  });
});
