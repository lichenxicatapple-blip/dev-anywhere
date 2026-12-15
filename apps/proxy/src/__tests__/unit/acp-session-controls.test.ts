import { describe, expect, it, vi } from "vitest";
import { AcpSessionControls, acpCommands } from "#src/providers/acp-session-controls.js";

describe("ACP session controls", () => {
  const agyOptions = (model: string, level: string) => [
    {
      id: "model",
      category: "model",
      type: "select",
      currentValue: model,
      options: [
        { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
        { value: "gemini-4-neon", name: "Gemini 4 Neon" },
      ],
    },
    {
      id: "thought_level",
      category: "thought_level",
      type: "select",
      currentValue: level,
      options: [
        { value: "high", name: "High" },
        { value: "xhigh", name: "XHigh" },
      ],
    },
  ];

  it("folds agy variants, keeps wire defaults and only sends complete native IDs", async () => {
    const controls = new AcpSessionControls();
    controls.captureInitial({
      models: {
        currentModelId: "gemini-4-neon-high",
        availableModels: [
          { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
          { modelId: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
          { modelId: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
          { modelId: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
          { modelId: "gemini-4-carbon-medium", name: "Gemini 4 Carbon (Medium)" },
          { modelId: "gemini-4-carbon-high", name: "Gemini 4 Carbon (High)" },
          { modelId: "gemini-4-carbon-low", name: "Gemini 4 Carbon (Low)" },
          { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
          { modelId: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
          { modelId: "gemini-pro-orchestrator-argon", name: "Orchestrator (Argon)" },
        ],
      },
      configOptions: agyOptions("gemini-4-neon", "high"),
    });
    expect(controls.state).toMatchObject({
      canCompact: false,
      currentModelId: "gemini-4-neon",
      currentReasoningEffort: "high",
      models: [
        {
          id: "gemini-4-neon",
          label: "Gemini 4 Neon",
          defaultReasoningEffort: "high",
          reasoningEfforts: ["low", "medium", "high", "xhigh"].map((value) => ({ value })),
        },
        {
          id: "gemini-4-carbon",
          label: "Gemini 4 Carbon",
          defaultReasoningEffort: "medium",
          reasoningEfforts: ["low", "medium", "high"].map((value) => ({ value })),
        },
        { id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)" },
        { id: "gemini-pro-orchestrator", label: "Orchestrator (Carbon)" },
        { id: "gemini-pro-orchestrator-argon", label: "Orchestrator (Argon)" },
      ],
    });
    for (const model of controls.state.models.slice(2))
      expect(model.reasoningEfforts).toBeUndefined();
    const request = vi.fn(async () => ({}));
    await expect(controls.setModel("s", "gemini-4-carbon", "xhigh", request)).rejects.toThrow();
    await controls.setModel("s", "gemini-4-neon", "xhigh", request);
    expect(controls.state.currentReasoningEffort).toBe("xhigh");
    // A model-only update must not overwrite the wire effort with the first variant.
    controls.update({
      sessionUpdate: "config_option_update",
      configOptions: [agyOptions("gemini-4-neon", "xhigh")[0]],
    });
    expect(controls.state.currentReasoningEffort).toBe("xhigh");
    await controls.setModel("s", "gemini-4-carbon", undefined, request);
    expect(controls.state).toMatchObject({
      currentModelId: "gemini-4-carbon",
      currentReasoningEffort: "medium",
    });
    await controls.setModel("s", "gemini-pro-orchestrator-argon", undefined, request);
    expect(controls.state.currentReasoningEffort).toBeUndefined();
    expect(request.mock.calls).toEqual([
      ["session/set_model", { sessionId: "s", modelId: "gemini-4-neon-xhigh" }],
      ["session/set_model", { sessionId: "s", modelId: "gemini-4-carbon-medium" }],
      ["session/set_model", { sessionId: "s", modelId: "gemini-pro-orchestrator-argon" }],
    ]);
    controls.update({
      sessionUpdate: "config_option_update",
      configOptions: agyOptions("gemini-4-neon", "high"),
    });
    expect(controls.state).toMatchObject({
      currentModelId: "gemini-4-neon",
      currentReasoningEffort: "high",
    });
  });

  it("folds distinct parenthesized siblings without config options, preserving independent lookalikes", async () => {
    const controls = new AcpSessionControls();
    controls.captureInitial({
      models: {
        currentModelId: "opus-max",
        availableModels: [
          { modelId: "opus-max", name: "Opus (Max)" },
          { modelId: "opus-low", name: "Opus (Low)" },
          { modelId: "solo-high", name: "Solo (High)" },
          { modelId: "unrelated-low", name: "Unrelated Low" },
          { modelId: "unrelated-medium", name: "Unrelated (Medium)" },
          { modelId: "opus-fast", name: "Opus (Fast)" },
        ],
      },
    });
    expect(controls.state.models.map((m) => m.id)).toEqual([
      "opus",
      "solo-high",
      "unrelated-low",
      "unrelated-medium",
      "opus-fast",
    ]);
    expect(controls.state).toMatchObject({ currentModelId: "opus", currentReasoningEffort: "max" });
    expect(controls.state.models[0]).toMatchObject({
      label: "Opus",
      defaultReasoningEffort: "max",
      reasoningEfforts: [{ value: "low" }, { value: "max" }],
    });
    const request = vi.fn(async () => ({}));
    await controls.setModel("s", "opus", "low", request);
    expect(request).toHaveBeenCalledExactlyOnceWith("session/set_model", {
      sessionId: "s",
      modelId: "opus-low",
    });
    expect(controls.state.currentReasoningEffort).toBe("low");
  });

  it("can recognize a lone wire variant from late config options and retain the exact advertised ID", async () => {
    const controls = new AcpSessionControls();
    controls.captureInitial({
      models: {
        currentModelId: "plain",
        availableModels: [{ modelId: "plain" }, { modelId: "gemini-4-neon-XHigh" }],
      },
    });
    expect(controls.state.models[1].id).toBe("gemini-4-neon-XHigh");
    controls.update({
      sessionUpdate: "config_option_update",
      configOptions: agyOptions("plain", "high"),
    });
    expect(controls.state.models[1]).toMatchObject({
      id: "gemini-4-neon",
      label: "Gemini 4 Neon",
      defaultReasoningEffort: "xhigh",
    });
    const request = vi.fn(async () => ({}));
    await controls.setModel("s", "gemini-4-neon", "xhigh", request);
    expect(request).toHaveBeenCalledExactlyOnceWith("session/set_model", {
      sessionId: "s",
      modelId: "gemini-4-neon-XHigh",
    });
  });

  it("orders config-only and native metadata efforts without moving custom choices relative to each other", () => {
    const options = [
      "zeta",
      "persistent",
      "ultra",
      "max",
      "xhigh",
      "high",
      "medium",
      "low",
      "minimal",
      "none",
      "custom",
    ];
    for (const native of [true, false]) {
      const controls = new AcpSessionControls();
      controls.captureInitial({
        ...(native && {
          models: {
            currentModelId: "m",
            availableModels: [{ modelId: "m", _meta: { reasoningEfforts: options } }],
          },
        }),
        configOptions: [
          { id: "model", currentValue: "m", options: ["m"] },
          { id: "reasoning_effort", currentValue: "low", options },
        ],
      });
      expect(controls.state.models[0].reasoningEfforts?.map((o) => o.value)).toEqual([
        "none",
        "minimal",
        "low",
        "medium",
        "high",
        "xhigh",
        "max",
        "ultra",
        "persistent",
        "zeta",
        "custom",
      ]);
    }
  });

  it("exposes independent efforts only when the native entry explicitly supplies them", async () => {
    const controls = new AcpSessionControls();
    const meta = {
      reasoningEfforts: [
        { value: "low", label: "Low", default: false },
        { value: "high", label: "High", default: true },
      ],
    };
    controls.captureInitial({
      models: {
        currentModelId: "plain",
        availableModels: [
          { modelId: "plain", name: "Plain" },
          { modelId: "think", name: "Think", _meta: meta },
          { modelId: "think-high", name: "Think (High)", _meta: meta },
        ],
      },
      configOptions: [
        {
          id: "reasoning_effort",
          type: "select",
          currentValue: "low",
          options: [{ value: "low" }, { value: "high" }],
        },
      ],
    });
    expect(
      controls.state.models.map((model) => model.reasoningEfforts?.map((e) => e.value)),
    ).toEqual([undefined, ["low", "high"], undefined]);
    expect(controls.state.models[1].defaultReasoningEffort).toBe("high");
    const request = vi.fn(async () => ({}));
    await controls.setModel("s", "think", "high", request);
    expect(request.mock.calls).toEqual([
      ["session/set_model", { sessionId: "s", modelId: "think" }],
      [
        "session/set_config_option",
        { sessionId: "s", configId: "reasoning_effort", value: "high" },
      ],
    ]);
    expect(controls.state.currentReasoningEffort).toBe("high");
  });

  it("never fabricates a reasoning_effort config option from model metadata", async () => {
    const controls = new AcpSessionControls();
    controls.captureInitial({
      models: {
        currentModelId: "plain",
        availableModels: [
          { modelId: "plain" },
          { modelId: "think", _meta: { reasoningEfforts: ["low", "high"] } },
        ],
      },
    });
    const request = vi.fn(async () => ({}));
    expect(controls.state.models[1].reasoningEfforts).toBeUndefined();
    await expect(controls.setModel("s", "think", "low", request)).rejects.toThrow();
    await controls.setModel("s", "think", undefined, request);
    expect(request).toHaveBeenCalledExactlyOnceWith("session/set_model", {
      sessionId: "s",
      modelId: "think",
    });
  });

  it("does not invent models or commands for providers that expose neither", async () => {
    const controls = new AcpSessionControls();
    controls.captureInitial({
      configOptions: [{ id: "mode", type: "select", options: [{ value: "default" }] }],
    });
    expect(controls.state).toMatchObject({ models: [], canCompact: false });
    expect(controls.initialCommandUpdate("s")).toBeUndefined();
    const request = vi.fn();
    await expect(controls.setModel("s", "unknown", undefined, request)).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
  });
  it("discovers native compact before filtering and lets live capability changes override bootstrap metadata", () => {
    const onChange = vi.fn();
    const controls = new AcpSessionControls(onChange);
    const availableCommands = [{ name: "/CoMpAcT" }, { name: "review" }];
    controls.captureInitial({ _meta: { availableCommands } });
    expect(controls.state.canCompact).toBe(true);
    expect(acpCommands({ availableCommands }, "grok").map((c) => c.name)).toEqual(["/review"]);
    const update = (names: string[]) =>
      controls.update({
        sessionUpdate: "available_commands_update",
        availableCommands: names.map((name) => ({ name })),
      });
    update(["compact", "other"]);
    expect(onChange).not.toHaveBeenCalled();
    update([]);
    controls.captureInitial({ _meta: { availableCommands } });
    expect(controls.state.canCompact).toBe(false);
    expect(controls.initialCommandUpdate("s1")).toBeUndefined();
    update([" Compact "]);
    expect(controls.state.canCompact).toBe(true);
    expect(onChange).toHaveBeenCalledTimes(2);
  });
});
