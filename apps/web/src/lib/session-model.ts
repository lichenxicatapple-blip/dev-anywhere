import type { SessionControlsState } from "@dev-anywhere/shared";

export type SessionModel = SessionControlsState["models"][number];
export type Effort = NonNullable<SessionModel["reasoningEfforts"]>[number];

const effortNames = new Map([
  ["none", "无"],
  ["minimal", "极低"],
  ["low", "低"],
  ["medium", "中"],
  ["high", "高"],
  ["xhigh", "超高"],
  ["max", "最高"],
  ["ultra", "Ultra"],
  ["persistent", "持续"],
]);

export function effortLabel(value: string, label?: string): string {
  return effortNames.get(value.toLowerCase()) ?? label ?? value;
}

export function supportedEffort(model: SessionModel, preferred?: string): Effort | undefined {
  const options = model.reasoningEfforts;
  return (
    options?.find((entry) => entry.value === preferred) ??
    options?.find((entry) => entry.value === model.defaultReasoningEffort) ??
    options?.[0]
  );
}
