import { describe, expect, it } from "vitest";
import { getTopLevelSubtitle } from "./top-level-subtitle";

const baseInput = {
  route: "proxy-select" as const,
  surface: "desktop" as const,
  proxiesLength: 0,
  proxyListLoaded: true,
  hasProxy: false,
  sessionCount: 0,
};

describe("getTopLevelSubtitle", () => {
  it("does not treat an unloaded proxy list as an empty proxy list", () => {
    expect(
      getTopLevelSubtitle({
        ...baseInput,
        proxyListLoaded: false,
      }),
    ).toBeNull();
  });

  it("renders the no-proxy subtitle only after an authoritative empty list arrives", () => {
    expect(getTopLevelSubtitle(baseInput)).toBe(
      "在开发机上启动 DEV Anywhere，本页会显示可连接的开发机",
    );
  });

  it("does not render a subtitle for a selected developer machine", () => {
    for (const sessionCount of [0, 3]) {
      expect(
        getTopLevelSubtitle({
          route: "sessions",
          surface: "desktop",
          proxiesLength: 1,
          proxyListLoaded: true,
          hasProxy: true,
          sessionCount,
        }),
      ).toBeNull();
    }
  });
});
