type TopLevelRoute = "proxy-select" | "sessions";
type TopLevelSurface = "desktop" | "mobile";
interface TopLevelSubtitleInput {
  route: TopLevelRoute;
  surface: TopLevelSurface;
  proxiesLength: number;
  proxyListLoaded: boolean;
  hasProxy: boolean;
  sessionCount: number;
}

export function getTopLevelSubtitle({
  route,
  surface,
  proxiesLength,
  proxyListLoaded,
  hasProxy,
}: TopLevelSubtitleInput): string | null {
  if (!proxyListLoaded) return null;
  if (proxiesLength === 0) return "在开发机上启动 DEV Anywhere，本页会显示可连接的开发机";
  if (surface === "mobile" && route === "proxy-select") return "选择要连接的开发机";
  if (!hasProxy) return "选择要连接的开发机";
  return null;
}
