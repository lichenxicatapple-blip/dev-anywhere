import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DOUBAO_DEFAULT_SPEAKER, createBundledDoubaoVoiceCapabilities } from "@dev-anywhere/shared";

const mock = vi.hoisted(() => ({
  requestVoiceConfig: vi.fn(),
  requestVoiceCapabilities: vi.fn(),
  testVoiceConfig: vi.fn(),
  updateVoiceConfig: vi.fn(),
  prepare: vi.fn(),
  acquire: vi.fn(),
  release: vi.fn(),
  enqueue: vi.fn(),
  stop: vi.fn(),
  createPlayer: vi.fn(),
}));
vi.mock("@/hooks/use-relay-setup", () => ({ relayClientRef: mock }));
vi.mock("@/voice/browser-audio-session", () => ({ voiceAudioSession: { acquire: mock.acquire } }));
vi.mock("@/voice/voice-playback-context", () => ({
  voicePlaybackContext: { prepare: mock.prepare },
}));
vi.mock("@/voice/pcm-stream-player", () => ({
  PcmStreamPlayer: class {
    constructor(context: unknown, rate: number) {
      mock.createPlayer(context, rate);
    }
    enqueue = mock.enqueue;
    stop = mock.stop;
  },
}));

import { VoiceSettingsPanel } from "./voice-settings-panel";
import { useVoicePilotStore } from "@/voice/voice-pilot-store";

const config = {
  provider: "volcengine-doubao",
  configured: true,
  appId: "demo",
  hasAccessToken: true,
  speaker: DOUBAO_DEFAULT_SPEAKER,
  speakerGender: "female",
  speechStyle: "natural",
  idleTimeoutMinutes: 5,
  botName: "小助",
  resourceId: "volc.seedasr.sauc.duration",
  openApiAccessKeyId: "",
  hasOpenApiSecretKey: false,
};
const syncConfig = { ...config, openApiAccessKeyId: "test-ak", hasOpenApiSecretKey: true };
const catalog = createBundledDoubaoVoiceCapabilities();
const custom = { value: "S_demo", label: "豆姐", source: "custom" as const };
const audio = {
  success: true,
  audioEncoding: "pcm_s16le",
  audioSampleRate: 24000,
  audioBase64: "AQIDBA==",
};

const button = (name: string) => screen.getByRole("button", { name });
const combobox = () => screen.getByRole("combobox", { name: "语音音色" });
const pickVoice = (name: string) => {
  fireEvent.click(combobox());
  fireEvent.click(screen.getByRole("option", { name }));
};
const change = (name: string, value: string) =>
  fireEvent.change(screen.getByLabelText(name), { target: { value } });
const expand = () => fireEvent.click(button("同步我的复刻音色（可选）"));
async function open(saved: typeof config = config) {
  mock.requestVoiceConfig.mockResolvedValue({ config: saved });
  const view = render(<VoiceSettingsPanel />);
  await waitFor(() => expect(button("保存")).toBeEnabled());
  return view;
}

