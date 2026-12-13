import { useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  playerEnqueue,
  playerStop,
  kickRelayClient,
  requestBrowserNotificationPermission,
  requestRelayClients,
  requestVoiceCapabilities,
  requestVoiceConfig,
  reconnectRelayClient,
  testVoiceConfig,
  toastError,
  toastInfo,
  toastSuccess,
  updateVoiceConfig,
} = vi.hoisted(() => ({
  playerEnqueue: vi.fn(),
  playerStop: vi.fn(),
  kickRelayClient: vi.fn(),
  requestBrowserNotificationPermission: vi.fn(),
  requestRelayClients: vi.fn(),
  requestVoiceCapabilities: vi.fn(),
  requestVoiceConfig: vi.fn(),
  reconnectRelayClient: vi.fn(),
  testVoiceConfig: vi.fn(),
  toastError: vi.fn(),
  toastInfo: vi.fn(),
  toastSuccess: vi.fn(),
  updateVoiceConfig: vi.fn(),
}));

vi.mock("@/lib/browser-notifications", () => ({
  requestBrowserNotificationPermission,
}));

vi.mock("@/components/toast", () => ({
  toast: {
    error: toastError,
    info: toastInfo,
    success: toastSuccess,
  },
}));

vi.mock("@/hooks/use-relay-setup", () => ({
  relayClientRef: {
    kickRelayClient,
    requestRelayClients,
    requestVoiceCapabilities,
    requestVoiceConfig,
    testVoiceConfig,
    updateVoiceConfig,
  },
  reconnectRelayClient,
  wsManagerRef: null,
}));

vi.mock("@/voice/pcm-stream-player", () => ({
  PcmStreamPlayer: class {
    enqueue = playerEnqueue;
    stop = playerStop;
  },
}));

import { createBundledBailianVoiceCapabilities } from "@dev-anywhere/shared";
import { SettingsDialog } from "./settings-dialog";
import { useAppStore } from "@/stores/app-store";
import * as speakerEnrollment from "@/voice/speaker-enrollment";
import { SPEAKER_PHRASE } from "@/voice/speaker-lock";
import { useSpeakerProfile } from "@/voice/speaker-profile";

const SAFARI_MACINTOSH_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/26.5 Safari/605.1.15";

let currentMaxTouchPoints = 5;
let audioContextState: AudioContextState = "suspended";
let audioSessionType = "auto";
const audioContextResume = vi.fn();
const audioContextClose = vi.fn();

function installCurrentDeviceHints() {
  Object.defineProperties(window.navigator, {
    userAgent: {
      configurable: true,
      get: () => SAFARI_MACINTOSH_USER_AGENT,
    },
    platform: {
      configurable: true,
      get: () => "MacIntel",
    },
    maxTouchPoints: {
      configurable: true,
      get: () => currentMaxTouchPoints,
    },
    audioSession: {
      configurable: true,
      get: () => ({
        get type() {
          return audioSessionType;
        },
        set type(next: string) {
          audioSessionType = next;
        },
      }),
    },
  });
}

function restoreCurrentDeviceHints() {
  Reflect.deleteProperty(window.navigator, "userAgent");
  Reflect.deleteProperty(window.navigator, "platform");
  Reflect.deleteProperty(window.navigator, "maxTouchPoints");
  Reflect.deleteProperty(window.navigator, "audioSession");
}

function chooseVoiceSetting(label: string, optionName: string) {
  fireEvent.click(screen.getByRole("button", { name: label }));
  fireEvent.click(screen.getByRole("option", { name: optionName }));
}

