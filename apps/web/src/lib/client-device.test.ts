import { describe, expect, it } from "vitest";
import { describeClientDevice, formatClientDeviceLabel } from "./client-device";

describe("client device descriptor", () => {
  it("identifies iPadOS Safari desktop mode from browser environment hints", () => {
    const descriptor = describeClientDevice({
      userAgent:
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/26.5 Safari/605.1.15",
      platform: "MacIntel",
      maxTouchPoints: 5,
    });

    expect(descriptor).toMatchObject({
      browserName: "Safari",
      osName: "iPad",
      deviceKind: "tablet",
    });
    expect(formatClientDeviceLabel(descriptor)).toBe("iPad Safari");
  });

  it.each([
    ["Mozilla/5.0 (X11; Linux x86_64) Firefox/124.0", "Linux Firefox", "desktop"],
    ["Mozilla/5.0 (X11; CrOS x86_64) Chrome/124.0", "ChromeOS Chrome", "desktop"],
    ["Mozilla/5.0 (Linux; Android 15) Chrome/132.0", "Android Chrome", "phone"],
    ["Mozilla/5.0 Firefox/124.0", "Firefox", "unknown"],
  ])("uses a concise enrollment name for %s", (userAgent, name, kind) => {
    const descriptor = describeClientDevice({ userAgent });
    expect(formatClientDeviceLabel(descriptor)).toBe(name);
    expect(descriptor.deviceKind).toBe(kind);
  });

  it("preserves explicit descriptor fields", () => {
    const descriptor = describeClientDevice({
      browserName: "Safari",
      osName: "iPad",
      deviceKind: "tablet",
      userAgent:
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/26.5 Safari/605.1.15",
      platform: "MacIntel",
      maxTouchPoints: 5,
    });

    expect(descriptor).toMatchObject({
      browserName: "Safari",
      osName: "iPad",
      deviceKind: "tablet",
    });
  });
});
