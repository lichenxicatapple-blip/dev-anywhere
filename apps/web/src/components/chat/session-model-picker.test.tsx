import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionControlsState } from "@dev-anywhere/shared";
import { useMediaQuery } from "@/hooks/use-media-query";
import { toast } from "@/components/toast";
import { SessionModelPicker } from "./session-model-picker";

vi.mock("@/hooks/use-media-query", () => ({ useMediaQuery: vi.fn() }));
vi.mock("@/components/toast", () => ({ toast: { error: vi.fn() } }));

const levels = (...values: string[]) => values.map((value) => ({ value, label: value + " label" }));
const controls: SessionControlsState = {
  currentModelId: "neon",
  currentReasoningEffort: "high",
  models: [
    {
      id: "neon",
      label: "Neon",
      defaultReasoningEffort: "high",
      reasoningEfforts: levels("low", "medium", "high", "xhigh"),
    },
    {
      id: "carbon",
      label: "Carbon",
      defaultReasoningEffort: "medium",
      reasoningEfforts: levels("low", "medium", "high"),
    },
    { id: "plain", label: "Plain", description: "No levels" },
    { id: "fixed", label: "Fixed", reasoningEfforts: levels("low") },
  ],
  canCompact: false,
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

function setup(desktop: boolean, initial = controls) {
  vi.mocked(useMediaQuery).mockReturnValue(desktop);
  const onOpenChange = vi.fn();
  const onSave = vi.fn().mockResolvedValue(undefined);
  const anchorRef = { current: document.createElement("button") };
  function view(open: boolean, snapshot: SessionControlsState) {
    return (
      <StrictMode>
        <SessionModelPicker
          controls={snapshot}
          anchorRef={anchorRef}
          open={open}
          disabled={false}
          onSave={onSave}
          onOpenChange={onOpenChange}
        />
      </StrictMode>
    );
  }
  const { rerender } = render(view(true, initial));
  const dialog = screen.getByRole("dialog", { name: "选择模型" });
  return {
    dialog,
    onOpenChange,
    onSave,
    setOpen: (open: boolean, snapshot = initial) => rerender(view(open, snapshot)),
  };
}

function button(name: string) {
  return screen.getByRole("button", { name });
}

function slider() {
  return screen.getByRole("slider", { name: "思考强度" });
}

describe.each([
  { surface: "Popover", desktop: true },
  { surface: "Sheet", desktop: false },
])("SessionModelPicker $surface", ({ desktop }) => {
  it("keeps arrow keys active without a pointer focus ring, and shows it for keyboard navigation", async () => {
    const { onSave } = setup(desktop);
    const control = slider();
    expect(control).toHaveFocus();
    expect(control).not.toHaveClass("focus:ring-2");
    expect(control).not.toHaveClass("focus-visible:ring-2");
    await act(async () => fireEvent.keyDown(control, { key: "ArrowLeft" }));
    expect(onSave).toHaveBeenCalledExactlyOnceWith("neon", "medium");
    expect(control).toHaveClass("focus:ring-2");
    fireEvent.pointerDown(control, { pointerType: desktop ? "mouse" : "touch", button: 0 });
    expect(control).not.toHaveClass("focus:ring-2");
    fireEvent.keyDown(button("Neon"), { key: "Tab" });
    expect(control).toHaveClass("focus:ring-2");
  });

  it("links compatible levels, falls back to the new default and closes on a plain model", async () => {
    const { dialog, onSave, onOpenChange } = setup(desktop);
    expect(document.querySelector('[data-slot="sheet-overlay"]') !== null).toBe(!desktop);
    expect(within(dialog).queryByRole("button", { name: /保存|取消/ })).toBeNull();
    expect(slider()).toHaveAttribute("aria-valuetext", "高");
    expect(screen.queryByRole("button", { name: "恢复默认强度" })).toBeNull();
    fireEvent.click(button("Neon"));
    expect(button("Neon")).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByRole("radio")).toBeNull();
    expect(screen.queryByRole("searchbox")).toBeNull();
    fireEvent.click(button("返回"));
    expect(onSave).not.toHaveBeenCalled();

    fireEvent.click(button("Neon"));
    fireEvent.click(button("Carbon"));
    expect(onSave).toHaveBeenLastCalledWith("carbon", "high");
    await waitFor(() => expect(slider()).toHaveAttribute("aria-disabled", "false"));
    fireEvent.keyDown(slider(), { key: "ArrowLeft" });
    expect(onSave).toHaveBeenLastCalledWith("carbon", "medium");
    await waitFor(() => expect(button("Carbon")).toBeEnabled());
    expect(slider()).toHaveAttribute("aria-valuetext", "中");
    fireEvent.click(button("Carbon"));
    fireEvent.click(button("Plain"));
    expect(onSave).toHaveBeenLastCalledWith("plain", undefined);
    expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false);
    await act(async () => {});
  });

  it("rolls back a failed optimistic model switch and a failed effort change", async () => {
    const { onSave, onOpenChange } = setup(desktop, {
      ...controls,
      currentReasoningEffort: "xhigh",
    });
    onSave.mockRejectedValueOnce(new Error("模型不可用"));
    fireEvent.click(button("Neon"));
    fireEvent.click(button("Carbon"));
    expect(onSave).toHaveBeenCalledExactlyOnceWith("carbon", "medium");
    expect(slider()).toHaveAttribute("aria-valuetext", "中");
    expect(button("Carbon")).toBeDisabled();
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("模型不可用"));
    expect(button("Neon")).toHaveAttribute("aria-pressed", "true");
    expect(onOpenChange).not.toHaveBeenCalled();
    fireEvent.click(button("返回"));
    onSave.mockRejectedValueOnce(new Error("请稍后重试"));
    fireEvent.keyDown(slider(), { key: "Home" });
    expect(slider()).toHaveAttribute("aria-valuetext", "低");
    await waitFor(() => expect(slider()).toHaveAttribute("aria-valuetext", "超高"));
    expect(toast.error).toHaveBeenCalledWith("请稍后重试");
  });

  it("opens the list for one level, searches names and IDs, and resets the exiting list on reopen", async () => {
    // Radix Presence keeps a live computed style until animationend.
    const getStyle = window.getComputedStyle;
    vi.spyOn(window, "getComputedStyle").mockImplementation((element, pseudo) => {
      const style = getStyle(element, pseudo);
      if (element.matches('[data-slot="session-model-picker"]')) {
        Object.defineProperty(style, "animationName", {
          get: () => (element.getAttribute("data-state") === "closed" ? "exit" : "none"),
        });
      }
      return style;
    });
    const catalog = {
      ...controls,
      currentModelId: "fixed",
      models: [
        ...controls.models,
        ...Array.from({ length: 6 }, (_, i) => ({ id: "api-" + i, label: "Model " + i })),
      ],
    };
    const { dialog, setOpen, onSave } = setup(desktop, catalog);
    expect(screen.queryByRole("slider")).toBeNull();
    expect(screen.queryByRole("button", { name: "返回" })).toBeNull();
    const search = screen.getByRole("searchbox", { name: "搜索模型" });
    fireEvent.change(search, { target: { value: "missing" } });
    expect(screen.getByText("没有匹配的模型")).toBeVisible();
    fireEvent.change(search, { target: { value: "mOdEl 4" } });
    expect(button("Model 4")).toBeVisible();
    fireEvent.change(search, { target: { value: "API-5" } });
    expect(button("Model 5")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Model 4" })).toBeNull();
    setOpen(false, controls);
    expect(dialog).toBeInTheDocument();
    expect(dialog).toHaveAttribute("data-state", "closed");
    expect(search).toHaveValue("API-5");
    setOpen(true, { ...catalog, currentModelId: "neon", currentReasoningEffort: "medium" });
    expect(dialog).toHaveAttribute("data-state", "open");
    expect(slider()).toHaveAttribute("aria-valuetext", "中");
    fireEvent.click(button("Neon"));
    expect(screen.getByRole("searchbox")).toHaveValue("");
    expect(onSave).not.toHaveBeenCalled();
  });

  it("does not lock or close a new edit when the previous save resolves", async () => {
    const { onOpenChange, onSave, setOpen } = setup(desktop);
    let finish!: () => void;
    onSave.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    fireEvent.keyDown(slider(), { key: "End" });
    expect(onSave).toHaveBeenCalledOnce();
    expect(slider()).toHaveAttribute("aria-disabled", "true");
    setOpen(false);
    setOpen(true);
    fireEvent.click(button("Neon"));
    await act(async () => finish());
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(button("Neon")).toHaveAttribute("aria-pressed", "true");
  });
});

