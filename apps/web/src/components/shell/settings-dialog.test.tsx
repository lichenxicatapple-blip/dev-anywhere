import { useState } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  listProxies,
  requestBrowserNotificationPermission,
  requestVoiceConfig,
  reconnectRelayClient,
  logoutRelayClient,
  toastError,
  toastInfo,
  toastSuccess,
} = vi.hoisted(() => ({
  listProxies: vi.fn(),
  requestBrowserNotificationPermission: vi.fn(),
  requestVoiceConfig: vi.fn(),
  reconnectRelayClient: vi.fn(),
  logoutRelayClient: vi.fn(),
  toastError: vi.fn(),
  toastInfo: vi.fn(),
  toastSuccess: vi.fn(),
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
    listProxies,
    requestVoiceConfig,
  },
  reconnectRelayClient,
  logoutRelayClient,
  wsManagerRef: null,
}));

import { SettingsDialog } from "./settings-dialog";
import { browserSession, jsonResponse } from "@/test/device-auth";
import type { DeviceList } from "@/lib/device-auth";
import { useAppStore } from "@/stores/app-store";

const SAFARI_MACINTOSH_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/26.5 Safari/605.1.15";

let currentMaxTouchPoints = 5;
const fetchMock = vi.fn<typeof fetch>();

function devices(): DeviceList {
  const base = {
    current: false,
    createdAt: Date.now() - 600_000,
    lastSeenAt: Date.now() - 180_000,
    online: true,
  };
  return {
    networkId: browserSession.networkId,
    currentDeviceId: browserSession.deviceId,
    devices: [
      {
        ...base,
        deviceId: browserSession.deviceId,
        role: "client",
        name: "iPad Safari",
        platform: "iPad",
        current: true,
      },
      {
        ...base,
        deviceId: "mac-1",
        proxyId: "proxy-1",
        role: "proxy",
        name: "Work Mac",
        osName: "macOS",
      },
      {
        ...base,
        deviceId: "client-other",
        role: "client",
        name: "Chrome",
        platform: "Android",
        online: false,
      },
    ],
  };
}

function openDevices() {
  render(<SettingsDialog open onOpenChange={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "已授权设备" }));
}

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
  });
}

function restoreCurrentDeviceHints() {
  Reflect.deleteProperty(window.navigator, "userAgent");
  Reflect.deleteProperty(window.navigator, "platform");
  Reflect.deleteProperty(window.navigator, "maxTouchPoints");
}