describe("SettingsDialog", () => {
  afterEach(() => {
    cleanup();
    useSpeakerProfile.setState(useSpeakerProfile.getInitialState());
    restoreCurrentDeviceHints();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  beforeEach(() => {
    currentMaxTouchPoints = 5;
    audioSessionType = "auto";
    installCurrentDeviceHints();
    localStorage.clear();
    document.documentElement.removeAttribute("data-theme");
    document.querySelector('meta[name="color-scheme"]')?.remove();
    const colorSchemeMeta = document.createElement("meta");
    colorSchemeMeta.setAttribute("name", "color-scheme");
    colorSchemeMeta.setAttribute("content", "light");
    document.head.append(colorSchemeMeta);
    useAppStore.setState({
      inputModePreference: "auto",
      latencyMonitorEnabled: false,
      proxies: [
        { proxyId: "proxy-1", name: "Work Mac", version: "0.9.0", online: true, sessions: [] },
      ],
      proxyListLoaded: true,
      ptyScrollTraceEnabled: false,
      sessionIdleNotificationsEnabled: false,
      themePreference: "auto",
    });
    playerEnqueue.mockReset();
    playerStop.mockReset();
    requestRelayClients.mockReset();
    requestRelayClients.mockResolvedValue([
      {
        clientId: "current-client",
        connectedAt: Date.now() - 60_000,
        current: true,
        userAgent:
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/26.5 Safari/605.1.15",
        platform: "MacIntel",
        maxTouchPoints: 5,
        browserName: "Safari",
        osName: "iPad",
        deviceKind: "tablet",
        remoteAddress: "127.0.0.1",
      },
      {
        clientId: "other-client",
        proxyId: "proxy-1",
        connectedAt: Date.now() - 120_000,
        userAgent:
          "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/26.5 Safari/605.1.15",
        browserName: "Safari",
        osName: "iPad",
        deviceKind: "tablet",
        remoteAddress: "192.168.1.23",
      },
    ]);
    kickRelayClient.mockReset();
    kickRelayClient.mockResolvedValue({ clientId: "other-client", success: true });
    requestBrowserNotificationPermission.mockReset();
    requestBrowserNotificationPermission.mockResolvedValue("granted");
    toastError.mockReset();
    toastInfo.mockReset();
    toastSuccess.mockReset();
    requestVoiceCapabilities.mockReset();
    requestVoiceCapabilities.mockResolvedValue({
      capabilities: {
        asrModels: [
          {
            value: "qwen3-asr-flash-realtime-live",
            label: "Qwen3 ASR · 动态实时",
            source: "official",
          },
        ],
        ttsModels: [
          {
            value: "qwen-audio-3.1-tts-plus",
            label: "Qwen Audio 3.1 TTS Plus · 动态",
            source: "official",
          },
        ],
        ttsVoices: [
          {
            value: "longanhuan-live",
            label: "龙安欢 · 女 · 动态元气 · 20-30",
            gender: "female",
            age: "20-30",
            model: "qwen-audio-3.1-tts-plus",
            source: "official",
          },
          {
            value: "longanlang-live",
            label: "龙安朗 · 男 · 动态清爽 · 20-25",
            gender: "male",
            age: "20-25",
            model: "qwen-audio-3.1-tts-plus",
            source: "official",
          },
        ],
        fetchedAt: 1760000000000,
      },
    });
    requestVoiceConfig.mockReset();
    requestVoiceConfig.mockResolvedValue({
      config: {
        provider: "aliyun-bailian",
        configured: false,
        region: "cn",
        asrModel: "qwen3-asr-flash-realtime-live",
        ttsModel: "qwen-audio-3.1-tts-plus",
        ttsVoice: "longanhuan-live",
        turnIdleSeconds: 3,
      },
    });
    updateVoiceConfig.mockReset();
    reconnectRelayClient.mockReset();
    reconnectRelayClient.mockResolvedValue(undefined);
    testVoiceConfig.mockReset();
    testVoiceConfig.mockResolvedValue({ success: true });
    updateVoiceConfig.mockResolvedValue({
      success: true,
      config: {
        provider: "aliyun-bailian",
        configured: true,
        region: "cn",
        asrModel: "qwen3-asr-flash-realtime-live",
        ttsModel: "qwen-audio-3.1-tts-plus",
        ttsVoice: "longanlang-live",
        turnIdleSeconds: 6,
      },
    });
    audioContextState = "suspended";
    audioContextResume.mockReset();
    audioContextResume.mockImplementation(async () => {
      audioContextState = "running";
    });
    audioContextClose.mockReset();
    audioContextClose.mockImplementation(async () => {
      audioContextState = "closed";
    });
    vi.stubGlobal(
      "AudioContext",
      vi.fn().mockImplementation(function MockAudioContext() {
        return {
          close: audioContextClose,
          currentTime: 0,
          resume: audioContextResume,
          get state() {
            return audioContextState;
          },
        };
      }),
    );
  });

  it("retains the active subview while closing and resets it on reopen", () => {
    const getComputedStyle = window.getComputedStyle.bind(window);
    vi.spyOn(window, "getComputedStyle").mockImplementation((element, pseudoElement) => {
      const styles = getComputedStyle(element, pseudoElement);
      Object.defineProperty(styles, "animationName", {
        configurable: true,
        get: () =>
          element.getAttribute("data-state") === "closed"
            ? "settings-dialog-close"
            : "settings-dialog-open",
      });
      return styles;
    });

    function Harness() {
      const [open, setOpen] = useState(true);
      return (
        <>
          <button
            type="button"
            data-slot="toggle-settings-harness"
            onClick={() => setOpen((current) => !current)}
          />
          <SettingsDialog open={open} onOpenChange={setOpen} />
        </>
      );
    }

    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "版本" }));
    expect(document.querySelector('[data-slot="settings-dialog"]')).toHaveAttribute(
      "data-view",
      "version",
    );

    fireEvent.click(document.querySelector('[data-slot="toggle-settings-harness"]')!);
    expect(document.querySelector('[data-slot="settings-dialog"]')).toHaveAttribute(
      "data-view",
      "version",
    );

    fireEvent.click(document.querySelector('[data-slot="toggle-settings-harness"]')!);
    expect(document.querySelector('[data-slot="settings-dialog"]')).toHaveAttribute(
      "data-view",
      "menu",
    );
  });

  it("stores the speaker lock setting locally without saving the provider configuration", async () => {
    render(<SettingsDialog open onOpenChange={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Voice Pilot" }));
    const toggle = await screen.findByRole("switch", { name: "声纹锁定" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(localStorage.getItem("dev_anywhere_voiceSpeakerLock")).toBe("1");
    expect(useAppStore.getState().voiceSpeakerLock).toBe(true);
    expect(updateVoiceConfig).not.toHaveBeenCalled();
    expect(await screen.findByText("请先保存百炼密钥和地域。")).toBeVisible();
    expect(screen.queryByRole("button", { name: "开始录音" })).toBeNull();
    fireEvent.click(toggle);
    expect(localStorage.getItem("dev_anywhere_voiceSpeakerLock")).toBe("0");
  });

  it("hides a saved voice while speaker lock is off and reuses it when enabled again", async () => {
    render(<SettingsDialog open onOpenChange={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Voice Pilot" }));
    const toggle = await screen.findByRole("switch", { name: "声纹锁定" });
    act(() => useSpeakerProfile.setState({ saved: true }));
    fireEvent.click(toggle);
    expect(screen.getByText("已绑定")).toBeVisible();
    fireEvent.click(toggle);
    expect(screen.queryByText("已绑定")).toBeNull();
    expect(screen.queryByRole("button", { name: "重新录入" })).toBeNull();
    expect(screen.queryByRole("button", { name: "删除录音" })).toBeNull();
    expect(screen.getByRole("button", { name: "录音说明" })).toBeVisible();
    expect(useSpeakerProfile.getState().saved).toBe(true);
    fireEvent.click(toggle);
    expect(screen.getByText("已绑定")).toBeVisible();
    expect(screen.getByRole("button", { name: "重新录入" })).toBeVisible();
    expect(screen.getByRole("button", { name: "删除录音" })).toBeVisible();
    fireEvent.click(toggle);
  });

  it("shows the reading prompt only while the microphone is recording", async () => {
    const { config } = await requestVoiceConfig();
    requestVoiceConfig.mockResolvedValueOnce({ config: { ...config, configured: true } });
    const record = vi
      .spyOn(speakerEnrollment, "recordSpeaker")
      .mockImplementationOnce((signal, setPhase) => {
        setPhase("permission");
        return new Promise((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      });
    render(<SettingsDialog open onOpenChange={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Voice Pilot" }));
    const toggle = await screen.findByRole("switch", { name: "声纹锁定" });
    fireEvent.click(toggle);
    const start = await screen.findByRole("button", { name: "开始录音" });
    expect(screen.queryByText(SPEAKER_PHRASE)).toBeNull();
    fireEvent.click(start);
    expect(screen.getByText("正在打开麦克风")).toBeVisible();
    expect(screen.queryByText(SPEAKER_PHRASE)).toBeNull();
    const [signal, setPhase] = record.mock.calls[0];
    act(() => setPhase("recording"));
    expect(screen.getByText("请朗读以下文字")).toBeVisible();
    expect(screen.getByText(SPEAKER_PHRASE)).toBeVisible();
    act(() => setPhase("verifying"));
    expect(screen.getByText("正在验证")).toBeVisible();
    expect(screen.queryByText(SPEAKER_PHRASE)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(signal.aborted).toBe(true);
    expect(screen.getByRole("button", { name: "开始录音" })).toBeEnabled();
    fireEvent.click(toggle);
  });

  it("shows the Voice Pilot settings entry with a subtitle", () => {
    render(<SettingsDialog open onOpenChange={vi.fn()} />);

    expect(screen.getByRole("heading", { name: "设置" })).not.toBeNull();
    expect(screen.getByRole("button", { name: /版本/ })).not.toBeNull();
    expect(screen.getByRole("button", { name: "Voice Pilot" })).not.toBeNull();
    expect(screen.getByText("用语音输入、听取回复和处理审批")).not.toBeNull();
    expect(screen.getByRole("radiogroup", { name: "输入方式" })).not.toBeNull();
    expect(screen.getByText("默认自动识别软键盘和实体键盘；必要时可强制一种方式")).not.toBeNull();
    expect(screen.getByRole("heading", { name: "高级诊断" })).not.toBeNull();
    expect(screen.queryByRole("heading", { name: "诊断" })).toBeNull();
    expect(screen.getByRole("radiogroup", { name: "主题" })).not.toBeNull();
    expect(screen.getByRole("radio", { name: "跟随系统" })).not.toBeNull();
    expect(screen.queryByText(/固定为浅色或深色/)).toBeNull();
    expect(screen.getByRole("heading", { name: "通知" })).not.toBeNull();
    expect(screen.getByRole("switch", { name: "会话空闲通知" })).not.toBeNull();
    expect(screen.getByText("会话从工作中转为空闲时发送浏览器通知")).not.toBeNull();
    expect(screen.getByRole("switch", { name: "PTY 滚动追踪" })).not.toBeNull();
    expect(screen.getByText("记录终端滚动和视口同步现场，方便复制诊断报告")).not.toBeNull();
    const scrollArea = document.querySelector<HTMLElement>('[data-slot="settings-dialog-body"]');
    expect(scrollArea?.className).toContain("pr-4");
    expect(scrollArea?.className).toContain("sm:pr-1");
    const menuItems = screen.getAllByRole("button").filter((button) => {
      return button.getAttribute("data-slot") === "settings-menu-item";
    });
    expect(menuItems.map((item) => item.textContent)).toEqual([
      "Voice Pilot用语音输入、听取回复和处理审批",
      "Relay Token未设置 · 受保护的 Relay 服务器",
      "客户端管理已连接的浏览器页面和设备",
      "版本",
    ]);
  });

  it("remembers permission to relay files through Cloudflare on this browser", () => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    render(<SettingsDialog open onOpenChange={vi.fn()} />);
    const toggle = screen.getByRole("switch", { name: "基于 Cloudflare 的大文件传输优化" });
    const info = screen.getByRole("button", { name: "了解 Cloudflare 文件传输优化" });
    fireEvent.click(info);
    expect(info.getAttribute("aria-expanded")).toBe("true");
    const help = screen.getByRole("dialog", { name: "Cloudflare 文件传输说明" });
    expect(document.querySelector('[data-slot="settings-dialog-body"]')?.contains(help)).toBe(
      false,
    );
    expect(help.textContent).toContain("在预览、上传或下载文件时可使用 Cloudflare Quick Tunnel");
    expect(help.textContent).toContain("已预装 cloudflared 并能通过 HTTP/2 连接 Cloudflare");
    fireEvent.click(info);
    expect(screen.queryByRole("dialog", { name: "Cloudflare 文件传输说明" })).toBeNull();
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(toggle);
    expect(useAppStore.getState().cloudflareFileTransferEnabled).toBe(true);
    expect(localStorage.getItem("dev_anywhere_cloudflareFileTransferEnabled")).toBe("1");
    const threshold = screen.getByRole<HTMLInputElement>("spinbutton", {
      name: "传输优化阈值（MB）",
    });
    expect(threshold.value).toBe("4");
    fireEvent.change(threshold, { target: { value: "0.5" } });
    expect(localStorage.getItem("dev_anywhere_fileTransferThresholdBytes")).toBe("500000");
    fireEvent.click(toggle);
    expect(screen.queryByRole("spinbutton", { name: "传输优化阈值（MB）" })).toBeNull();
    expect(localStorage.getItem("dev_anywhere_cloudflareFileTransferEnabled")).toBe("0");
  });

  it("focuses the settings surface instead of highlighting the first action", async () => {
    render(<SettingsDialog open onOpenChange={vi.fn()} />);

    const dialog = screen.getByRole("dialog");
    await waitFor(() => expect(document.activeElement).toBe(dialog));
    expect(document.activeElement).not.toBe(screen.getByRole("button", { name: "Voice Pilot" }));

    fireEvent.click(screen.getByRole("button", { name: "Voice Pilot" }));
    await waitFor(() => expect(document.activeElement).toBe(dialog));
    expect(document.activeElement).not.toBe(screen.getByRole("button", { name: "返回设置" }));
  });

  it("only shows the input mode setting on iPad", () => {
    currentMaxTouchPoints = 0;

    render(<SettingsDialog open onOpenChange={vi.fn()} />);

    expect(screen.queryByRole("radiogroup", { name: "输入方式" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "交互" })).toBeNull();
    expect(screen.getByRole("heading", { name: "高级诊断" })).not.toBeNull();
  });

  it("keeps settings subview headers left-aligned consistently", () => {
    render(<SettingsDialog open onOpenChange={vi.fn()} />);

    for (const label of ["Relay Token", "客户端管理", "版本", "Voice Pilot"]) {
      fireEvent.click(screen.getByRole("button", { name: label }));

      const header = document.querySelector<HTMLElement>('[data-slot="dialog-header"]');
      const description = document.querySelector<HTMLElement>('[data-slot="dialog-description"]');
      const heading = label === "Voice Pilot" ? "设置 Voice Pilot" : label;
      expect(screen.getByRole("heading", { name: heading })).not.toBeNull();
      expect(header?.className).toContain("text-left");
      expect(description?.className).toContain("max-w-[28rem]");
      expect(description?.className).toContain("leading-5");
      const body = document.querySelector<HTMLElement>('[data-slot="settings-dialog-body"]');
      if (label !== "Voice Pilot") {
        expect(body?.className).toContain("space-y-3");
        expect(body?.className).toContain("pr-4");
        expect(body?.className).toContain("sm:pr-1");
      }

      fireEvent.click(screen.getByRole("button", { name: "返回设置" }));
    }
  });

  it("lists connected relay clients and can disconnect another client", async () => {
    render(<SettingsDialog open onOpenChange={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: "客户端管理" }));

    expect(await screen.findByRole("heading", { name: "客户端管理" })).not.toBeNull();
    await waitFor(() => expect(requestRelayClients).toHaveBeenCalledTimes(1));
    expect(screen.getByText("2 个在线客户端")).not.toBeNull();
    expect(screen.getByRole("button", { name: "刷新客户端列表" })).not.toBeNull();
    expect(screen.getByText("当前设备")).not.toBeNull();
    expect(document.querySelector('[data-client-id="current-client"]')).not.toBeNull();
    expect(document.querySelector('[data-client-id="other-client"]')).not.toBeNull();
    expect(screen.getAllByText("Safari · iPad")).toHaveLength(2);
    expect(screen.getByText("连接到")).not.toBeNull();
    expect(screen.getByText("Work Mac")).not.toBeNull();
    expect(screen.queryByText("连接到 Work Mac")).toBeNull();

    const buttons = screen.getAllByRole("button", { name: "断开" });
    expect(buttons).toHaveLength(1);
    fireEvent.click(buttons[0]!);

    await waitFor(() => expect(kickRelayClient).toHaveBeenCalledWith("other-client"));
    await waitFor(() =>
      expect(document.querySelector('[data-client-id="other-client"]')).toBeNull(),
    );
    expect(document.querySelector('[data-client-id="current-client"]')).not.toBeNull();
  });

  it("persists theme preference while keeping auto as the default", () => {
    render(<SettingsDialog open onOpenChange={vi.fn()} />);

    const auto = screen.getByRole("radio", { name: "跟随系统" });
    const light = screen.getByRole("radio", { name: "浅色" });
    const dark = screen.getByRole("radio", { name: "深色" });
    expect(auto.getAttribute("aria-checked")).toBe("true");
    expect(auto.className).toContain("whitespace-nowrap");
    expect(localStorage.getItem("dev_anywhere_theme")).toBeNull();

    fireEvent.click(dark);

    expect(useAppStore.getState().themePreference).toBe("dark");
    expect(localStorage.getItem("dev_anywhere_theme")).toBe("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(document.querySelector('meta[name="color-scheme"]')?.getAttribute("content")).toBe(
      "dark",
    );
    expect(dark.getAttribute("aria-checked")).toBe("true");

    fireEvent.click(light);

    expect(useAppStore.getState().themePreference).toBe("light");
    expect(localStorage.getItem("dev_anywhere_theme")).toBe("light");
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(document.querySelector('meta[name="color-scheme"]')?.getAttribute("content")).toBe(
      "light",
    );
    expect(light.getAttribute("aria-checked")).toBe("true");

    fireEvent.click(auto);

    expect(useAppStore.getState().themePreference).toBe("auto");
    expect(localStorage.getItem("dev_anywhere_theme")).toBeNull();
    expect(document.documentElement.hasAttribute("data-theme")).toBe(false);
    expect(document.querySelector('meta[name="color-scheme"]')?.getAttribute("content")).toBe(
      "light",
    );
    expect(auto.getAttribute("aria-checked")).toBe("true");
  });

  it("requests permission before enabling session idle notifications", async () => {
    render(<SettingsDialog open onOpenChange={vi.fn()} />);

    const toggle = screen.getByRole("switch", { name: "会话空闲通知" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(localStorage.getItem("dev_anywhere_sessionIdleNotificationsEnabled")).toBeNull();

    fireEvent.click(toggle);

    await waitFor(() => expect(requestBrowserNotificationPermission).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"));
    expect(useAppStore.getState().sessionIdleNotificationsEnabled).toBe(true);
    expect(localStorage.getItem("dev_anywhere_sessionIdleNotificationsEnabled")).toBe("1");

    fireEvent.click(toggle);

    expect(requestBrowserNotificationPermission).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().sessionIdleNotificationsEnabled).toBe(false);
    expect(localStorage.getItem("dev_anywhere_sessionIdleNotificationsEnabled")).toBe("0");
    expect(toggle.getAttribute("aria-checked")).toBe("false");
  });

  it("keeps session idle notifications off when permission is denied", async () => {
    requestBrowserNotificationPermission.mockResolvedValueOnce("denied");
    render(<SettingsDialog open onOpenChange={vi.fn()} />);

    const toggle = screen.getByRole("switch", { name: "会话空闲通知" });
    fireEvent.click(toggle);

    await waitFor(() => expect(requestBrowserNotificationPermission).toHaveBeenCalledTimes(1));
    expect(useAppStore.getState().sessionIdleNotificationsEnabled).toBe(false);
    expect(localStorage.getItem("dev_anywhere_sessionIdleNotificationsEnabled")).toBeNull();
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(toastError).toHaveBeenCalledWith("浏览器未授予通知权限，请在浏览器设置中允许通知");
  });

  it("persists input mode preference from global settings", () => {
    render(<SettingsDialog open onOpenChange={vi.fn()} />);

    const auto = screen.getByRole("radio", { name: "自动" });
    const touch = screen.getByRole("radio", { name: "触控优先" });
    const hardware = screen.getByRole("radio", { name: "实体键盘优先" });
    expect(auto.getAttribute("aria-checked")).toBe("true");

    fireEvent.click(hardware);

    expect(useAppStore.getState().inputModePreference).toBe("hardware");
    expect(localStorage.getItem("dev_anywhere_inputModePreference")).toBe("hardware");
    expect(hardware.getAttribute("aria-checked")).toBe("true");

    fireEvent.click(touch);

    expect(useAppStore.getState().inputModePreference).toBe("touch");
    expect(localStorage.getItem("dev_anywhere_inputModePreference")).toBe("touch");
    expect(touch.getAttribute("aria-checked")).toBe("true");
  });

  it("persists PTY scroll trace from global settings", () => {
    render(<SettingsDialog open onOpenChange={vi.fn()} />);

    const toggle = screen.getByRole("switch", { name: "PTY 滚动追踪" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");

    fireEvent.click(toggle);

    expect(useAppStore.getState().ptyScrollTraceEnabled).toBe(true);
    expect(localStorage.getItem("dev_anywhere_pty_scroll_trace")).toBe("1");
    expect(toggle.getAttribute("aria-checked")).toBe("true");

    fireEvent.click(toggle);

    expect(useAppStore.getState().ptyScrollTraceEnabled).toBe(false);
    expect(localStorage.getItem("dev_anywhere_pty_scroll_trace")).toBe("0");
    expect(toggle.getAttribute("aria-checked")).toBe("false");
  });

  it("saves relay client token from settings and reconnects without reloading", () => {
    render(<SettingsDialog open onOpenChange={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: "Relay Token" }));
    expect(screen.queryByText("未保存")).toBeNull();
    fireEvent.change(screen.getByLabelText("Token"), {
      target: { value: " client-secret " },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    expect(localStorage.getItem("dev_anywhere_relayClientToken")).toBe("client-secret");
    expect(sessionStorage.getItem("dev_anywhere_relayClientToken")).toBe("client-secret");
    expect(toastSuccess).toHaveBeenCalledWith("Relay Token 已保存，正在重新连接");
    expect(reconnectRelayClient).toHaveBeenCalledTimes(1);
  });

  it("reports relay client token storage failures without reconnecting", () => {
    const unavailableStorage = {
      getItem: () => null,
      setItem: () => {
        throw new DOMException("Storage unavailable", "SecurityError");
      },
      removeItem: () => undefined,
      clear: () => undefined,
      key: () => null,
      length: 0,
    } as Storage;
    vi.stubGlobal("localStorage", unavailableStorage);
    vi.stubGlobal("sessionStorage", unavailableStorage);
    render(<SettingsDialog open onOpenChange={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Relay Token" }));
    fireEvent.change(screen.getByLabelText("Token"), {
      target: { value: "client-secret" },
    });

    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    expect(screen.getByText("Relay Token 保存失败，请检查浏览器存储权限。")).not.toBeNull();
    expect(toastError).toHaveBeenCalledWith("Relay Token 保存失败，请检查浏览器存储权限。");
    expect(toastSuccess).not.toHaveBeenCalled();
    expect(reconnectRelayClient).not.toHaveBeenCalled();
  });

  it("shows saved relay client token state and can clear it from settings", () => {
    localStorage.setItem("dev_anywhere_relayClientToken", "old-token");
    sessionStorage.setItem("dev_anywhere_relayClientToken", "old-token");
    render(<SettingsDialog open onOpenChange={vi.fn()} />);

    expect(screen.getByRole("button", { name: "Relay Token" }).textContent).toContain("已保存");
    fireEvent.click(screen.getByRole("button", { name: "Relay Token" }));
    expect(document.querySelector('[data-slot="relay-token-card"]')).not.toBeNull();
    expect(screen.queryByText("已保存 token")).toBeNull();
    expect(screen.queryByText("未保存")).toBeNull();
    expect(screen.getByText("已保存在此浏览器")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "清空" }));
    expect(screen.getByRole("alertdialog", { name: "清空 Relay Token？" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(localStorage.getItem("dev_anywhere_relayClientToken")).toBe("old-token");
    expect(sessionStorage.getItem("dev_anywhere_relayClientToken")).toBe("old-token");
    expect(reconnectRelayClient).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "清空" }));
    fireEvent.click(screen.getByRole("button", { name: "确认清空" }));

    expect(localStorage.getItem("dev_anywhere_relayClientToken")).toBeNull();
    expect(sessionStorage.getItem("dev_anywhere_relayClientToken")).toBeNull();
    expect(reconnectRelayClient).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "清空" })).toBeNull();
    expect(screen.getByText("未设置")).toBeInTheDocument();
  });

  it("loads and saves Bailian Voice Pilot settings without dismissing the dialog", async () => {
    const onOpenChange = vi.fn();
    render(<SettingsDialog open onOpenChange={onOpenChange} />);

    fireEvent.click(screen.getByRole("button", { name: "Voice Pilot" }));

    expect(screen.getByRole("heading", { name: "设置 Voice Pilot" })).not.toBeNull();
    expect(screen.getByText("设置语音识别、音色和声纹。")).toHaveClass("sr-only");
    expect(screen.getByText("阿里云百炼")).not.toBeNull();
    await waitFor(() => expect(requestVoiceConfig).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(requestVoiceCapabilities).toHaveBeenCalledWith({ region: "cn" }));

    expect(screen.getByLabelText("阿里云百炼 API Key")).not.toHaveAttribute("placeholder");
    expect(screen.getByText("未设置")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "清空" })).toBeNull();
    fireEvent.change(screen.getByLabelText("阿里云百炼 API Key"), {
      target: { value: "sk-test" },
    });
    expect(screen.getByText("待保存")).toBeInTheDocument();
    chooseVoiceSetting("语音音色", "龙安朗 · 男 · 动态清爽 · 年龄 20-25");
    fireEvent.change(screen.getByLabelText("结束停顿时间（秒）"), {
      target: { value: "6" },
    });
    const saveButton = screen.getByRole("button", { name: "保存" });
    expect(saveButton.querySelector("svg")).not.toBeNull();
    fireEvent.click(saveButton);

    await waitFor(() => {
      expect(updateVoiceConfig).toHaveBeenCalledWith({
        apiKey: "sk-test",
        region: "cn",
        asrModel: "qwen3-asr-flash-realtime-live",
        ttsModel: "qwen-audio-3.1-tts-plus",
        ttsVoice: "longanlang-live",
        turnIdleSeconds: 6,
      });
    });
    expect(await screen.findByText("已保存")).not.toBeNull();
    expect(screen.queryByText("已保存在 Relay")).toBeNull();
    expect(screen.getByLabelText("阿里云百炼 API Key")).toHaveValue("");
    expect(screen.getByLabelText("阿里云百炼 API Key")).toHaveAttribute("placeholder", "••••••••");
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it("uses the themed inset scroll area for Voice Pilot settings", async () => {
    render(<SettingsDialog open onOpenChange={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: "Voice Pilot" }));
    await waitFor(() => expect(requestVoiceConfig).toHaveBeenCalledTimes(1));

    const bodyFrame = document.querySelector<HTMLElement>(
      '[data-slot="voice-settings-body-frame"]',
    );
    const scrollArea = document.querySelector<HTMLElement>('[data-slot="voice-settings-scroll"]');
    const footer = document.querySelector<HTMLElement>('[data-slot="voice-settings-footer"]');
    const divider = document.querySelector<HTMLElement>(
      '[data-slot="voice-settings-header-divider"]',
    );
    const footerDivider = document.querySelector<HTMLElement>(
      '[data-slot="voice-settings-footer-divider"]',
    );
    const fields = document.querySelector<HTMLElement>('[data-slot="voice-settings-fields"]');

    expect(bodyFrame).not.toBeNull();
    expect(scrollArea).not.toBeNull();
    expect(footer).not.toBeNull();
    expect(divider).not.toBeNull();
    expect(footerDivider).not.toBeNull();
    expect(fields).not.toBeNull();
    expect(bodyFrame?.className).toContain("px-4");
    expect(bodyFrame?.className).toContain("sm:px-5");
    expect(scrollArea?.className).toContain("dev-render-scroll");
    expect(scrollArea?.className).toContain("pr-4");
    expect(scrollArea?.className).toContain("sm:pr-1");
    expect(footer?.className).toContain("sm:px-5");
    expect(footer?.className).toContain("pt-0");
    expect(fields?.className).not.toContain("pb-");
    expect(fields?.querySelectorAll(":scope > hr")).toHaveLength(4);
    expect(divider?.className).toContain("border-t");
    expect(divider?.className).toContain("mr-4");
    expect(footerDivider?.className).toContain("border-t");
    expect(footerDivider?.className).toContain("mr-4");
  });

  it("keeps save feedback visible long enough to read", async () => {
    const onOpenChange = vi.fn();
    render(<SettingsDialog open onOpenChange={onOpenChange} />);

    fireEvent.click(screen.getByRole("button", { name: "Voice Pilot" }));
    await waitFor(() => expect(requestVoiceConfig).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(requestVoiceCapabilities).toHaveBeenCalledWith({ region: "cn" }));

    vi.useFakeTimers();
    try {
      const saveButton = screen.getByRole("button", { name: "保存" });
      fireEvent.click(saveButton);

      expect(updateVoiceConfig).toHaveBeenCalledTimes(1);
      expect(screen.getAllByText("保存中...").length).toBeGreaterThan(0);
      expect(saveButton).toHaveProperty("disabled", true);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(300);
      });
      expect(screen.getByText("已保存")).not.toBeNull();
      expect(saveButton).toHaveProperty("disabled", false);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1200);
      });
      expect(screen.getByText("已保存")).not.toBeNull();
      expect(saveButton).toHaveProperty("disabled", false);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });
      expect(screen.queryByText("已保存")).toBeNull();
      expect(saveButton).toHaveProperty("disabled", false);
      expect(onOpenChange).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("tests TTS and STT with current form values, plays the returned audio, and blocks saving while playing", async () => {
    let resolveTest: ((value: Awaited<ReturnType<typeof testVoiceConfig>>) => void) | undefined;
    testVoiceConfig.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveTest = resolve;
        }),
    );
    render(<SettingsDialog open onOpenChange={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: "Voice Pilot" }));
    await waitFor(() => expect(requestVoiceConfig).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(requestVoiceCapabilities).toHaveBeenCalled());

    fireEvent.change(screen.getByLabelText("阿里云百炼 API Key"), {
      target: { value: "sk-test" },
    });
    chooseVoiceSetting("语音音色", "龙安朗 · 男 · 动态清爽 · 年龄 20-25");
    const testButton = screen.getByRole("button", { name: "测试" });
    const voiceGroup = document.querySelector('[data-slot="voice-settings-voice"]');
    expect(voiceGroup).toContainElement(screen.getByRole("button", { name: "语音音色" }));
    expect(voiceGroup?.previousElementSibling?.tagName).toBe("HR");
    expect(voiceGroup?.nextElementSibling?.tagName).toBe("HR");
    expect(voiceGroup).toContainElement(testButton);
    expect(document.querySelector('[data-slot="voice-settings-footer"]')).not.toContainElement(
      testButton,
    );
    expect(testButton.querySelector("svg")).not.toBeNull();
    fireEvent.click(testButton);

    expect(audioSessionType).toBe("playback");
    expect(window.AudioContext).toHaveBeenCalledTimes(1);
    expect(audioContextResume).toHaveBeenCalledTimes(1);
    expect(playerEnqueue).not.toHaveBeenCalled();

    resolveTest?.({
      success: true,
      audioBase64: "AQI=",
      audioSampleRate: 16000,
      audioEncoding: "pcm_s16le",
      transcript: "语音助手测试",
    });

    await waitFor(() => {
      expect(testVoiceConfig).toHaveBeenCalledWith({
        apiKey: "sk-test",
        region: "cn",
        asrModel: "qwen3-asr-flash-realtime-live",
        ttsModel: "qwen-audio-3.1-tts-plus",
        ttsVoice: "longanlang-live",
        turnIdleSeconds: 3,
      });
    });
    expect(playerEnqueue).toHaveBeenCalledWith(new Uint8Array([1, 2]));
    expect(voiceGroup).toContainElement(await screen.findByText("正在播放测试音频"));
    expect(screen.getByRole("button", { name: "语音音色" })).toBeDisabled();
    expect(testButton).toHaveProperty("disabled", true);
    const saveButton = screen.getByRole("button", { name: "保存" });
    expect(saveButton).toHaveProperty("disabled", true);
    fireEvent.click(saveButton);
    expect(updateVoiceConfig).not.toHaveBeenCalled();
    expect(await screen.findByText("测试通过")).not.toBeNull();
    await waitFor(() => expect(testButton).toHaveProperty("disabled", false));
    expect(audioSessionType).toBe("auto");
    expect(screen.getByRole("button", { name: "语音音色" })).toBeEnabled();
    fireEvent.change(screen.getByLabelText("阿里云百炼 API Key"), {
      target: { value: "updated-test-key" },
    });
    expect(screen.queryByText("测试通过")).toBeNull();
  });

  it("does not report a successful voice test when no playable audio is returned", async () => {
    testVoiceConfig.mockResolvedValueOnce({
      success: true,
      transcript: "语音助手测试",
    });
    render(<SettingsDialog open onOpenChange={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: "Voice Pilot" }));
    await waitFor(() => expect(requestVoiceConfig).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(requestVoiceCapabilities).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "测试" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("语音测试未返回可播放音频");
    expect(screen.queryByText("测试通过")).toBeNull();
    expect(playerEnqueue).not.toHaveBeenCalled();
    expect(audioContextClose).toHaveBeenCalledTimes(1);
    expect(audioSessionType).toBe("auto");
  });

  it("reports when the browser refuses to unlock test audio", async () => {
    audioContextResume.mockRejectedValueOnce(new Error("NotAllowedError"));
    testVoiceConfig.mockResolvedValueOnce({
      success: true,
      audioBase64: "AQI=",
      audioSampleRate: 16000,
      audioEncoding: "pcm_s16le",
    });
    render(<SettingsDialog open onOpenChange={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: "Voice Pilot" }));
    await waitFor(() => expect(requestVoiceConfig).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(requestVoiceCapabilities).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "测试" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "浏览器阻止了测试音频播放，请再次点击测试",
    );
    expect(screen.queryByText("测试通过")).toBeNull();
    expect(playerEnqueue).not.toHaveBeenCalled();
    expect(audioContextClose).toHaveBeenCalledTimes(1);
    expect(audioSessionType).toBe("auto");
  });

  it("distinguishes a server environment key from a saved key without fake input", async () => {
    const { config } = await requestVoiceConfig();
    requestVoiceConfig.mockResolvedValueOnce({
      config: { ...config, configured: true, apiKeyFromEnv: true },
    });
    render(<SettingsDialog open onOpenChange={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Voice Pilot" }));
    expect(await screen.findByText("来自环境变量")).toBeInTheDocument();
    expect(screen.getByLabelText("阿里云百炼 API Key")).not.toHaveAttribute("placeholder");
    expect(screen.queryByRole("button", { name: "清空" })).toBeNull();
  });

  it("masks a saved API key only as a placeholder and requires confirmation and save to clear", async () => {
    const { config } = await requestVoiceConfig();
    requestVoiceConfig.mockResolvedValueOnce({ config: { ...config, configured: true } });
    updateVoiceConfig.mockResolvedValueOnce({ success: true, config });
    render(<SettingsDialog open onOpenChange={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: "Voice Pilot" }));
    const keyInput = screen.getByLabelText("阿里云百炼 API Key");
    await waitFor(() => expect(keyInput).toHaveAttribute("placeholder", "••••••••"));
    expect(screen.queryByText("已保存在 Relay")).toBeNull();
    expect(keyInput).toHaveValue("");
    fireEvent.click(screen.getByRole("button", { name: "清空" }));
    expect(screen.getByRole("alertdialog", { name: "清空百炼 API Key？" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(keyInput).toHaveAttribute("placeholder", "••••••••");
    fireEvent.click(screen.getByRole("button", { name: "清空" }));
    fireEvent.click(screen.getByRole("button", { name: "确认清空" }));
    expect(screen.getByText("待清空")).toBeInTheDocument();
    expect(keyInput).not.toHaveAttribute("placeholder");
    fireEvent.click(screen.getByRole("button", { name: "撤销" }));
    expect(screen.queryByText("待清空")).toBeNull();
    expect(keyInput).toHaveAttribute("placeholder", "••••••••");
    fireEvent.click(screen.getByRole("button", { name: "清空" }));
    fireEvent.click(screen.getByRole("button", { name: "确认清空" }));
    expect(screen.getByText("点击「保存」后清空密钥。")).toBeInTheDocument();
    expect(updateVoiceConfig).not.toHaveBeenCalled();
    vi.useFakeTimers();
    try {
      fireEvent.click(screen.getByRole("button", { name: "保存" }));
      expect(updateVoiceConfig).toHaveBeenCalledWith({
        clearApiKey: true,
        region: "cn",
        asrModel: "qwen3-asr-flash-realtime-live",
        ttsModel: "qwen-audio-3.1-tts-plus",
        ttsVoice: "longanhuan-live",
        turnIdleSeconds: 3,
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300);
      });
      expect(requestVoiceCapabilities).toHaveBeenCalledTimes(2);
      expect(screen.getByText("未设置")).toBeInTheDocument();
      expect(keyInput).not.toHaveAttribute("placeholder");
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not refresh voice capabilities after unmounting during a save", async () => {
    let resolveUpdate!: (value: {
      success: true;
      config: {
        provider: "aliyun-bailian";
        configured: true;
        region: "cn";
        asrModel: string;
        ttsModel: string;
        ttsVoice: string;
        turnIdleSeconds: number;
      };
    }) => void;
    const updateRequest = new Promise<Parameters<typeof resolveUpdate>[0]>((resolve) => {
      resolveUpdate = resolve;
    });
    updateVoiceConfig.mockReturnValueOnce(updateRequest);
    const rendered = render(<SettingsDialog open onOpenChange={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: "Voice Pilot" }));
    await waitFor(() => expect(requestVoiceConfig).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(requestVoiceCapabilities).toHaveBeenCalledTimes(1));
    const saveButton = screen.getByRole("button", { name: "保存" });
    await waitFor(() => expect(saveButton).toBeEnabled());
    requestVoiceCapabilities.mockClear();

    vi.useFakeTimers();
    try {
      fireEvent.click(saveButton);
      expect(updateVoiceConfig).toHaveBeenCalledTimes(1);
      rendered.unmount();

      await act(async () => {
        resolveUpdate({
          success: true,
          config: {
            provider: "aliyun-bailian",
            configured: true,
            region: "cn",
            asrModel: "qwen3-asr-flash-realtime-live",
            ttsModel: "qwen-audio-3.1-tts-plus",
            ttsVoice: "longanhuan-live",
            turnIdleSeconds: 3,
          },
        });
        await updateRequest;
        await vi.runAllTimersAsync();
      });

      expect(requestVoiceCapabilities).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders voice provider choices from relay capabilities instead of local option tables", async () => {
    render(<SettingsDialog open onOpenChange={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: "Voice Pilot" }));
    await waitFor(() => expect(requestVoiceConfig).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(requestVoiceCapabilities).toHaveBeenCalled());

    expect(document.querySelector("select")).toBeNull();
    expect(screen.getByRole("button", { name: "语音识别模型" })).not.toBeNull();
    expect(screen.queryByRole("button", { name: "语音合成模型" })).toBeNull();
    expect(screen.getByRole("button", { name: "语音音色" })).not.toBeNull();
    expect(screen.getByText("Qwen Audio 3.1 TTS Plus · 动态")).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "语音音色" }));
    expect(
      screen.getByRole("option", { name: "龙安欢 · 女 · 动态元气 · 年龄 20-30" }),
    ).not.toBeNull();
  });

  it("refreshes personal voices before saving and sends the selected ID for both test and playback", async () => {
    const model = "qwen-audio-3.1-tts-plus";
    const voice = model + "-demo-abcdef";
    const config = {
      provider: "aliyun-bailian",
      region: "cn",
      configured: false,
      asrModel: "qwen3-asr-flash-realtime",
      ttsModel: model,
      ttsVoice: "longanlingxin_v3.1",
      turnIdleSeconds: 3,
    };
    requestVoiceConfig.mockResolvedValueOnce({ config });
    requestVoiceCapabilities.mockResolvedValueOnce({
      capabilities: createBundledBailianVoiceCapabilities(),
    });
    const catalog = createBundledBailianVoiceCapabilities();
    catalog.ttsVoices.push({ value: voice, model, source: "custom", label: "demo-v1 · 自定义" });
    requestVoiceCapabilities.mockResolvedValue({ capabilities: catalog });
    updateVoiceConfig.mockResolvedValueOnce({
      success: true,
      config: { ...config, configured: true, ttsVoice: voice },
    });
    render(<SettingsDialog open onOpenChange={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Voice Pilot" }));
    await waitFor(() => expect(requestVoiceCapabilities).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("龙安灵心")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("阿里云百炼 API Key"), {
      target: { value: "sk-unsaved" },
    });
    fireEvent.click(await screen.findByRole("button", { name: "刷新音色" }));
    await waitFor(() =>
      expect(requestVoiceCapabilities).toHaveBeenCalledWith({ region: "cn", apiKey: "sk-unsaved" }),
    );
    expect(updateVoiceConfig).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "语音音色" }));
    expect(await screen.findByText("我的音色")).toBeInTheDocument();
    expect(screen.getByText("系统音色")).toBeInTheDocument();
    expect(screen.queryByText("龙安洋")).toBeNull();
    fireEvent.click(screen.getByRole("option", { name: "demo-v1 · 自定义" }));
    const expected = expect.objectContaining({
      ttsModel: model,
      ttsVoice: voice,
      apiKey: "sk-unsaved",
    });
    testVoiceConfig.mockResolvedValueOnce({ success: false, error: "测试结束" });
    fireEvent.click(screen.getByRole("button", { name: "测试" }));
    await screen.findByText("测试结束");
    expect(testVoiceConfig).toHaveBeenCalledWith(expected);
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(updateVoiceConfig).toHaveBeenCalledWith(expected);
    await screen.findByText("已保存");
    await waitFor(() =>
      expect(requestVoiceCapabilities).toHaveBeenLastCalledWith({ region: "cn" }),
    );
    expect(screen.getByText("demo-v1")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("阿里云百炼 API Key"), {
      target: { value: "sk-different" },
    });
    expect(screen.queryByText("demo-v1")).toBeNull();
    expect(screen.getByRole("button", { name: "测试" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "保存" })).toBeDisabled();
    chooseVoiceSetting("语音音色", "许南川 · 男");
    expect(screen.getByText("许南川")).toBeInTheDocument();
    expect(screen.queryByText("demo-v1")).toBeNull();
  });

  it("keeps unavailable custom voices out of the picker after a region change", async () => {
    const model = "qwen-audio-3.1-tts-plus";
    const voice = model + "-demo-abcdef";
    requestVoiceConfig.mockResolvedValueOnce({
      config: {
        provider: "aliyun-bailian",
        region: "cn",
        configured: true,
        asrModel: "qwen3-asr-flash-realtime",
        ttsModel: model,
        ttsVoice: voice,
        turnIdleSeconds: 3,
      },
    });
    const catalog = createBundledBailianVoiceCapabilities();
    catalog.ttsVoices.push({ value: voice, model, source: "custom", label: "demo-v1 · 自定义" });
    requestVoiceCapabilities
      .mockResolvedValueOnce({ capabilities: catalog })
      .mockResolvedValueOnce({ capabilities: createBundledBailianVoiceCapabilities() });
    render(<SettingsDialog open onOpenChange={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Voice Pilot" }));
    expect(await screen.findByText("demo-v1")).toBeInTheDocument();
    chooseVoiceSetting("地域", "国际");
    await waitFor(() =>
      expect(requestVoiceCapabilities).toHaveBeenLastCalledWith({ region: "intl" }),
    );
    expect(screen.getByText("龙安灵心")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "语音音色" }));
    expect(screen.queryByText("demo-v1")).toBeNull();
    expect(screen.queryByText("我的音色")).toBeNull();
  });

  it("falls back to bundled voice choices when relay capabilities time out", async () => {
    let rejectCapabilities!: (reason: Error) => void;
    const capabilitiesRequest = new Promise<never>((_resolve, reject) => {
      rejectCapabilities = reject;
    });
    requestVoiceConfig.mockResolvedValueOnce({
      config: {
        provider: "aliyun-bailian",
        configured: false,
        region: "cn",
        asrModel: "qwen3-asr-flash-realtime",
        ttsModel: "qwen-audio-3.1-tts-plus",
        ttsVoice: "longanlingxin_v3.1",
        turnIdleSeconds: 3,
      },
    });
    requestVoiceCapabilities.mockReturnValueOnce(capabilitiesRequest);

    render(<SettingsDialog open onOpenChange={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: "Voice Pilot" }));
    await waitFor(() => expect(requestVoiceConfig).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(requestVoiceCapabilities).toHaveBeenCalledTimes(1));

    await act(async () => {
      rejectCapabilities(new Error("读取语音能力列表超时"));
      await capabilitiesRequest.catch(() => undefined);
      // The component handles rejection on the promise returned by `.then()`,
      // one microtask after the original request settles. Flush that explicit
      // state transition instead of polling the DOM against a wall-clock timeout.
      await Promise.resolve();
    });

    expect(screen.getByText("Qwen3 ASR Flash Realtime")).not.toBeNull();
    expect(screen.getByText("Qwen Audio 3.1 TTS Plus")).not.toBeNull();
    expect(screen.getByText("龙安灵心")).not.toBeNull();
    expect(screen.queryByText("读取语音能力列表超时")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "语音识别模型" }));
    expect(screen.getByRole("option", { name: "Qwen3 ASR Flash Realtime" })).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "语音音色" }));
    expect(screen.getByRole("option", { name: "龙安灵心 · 女" })).not.toBeNull();
  });

  it("keeps save success visible when the post-save capability refresh times out", async () => {
    render(<SettingsDialog open onOpenChange={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: "Voice Pilot" }));
    await waitFor(() => expect(requestVoiceConfig).toHaveBeenCalledTimes(1));
    const saveButton = screen.getByRole("button", { name: "保存" });
    await waitFor(() => expect(saveButton).toBeEnabled(), { timeout: 5_000 });
    requestVoiceCapabilities.mockClear();
    requestVoiceCapabilities.mockRejectedValueOnce(new Error("读取语音能力列表超时"));
    fireEvent.click(saveButton);

    await waitFor(() => expect(updateVoiceConfig).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(requestVoiceCapabilities).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("已保存")).not.toBeNull();
    expect(screen.queryByText("保存语音设置失败")).toBeNull();
  });
});
