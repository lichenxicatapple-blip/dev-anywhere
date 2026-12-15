import type { SessionControlsState } from "@dev-anywhere/shared";
import { compareEffort, isKnownEffort } from "./reasoning-effort.js";

type Model = SessionControlsState["models"][number];
type Choice = NonNullable<Model["reasoningEfforts"]>[number];

function variant(model: Model) {
  const separator = model.id.lastIndexOf("-");
  if (separator <= 0) return;
  const effort = model.id.slice(separator + 1).toLowerCase();
  if (!isKnownEffort(effort)) return;
  const suffix = model.label.match(/^(.+?)\s*\(([^()]+)\)$/u);
  const labeled = suffix?.[2].toLowerCase() === effort;
  return {
    base: model.id.slice(0, separator),
    effort,
    label: labeled ? suffix[1] : undefined,
    effortLabel: labeled ? suffix[2] : effort,
  };
}

/** ACP can advertise either independent settings or a distinct wire model for each level. */
export function acpModelCatalog(native: Model[], options: Choice[], hasEffortOption: boolean) {
  const configured = new Map(options.map(({ value, label }) => [value, label]));
  const nativeIds = new Set(native.map((model) => model.id));
  const labeled = new Map<string, Set<string>>();
  const candidates = native.map((model) => {
    const candidate = variant(model);
    if (candidate?.label) {
      const levels = labeled.get(candidate.base) ?? new Set<string>();
      levels.add(candidate.effort);
      labeled.set(candidate.base, levels);
    }
    return { model, candidate };
  });

  const models: Model[] = [];
  const groups = new Map<
    string,
    { defaultEffort: string; efforts: Choice[]; ids: Map<string, string> }
  >();
  const byWireId = new Map<string, { modelId: string; effort: string }>();
  for (const { model, candidate } of candidates) {
    // Never shadow a separately selectable base model or split an incidental suffix.
    if (
      !candidate ||
      nativeIds.has(candidate.base) ||
      (!configured.has(candidate.base) && (labeled.get(candidate.base)?.size ?? 0) < 2)
    ) {
      const { id, label, description } = model;
      models.push(hasEffortOption ? model : { id, label, description });
      continue;
    }
    const { base, effort, label, effortLabel } = candidate;
    let group = groups.get(base);
    if (!group) {
      group = { defaultEffort: effort, efforts: [], ids: new Map() };
      groups.set(base, group);
      models.push({
        id: base,
        label: label ?? configured.get(base) ?? base,
        description: model.description,
        defaultReasoningEffort: effort,
        reasoningEfforts: group.efforts,
      });
    }
    byWireId.set(model.id, { modelId: base, effort });
    if (group.ids.has(effort)) continue;
    group.ids.set(effort, model.id);
    group.efforts.push({ value: effort, label: effortLabel });
  }
  // Keep the first wire variant as the default even when the slider order differs.
  for (const { efforts } of groups.values()) efforts.sort(compareEffort);
  return { models, groups, byWireId };
}
