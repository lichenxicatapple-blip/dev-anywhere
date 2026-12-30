import { useEffect, useState } from "react";
import { isRouteErrorResponse, useRouteError } from "react-router";
import { BrandMark } from "@/components/brand/brand-mark";
import { Button } from "@/components/ui/button";

const ROUTE_RELOAD_GUARD_KEY = "dev_anywhere_route_reload_target";

async function refreshServiceWorkersAndReload(): Promise<void> {
  try {
    if (
      "serviceWorker" in navigator &&
      typeof navigator.serviceWorker.getRegistrations === "function"
    ) {
      const registrations = await navigator.serviceWorker.getRegistrations();
      await Promise.all(
        registrations.map(async (registration) => {
          const scriptUrl =
            registration.active?.scriptURL ??
            registration.waiting?.scriptURL ??
            registration.installing?.scriptURL ??
            "";
          if (scriptUrl.endsWith("/sw.js")) {
            await registration.unregister().catch(() => false);
          } else {
            await registration.update().catch(() => undefined);
          }
        }),
      );
    }
  } finally {
    window.location.reload();
  }
}

export function RouteErrorBoundary({ notFound = false }: { notFound?: boolean }) {
  const error = useRouteError();
  const is404 = notFound || (isRouteErrorResponse(error) && error.status === 404);
  const [recovering, setRecovering] = useState(false);

  useEffect(() => {
    if (typeof window === "undefined" || !("serviceWorker" in navigator)) return;
    if (!navigator.serviceWorker.controller) return;
    const currentHref = window.location.href;
    try {
      if (sessionStorage.getItem(ROUTE_RELOAD_GUARD_KEY) === currentHref) {
        return;
      }
      sessionStorage.setItem(ROUTE_RELOAD_GUARD_KEY, currentHref);
    } catch {
      return;
    }
    setRecovering(true);
    void refreshServiceWorkersAndReload();
  }, []);

  const handleReload = () => {
    setRecovering(true);
    void refreshServiceWorkersAndReload();
  };

  const handleGoHome = () => {
    window.location.hash = "#/";
  };

  return (
    <div
      className="flex min-h-[100dvh] flex-col overflow-hidden bg-background text-foreground"
      data-slot="route-error-boundary"
    >
      <header className="mx-auto flex w-full max-w-5xl items-center px-6 py-5 sm:px-10">
        <BrandMark className="text-sm" slot="route-error-brand" />
      </header>

      <main className="mx-auto flex w-full max-w-5xl flex-1 items-center px-6 pb-20 sm:px-10 sm:pb-24">
        <section className="max-w-xl" aria-labelledby="route-error-title">
          <h1 id="route-error-title" className="text-2xl font-semibold tracking-normal sm:text-3xl">
            {recovering ? "正在刷新最新版本…" : is404 ? "页面未找到" : "页面加载异常"}
          </h1>
          <p className="mt-3 max-w-lg text-sm leading-6 text-muted-foreground">
            {is404
              ? "当前链接可能来自新版本功能，刷新页面以加载最新前端资源。"
              : "前端资源可能已更新，刷新页面后即可恢复。"}
          </p>

          <div className="mt-6 flex flex-wrap items-center gap-3">
            <Button className="h-10 px-4" disabled={recovering} onClick={handleReload}>
              刷新页面
            </Button>
            <Button className="h-10 px-4" variant="outline" onClick={handleGoHome}>
              返回首页
            </Button>
          </div>
        </section>
      </main>
    </div>
  );
}
