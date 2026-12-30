import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { ClearCredentialDialog } from "@/components/shell/clear-credential-dialog";
import { DEVICE_AUTH_UNAVAILABLE } from "@/components/shell/device-auth-card";
import { logoutRelayClient, relayClientRef } from "@/hooks/use-relay-setup";
import { deviceJson } from "@/lib/device-api";
import type { AuthorizedDevice, DeviceList, RevokedDevice } from "@/lib/device-auth";
import { readDeviceResource } from "@/services/device-session";
import { applyExplicitProxyRemovalState } from "@/services/proxy-removal-state";
import { isStandaloneLinkRoute } from "@/lib/route-restore";
import { useAppStore } from "@/stores/app-store";
import { formatRelativeTime } from "@/utils/relative-time";

function lastSeen(time: number) {
  const days = Math.floor((Date.now() - time) / 86_400_000);
  return days > 0 ? `${days} 天前` : formatRelativeTime(time);
}

function DeviceRow({
  device,
  current,
  busy,
  onConfirm,
}: {
  device: AuthorizedDevice;
  current: boolean;
  busy: boolean;
  onConfirm: () => void;
}) {
  const platform = device.osName || device.platform;
  const name = device.name || (device.role === "proxy" ? "开发机" : "浏览器");
  const showPlatform = platform && platform !== "未知系统" && !name.includes(platform);
  const description = current
    ? "将断开当前连接并清除此浏览器的登录凭据。"
    : device.role === "proxy"
      ? "这台开发机将立即断开，需重新运行 dev-anywhere login 配对。"
      : "这个浏览器将立即断开，需重新输入 Relay Token 登录。";

  return (
    <li className="flex min-h-14 items-center gap-3 px-2 py-1.5" data-device-id={device.deviceId}>
      <span
        className={`size-2 shrink-0 rounded-full ${device.online ? "bg-[var(--color-status-success)]" : "bg-muted-foreground/40"}`}
        role="img"
        aria-label={device.online ? "在线" : "离线"}
      />
      <div className="min-w-0 flex-1">
        <div className="flex flex-col items-start gap-0.5 sm:flex-row sm:items-baseline sm:gap-2">
          <bdi className="max-w-full truncate text-sm font-medium" title={name}>
            {name}
          </bdi>
          {current && <span className="shrink-0 text-xs text-muted-foreground">当前浏览器</span>}
        </div>
        {(showPlatform || !device.online) && (
          <div className="mt-0.5 flex flex-wrap gap-x-2 text-xs text-muted-foreground">
            {showPlatform && <span className="truncate">{platform}</span>}
            {!device.online && <span>上次连接 {lastSeen(device.lastSeenAt)}</span>}
          </div>
        )}
      </div>
      <ClearCredentialDialog
        title={current ? "退出登录？" : `移除「${name}」？`}
        description={description}
        confirmLabel={current ? "确认退出" : "确认移除"}
        onConfirm={onConfirm}
      >
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={busy}
          className="h-11 px-2 text-muted-foreground hover:text-destructive sm:h-9"
          aria-label={current ? "退出登录" : `移除 ${name}`}
        >
          {current ? "退出登录" : "移除"}
        </Button>
      </ClearCredentialDialog>
    </li>
  );
}

export function AuthorizedDevicesPanel() {
  const relayUrl = useAppStore((s) => s.relayUrl);
  const auth = useAppStore((s) => s.relayAuth);
  const [list, setList] = useState<DeviceList | null>(null);
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const deviceId = auth?.authMode === "device" ? auth.deviceId : null;

  useEffect(() => {
    if (!deviceId) return;
    const controller = new AbortController();
    const { signal } = controller;
    async function load() {
      setError(null);
      try {
        const data = await readDeviceResource<DeviceList>("/api/devices", signal);
        if (data.currentDeviceId !== deviceId || !Array.isArray(data.devices)) {
          throw new Error("Device session changed");
        }
        if (!signal.aborted) setList(data);
      } catch {
        if (signal.aborted) return;
        setError("无法读取已授权设备。");
      }
    }
    void load();
    return () => controller.abort();
  }, [relayUrl, deviceId, revision]);

  async function confirm(device: AuthorizedDevice) {
    if (busy || !list) return;
    const current = device.current || device.deviceId === list.currentDeviceId;
    setError(null);
    setBusy(true);
    try {
      if (current) {
        await logoutRelayClient();
        return;
      }
      const result = await deviceJson<RevokedDevice>(
        relayUrl,
        `/api/devices/${encodeURIComponent(device.deviceId)}/revoke`,
        { body: {} },
      );
      if (!result.revoked || result.deviceId !== device.deviceId) throw new Error("Revoke failed");
      setList({
        ...list,
        devices: list.devices.filter((item) => item.deviceId !== result.deviceId),
      });
      if (
        device.role === "proxy" &&
        device.proxyId &&
        applyExplicitProxyRemovalState(device.proxyId)
      ) {
        const { router } = await import("@/lib/router");
        if (!isStandaloneLinkRoute()) void router.navigate("/");
      }
      relayClientRef?.listProxies();
      setRevision((value) => value + 1);
    } catch {
      setError(current ? "退出登录失败，请重试。" : "移除设备失败，请重试。");
    } finally {
      setBusy(false);
    }
  }

  if (auth?.authMode === "unsupported") {
    return (
      <p role="status" className="text-sm text-muted-foreground">
        {DEVICE_AUTH_UNAVAILABLE}
      </p>
    );
  }

  return (
    <>
      {error && (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 text-sm text-destructive"
        >
          {error}
          <Button variant="ghost" size="sm" onClick={() => setRevision((value) => value + 1)}>
            刷新
          </Button>
        </div>
      )}
      {!list && !error && (
        <p role="status" className="py-4 text-center text-sm text-muted-foreground">
          正在读取设备…
        </p>
      )}
      {list &&
        list.currentDeviceId === deviceId &&
        (["proxy", "client"] as const).map((role) => {
          const devices = list.devices.filter((device) => device.role === role);
          if (!devices.length) return null;
          return (
            <section key={role} className="space-y-1">
              <h3 className="px-1 text-xs font-medium text-muted-foreground">
                {role === "proxy" ? "开发机" : "浏览器"}
              </h3>
              <ul>
                {devices.map((device) => (
                  <DeviceRow
                    key={device.deviceId}
                    device={device}
                    current={device.current || device.deviceId === deviceId}
                    busy={busy}
                    onConfirm={() => void confirm(device)}
                  />
                ))}
              </ul>
            </section>
          );
        })}
    </>
  );
}