it("previews drag steps continuously, commits once on release and cancels without a request", async () => {
  const { dialog, onSave } = setup(true);
  const control = slider();
  const rail = dialog.querySelector<HTMLElement>('[data-slot="session-effort-rail"]')!;
  vi.spyOn(rail, "getBoundingClientRect").mockReturnValue(new DOMRect(20, 10, 270, 24));
  control.setPointerCapture = vi.fn();
  function pointer(type: string, clientX: number, pointerId = 4) {
    const event = new MouseEvent(type, { bubbles: true, button: 0, clientX });
    Object.defineProperty(event, "pointerId", { value: pointerId });
    fireEvent(control, event);
  }
  pointer("pointerdown", 200);
  expect(control.setPointerCapture).toHaveBeenCalledWith(4);
  pointer("pointermove", 110);
  expect(control).toHaveAttribute("aria-valuetext", "中");
  pointer("pointermove", 0);
  expect(control).toHaveAttribute("aria-valuetext", "低");
  pointer("pointerup", 290, 5);
  pointer("pointercancel", 0);
  expect(control).toHaveAttribute("aria-valuetext", "高");
  pointer("pointerdown", 200);
  pointer("pointermove", 120);
  pointer("pointermove", 400);
  expect(control).toHaveAttribute("aria-valuetext", "超高");
  expect(onSave).not.toHaveBeenCalled();
  await act(async () => pointer("pointerup", 400));
  pointer("lostpointercapture", 400);
  expect(onSave).toHaveBeenCalledExactlyOnceWith("neon", "xhigh");
  pointer("pointerdown", 20);
  await act(async () => pointer("pointerup", 20));
  expect(onSave).toHaveBeenCalledTimes(2);
  expect(onSave).toHaveBeenLastCalledWith("neon", "low");
});

