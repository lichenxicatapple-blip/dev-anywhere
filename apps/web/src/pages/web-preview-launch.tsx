import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useParams } from "react-router";
import { BrowserLogin, DeviceAuthCard } from "@/components/shell/device-auth-card";
import { Button } from "@/components/ui/button";
import type { BrowserAuth } from "@/lib/device-auth";
import { isLoopbackPreviewUrl } from "@/lib/web-preview-url";
import { useAppStore } from "@/stores/app-store";

type LaunchState =
  | { kind: "opening" }
  | { kind: "login"; previousAuth: BrowserAuth | null }
  | { kind: "redeem"; redeemUrl: string; ticket: string }
  | { kind: "error"; message: string };

const OPEN_FAILED: LaunchState = { kind: "error", message: "暂时无法打开预览" };

async function openPreview(
  proxyId: string,
  previewId: string,
  signal: AbortSignal,
): Promise<LaunchState> {
  const previousAuth = useAppStore.getState().relayAuth;
  const response = await fetch("/api/preview/open", {
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    redirect: "error",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ proxyId, previewId }),
    signal,
  });
  if (response.status === 401) return { kind: "login", previousAuth };
  if (response.status === 404) return { kind: "error", message: "预览未就绪或已关闭" };
  if (response.status !== 200) return OPEN_FAILED;

  const { redeemUrl, ticket } = await response.json();
  if (typeof redeemUrl !== "string" || typeof ticket !== "string" || !ticket.trim()) {
    return OPEN_FAILED;
  }
  const url = new URL(redeemUrl);
  const https = url.protocol === "https:" && !url.username && !url.password;
  if (!https && !isLoopbackPreviewUrl(url)) return OPEN_FAILED;
  return { kind: "redeem", redeemUrl: url.href, ticket };
}

export function WebPreviewLaunchPage() {
  const { proxyId = "", previewId = "" } = useParams();
  return (
    <WebPreviewLaunch key={`${proxyId}\0${previewId}`} proxyId={proxyId} previewId={previewId} />
  );
}

function WebPreviewLaunch({ proxyId, previewId }: { proxyId: string; previewId: string }) {
  const auth = useAppStore((state) => state.relayAuth);
  const [state, setState] = useState<LaunchState>({ kind: "opening" });
  const formRef = useRef<HTMLFormElement>(null);

  useEffect(() => {
    if (state.kind !== "opening") return;
    const controller = new AbortController();
    const { signal } = controller;
    // StrictMode immediately tears down the first mount. Issue just one ticket.
    queueMicrotask(() => {
      if (signal.aborted) return;
      void openPreview(proxyId, previewId, signal)
        .catch(() => OPEN_FAILED)
        .then((next) => {
          if (!signal.aborted) setState(next);
        });
    });
    return () => controller.abort();
  }, [proxyId, previewId, state.kind]);

  useLayoutEffect(() => {
    // Startup authentication can finish before the first 401 arrives. Retry only
    // for a new authenticated session, never for the session that just failed.
    if (state.kind === "login" && auth?.authMode === "device" && auth !== state.previousAuth) {
      setState({ kind: "opening" });
    }
  }, [auth, state]);

  useLayoutEffect(() => {
    const form = formRef.current;
    if (state.kind !== "redeem" || !form) return;
    // The document's referrer meta also covers browsers without a per-form policy.
    form.setAttribute("referrerpolicy", "origin");
    try {
      form.submit();
    } catch {
      setState(OPEN_FAILED);
    }
  }, [state]);

  if (state.kind === "login") {
    return (
      <DeviceAuthCard>
        <BrowserLogin
          auth={
            auth && auth.authMode !== "device"
              ? auth
              : { authMode: "login", issue: "missing_client_token" }
          }
        />
      </DeviceAuthCard>
    );
  }

  return (
    <main className="flex h-full flex-col items-center justify-center gap-4 bg-background px-4 text-center text-sm text-foreground">
      {state.kind === "error" ? (
        <>
          <p role="alert">{state.message}</p>
          <Button
            variant="outline"
            className="min-h-11 md:min-h-0"
            onClick={() => setState({ kind: "opening" })}
          >
            重试
          </Button>
        </>
      ) : (
        <p role="status" className="text-muted-foreground">
          正在打开预览…
        </p>
      )}
      {state.kind === "redeem" && (
        <>
          <meta name="referrer" content="origin" />
          <form
            ref={formRef}
            method="POST"
            action={state.redeemUrl}
            target="_top"
            autoComplete="off"
            hidden
          >
            <input type="hidden" name="ticket" value={state.ticket} />
          </form>
        </>
      )}
    </main>
  );
}
