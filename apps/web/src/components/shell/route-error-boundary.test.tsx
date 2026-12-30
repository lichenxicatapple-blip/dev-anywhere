import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RouteErrorBoundary } from "./route-error-boundary";

describe("RouteErrorBoundary", () => {
  const originalServiceWorker = navigator.serviceWorker;
  const originalLocation = window.location;

  beforeEach(() => {
    sessionStorage.clear();
  });

  afterEach(() => {
    cleanup();
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: originalServiceWorker,
    });
    Object.defineProperty(window, "location", {
      configurable: true,
      value: originalLocation,
    });
  });

  it("renders a clean fallback view without raw router developer messages when no SW controls the page", () => {
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: { controller: null, getRegistrations: vi.fn().mockResolvedValue([]) },
    });

    const testRouter = createMemoryRouter(
      [{ path: "*", element: <RouteErrorBoundary notFound /> }],
      { initialEntries: ["/unknown-future-route"] },
    );
    render(<RouterProvider router={testRouter} />);

    expect(screen.getByRole("heading", { name: "页面未找到" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "刷新页面" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "返回首页" })).toBeTruthy();
    expect(screen.queryByText(/Hey developer/i)).toBeNull();
  });

  it("unregisters a stale /sw.js once per URL and reloads without looping on repeat visits", async () => {
    const unregister = vi.fn().mockResolvedValue(true);
    const reload = vi.fn();
    Object.defineProperty(window, "location", {
      configurable: true,
      value: {
        ...originalLocation,
        href: "https://relay.example.com/#/pair/test-id?h=abc",
        hash: "#/pair/test-id?h=abc",
        reload,
      },
    });
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: {
        controller: { scriptURL: "https://relay.example.com/sw.js" },
        getRegistrations: vi.fn().mockResolvedValue([
          {
            active: { scriptURL: "https://relay.example.com/sw.js" },
            unregister,
            update: vi.fn().mockResolvedValue(undefined),
          },
        ]),
      },
    });

    const firstRouter = createMemoryRouter(
      [{ path: "*", element: <RouteErrorBoundary notFound /> }],
      { initialEntries: ["/pair/test-id?h=abc"] },
    );
    const { unmount } = render(<RouterProvider router={firstRouter} />);

    await waitFor(() => {
      expect(unregister).toHaveBeenCalledTimes(1);
      expect(reload).toHaveBeenCalledTimes(1);
    });

    unmount();
    const secondRouter = createMemoryRouter(
      [{ path: "*", element: <RouteErrorBoundary notFound /> }],
      { initialEntries: ["/pair/test-id?h=abc"] },
    );
    render(<RouterProvider router={secondRouter} />);

    expect(reload).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("heading", { name: "页面未找到" })).toBeTruthy();
  });
});
