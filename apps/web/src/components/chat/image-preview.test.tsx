import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { registerMediaPreviewLinkProvider } from "@/lib/xterm-media-preview-links";
import { ControlErrorCode } from "@dev-anywhere/shared";

const { requestRemoteFileUrl, toastLoading, toastSuccess, toastError } = vi.hoisted(() => ({
  requestRemoteFileUrl: vi.fn(),
  toastLoading: vi.fn(() => "loading-id"),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock("@/hooks/use-relay-setup", () => ({
  relayClientRef: { requestRemoteFileUrl },
}));

vi.mock("@/components/toast", () => ({
  toast: {
    loading: toastLoading,
    success: toastSuccess,
    error: toastError,
  },
}));

vi.mock("react-zoom-pan-pinch", () => ({
  useControls: () => ({ instance: { wrapperComponent: null } }),
  useTransformComponent: (select: (context: { state: { scale: number } }) => unknown) =>
    select({ state: { scale: 1 } }),
  TransformWrapper: ({ children }: { children?: ReactNode }) => (
    <div data-slot="mock-transform-wrapper">{children}</div>
  ),
  TransformComponent: ({
    children,
    wrapperClass,
    contentClass,
  }: {
    children?: ReactNode;
    wrapperClass?: string;
    contentClass?: string;
  }) => (
    <div className={wrapperClass}>
      <div className={`react-transform-component ${contentClass ?? ""}`}>{children}</div>
    </div>
  ),
}));

import { MediaPreviewProvider, useMediaPreview } from "./media-preview";

afterEach(cleanup);

function PreviewProbe({ path, fallbackPath }: { path: string; fallbackPath?: string }) {
  const { openMediaPreview } = useMediaPreview();
  return (
    <button type="button" onClick={() => openMediaPreview(path, fallbackPath)}>
      open preview
    </button>
  );
}

describe("MediaPreviewProvider", () => {
  beforeEach(() => {
    requestRemoteFileUrl.mockReset();
    toastLoading.mockReset();
    toastLoading.mockReturnValue("loading-id");
    toastSuccess.mockReset();
    toastError.mockReset();
  });

  it("sends a wrapped Windows home image link unchanged to the remote file API", async () => {
    const path = String.raw`~\AppData\Local\Temp\dev-anywhere\paste-HCPesk.png`;
    const prefix = "Viewed Image ";
    const lines = [prefix + path.slice(0, 30), path.slice(30)];
    let openPreview: (path: string) => void = () => undefined;
    function TerminalPreviewProbe() {
      openPreview = useMediaPreview().openMediaPreview;
      return null;
    }
    requestRemoteFileUrl.mockResolvedValueOnce({
      success: true,
      url: "https://example.test/paste-HCPesk.png",
      path: String.raw`C:\Users\liche\AppData\Local\Temp\dev-anywhere\paste-HCPesk.png`,
    });
    render(
      <MediaPreviewProvider sessionId="s1">
        <TerminalPreviewProbe />
      </MediaPreviewProvider>,
    );
    const terminal = {
      buffer: {
        active: {
          getLine: (index: number) =>
            lines[index] === undefined
              ? undefined
              : { isWrapped: index === 1, translateToString: () => lines[index] },
        },
      },
      registerLinkProvider: vi.fn(() => ({ dispose: vi.fn() })),
    };
    const { provider } = registerMediaPreviewLinkProvider(terminal as never, (value) =>
      openPreview(value),
    );

    act(() => {
      provider.provideLinks(2, (links) => {
        expect(links).toHaveLength(1);
        const link = links![0];
        expect(link.text).toBe(path);
        link.activate(new MouseEvent("click", { ctrlKey: true }), link.text);
      });
    });

    await waitFor(() =>
      expect(requestRemoteFileUrl).toHaveBeenCalledWith(
        "s1",
        path,
        "inline",
        undefined,
        expect.any(AbortSignal),
      ),
    );
    expect(requestRemoteFileUrl).toHaveBeenCalledTimes(1);
    expect(await screen.findByRole("img")).toHaveAttribute(
      "src",
      "https://example.test/paste-HCPesk.png",
    );
  });

  it("focuses the preview surface instead of highlighting an action on open", async () => {
    requestRemoteFileUrl.mockResolvedValueOnce({
      success: false,
      error: "missing",
    });

    render(
      <MediaPreviewProvider sessionId="s1">
        <PreviewProbe path="docs/assets/example-preview.png" />
      </MediaPreviewProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "open preview" }));

    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("dialog")));
    expect(document.activeElement).not.toBe(screen.getByRole("button", { name: "复制路径" }));
    const close = screen.getByRole("button", { name: "关闭图片预览" });
    expect(close).toHaveClass("size-11");
    expect(close.querySelector('[data-slot="image-preview-close-visual"]')).toHaveClass("size-7");
  });

  it("previews the standalone image if the joined path is missing", async () => {
    const path = "artifacts/screenshot.png";
    const fallbackPath = "screenshot.png";
    const url = "https://example.test/screenshot.png";
    requestRemoteFileUrl
      .mockResolvedValueOnce({ success: false, errorCode: ControlErrorCode.PATH_NOT_FOUND })
      .mockResolvedValueOnce({ success: true, url, path: `/work/${fallbackPath}` });

    render(
      <MediaPreviewProvider sessionId="s1">
        <PreviewProbe path={path} fallbackPath={fallbackPath} />
      </MediaPreviewProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "open preview" }));

    expect(await screen.findByRole("img")).toHaveAttribute("src", url);
    expect(requestRemoteFileUrl).toHaveBeenNthCalledWith(
      1,
      "s1",
      path,
      "inline",
      undefined,
      expect.any(AbortSignal),
    );
    expect(requestRemoteFileUrl).toHaveBeenNthCalledWith(
      2,
      "s1",
      fallbackPath,
      "inline",
      undefined,
      expect.any(AbortSignal),
    );
  });

  it("does not report the image as loaded until the browser image load event fires", async () => {
    const path =
      "/Users/catli/MyApps/dev-anywhere/.dev-anywhere/clipboard/a-very-long-directory-name/another-very-long-directory-name/pasted-image-with-a-long-name.png";
    requestRemoteFileUrl.mockResolvedValueOnce({
      success: true,
      url: "https://example.test/slow-image.png",
      path,
    });

    render(
      <MediaPreviewProvider sessionId="s1">
        <PreviewProbe path={path} />
      </MediaPreviewProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "open preview" }));

    await waitFor(() =>
      expect(requestRemoteFileUrl).toHaveBeenCalledWith(
        "s1",
        path,
        "inline",
        undefined,
        expect.any(AbortSignal),
      ),
    );
    const img = await screen.findByRole("img");
    const meta = document.querySelector('[data-slot="image-preview-meta"]');
    const loading = document.querySelector('[data-slot="image-preview-loading"]');

    expect((img as HTMLImageElement).dataset.loaded).toBe("false");
    expect(screen.getByRole("button", { name: "复制图片" })).toBeDisabled();
    expect(meta?.textContent).toBe("正在加载图片...");
    expect(loading?.textContent).toContain("正在加载图片...");
    expect(screen.queryByText("图片已加载")).toBeNull();

    fireEvent.load(img);

    await waitFor(() => expect(meta?.textContent).toBe("图片已加载"));
    expect((img as HTMLImageElement).dataset.loaded).toBe("true");
    expect(screen.getByRole("button", { name: "复制图片" })).toBeEnabled();
  });
});
