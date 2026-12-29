import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PreviewState, PreviewSummary } from "@dev-anywhere/shared";

const { copyText, toastSuccess, toastError } = vi.hoisted(() => ({
  copyText: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock("@/lib/copy-text", () => ({ copyText }));
vi.mock("@/components/toast", () => ({
  toast: { success: toastSuccess, error: toastError },
}));

import { PreviewRow } from "./preview-row";
import { useFileStore } from "@/stores/file-store";

function preview(state: "ready"): Extract<PreviewSummary, { state: "ready" }>;
function preview(state: "failed"): Extract<PreviewSummary, { state: "failed" }>;
function preview(
  state: "starting" | "disconnected" | "stopping",
): Extract<PreviewSummary, { state: "starting" | "disconnected" | "stopping" }>;
function preview(state: PreviewState): PreviewSummary {
  const common = {
    previewId: "preview-1",
    name: "localhost:5173",
    source: { kind: "local" as const, url: "http://localhost:5173/admin" },
    tunnelProvider: "cloudflare" as const,
    createdAt: 10,
    updatedAt: 20,
  };
  if (state === "ready") {
    return { ...common, state, publicUrl: "https://preview-row.trycloudflare.com/admin" };
  }
  if (state === "failed") return { ...common, state, error: "preview-error-sentinel" };
  return { ...common, state };
}

function openMenu(): void {
  const trigger = document.querySelector<HTMLButtonElement>(
    '[data-slot="preview-row-menu-trigger"]',
  )!;
  trigger.focus();
  fireEvent.keyDown(trigger, { key: "Enter" });
}

describe("PreviewRow", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    window.history.replaceState(null, "", "/");
    copyText.mockReset();
    toastSuccess.mockReset();
    toastError.mockReset();
    useFileStore.getState().setHomePath("");
  });

  it.each([
    {
      home: "/Users/dev",
      root: "/Users/dev/projects/album/output/",
      full: "/Users/dev/projects/album/output/pages/index.html",
      display: "~/projects/album/output/pages/index.html",
    },
    {
      home: "C:\\Users\\dev",
      root: "c:/Users/dev/projects/album/output/",
      full: "C:\\Users\\dev\\projects\\album\\output\\pages\\index.html",
      display: "~\\projects\\album\\output\\pages\\index.html",
    },
    {
      home: "\\\\server\\users\\dev",
      root: "\\\\server\\users\\dev\\site\\",
      full: "\\\\server\\users\\dev\\site\\pages\\index.html",
      display: "~\\site\\pages\\index.html",
    },
    {
      home: "/Users/dev",
      root: "/Users/developer/site",
      full: "/Users/developer/site/pages/index.html",
      display: "/Users/developer/site/pages/index.html",
    },
  ])(
    "abbreviates static source $root without changing its link or source",
    ({ home, root, full, display }) => {
      useFileStore.getState().setHomePath(home);
      const item: PreviewSummary = {
        ...preview("ready"),
        source: { kind: "static", rootPath: root, entryPath: "pages/index.html" },
      };
      const { getByTitle } = render(
        <PreviewRow
          proxyId="proxy-a"
          preview={item}
          onRename={vi.fn()}
          onReconnect={vi.fn()}
          onClose={vi.fn()}
        />,
      );

      expect(getByTitle(full)).toHaveTextContent(display);
      expect(document.querySelector('[data-slot="preview-row-open"]')).toHaveAttribute(
        "href",
        item.publicUrl,
      );
      expect(item.source).toEqual({
        kind: "static",
        rootPath: root,
        entryPath: "pages/index.html",
      });
    },
  );

  it("updates display when the reported home arrives or changes", () => {
    const full = "/Users/dev/site/index.html";
    const { getByTitle } = render(
      <PreviewRow
        proxyId="proxy-a"
        preview={{
          ...preview("ready"),
          source: { kind: "static", rootPath: "/Users/dev/site", entryPath: "index.html" },
        }}
        onRename={vi.fn()}
        onReconnect={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(getByTitle(full)).toHaveTextContent(full);
    act(() => useFileStore.getState().setHomePath("/Users/dev"));
    expect(getByTitle(full)).toHaveTextContent("~/site/index.html");
    act(() => useFileStore.getState().setHomePath("/Users/another"));
    expect(getByTitle(full)).toHaveTextContent(full);
  });

  it("keeps a running website URL unchanged even when it contains the home path", () => {
    useFileStore.getState().setHomePath("/Users/dev");
    const url = "http://localhost:5173/Users/dev/site";
    const { getByTitle } = render(
      <PreviewRow
        proxyId="proxy-a"
        preview={{ ...preview("ready"), source: { kind: "local", url } }}
        onRename={vi.fn()}
        onReconnect={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(getByTitle(url)).toHaveTextContent(url);
  });

  it.each([
    [
      "relay",
      "https://p1.preview.example/private?ticket=secret",
      `${window.location.origin}/dev/#/preview/web/machine%20%2F%201/site%3F%23%25`,
    ],
    [
      "cloudflare",
      "https://preview-row.trycloudflare.com/admin",
      "https://preview-row.trycloudflare.com/admin",
    ],
    ["cpolar", "https://example.cpolar.cn/home?tab=2", "https://example.cpolar.cn/home?tab=2"],
  ] as const)(
    "opens, copies and shares the correct %s link without requesting a ticket",
    async (tunnelProvider, publicUrl, href) => {
      window.history.replaceState(null, "", "/dev/?token=secret#/chat/a?relayToken=private");
      const request = vi.fn();
      vi.stubGlobal("fetch", request);
      const share = vi.fn().mockResolvedValue(undefined);
      vi.stubGlobal("navigator", { ...navigator, share });
      copyText.mockResolvedValue("clipboard");
      const { findByRole } = render(
        <PreviewRow
          proxyId="machine / 1"
          preview={{ ...preview("ready"), previewId: "site?#%", tunnelProvider, publicUrl }}
          onRename={vi.fn()}
          onReconnect={vi.fn()}
          onClose={vi.fn()}
        />,
      );

      const link = document.querySelector('[data-slot="preview-row-open"]')!;
      expect(link).toHaveAttribute("href", href);
      expect(link).toHaveAttribute("target", "_blank");
      expect(link).toHaveAttribute("rel", "noopener noreferrer");

      openMenu();
      fireEvent.click(await findByRole("menuitem", { name: "复制链接" }));
      expect(copyText).toHaveBeenCalledWith(href, { allowUserGestureFallback: true });
      openMenu();
      fireEvent.click(await findByRole("menuitem", { name: "分享…" }));
      expect(share).toHaveBeenCalledWith({ title: "localhost:5173", url: href });
      expect(request).not.toHaveBeenCalled();
    },
  );

  it("offers reconnect and close for failed/disconnected previews without an open link", async () => {
    const onReconnect = vi.fn();
    const onClose = vi.fn();
    const failedPreview = { ...preview("failed"), tunnelProvider: "relay" as const };
    render(
      <PreviewRow
        proxyId="proxy-a"
        preview={failedPreview}
        onRename={vi.fn()}
        onReconnect={onReconnect}
        onClose={onClose}
      />,
    );

    expect(document.querySelector('[data-slot="preview-row-open"]')).not.toBeInTheDocument();
    expect(document.querySelector('[data-slot="preview-row"]')).toHaveAttribute(
      "data-preview-state",
      "failed",
    );
    expect(document.querySelector('[data-slot="preview-row-error"]')).toHaveAttribute(
      "title",
      failedPreview.error,
    );

    openMenu();
    await vi.waitFor(() =>
      expect(
        document.querySelector('[data-slot="preview-row-reconnect-item"]'),
      ).toBeInTheDocument(),
    );
    const reconnect = document.querySelector('[data-slot="preview-row-reconnect-item"]')!;
    fireEvent.click(reconnect);
    expect(onReconnect).toHaveBeenCalledOnce();
  });

  it("keeps close available while starting and disables every action while stopping", async () => {
    render(
      <PreviewRow
        proxyId="proxy-a"
        preview={preview("starting")}
        onRename={vi.fn()}
        onReconnect={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    openMenu();
    await vi.waitFor(() =>
      expect(document.querySelector('[data-slot="preview-row-close-item"]')).toBeInTheDocument(),
    );
    expect(
      document.querySelector('[data-slot="preview-row-reconnect-item"]'),
    ).not.toBeInTheDocument();

    cleanup();
    render(
      <PreviewRow
        proxyId="proxy-a"
        preview={preview("stopping")}
        onRename={vi.fn()}
        onReconnect={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(document.querySelector('[data-slot="preview-row-menu-trigger"]')).toBeDisabled();
  });

  it("opens rename from the row menu", async () => {
    const onRename = vi.fn();
    render(
      <PreviewRow
        proxyId="proxy-a"
        preview={preview("ready")}
        onRename={onRename}
        onReconnect={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    openMenu();
    const renameItem = await vi.waitFor(() => {
      const item = document.querySelector('[data-slot="preview-row-rename-item"]');
      expect(item).toBeInTheDocument();
      return item!;
    });
    fireEvent.click(renameItem);

    expect(onRename).toHaveBeenCalledOnce();
  });

  it("shows command progress without changing the authoritative preview state", () => {
    render(
      <PreviewRow
        proxyId="proxy-a"
        preview={preview("disconnected")}
        pendingOperation="reconnect"
        onRename={vi.fn()}
        onReconnect={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    const row = document.querySelector('[data-slot="preview-row"]');
    expect(row).toHaveAttribute("data-preview-state", "disconnected");
    expect(row).toHaveAttribute("data-preview-operation", "reconnect");
    expect(row).toHaveTextContent("正在重新连接");
    expect(document.querySelector('[data-slot="preview-row-menu-trigger"]')).toBeDisabled();
  });
});
