import { describe, expect, it, vi } from "vitest";
import { computeInitialPtyGeometry, measureInitialPtyGeometry } from "./pty-initial-geometry";

describe("initial PTY geometry", () => {
  it("fills a portrait phone vertically while retaining the 80-column QR baseline", () => {
    expect(
      computeInitialPtyGeometry({
        viewportWidth: 360,
        viewportHeight: 704,
        cellWidth: 8,
        cellHeight: 20,
      }),
    ).toEqual({ cols: 80, rows: 30 });
  });

  it("retains the 24-row baseline on a short landscape phone", () => {
    expect(
      computeInitialPtyGeometry({
        viewportWidth: 704,
        viewportHeight: 360,
        cellWidth: 8,
        cellHeight: 20,
      }),
    ).toEqual({ cols: 85, rows: 24 });
  });

  it("uses the available iPad viewport without device-specific breakpoints", () => {
    expect(
      computeInitialPtyGeometry({
        viewportWidth: 1024,
        viewportHeight: 768,
        cellWidth: 8,
        cellHeight: 20,
      }),
    ).toEqual({ cols: 125, rows: 34 });
  });

  it("subtracts the visible desktop sidebar", () => {
    expect(
      computeInitialPtyGeometry({
        viewportWidth: 1512,
        viewportHeight: 801,
        sidebarWidth: 280,
        cellWidth: 8,
        cellHeight: 20,
      }),
    ).toEqual({ cols: 151, rows: 36 });
  });

  it("takes back the whole sidebar width for a new PTY after collapse", () => {
    const sidebar = document.createElement("nav");
    sidebar.dataset.slot = "sidebar";
    vi.spyOn(sidebar, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 280, 800));
    vi.stubGlobal("innerWidth", 1280);
    document.body.appendChild(sidebar);
    try {
      expect(measureInitialPtyGeometry(16).cols).toBe(122);
      sidebar.dataset.collapsed = "true";
      expect(measureInitialPtyGeometry(16).cols).toBe(157);
      sidebar.remove();
      expect(measureInitialPtyGeometry(16).cols).toBe(157);
    } finally {
      sidebar.remove();
      vi.unstubAllGlobals();
    }
  });

  it("falls back to the QR-safe baseline when the viewport is not measurable", () => {
    expect(
      computeInitialPtyGeometry({
        viewportWidth: 0,
        viewportHeight: 0,
        cellWidth: 0,
        cellHeight: 0,
      }),
    ).toEqual({ cols: 80, rows: 24 });
  });
});
