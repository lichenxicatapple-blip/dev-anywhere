// 根路由 `/` 的双视图：
// - Mobile (< md)：ProxySwitcher layout="page" 作为首次进入时选 proxy 的全屏入口
// - Desktop (≥ md)：sidebar 已承载 ProxySwitcher dropdown，主区展示 BrandHero。
import { ProxySwitcher } from "@/components/proxy/proxy-switcher";
import { BrandHero } from "@/components/brand/brand-hero";
import { useSessionStore } from "@/stores/session-store";
import { useAppStore } from "@/stores/app-store";
import { getTopLevelSubtitle } from "@/lib/top-level-subtitle";

export function ProxySelectPage() {
  const proxies = useAppStore((s) => s.proxies);
  const proxyListLoaded = useAppStore((s) => s.proxyListLoaded);
  const hasProxy = useAppStore((s) => !!s.selectedProxyId);
  const sessionCount = useSessionStore((s) => s.sessions.length);

  const desktopSubtitle = getTopLevelSubtitle({
    route: "proxy-select",
    surface: "desktop",
    proxiesLength: proxies.length,
    proxyListLoaded,
    hasProxy,
    sessionCount,
  });

  return (
    <>
      <div className="h-full md:hidden">
        <ProxySwitcher layout="page" />
      </div>
      <div className="hidden md:block h-full">
        <BrandHero subtitle={desktopSubtitle} />
      </div>
    </>
  );
}
