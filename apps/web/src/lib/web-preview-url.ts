const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function isLoopbackPreviewUrl(url: URL): boolean {
  return (
    url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname) && !url.username && !url.password
  );
}

// Build from the main site's path only. Its current query and fragment can contain credentials.
export function webPreviewLaunchHref(proxyId: string, previewId: string): string {
  const { origin, pathname } = window.location;
  return `${origin}${pathname}#/preview/web/${encodeURIComponent(proxyId)}/${encodeURIComponent(previewId)}`;
}
