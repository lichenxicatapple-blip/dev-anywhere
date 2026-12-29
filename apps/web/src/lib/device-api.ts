export class DeviceApiError extends Error {
  constructor(
    readonly status: number,
    readonly code?: string,
  ) {
    super(`Relay device request failed: HTTP ${status}`);
  }
}

interface DeviceRequestOptions {
  signal?: AbortSignal;
  body?: object;
}

// Device endpoints authenticate via the Relay's HttpOnly session cookie.
export async function deviceRequest(
  relayUrl: string,
  path: string,
  { signal, body }: DeviceRequestOptions = {},
) {
  const response = await fetch(new URL(path, relayUrl || window.location.origin).toString(), {
    cache: "no-store",
    credentials: "include",
    redirect: "error",
    signal,
    ...(body === undefined
      ? { method: "GET" }
      : {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
  });
  if (!response.ok) {
    const data = (await response.json().catch(() => null)) as { error?: string } | null;
    throw new DeviceApiError(response.status, data?.error);
  }
  return response;
}

export async function deviceJson<T>(
  relayUrl: string,
  path: string,
  options?: DeviceRequestOptions,
): Promise<T> {
  const response = await deviceRequest(relayUrl, path, options);
  return response.json();
}