describe("SettingsDialog", () => {
  afterEach(() => {
    cleanup();
    restoreCurrentDeviceHints();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  beforeEach(() => {
    currentMaxTouchPoints = 5;
    installCurrentDeviceHints();
    localStorage.clear();
    sessionStorage.clear();
    document.documentElement.removeAttribute("data-theme");
    document.querySelector('meta[name="color-scheme"]')?.remove();
    const colorSchemeMeta = document.createElement("meta");
    colorSchemeMeta.setAttribute("name", "color-scheme");
    colorSchemeMeta.setAttribute("content", "light");
    document.head.append(colorSchemeMeta);
    useAppStore.setState({
      relayAuth: browserSession,
      relayUrl: window.location.origin,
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
    fetchMock.mockReset().mockImplementation(async () => jsonResponse(devices()));
    vi.stubGlobal("fetch", fetchMock);
    listProxies.mockReset();
    logoutRelayClient.mockReset().mockResolvedValue(undefined);
    requestBrowserNotificationPermission.mockReset();
    requestBrowserNotificationPermission.mockResolvedValue("granted");
    toastError.mockReset();
    toastInfo.mockReset();
    toastSuccess.mockReset();
    requestVoiceConfig.mockReset().mockResolvedValue({
      config: {
        provider: "volcengine-doubao",
        appId: "",
        configured: false,
        hasAccessToken: false,
        openApiAccessKeyId: "",
        hasOpenApiSecretKey: false,
        speaker: "zh_female_vv_uranus_bigtts",
        speakerGender: "female",
        speechStyle: "natural",
        botName: "小助",
        resourceId: "volc.seedasr.sauc.duration",
      },
    });
    reconnectRelayClient.mockReset();
    reconnectRelayClient.mockResolvedValue(undefined);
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
      "已授权设备",
      "Voice Pilot用语音输入、听取回复和处理审批",
      "版本",
    ]);
  });

  it("focuses the settings surface instead of highlighting the first action", async () => {
    render(<SettingsDialog open onOpenChange={vi.fn()} />);

    const dialog = screen.getByRole("dialog");
    const devicesButton = screen.getByRole("button", { name: "已授权设备" });
    const voicePilotButton = screen.getByRole("button", { name: "Voice Pilot" });
    expect(
      Boolean(
        devicesButton.compareDocumentPosition(voicePilotButton) & Node.DOCUMENT_POSITION_FOLLOWING,
      ),
    ).toBe(true);
    await waitFor(() => expect(document.activeElement).toBe(dialog));
    expect(document.activeElement).not.toBe(devicesButton);
    expect(document.activeElement).not.toBe(voicePilotButton);

    fireEvent.click(voicePilotButton);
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

    for (const label of ["已授权设备", "版本", "Voice Pilot"]) {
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

  it("groups authorized machines and browsers and only offers logout for this browser", async () => {
    openDevices();
    const proxyGroup = await screen.findByRole("heading", { name: "开发机" });
    const clientGroup = screen.getByRole("heading", { name: "浏览器" });
    expect(proxyGroup.parentElement).toHaveTextContent("Work Mac");
    expect(proxyGroup.parentElement).toHaveTextContent("macOS");
    expect(clientGroup.parentElement).toHaveTextContent("iPad Safari");
    expect(clientGroup.parentElement).toHaveTextContent("当前浏览器");
    expect(clientGroup.parentElement).toHaveTextContent("Android");
    expect(clientGroup.parentElement).toHaveTextContent("上次连接 3 分钟前");
    expect(screen.getAllByRole("img", { name: "在线" })).toHaveLength(2);
    expect(screen.queryByRole("button", { name: "移除 iPad Safari" })).toBeNull();
    expect(screen.getByRole("button", { name: "退出登录" })).toBeEnabled();
    expect(screen.queryByRole("switch")).toBeNull();
    expect(screen.queryByText(/来源 IP|已连接|客户端管理/)).toBeNull();
    expect(fetchMock).toHaveBeenCalledWith(
      window.location.origin + "/api/devices",
      expect.objectContaining({ method: "GET", credentials: "include", cache: "no-store" }),
    );
  });

  it.each([
    ["Work Mac", "mac-1", "dev-anywhere login"],
    ["Chrome", "client-other", "Relay Token"],
  ])(
    "confirms removal of %s before revoking and refreshing both lists",
    async (name, id, instruction) => {
      const data = devices();
      fetchMock
        .mockResolvedValueOnce(jsonResponse(data))
        .mockResolvedValueOnce(jsonResponse({ deviceId: id, status: "revoked", revoked: true }))
        .mockResolvedValueOnce(
          jsonResponse({
            ...data,
            devices: data.devices.filter((device) => device.deviceId !== id),
          }),
        );
      openDevices();
      const remove = await screen.findByRole("button", { name: "移除 " + name });
      fireEvent.click(remove);
      expect(screen.getByRole("alertdialog")).toHaveTextContent("立即断开");
      expect(screen.getByRole("alertdialog")).toHaveTextContent(instruction);
      fireEvent.click(screen.getByRole("button", { name: "取消" }));
      expect(fetchMock).toHaveBeenCalledTimes(1);
      fireEvent.click(remove);
      fireEvent.click(screen.getByRole("button", { name: "确认移除" }));
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
      expect(fetchMock).toHaveBeenNthCalledWith(
        2,
        window.location.origin + "/api/devices/" + id + "/revoke",
        expect.objectContaining({ method: "POST", credentials: "include", body: "{}" }),
      );
      expect(listProxies).toHaveBeenCalledOnce();
      expect(screen.queryByText(name)).toBeNull();
      expect(screen.getByText("当前浏览器")).toBeVisible();
    },
  );

  it("uses the authenticated id to protect this browser even if current is false", async () => {
    const data = devices();
    data.devices[0].current = false;
    fetchMock.mockResolvedValueOnce(jsonResponse(data));
    openDevices();
    fireEvent.click(await screen.findByRole("button", { name: "退出登录" }));
    expect(screen.getByRole("alertdialog")).toHaveTextContent("退出登录？");
    expect(logoutRelayClient).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "确认退出" }));
    await waitFor(() => expect(logoutRelayClient).toHaveBeenCalledOnce());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(listProxies).not.toHaveBeenCalled();
  });

  it("renews the session once on an expired device list read and never loops on another 401", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({}, 401))
      .mockResolvedValueOnce(jsonResponse({}, 401));
    openDevices();
    expect(await screen.findByRole("alert")).toHaveTextContent("无法读取已授权设备");
    expect(reconnectRelayClient).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    expect(await screen.findByText("当前浏览器")).toBeVisible();
  });

  it("keeps the device when the Relay rejects its revocation", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(devices()))
      .mockResolvedValueOnce(jsonResponse({}, 403));
    openDevices();
    fireEvent.click(await screen.findByRole("button", { name: "移除 Chrome" }));
    fireEvent.click(screen.getByRole("button", { name: "确认移除" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("移除设备失败");
    expect(screen.getByText("Chrome")).toBeVisible();
    expect(listProxies).not.toHaveBeenCalled();
  });

  it("persists theme preference while keeping auto as the default", () => {
    render(<SettingsDialog open onOpenChange={vi.fn()} />);

    const group = screen.getByRole("radiogroup", { name: "主题" });
    const row = group.closest('[data-slot="settings-choice-item"]');
    expect(row?.className).toContain("items-center");
    expect(group.className).toContain("inline-flex");
    expect(group.className).not.toContain("mt-3");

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
    expect(screen.getByText("火山引擎 · 豆包实时语音")).toBeVisible();
    expect(divider?.className).toContain("border-t");
    expect(divider?.className).toContain("mr-4");
    expect(footerDivider?.className).toContain("border-t");
    expect(footerDivider?.className).toContain("mr-4");
  });
});
