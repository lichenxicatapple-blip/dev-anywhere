import { SessionControlError } from "../common/session-control-error.js";
import {
  isControlSlashCommand,
  type CommandEntry,
  type SessionControlsState,
} from "@dev-anywhere/shared";
import { acpModelCatalog } from "./acp-model-catalog.js";
import { compareEffort } from "./reasoning-effort.js";

type Model = SessionControlsState["models"][number];
type Choice = NonNullable<Model["reasoningEfforts"]>[number];
type Request = (method: string, params: Record<string, unknown>) => Promise<unknown>;
interface SelectOption {
  id: string;
  currentValue?: string;
  options: Choice[];
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function field(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

export function acpCommands(update: Record<string, unknown>, source: string): CommandEntry[] {
  if (!Array.isArray(update.availableCommands)) return [];
  return update.availableCommands.flatMap((candidate) => {
    if (!record(candidate)) return [];
    const raw = field(candidate.name)?.trim();
    if (!raw || isControlSlashCommand(raw)) return [];
    const hint = record(candidate.input) && field(candidate.input.hint);
    return [
      {
        name: raw.startsWith("/") ? raw : "/" + raw,
        description: field(candidate.description) ?? "",
        ...(hint ? { argumentHint: hint } : {}),
        source,
      },
    ];
  });
}

function advertisesCompact(commands: unknown[]): boolean {
  return commands.some((entry) => {
    const name = record(entry) ? entry.name : entry;
    return typeof name === "string" && name.trim().replace(/^\//, "").toLowerCase() === "compact";
  });
}

function choices(options: unknown): Choice[] {
  if (!Array.isArray(options)) return [];
  return options.flatMap((item) => {
    if (typeof item === "string" && item.trim()) return [{ value: item, label: item }];
    if (!record(item)) return [];
    // ACP select options may be grouped by provider.
    if (Array.isArray(item.options)) return choices(item.options);
    const value = field(item.value) ?? field(item.reasoningEffort);
    if (!value) return [];
    return [
      {
        value,
        label: field(item.name) ?? field(item.label) ?? value,
        description: field(item.description),
      },
    ];
  });
}

function select(
  options: unknown[],
  category: string,
  fallbackId: string,
): SelectOption | undefined {
  const option = options
    .filter(record)
    .find(
      (o) => (o.category === category || o.id === fallbackId) && (!o.type || o.type === "select"),
    );
  if (!option || typeof option.id !== "string" || !option.id) return;
  const entries = choices(option.options);
  if (!entries.length) return;
  return { id: option.id, options: entries, currentValue: field(option.currentValue) };
}

function nativeModel(entry: unknown): Model[] {
  if (!record(entry)) return [];
  const id = field(entry.modelId);
  if (!id) return [];
  const label = field(entry.name) ?? id;
  const model: Model = { id, label, description: field(entry.description) };
  const meta = record(entry._meta) ? entry._meta : undefined;
  const efforts = choices(meta?.reasoningEfforts);
  // Some providers encode effort in the model itself. Never offer a second selector
  // for those combinations, even if the server also publishes a thought_level.
  const combined = efforts.some(
    ({ value, label: name }) =>
      id.toLowerCase().endsWith("-" + value.toLowerCase()) ||
      label.toLowerCase().endsWith("(" + name.toLowerCase() + ")"),
  );
  if (efforts.length && !combined && meta?.supportsReasoningEffort !== false) {
    model.reasoningEfforts = efforts.sort(compareEffort);
    const defaultEffort: unknown = Array.isArray(meta?.reasoningEfforts)
      ? meta.reasoningEfforts.find((item: unknown) => record(item) && item.default === true)
      : undefined;
    model.defaultReasoningEffort =
      field(meta?.defaultReasoningEffort) ??
      field(meta?.default) ??
      (record(defaultEffort) ? field(defaultEffort.value) : undefined);
  }
  return [model];
}

/** Shared by standard and Cursor ACP. A config update replaces the whole option list. */
export class AcpSessionControls {
  private model?: SelectOption;
  private effort?: SelectOption;
  private nativeModels: Model[] = [];
  private catalog = acpModelCatalog([], [], false);
  private nativeModelId?: string;
  private initialCommands?: unknown[];
  private canCompact = false;
  private receivedCommands = false;
  private receivedConfig = false;

  constructor(private readonly onChange?: () => void) {}

  get state(): SessionControlsState {
    if (this.nativeModels.length) {
      const selected = this.nativeModelId
        ? this.catalog.byWireId.get(this.nativeModelId)
        : undefined;
      const currentModelId = selected?.modelId ?? this.nativeModelId;
      const current = this.catalog.models.find((model) => model.id === currentModelId);
      const effort = selected?.effort ?? this.effort?.currentValue;
      return {
        models: this.catalog.models,
        currentModelId,
        currentReasoningEffort: current?.reasoningEfforts?.some((entry) => entry.value === effort)
          ? effort
          : undefined,
        canCompact: this.canCompact,
      };
    }
    return {
      models:
        this.model?.options.map(({ value, label, description }) => ({
          id: value,
          label,
          description,
          reasoningEfforts: this.effort?.options,
        })) ?? [],
      currentModelId: this.model?.currentValue,
      currentReasoningEffort: this.model ? this.effort?.currentValue : undefined,
      canCompact: this.canCompact,
    };
  }

  captureInitial(result: unknown): void {
    if (!record(result)) return;
    if (
      !this.receivedCommands &&
      record(result._meta) &&
      Array.isArray(result._meta.availableCommands)
    ) {
      this.initialCommands = result._meta.availableCommands;
      this.canCompact = advertisesCompact(result._meta.availableCommands);
    }
    if (record(result.models) && Array.isArray(result.models.availableModels)) {
      this.nativeModels = result.models.availableModels.flatMap(nativeModel);
      this.nativeModelId = field(result.models.currentModelId);
    }
    if (!this.receivedConfig && Array.isArray(result.configOptions)) {
      this.setOptions(result.configOptions);
    } else if (record(result.models)) {
      this.rebuildCatalog();
    }
    if (this.receivedConfig || !this.nativeModelId) this.syncNativeSelection();
  }

  // A live notification (including an empty list) takes precedence over bootstrap metadata.
  initialCommandUpdate(sessionId: string): Record<string, unknown> | undefined {
    if (this.receivedCommands || !this.initialCommands) return;
    return {
      sessionId,
      update: {
        sessionUpdate: "available_commands_update",
        availableCommands: this.initialCommands,
      },
    };
  }

  update(update: unknown): void {
    if (!record(update)) return;
    if (
      update.sessionUpdate === "available_commands_update" &&
      Array.isArray(update.availableCommands)
    ) {
      this.receivedCommands = true;
      const canCompact = advertisesCompact(update.availableCommands);
      if (canCompact !== this.canCompact) {
        this.canCompact = canCompact;
        this.onChange?.();
      }
    }
    if (update.sessionUpdate === "config_option_update" && Array.isArray(update.configOptions)) {
      this.receivedConfig = true;
      this.setOptions(update.configOptions);
      this.syncNativeSelection();
      this.onChange?.();
    }
  }

  private syncNativeSelection(): void {
    const current = this.model?.currentValue;
    if (!current || !this.nativeModels.length) return;
    // agy reports model and thought_level separately after set_model. Match only
    // advertised IDs; the unsuffixed config value is not a legal agy model ID.
    const group = this.catalog.groups.get(current);
    if (group) {
      const selected = this.nativeModelId && this.catalog.byWireId.get(this.nativeModelId);
      const fallback =
        selected && selected.modelId === current ? selected.effort : group.defaultEffort;
      this.nativeModelId =
        group.ids.get(this.effort?.currentValue ?? "") ?? group.ids.get(fallback);
    } else if (this.nativeModels.some((entry) => entry.id === current)) {
      this.nativeModelId = current;
    }
  }

  private rebuildCatalog(): void {
    this.catalog = acpModelCatalog(this.nativeModels, this.model?.options ?? [], !!this.effort);
  }

  private setOptions(options: unknown[]): void {
    this.model = select(options, "model", "model");
    this.effort =
      select(options, "thought_level", "reasoning_effort") ??
      select(options, "thought_level", "thought_level");
    this.effort?.options.sort(compareEffort);
    this.rebuildCatalog();
  }

  async setModel(
    sessionId: string,
    modelId: string,
    reasoningEffort: string | undefined,
    request: Request,
  ): Promise<void> {
    const state = this.state;
    const model = state.models.find((entry) => entry.id === modelId);
    if (!model) throw new SessionControlError("当前会话不支持此模型");
    if (
      reasoningEffort &&
      !model.reasoningEfforts?.some((option) => option.value === reasoningEffort)
    ) {
      throw new SessionControlError("当前模型不支持此推理强度");
    }
    const setOption = async (option: SelectOption, value: string) => {
      const result = await request("session/set_config_option", {
        sessionId,
        configId: option.id,
        value,
      });
      if (record(result) && Array.isArray(result.configOptions))
        this.setOptions(result.configOptions);
      else option.currentValue = value;
      this.onChange?.();
    };
    const group = this.catalog.groups.get(modelId);
    if (this.nativeModels.length) {
      const level =
        reasoningEffort ??
        (state.currentModelId === modelId ? state.currentReasoningEffort : undefined) ??
        model.defaultReasoningEffort;
      const wireId = group ? level && group.ids.get(level) : modelId;
      if (!wireId) throw new SessionControlError("当前模型不支持此推理强度");
      if (wireId !== this.nativeModelId) {
        await request("session/set_model", { sessionId, modelId: wireId });
        this.nativeModelId = wireId;
        this.onChange?.();
      }
      // Combined models already encode the effort in the selected wire ID.
      if (group) return;
    } else if (this.model && state.currentModelId !== modelId) {
      await setOption(this.model, modelId);
    }
    // A model change may replace the effort option and its available values.
    if (reasoningEffort && this.effort?.currentValue !== reasoningEffort) {
      if (!this.effort || !this.effort.options.some((o) => o.value === reasoningEffort)) {
        throw new SessionControlError("模型已切换，请重新选择推理强度");
      }
      await setOption(this.effort, reasoningEffort);
    }
  }
}