beforeEach(() => {
  vi.resetAllMocks();
  useVoicePilotStore.getState().resetAll();
  mock.requestVoiceCapabilities.mockResolvedValue({ capabilities: catalog });
  mock.testVoiceConfig.mockResolvedValue(audio);
  mock.updateVoiceConfig.mockResolvedValue({ success: true, config });
  mock.prepare.mockResolvedValue({ state: "running" });
  mock.acquire.mockReturnValue({ release: mock.release });
  mock.enqueue.mockReturnValue(100);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("Doubao settings", () => {
  it("leaves room for focus rings without shifting the fields inside the scroll area", async () => {
    const { container } = await open();
    const scrollArea = container.querySelector('[data-slot="voice-settings-scroll"]');
    expect(scrollArea).toHaveClass("-ml-1", "pl-1", "-my-1", "py-1", "pr-4", "sm:pr-1");
  });

  it("keeps the voice popper on one scroll surface when reversing near either edge", async () => {
    await open();
    fireEvent.click(combobox());
    const content = screen.getByRole("listbox");
    expect(content).toHaveAttribute("data-slot", "select-content");
    const viewport = content.querySelector<HTMLElement>("[data-radix-select-viewport]")!;
    // jsdom has no layout. Give Radix a scrollable list with 284px of travel.
    Object.defineProperties(viewport, {
      clientHeight: { value: 284 },
      scrollHeight: { value: 568 },
    });
    // Radix attaches its scroll listeners only after it positions the menu.
    const selected = within(content).getByRole("option", { name: "VV" });
    await waitFor(() => expect(selected).toHaveFocus());
    for (const scrollTop of [0, 1, 284, 283, 0]) {
      fireEvent.scroll(viewport, { target: { scrollTop } });
      expect(content.querySelector('[data-slot="select-scroll-up-button"]')).toBeNull();
      expect(content.querySelector('[data-slot="select-scroll-down-button"]')).toBeNull();
    }
    expect(content).toHaveClass("overflow-hidden");
    expect(content).not.toHaveClass("overflow-y-auto");
    expect(viewport).toHaveClass("overscroll-contain", "touch-pan-y");
    expect(viewport).not.toHaveClass("h-[var(--radix-select-trigger-height)]");
  });

  it("aligns voice descriptions after labels and keeps the checkmark on the right", async () => {
    mock.requestVoiceCapabilities.mockResolvedValue({
      capabilities: { ...catalog, voices: [...catalog.voices, custom] },
    });
    await open({ ...syncConfig, speaker: custom.value });
    const trigger = combobox();
    const cloneLabel = await within(trigger).findByText("豆姐");
    expect(cloneLabel).toHaveClass("truncate");
    expect(cloneLabel).not.toHaveClass("min-w-[2em]");
    fireEvent.click(trigger);

    const clone = screen.getByRole("option", { name: "豆姐" });
    expect(clone).toHaveClass("gap-2", "*:[span]:last:flex", "*:[span]:last:gap-2");
    expect(clone.querySelector('[data-slot="select-item-label"]')).toBeNull();
    expect(clone.querySelector('[data-slot="select-item-description"]')).toBeNull();
    const indicator = clone.querySelector('[data-slot="select-item-indicator"]');
    expect(indicator).toHaveClass("absolute", "right-2");
    expect(indicator?.querySelector("svg")).toBeInTheDocument();

    const official = within(screen.getByRole("group", { name: "官方音色" }));
    for (const [name, description] of [
      ["VV", "灵动女声"],
      ["小荷", "温柔女声"],
      ["云舟", "沉稳男声"],
      ["小天", "清爽男声"],
    ]) {
      const option = official.getByRole("option", { name });
      expect(option).toHaveClass("gap-2.5", "pr-8");
      const label = option.querySelector('[data-slot="select-item-label"]');
      expect(label).toHaveClass("min-w-[2em]", "max-w-[70%]", "shrink-0", "truncate");
      expect(label?.textContent).toBe(name);
      const subtitle = option.querySelector('[data-slot="select-item-description"]');
      expect(subtitle).toHaveClass("truncate", "text-xs", "text-muted-foreground");
      expect(subtitle).not.toHaveClass("ml-auto");
      expect(subtitle?.textContent).toBe(description);
      expect(label?.nextElementSibling).toBe(subtitle);
    }

    fireEvent.click(official.getByRole("option", { name: "VV" }));
    const label = within(trigger).getByText("VV");
    expect(label).toHaveClass("min-w-[2em]", "truncate");
    expect(label.parentElement).toHaveClass("gap-2.5");
    expect(label.nextElementSibling).toHaveTextContent("灵动女声");
  });

  it("loads the saved idle timeout and saves zero without changing the voice test", async () => {
    await open({ ...config, idleTimeoutMinutes: 15 });
    const trigger = screen.getByRole("combobox", { name: "无语音自动退出" });
    expect(trigger).toHaveTextContent("15 分钟");
    fireEvent.click(trigger);
    const list = within(screen.getByRole("listbox"));
    expect(list.getAllByRole("option").map((item) => item.textContent)).toEqual([
      "5 分钟默认",
      "10 分钟",
      "15 分钟",
      "30 分钟",
      "关闭不自动退出",
    ]);
    fireEvent.click(list.getByText("10 分钟"));
    fireEvent.click(button("测试"));
    expect(mock.testVoiceConfig.mock.calls[0][0]).not.toHaveProperty("idleTimeoutMinutes");
    await screen.findByText("测试完成");
    fireEvent.click(trigger);
    fireEvent.click(within(screen.getByRole("listbox")).getByText("关闭"));
    expect(trigger).toHaveTextContent("关闭");
    expect(screen.getByText("测试完成")).toBeVisible();
    expect(mock.updateVoiceConfig).not.toHaveBeenCalled();
    mock.updateVoiceConfig.mockResolvedValue({
      success: true,
      config: { ...config, idleTimeoutMinutes: 0 },
    });
    fireEvent.click(button("保存"));
    await screen.findByText("已保存");
    expect(mock.updateVoiceConfig).toHaveBeenCalledWith(
      expect.objectContaining({ idleTimeoutMinutes: 0 }),
    );
    expect(trigger).toHaveTextContent("关闭");
  });

  it("previews unsaved speech styles, resets feedback and saves the selected style", async () => {
    await open();
    const trigger = screen.getByRole("combobox", { name: "播报语气" });
    expect(trigger.textContent).toBe("自然原声");
    fireEvent.click(trigger);
    const list = within(screen.getByRole("listbox"));
    expect(list.getAllByRole("option").map((item) => item.textContent)).toEqual([
      "自然原声",
      "温柔甜美",
      "俏皮撒娇",
      "知性严肃",
    ]);
    fireEvent.click(list.getByText("俏皮撒娇"));
    expect(trigger.textContent).toBe("俏皮撒娇");
    fireEvent.click(button("测试"));
    expect(mock.testVoiceConfig).toHaveBeenCalledWith({
      provider: config.provider,
      speaker: config.speaker,
      speakerGender: "female",
      speechStyle: "playful",
    });
    expect(mock.updateVoiceConfig).not.toHaveBeenCalled();
    await screen.findByText("测试完成");
    fireEvent.click(trigger);
    fireEvent.click(within(screen.getByRole("listbox")).getByText("知性严肃"));
    expect(screen.queryByText("测试完成")).toBeNull();
    mock.updateVoiceConfig.mockResolvedValue({
      success: true,
      config: { ...config, speechStyle: "serious" },
    });
    fireEvent.click(button("保存"));
    await screen.findByText("已保存");
    expect(mock.updateVoiceConfig).toHaveBeenCalledWith({
      provider: config.provider,
      speaker: config.speaker,
      speakerGender: "female",
      speechStyle: "serious",
    });
    expect(trigger.textContent).toBe("知性严肃");
  });

  it("resolves official male styles and previews and persists the gender of a clone", async () => {
    await open({ ...config, speaker: "S_demo" });
    const style = screen.getByRole("combobox", { name: "播报语气" });
    expect(button("女声")).toHaveAttribute("aria-pressed", "true");
    pickVoice("云舟");
    expect(screen.queryByRole("group", { name: "复刻音色性别" })).toBeNull();
    fireEvent.click(style);
    const options = within(screen.getByRole("listbox"));
    expect(options.getAllByRole("option").map((item) => item.textContent)).toEqual([
      "自然原声",
      "温和儒雅",
      "幽默讨喜",
      "冷峻威严",
    ]);
    fireEvent.click(options.getByText("幽默讨喜"));
    pickVoice("S_demo");
    expect(style).toHaveTextContent("俏皮撒娇");
    fireEvent.click(button("男声"));
    expect(button("男声")).toHaveAttribute("aria-pressed", "true");
    expect(style.textContent).toBe("幽默讨喜");
    const fields = {
      provider: config.provider,
      speaker: "S_demo",
      speakerGender: "male",
      speechStyle: "playful",
    };
    fireEvent.click(button("测试"));
    expect(mock.testVoiceConfig).toHaveBeenCalledWith(fields);
    await screen.findByText("测试完成");
    mock.updateVoiceConfig.mockResolvedValue({ success: true, config: { ...config, ...fields } });
    fireEvent.click(button("保存"));
    await screen.findByText("已保存");
    expect(mock.updateVoiceConfig).toHaveBeenCalledWith(fields);
    expect(button("男声")).toHaveAttribute("aria-pressed", "true");
    pickVoice("VV");
    expect(style).toHaveTextContent("俏皮撒娇");
    expect(screen.queryByRole("button", { name: "男声" })).toBeNull();
  });

  it("shows the main fields, echoes AppID and masks both saved secrets", async () => {
    await open({ ...syncConfig, speaker: "ICL_zh_sample" });
    expect(screen.getByRole("combobox", { name: "供应商" })).toHaveTextContent("火山引擎（豆包）");
    const speakerLock = screen.getByRole("switch", { name: "仅响应主说话人" });
    expect(speakerLock).toHaveAttribute("aria-checked", "false");
    fireEvent.click(speakerLock);
    expect(speakerLock).toHaveAttribute("aria-checked", "true");
    expect(window.localStorage.getItem("dev_anywhere_voicePilotSpeakerLock")).toBe("1");
    expect(screen.getByLabelText("AppID")).toHaveValue("demo");
    expect(screen.getByLabelText("Access Token")).toHaveValue("");
    expect(screen.getByLabelText("Access Token")).toHaveAttribute("placeholder", "••••••••");
    const syncToggle = button("同步我的复刻音色（可选）");
    expect(syncToggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByLabelText("AccessKey ID")).not.toBeVisible();
    expect(combobox()).toHaveTextContent("ICL_zh_sample");
    fireEvent.click(combobox());
    const officialGroup = screen.getByRole("group", { name: "官方音色" });
    expect(within(officialGroup).getAllByRole("option")).toHaveLength(4);
    expect(within(officialGroup).getByText("灵动女声")).toBeVisible();
    expect(screen.getByRole("option", { name: "ICL_zh_sample" })).toBeInTheDocument();
    expect(within(screen.getByRole("listbox")).queryByText(/·/)).toBeNull();
    fireEvent.click(screen.getByRole("option", { name: "ICL_zh_sample" }));
    expand();
    expect(syncToggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByLabelText("AccessKey ID")).toBeVisible();
    expect(screen.getByLabelText("AccessKey ID")).toHaveValue("test-ak");
    expect(screen.getByLabelText("SecretAccessKey")).toHaveAttribute("type", "password");
    expect(screen.getByLabelText("SecretAccessKey")).toHaveAttribute("placeholder", "••••••••");
    expect(screen.getByText(/填写火山引擎 API 访问密钥/)).toBeVisible();
    fireEvent.keyDown(screen.getByLabelText("AccessKey ID"), { key: "Escape" });
    expect(syncToggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByLabelText("AccessKey ID")).not.toBeVisible();
    expect(useVoicePilotStore.getState().configured).toBe(true);
    expect(mock.requestVoiceCapabilities).toHaveBeenCalledOnce();
  });

  it("refreshes an unsaved account, selects a clone and saves only when asked", async () => {
    await open({ ...config, configured: false, appId: "", hasAccessToken: false });
    expect(mock.requestVoiceCapabilities).not.toHaveBeenCalled();
    change("AppID", " preview ");
    change("Access Token", " test-token ");
    expand();
    change("AccessKey ID", " test-ak ");
    change("SecretAccessKey", " test-sk ");
    mock.requestVoiceCapabilities.mockResolvedValue({
      capabilities: { ...catalog, voices: [...catalog.voices, custom] },
    });
    fireEvent.click(button("刷新音色"));
    await waitFor(() =>
      expect(mock.requestVoiceCapabilities).toHaveBeenCalledWith({
        appId: "preview",
        openApiAccessKeyId: "test-ak",
        openApiSecretKey: "test-sk",
      }),
    );
    fireEvent.click(combobox());
    const group = await screen.findByRole("group", { name: "我的音色" });
    expect(within(group).getByRole("option", { name: custom.label })).toBeVisible();
    expect(mock.updateVoiceConfig).not.toHaveBeenCalled();
    fireEvent.click(within(group).getByRole("option", { name: custom.label }));
    mock.updateVoiceConfig.mockResolvedValue({
      success: true,
      config: { ...syncConfig, appId: "preview", speaker: custom.value },
    });
    fireEvent.click(button("保存"));
    expect(await screen.findByText("已保存")).toBeVisible();
    expect(mock.updateVoiceConfig).toHaveBeenCalledWith({
      provider: "volcengine-doubao",
      speakerGender: "female",
      speechStyle: "natural",
      appId: "preview",
      accessToken: "test-token",
      speaker: custom.value,
      openApiAccessKeyId: "test-ak",
      openApiSecretKey: "test-sk",
    });
    expect(screen.getByLabelText("Access Token")).toHaveValue("");
    expect(screen.getByLabelText("SecretAccessKey")).toHaveValue("");
    expect(useVoicePilotStore.getState().configured).toBe(true);
  });

  it("keeps official and manually entered voices usable if OpenAPI fails", async () => {
    mock.requestVoiceCapabilities.mockResolvedValue({
      capabilities: { ...catalog, customVoicesUnavailable: true },
    });
    await open(syncConfig);
    expect(screen.getByText(/暂时无法同步/)).toBeVisible();
    fireEvent.click(combobox());
    expect(
      within(screen.getByRole("group", { name: "官方音色" })).getAllByRole("option"),
    ).toHaveLength(4);
    fireEvent.click(screen.getByRole("option", { name: "手动填写音色 ID" }));
    change("音色 ID", "invalid/id");
    expect(button("保存")).toBeDisabled();
    expect(button("测试")).toBeDisabled();
    change("音色 ID", "ICL_zh_myVoice");
    mock.updateVoiceConfig.mockResolvedValue({
      success: true,
      config: { ...syncConfig, speaker: "ICL_zh_myVoice" },
    });
    fireEvent.click(button("保存"));
    await screen.findByText("已保存");
    expect(mock.updateVoiceConfig).toHaveBeenCalledWith({
      provider: config.provider,
      speakerGender: "female",
      speechStyle: "natural",
      speaker: "ICL_zh_myVoice",
    });
    expect(combobox()).toHaveTextContent("ICL_zh_myVoice");
  });

  it("unlocks playback in the test click and plays real 24 kHz bytes with temporary credentials", async () => {
    await open();
    vi.useFakeTimers();
    change("Access Token", "preview-token");
    pickVoice("手动填写音色 ID");
    change("音色 ID", "S_example");
    fireEvent.click(button("测试"));
    expect(mock.prepare).toHaveBeenCalledOnce();
    expect(mock.acquire).toHaveBeenCalledWith("playback");
    expect(mock.testVoiceConfig).toHaveBeenCalledWith({
      provider: config.provider,
      speakerGender: "female",
      speechStyle: "natural",
      accessToken: "preview-token",
      speaker: "S_example",
    });
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(mock.createPlayer).toHaveBeenCalledWith({ state: "running" }, 24000);
    expect(mock.enqueue).toHaveBeenCalledWith(new Uint8Array([1, 2, 3, 4]));
    expect(screen.getByText("正在播放测试音频")).toBeVisible();
    expect(button("保存")).toBeDisabled();
    await act(async () => vi.advanceTimersByTimeAsync(200));
    expect(mock.release).toHaveBeenCalledOnce();
    const testRow = document.querySelector<HTMLElement>('[data-slot="voice-settings-test-row"]')!;
    const footer = document.querySelector<HTMLElement>('[data-slot="voice-settings-footer"]')!;
    expect(within(testRow).getByText("测试完成")).toBeVisible();
    expect(within(footer).queryByText("测试完成")).toBeNull();
    expect(button("保存")).toBeEnabled();
    expect(mock.updateVoiceConfig).not.toHaveBeenCalled();
  });

  it.each(["Access Token", "SecretAccessKey"])(
    "clears %s independently after confirmation and save",
    async (label) => {
      await open(syncConfig);
      if (label === "SecretAccessKey") expand();
      fireEvent.click(button("清空 " + label));
      fireEvent.click(button("确认清空"));
      expect(mock.updateVoiceConfig).not.toHaveBeenCalled();
      fireEvent.click(button("保存"));
      await screen.findByText("已保存");
      expect(mock.updateVoiceConfig).toHaveBeenCalledWith({
        provider: config.provider,
        speakerGender: "female",
        speechStyle: "natural",
        speaker: config.speaker,
        ...(label === "Access Token"
          ? { clearCredentials: true }
          : { clearOpenApiCredentials: true }),
      });
    },
  );

  it("does not let stale account results overwrite a newer credential edit", async () => {
    await open();
    let finish!: (v: unknown) => void;
    mock.requestVoiceCapabilities.mockReturnValueOnce(
      new Promise((r) => {
        finish = r;
      }),
    );
    fireEvent.click(button("刷新音色"));
    change("AppID", "different");
    await act(async () => finish({ capabilities: { ...catalog, voices: [custom] } }));
    expect(screen.queryByText(custom.label)).toBeNull();
  });

  it("retains the selected ID in the menu if a refresh fails before saving", async () => {
    mock.requestVoiceCapabilities.mockResolvedValueOnce({
      capabilities: { ...catalog, voices: [custom] },
    });
    await open(syncConfig);
    await waitFor(() => expect(mock.requestVoiceCapabilities).toHaveBeenCalledOnce());
    pickVoice(custom.label);
    mock.requestVoiceCapabilities.mockRejectedValueOnce(new Error("offline"));
    fireEvent.click(button("刷新音色"));
    await screen.findByText(/暂时无法同步/);
    expect(combobox()).toHaveTextContent(custom.value);
    fireEvent.click(combobox());
    expect(screen.getByRole("option", { name: custom.value })).toBeVisible();
    fireEvent.click(screen.getByRole("option", { name: custom.value }));
    fireEvent.click(button("测试"));
    await screen.findByText("正在播放测试音频");
    expect(mock.testVoiceConfig).toHaveBeenCalledWith({
      provider: config.provider,
      speakerGender: "female",
      speechStyle: "natural",
      speaker: custom.value,
    });
  });

  it("reports missing PCM, restores the playback lease and never fakes a success", async () => {
    await open();
    mock.testVoiceConfig.mockResolvedValueOnce({ success: true });
    fireEvent.click(button("测试"));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("没有收到可播放的测试音频");
    expect(document.querySelector('[data-slot="voice-settings-test-row"]')?.contains(alert)).toBe(
      true,
    );
    expect(document.querySelector('[data-slot="voice-settings-footer"]')?.contains(alert)).toBe(
      false,
    );
    expect(mock.release).toHaveBeenCalledOnce();
    expect(mock.enqueue).not.toHaveBeenCalled();
  });

  it("prevents playback after the panel unmounts", async () => {
    const view = await open();
    let finish!: (v: unknown) => void;
    mock.testVoiceConfig.mockReturnValueOnce(
      new Promise((r) => {
        finish = r;
      }),
    );
    fireEvent.click(button("测试"));
    view.unmount();
    await act(async () => finish(audio));
    expect(mock.release).toHaveBeenCalledOnce();
    expect(mock.enqueue).not.toHaveBeenCalled();
  });
});
