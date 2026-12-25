import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { AlertCircle, Eye, EyeOff, Loader2, Monitor, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { RemoteDesktopAuthMethod, RemoteDesktopPlatform } from "@dev-anywhere/shared";

interface RemoteDesktopAuthCardProps {
  platform: RemoteDesktopPlatform | null;
  authMethods: RemoteDesktopAuthMethod[];
  proxyName: string;
  username: string;
  connecting: boolean;
  error: string | null;
  onUsernameChange: (username: string) => void;
  onSubmit: (username: string, password: string, method: RemoteDesktopAuthMethod) => void;
  onShowSetupGuide: () => void;
}

export function RemoteDesktopAuthCard({
  platform,
  authMethods,
  proxyName,
  username,
  connecting,
  error,
  onUsernameChange,
  onSubmit,
  onShowSetupGuide,
}: RemoteDesktopAuthCardProps) {
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const passwordInputRef = useRef<HTMLInputElement>(null);
  const usernameId = useId();
  const passwordId = useId();
  const windows = platform === "win32";
  const [selected, setMethod] = useState<RemoteDesktopAuthMethod | null>(null);
  const method =
    selected && authMethods.includes(selected)
      ? selected
      : authMethods.includes("access_password")
        ? "access_password"
        : "system_password";
  const access = method === "access_password";

  useEffect(() => {
    passwordInputRef.current?.focus();
  }, []);

  const displayedError = localError ?? error;

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (connecting) return;
    const trimmedUser = username.trim();
    if (!access && !trimmedUser) {
      setLocalError("请输入用户名");
      return;
    }
    if (!password) {
      setLocalError(access ? "请输入访问口令" : "请输入登录密码");
      passwordInputRef.current?.focus();
      return;
    }
    setLocalError(null);
    onSubmit(trimmedUser, password, method);
    setPassword("");
    setShowPassword(false);
  }

  return (
    <div
      className="flex h-full min-h-0 flex-1 items-center justify-center overflow-y-auto p-6"
      data-slot="remote-desktop-auth"
    >
      <div className="w-full max-w-[380px] space-y-4">
        <div className="rounded-xl border border-border bg-card p-6">
          <div className="mb-5 flex items-center gap-3">
            <div className="flex size-10 shrink-0 items-center justify-center rounded-lg border border-border bg-background text-primary">
              <Monitor className="size-5" aria-hidden="true" />
            </div>
            <div className="min-w-0 space-y-0.5">
              <h1 className="truncate text-base font-semibold leading-snug text-foreground">
                连接到 {proxyName}
              </h1>
              <p className="text-xs leading-5 text-muted-foreground">
                {access
                  ? "输入在开发机上设置的独立访问口令"
                  : windows
                    ? "请输入 Windows 账户密码，PIN 不可用于验证"
                    : platform
                      ? "输入开发机 macOS 账户密码"
                      : "正在检测开发机"}
              </p>
            </div>
          </div>

          <form className="space-y-3.5" onSubmit={handleSubmit} noValidate>
            {windows && authMethods.length > 1 && (
              <div
                role="group"
                aria-label="验证方式"
                className="grid grid-cols-2 gap-1 rounded-lg bg-muted p-1"
              >
                {authMethods.map((option) => (
                  <button
                    type="button"
                    key={option}
                    disabled={connecting}
                    aria-pressed={method === option}
                    className={cn(
                      "rounded-md px-2 py-1.5 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring",
                      method === option && "bg-background text-foreground shadow-sm",
                    )}
                    onClick={() => {
                      if (method === option) return;
                      setPassword("");
                      setLocalError(null);
                      setShowPassword(false);
                      onUsernameChange(username);
                      setMethod(option);
                      passwordInputRef.current?.focus();
                    }}
                  >
                    {option === "access_password" ? "访问口令" : "账户密码"}
                  </button>
                ))}
              </div>
            )}
            {!access && (
              <div className="space-y-1.5">
                <label htmlFor={usernameId} className="block text-xs font-medium text-foreground">
                  用户名
                </label>
                <input
                  id={usernameId}
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  value={username}
                  disabled={connecting}
                  onChange={(event) => {
                    setLocalError(null);
                    onUsernameChange(event.target.value);
                  }}
                  placeholder={windows ? "Windows 账户名" : "macOS 账户名"}
                  data-slot="remote-desktop-username-input"
                  className="h-10 w-full rounded-md border border-input bg-background px-3 text-base text-foreground outline-none transition-[border-color,box-shadow] placeholder:text-muted-foreground/70 focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/75 disabled:opacity-50 md:h-9 md:text-sm"
                />
              </div>
            )}

            <div className="space-y-1.5">
              <label htmlFor={passwordId} className="block text-xs font-medium text-foreground">
                {access ? "访问口令" : "密码"}
              </label>
              <div className="relative">
                <input
                  ref={passwordInputRef}
                  id={passwordId}
                  type={showPassword ? "text" : "password"}
                  autoComplete="off"
                  value={password}
                  disabled={connecting}
                  aria-invalid={displayedError ? true : undefined}
                  onChange={(event) => {
                    setLocalError(null);
                    setPassword(event.target.value);
                  }}
                  placeholder={access ? "输入访问口令" : "输入登录密码"}
                  data-slot="remote-desktop-password-input"
                  className={cn(
                    "h-10 w-full rounded-md border border-input bg-background py-1.5 pl-3 pr-9 text-base text-foreground outline-none transition-[border-color,box-shadow] placeholder:text-muted-foreground/70 focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/75 disabled:opacity-50 md:h-9 md:text-sm",
                    displayedError &&
                      "border-destructive focus-visible:border-destructive focus-visible:ring-destructive/30",
                  )}
                />
                <button
                  type="button"
                  tabIndex={-1}
                  aria-label={showPassword ? "隐藏密码" : "显示密码"}
                  disabled={connecting}
                  onClick={() => setShowPassword((visible) => !visible)}
                  className="absolute right-1 top-1/2 flex size-8 -translate-y-1/2 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground md:right-1.5 md:size-6"
                >
                  {showPassword ? (
                    <EyeOff className="size-3.5" aria-hidden="true" />
                  ) : (
                    <Eye className="size-3.5" aria-hidden="true" />
                  )}
                </button>
              </div>
            </div>

            {displayedError ? (
              <div
                role="alert"
                data-slot="remote-desktop-auth-error"
                className="flex items-start gap-2 rounded-md border border-destructive/35 bg-destructive/8 px-3 py-2 text-xs leading-5 text-destructive"
              >
                <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                <span>{displayedError}</span>
              </div>
            ) : null}

            <div className="pt-1.5">
              <Button
                type="submit"
                className="w-full"
                disabled={connecting}
                data-slot="remote-desktop-auth-submit"
              >
                {connecting ? (
                  <>
                    <Loader2 className="size-4 animate-spin" aria-hidden="true" />
                    正在连接...
                  </>
                ) : (
                  "连接"
                )}
              </Button>
            </div>
          </form>

          <p className="mt-4 flex items-center gap-1.5 border-t border-border/80 pt-3.5 text-xs text-muted-foreground">
            <ShieldCheck
              className="size-3.5 shrink-0 text-[var(--color-status-success)]"
              aria-hidden="true"
            />
            {windows
              ? "仅用于本次验证，浏览器不会保存你的口令或密码"
              : "密码仅用于本次验证，不会被保存于任何设备上"}
          </p>
        </div>

        <p className="text-center text-xs text-muted-foreground">
          {windows ? "如何设置访问口令？" : "未开启屏幕共享？"}{" "}
          <button
            type="button"
            disabled={connecting}
            onClick={onShowSetupGuide}
            data-slot="remote-desktop-open-guide"
            className="cursor-pointer font-medium text-foreground/85 underline decoration-muted-foreground/60 underline-offset-4 transition-colors hover:text-primary hover:decoration-primary focus-visible:rounded-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
          >
            查看指引
          </button>
        </p>
      </div>
    </div>
  );
}
