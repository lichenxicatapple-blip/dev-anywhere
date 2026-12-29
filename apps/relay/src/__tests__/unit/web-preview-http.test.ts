import { describe, expect, it } from "vitest";
import { parsePreviewOrigin, validEntryPath } from "#src/web-preview-http.js";
import { loadRelayRuntimeEnv } from "#src/runtime-env.js";

describe("preview listener configuration", () => {
  it("defaults to disabled and parses an independent host and port pool", () => {
    expect(loadRelayRuntimeEnv({})).toMatchObject({ previewOrigins: [], previewPort: undefined });
    expect(
      loadRelayRuntimeEnv({ PREVIEW_ORIGINS: " https://x.test:8443, https://x.test:8444, " }),
    ).toMatchObject({
      previewOrigins: ["https://x.test:8443", "https://x.test:8444"],
      previewPort: 3101,
    });
    expect(loadRelayRuntimeEnv({ PREVIEW_PORT: "3201" }).previewPort).toBe(3201);
    expect(() => loadRelayRuntimeEnv({ PREVIEW_PORT: "3100" })).toThrow("PREVIEW_PORT");
    expect(() => loadRelayRuntimeEnv({ PREVIEW_PORT: "65536" })).toThrow("PREVIEW_PORT");
    expect(parsePreviewOrigin("http://[::1]:3101")).toMatchObject({
      mode: "port",
      cookieName: "da-pv-3101",
    });
    expect(parsePreviewOrigin("https://p7.preview.example.org")).toMatchObject({
      mode: "subdomain",
      cookieName: "__Host-da-pv-p7",
    });
  });

  it.each([
    "http://public.example",
    "ftp://example.org",
    "https://u:p@x.test",
    "https://x.test/path",
    "https://x.test?q",
    "https://x.test#hash",
    "https://x.test:0",
  ])("rejects %s", (value) => {
    expect(() => parsePreviewOrigin(value)).toThrow();
  });

  it("only accepts same-origin, header-safe redirect paths", () => {
    for (const value of ["/", "/a/b?q=1#hash", "/%E4%B8%AD%E6%96%87%20a.html"])
      expect(validEntryPath(value)).toBe(true);
    for (const value of [
      "",
      "//other.test",
      "/\\other.test",
      "/.//other.test",
      "/%2e%2e//other.test",
      "https://evil.test",
      "relative",
      "/a\r\nSet-Cookie:x=1",
      "/\t/evil.test",
    ])
      expect(validEntryPath(value)).toBe(false);
  });
});
