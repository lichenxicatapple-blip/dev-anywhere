import { useId, useState, type ReactNode } from "react";
import { BrandMark } from "@/components/brand/brand-mark";
import { Button } from "@/components/ui/button";
import { reconnectRelayClient } from "@/hooks/use-relay-setup";
import type { BrowserAuth } from "@/lib/device-auth";

export const DEVICE_AUTH_UNAVAILABLE = "请使用支持设备验证的浏览器，通过 HTTPS 打开此页面。";

export function DeviceAuthCard({ children }: { children: ReactNode }) {
  return (
    <main className="flex h-full flex-col overflow-y-auto bg-background px-4 py-6 text-foreground">
      <section className="m-auto w-full max-w-sm rounded-xl border border-border bg-card p-6 shadow-sm sm:p-8">
        {children}
      </section>
    </main>
  );
}

export function BrowserLogin({ auth }: { auth: Exclude<BrowserAuth, { authMode: "device" }> }) {
  const inputId = useId();
  const [token, setToken] = useState("");
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);

  if (auth.authMode === "unsupported") {
    return (
      <p role="status" className="text-center text-sm">
        {DEVICE_AUTH_UNAVAILABLE}
      </p>
    );
  }
  const error = failed
    ? "暂时无法连接 Relay，请重试。"
    : auth.revoked
      ? "此浏览器已被移除，请重新输入 Relay Token。"
      : auth.issue === "invalid_client_token"
        ? "Relay Token 无效，请重新输入。"
        : null;

  async function login() {
    const value = token.trim();
    if (!value || pending) return;
    setPending(true);
    setToken("");
    setFailed(false);
    try {
      await reconnectRelayClient(undefined, value);
    } catch {
      setFailed(true);
    } finally {
      setPending(false);
    }
  }

  return (
    <form
      className="space-y-5"
      onSubmit={(event) => {
        event.preventDefault();
        void login();
      }}
    >
      <h1 className="text-center">
        <BrandMark className="text-lg" />
      </h1>
      <div className="space-y-2">
        <label htmlFor={inputId} className="block text-sm font-medium">
          Relay Token
        </label>
        <input
          id={inputId}
          type="password"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          value={token}
          onChange={(event) => setToken(event.currentTarget.value)}
          disabled={pending}
          aria-describedby={error ? `${inputId}-error` : undefined}
          className="h-11 w-full rounded-md border border-input bg-background px-3 font-mono text-base outline-none focus:border-ring focus:ring-2 focus:ring-ring/40"
        />
        {error && (
          <p id={`${inputId}-error`} role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
      </div>
      <Button type="submit" className="h-11 w-full" disabled={!token.trim() || pending}>
        {pending ? "登录中…" : "登录"}
      </Button>
    </form>
  );
}
