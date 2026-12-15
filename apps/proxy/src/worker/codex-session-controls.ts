import { SessionControlError } from "../common/session-control-error.js";
import {
  isControlSlashCommand,
  type CommandEntry,
  type SessionControlsState,
} from "@dev-anywhere/shared";
import { compareEffort } from "../providers/reasoning-effort.js";

type Model = SessionControlsState["models"][number];
type Request = (method: string, params: Record<string, unknown>) => Promise<unknown>;

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function field(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function supportsEffort(model: Model | undefined, effort?: string): boolean {
  return !!model?.reasoningEfforts?.some((entry) => entry.value === effort);
}

function readModel(value: unknown): Model | undefined {
  if (!record(value) || value.hidden === true) return;
  const id = field(value.id) ?? field(value.model);
  if (!id) return;
  const efforts = Array.isArray(value.supportedReasoningEfforts)
    ? value.supportedReasoningEfforts
    : [];
  return {
    id,
    label: field(value.displayName) ?? id,
    description: field(value.description),
    isDefault: value.isDefault === true,
    defaultReasoningEffort: field(value.defaultReasoningEffort),
    reasoningEfforts: efforts
      .flatMap((entry) => {
        if (!record(entry)) return [];
        const value = field(entry.reasoningEffort);
        if (!value) return [];
        return [
          {
            value,
            label: value.charAt(0).toUpperCase() + value.slice(1),
            description: field(entry.description),
          },
        ];
      })
      .sort(compareEffort),
  };
}

interface Skill {
  name: string;
  path: string;
  description: string;
}

export class CodexSessionControls {
  private models: Model[] = [];
  private skills = new Map<string, Skill>();
  private skillsRevision = 0;
  private settingsRevision = 0;
  private model?: string;
  private effort?: string;

  constructor(
    private readonly request: Request,
    private readonly cwd: string,
    private readonly onChange?: () => void,
  ) {}

  get state(): SessionControlsState {
    const current = this.models.find((model) => model.id === this.model);
    return {
      models: this.models,
      currentModelId: this.model,
      currentReasoningEffort:
        !this.models.length || supportsEffort(current, this.effort) ? this.effort : undefined,
      canCompact: true,
    };
  }

  get commands(): CommandEntry[] {
    return [...this.skills].map(([name, skill]) => ({
      name,
      description: skill.description,
      source: "codex-skill",
    }));
  }

  initialize(result: unknown): void {
    if (record(result)) {
      this.model = field(result.model);
      this.effort = field(result.reasoningEffort);
    }
    // Catalogs are independent of the thread handshake and optional on older app-servers.
    void this.refreshSkills();
    void this.loadModels();
  }

  private async loadModels(): Promise<void> {
    const models = new Map<string, Model>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    try {
      do {
        if (cursor) cursors.add(cursor);
        const page = await this.request("model/list", {
          includeHidden: false,
          ...(cursor ? { cursor } : {}),
        });
        if (!record(page) || !Array.isArray(page.data)) break;
        for (const entry of page.data) {
          const model = readModel(entry);
          if (model) models.set(model.id, model);
        }
        cursor = field(page.nextCursor);
      } while (cursor && !cursors.has(cursor));
    } catch {
      // Keep any pages already returned if the provider rejects pagination.
    }
    this.models = [...models.values()];
    this.onChange?.();
  }

  async refreshSkills(): Promise<void> {
    const revision = ++this.skillsRevision;
    const next = new Map<string, Skill>();
    try {
      const result = await this.request("skills/list", { cwds: [this.cwd] });
      if (record(result) && Array.isArray(result.data)) {
        for (const group of result.data) {
          if (!record(group) || !Array.isArray(group.skills)) continue;
          for (const skill of group.skills) {
            if (!record(skill) || skill.enabled === false) continue;
            const name = field(skill.name)?.trim();
            const path = field(skill.path);
            if (!name || !path || /\s/u.test(name) || isControlSlashCommand(name)) continue;
            const slashName = "/" + name;
            if (!next.has(slashName))
              next.set(slashName, {
                name,
                path,
                description: field(skill.shortDescription) ?? field(skill.description) ?? "",
              });
          }
        }
      }
    } catch {
      // A failed refresh must not leave stale skill paths invokable.
    }
    if (revision !== this.skillsRevision) return;
    this.skills = next;
    this.onChange?.();
  }

  input(content: string): Record<string, unknown>[] {
    const token = content.match(/^\/\S+/u)?.[0];
    const skill = token && this.skills.get(token);
    if (!skill) return [{ type: "text", text: content, text_elements: [] }];
    // Preserve the original token in Codex's own history metadata.
    const name = "/" + skill.name;
    return [
      {
        type: "text",
        text: "$" + content.slice(1),
        text_elements: [
          { byteRange: { start: 0, end: Buffer.byteLength(name) }, placeholder: name },
        ],
      },
      { type: "skill", name: skill.name, path: skill.path },
    ];
  }

  updateSettings(settings: unknown): void {
    if (!record(settings)) return;
    this.settingsRevision++;
    this.model = field(settings.model) ?? this.model;
    if ("effort" in settings || "reasoningEffort" in settings) {
      this.effort = field(settings.effort ?? settings.reasoningEffort);
    }
    this.onChange?.();
  }

  async setModel(threadId: string, modelId: string, reasoningEffort?: string): Promise<void> {
    const model = this.models.find((entry) => entry.id === modelId);
    if (!model) throw new SessionControlError("当前会话不支持此模型");
    if (reasoningEffort && !supportsEffort(model, reasoningEffort)) {
      throw new SessionControlError("当前模型不支持此推理强度");
    }
    // Omitting effort preserves the previous value in Codex, even across incompatible models.
    let effort = reasoningEffort;
    if (!effort && model.reasoningEfforts?.length && !supportsEffort(model, this.effort)) {
      effort = model.defaultReasoningEffort ?? model.reasoningEfforts[0].value;
    }
    const settings = { model: modelId, ...(effort ? { effort } : {}) };
    const revision = this.settingsRevision;
    await this.request("thread/settings/update", { threadId, ...settings });
    // A settings notification can precede the empty RPC response.
    if (revision === this.settingsRevision) this.updateSettings(settings);
  }
}
