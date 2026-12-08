/** Network Information is optional. Online/offline also cover browsers without it. */
export function onFileNetworkChange(refresh: () => void, signal: AbortSignal): void {
  window.addEventListener("online", refresh, { signal });
  window.addEventListener("offline", refresh, { signal });
  (navigator as Navigator & { connection?: EventTarget }).connection?.addEventListener(
    "change",
    refresh,
    { signal },
  );
}