it("supports keyboard steps and localizes all known levels, retaining unknown provider labels", async () => {
  const values = [
    "none",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
    "ultra",
    "persistent",
    "custom",
  ];
  const { onSave } = setup(true, {
    models: [{ id: "m", label: "Sample", reasoningEfforts: levels(...values) }],
    currentModelId: "m",
    currentReasoningEffort: "none",
    canCompact: false,
  });
  const control = slider();
  const press = async (key: string) => {
    await act(async () => fireEvent.keyDown(control, { key }));
  };
  expect(control).toHaveAttribute("aria-valuetext", "无");
  expect(screen.queryByRole("button", { name: "恢复默认强度" })).toBeNull();
  await press("ArrowLeft");
  expect(onSave).not.toHaveBeenCalled();
  for (const label of ["极低", "低", "中", "高", "超高", "最高", "Ultra", "持续", "custom label"]) {
    await press("ArrowRight");
    expect(control).toHaveAttribute("aria-valuetext", label);
  }
  expect(onSave.mock.calls.map(([_, value]) => value)).toEqual(values.slice(1));
  await press("ArrowLeft");
  expect(control).toHaveAttribute("aria-valuetext", "持续");
  await press("Home");
  expect(control).toHaveAttribute("aria-valuetext", "无");
  await press("End");
  expect(control).toHaveAttribute("aria-valuetext", "custom label");
});
