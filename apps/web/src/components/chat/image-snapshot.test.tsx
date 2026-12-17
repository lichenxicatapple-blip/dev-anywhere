import { type ComponentProps } from "react";
import type { ReactZoomPanPinchRef } from "react-zoom-pan-pinch";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ImagePreviewLoader } from "@/lib/image-preview-loader";
import { MediaPreviewProvider, useMediaPreview } from "./media-preview";
import { UserMessageAttachments } from "./user-message-attachments";

const { requestRemoteFileUrl, controls } = vi.hoisted(() => ({
  requestRemoteFileUrl: vi.fn(),
  controls: { current: undefined as ReactZoomPanPinchRef | undefined },
}));
vi.mock("@/hooks/use-relay-setup", () => ({ relayClientRef: { requestRemoteFileUrl } }));
vi.mock("@/components/toast", () => ({
  toast: { error: vi.fn(), loading: vi.fn(), success: vi.fn(), dismiss: vi.fn() },
}));
// Keep the real transform library and only expose the mounted controls.
vi.mock("react-zoom-pan-pinch", async (original) => {
  const lib = await original<typeof import("react-zoom-pan-pinch")>();
  return {
    ...lib,
    TransformWrapper: (props: ComponentProps<typeof lib.TransformWrapper>) => (
      <lib.TransformWrapper
        {...props}
        onInit={(ref) => {
          controls.current = ref;
        }}
      />
    ),
  };
});

const path = "/art/稿.png";
const url = "/api/remote-files/abc";
const previewUrl = url + "?variant=art";
const original = "lossless";
function ticket(loader = new ImagePreviewLoader(), mtimeMs = 1) {
  return {
    success: true,
    path,
    url,
    previewUrl,
    snapshot: {
      path,
      proxyId: "p",
      size: original.length,
      mtimeMs,
      mimeType: "image/png",
      loader,
      relay: async () => ({ url, previewUrl }),
    },
  };
}
function response(art = false) {
  const data = art ? "quick" : original;
  return new Response(data, {
    headers: {
      "Content-Type": art ? "image/webp" : "image/png",
      "Content-Length": String(data.length),
      "X-File-Representation": art ? "webp95" : "original",
    },
  });
}
function Probe() {
  const { openMediaPreview } = useMediaPreview();
  return <button onClick={() => openMediaPreview(path)}>open</button>;
}
function open() {
  render(
    <MediaPreviewProvider sessionId="s1">
      <Probe />
    </MediaPreviewProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "open" }));
}
function close() {
  fireEvent.click(screen.getByRole("button", { name: "关闭图片预览" }));
}
function paint(img: HTMLElement, width = 1254) {
  Object.defineProperties(img, {
    naturalWidth: { value: width },
    naturalHeight: { value: 1254 },
    complete: { value: true },
  });
  fireEvent.load(img);
}

const fetch = vi.fn();
const objectUrls: Blob[] = [];
const revoke = vi.fn();
beforeEach(() => {
  requestRemoteFileUrl.mockReset().mockResolvedValue(ticket());
  controls.current = undefined;
  objectUrls.length = 0;
  revoke.mockReset();
  vi.stubGlobal(
    "URL",
    class extends URL {
      static createObjectURL = (blob: Blob) => `blob:img-${objectUrls.push(blob)}`;
      static revokeObjectURL = revoke;
    },
  );
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal(
    "fetch",
    fetch.mockReset().mockImplementation(async (value: string) => response(value === previewUrl)),
  );
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("image snapshot display", () => {
  it("retains a panned 400% transform, one accessible image and the paint state until original decode", async () => {
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, 627, 627),
    );
    open();
    const first = await screen.findByRole("img");
    expect(fetch).toHaveBeenCalledTimes(1);
    paint(first);
    await waitFor(() => expect(document.querySelector('img[aria-hidden="true"]')).not.toBeNull());
    const candidate = document.querySelector<HTMLImageElement>('img[aria-hidden="true"]')!;
    let decoded!: () => void;
    candidate.decode = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          decoded = resolve;
        }),
    );
    paint(candidate);
    const transform = document.querySelector<HTMLElement>(".react-transform-component")!;
    const control = controls.current!;
    expect(control.state.scale).toBe(0.5);
    act(() => control.setTransform(-1200, -940, 4, 0));
    const matrix = transform.style.transform;
    expect(matrix).toContain("scale(4)");
    const dialog = screen.getByRole("dialog");
    fireEvent.click(screen.getByLabelText("固定预览窗口"));
    fireEvent.click(screen.getByLabelText("取消固定预览窗口"));
    expect(screen.getByRole("dialog")).toBe(dialog);
    expect(document.querySelector(".react-transform-component")).toBe(transform);
    expect(transform.style.transform).toBe(matrix);
    expect(controls.current).toBe(control);
    expect(screen.getAllByRole("img")).toEqual([first]);
    expect(first).toHaveAttribute("data-loaded", "true");
    expect(revoke).not.toHaveBeenCalled();
    await act(async () => decoded());
    expect(screen.getAllByRole("img")).toEqual([candidate]);
    expect(candidate).toHaveAttribute("data-slot", "image-preview-img");
    expect(candidate).toHaveAttribute("data-loaded", "true");
    expect(candidate.className).not.toContain("transition");
    expect(document.querySelector(".react-transform-component")).toBe(transform);
    expect(transform.style.transform).toBe(matrix);
    expect(control.state).toMatchObject({ positionX: -1200, positionY: -940, scale: 4 });
    expect(revoke.mock.calls).toEqual([["blob:img-1"]]);
    close();
    expect(revoke.mock.calls).toEqual([["blob:img-1"], ["blob:img-2"]]);
  });

  it("restats a pinned image without replacing its URL until the file version actually changes", async () => {
    const loader = new ImagePreviewLoader();
    requestRemoteFileUrl.mockResolvedValue(ticket(loader));
    fetch.mockImplementation(async () => response());
    open();
    const first = await screen.findByRole("img");
    paint(first);
    const dialog = screen.getByRole("dialog");
    fireEvent.click(screen.getByLabelText("固定预览窗口"));
    const trigger = screen.getByText("open");
    await act(async () => {
      fireEvent.click(trigger);
    });
    expect(requestRemoteFileUrl).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("img")).toBe(first);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(revoke).not.toHaveBeenCalled();
    requestRemoteFileUrl.mockResolvedValue(ticket(loader, 1.125));
    fireEvent.click(trigger);
    await waitFor(() => expect(screen.getByRole("img")).toHaveAttribute("src", "blob:img-2"));
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("dialog")).toBe(dialog);
    expect(dialog).toHaveAttribute("data-pinned", "true");
    expect(revoke).toHaveBeenCalledWith("blob:img-1");
  });

  it("refits a resized stage and preserves the zoomed image coordinates under its center", async () => {
    let width = 627,
      height = 627;
    let measure!: () => void;
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(private readonly update: () => void) {}
        observe(target: Element) {
          if (target.matches('[data-slot="image-preview-stage"]')) measure = this.update;
        }
        unobserve() {}
        disconnect() {}
      },
    );
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
      this: Element,
    ) {
      if (this.matches(".react-transform-component")) {
        const side = 1254 * (controls.current?.state.scale ?? 1);
        return new DOMRect(0, 0, side, side);
      }
      return new DOMRect(0, 0, width, height);
    });
    fetch.mockResolvedValueOnce(response());
    open();
    const image = await screen.findByRole("img");
    const control = await waitFor(() => {
      expect(controls.current).toBeDefined();
      return controls.current!;
    });
    Object.defineProperties(control.instance.wrapperComponent!, {
      offsetWidth: { get: () => width },
      offsetHeight: { get: () => height },
    });
    Object.defineProperties(control.instance.contentComponent!, {
      offsetWidth: { value: 1254 },
      offsetHeight: { value: 1254 },
    });
    paint(image);
    fireEvent.click(screen.getByLabelText("固定预览窗口"));
    expect(control.state.scale).toBe(0.5);
    width = 800;
    height = 512;
    act(() => measure());
    expect(control.state.scale).toBeCloseTo(512 / 1254, 4);
    act(() => control.setTransform(-1200, -940, 4, 0));
    width += 84;
    height -= 52;
    act(() => measure());
    expect(control.state).toMatchObject({ scale: 4, positionX: -1158, positionY: -966 });
    expect(screen.getByRole("img")).toBe(image);
    expect(controls.current).toBe(control);
  });

  it("falls through to the original when the browser cannot display WebP", async () => {
    open();
    const first = await screen.findByRole("img");
    fireEvent.error(first);
    await waitFor(() => expect(screen.getByRole("img")).toHaveAttribute("src", "blob:img-2"));
    paint(screen.getByRole("img"));
    expect(revoke).toHaveBeenCalledWith("blob:img-1");
    expect(fetch.mock.calls.map((call) => call[0])).toEqual([previewUrl, url]);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps the preview for a mismatched decoded size and releases the rejected layer", async () => {
    open();
    const first = await screen.findByRole("img");
    paint(first);
    await waitFor(() => expect(objectUrls).toHaveLength(2));
    const candidate = document.querySelector<HTMLImageElement>('img[aria-hidden="true"]')!;
    candidate.decode = async () => {};
    paint(candidate, 900);
    await waitFor(() => expect(revoke).toHaveBeenCalledWith("blob:img-2"));
    expect(screen.getByRole("img")).toBe(first);
    expect(first).toHaveAttribute("data-loaded", "true");
  });

  it("writes an original PNG promise during the click, never exposing the WebP to the clipboard", async () => {
    let resolve!: (value: Response) => void;
    fetch.mockResolvedValueOnce(response(true)).mockReturnValueOnce(
      new Promise<Response>((r) => {
        resolve = r;
      }),
    );
    const write = vi.fn(async (items: { data: Record<string, Promise<Blob>> }[]) => {
      await items[0]!.data["image/png"];
    });
    vi.stubGlobal(
      "ClipboardItem",
      class {
        constructor(readonly data: Record<string, Promise<Blob>>) {}
      },
    );
    vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { clipboard: { write } }));
    open();
    paint(await screen.findByRole("img"));
    fireEvent.click(screen.getByRole("button", { name: "复制图片" }));
    expect(write).toHaveBeenCalledTimes(1);
    const png = write.mock.calls[0]![0][0]!.data["image/png"]!;
    expect(png).toBeInstanceOf(Promise);
    expect(objectUrls).toHaveLength(1);
    await act(async () => {
      resolve(response());
      expect(await png).toMatchObject({ size: original.length, type: "image/png" });
    });
    expect(await png).toBe(objectUrls[1]);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("retries with canvas-reencoded PNG when Clipboard.write rejects raw PNG with DataError", async () => {
    fetch.mockResolvedValueOnce(response(false));
    const reencoded = new Blob(["rgba-png"], { type: "image/png" });
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((cb) => cb(reencoded));
    const write = vi
      .fn()
      .mockRejectedValueOnce(new DOMException("Failed to decode image/png", "DataError"))
      .mockImplementationOnce(async (items: { data: Record<string, Promise<Blob>> }[]) => {
        await items[0]!.data["image/png"];
      });
    vi.stubGlobal(
      "ClipboardItem",
      class {
        constructor(readonly data: Record<string, Promise<Blob>>) {}
      },
    );
    vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { clipboard: { write } }));
    open();
    paint(await screen.findByRole("img"));
    fireEvent.click(screen.getByRole("button", { name: "复制图片" }));
    await waitFor(() => expect(write).toHaveBeenCalledTimes(2));
    const retryPng = await write.mock.calls[1]![0][0]!.data["image/png"]!;
    expect(retryPng).toBe(reencoded);
  });

  it("retains an explicit download alone after close and revokes its independent URL", async () => {
    let resolve!: (value: Response) => void;
    fetch.mockResolvedValueOnce(response(true)).mockReturnValueOnce(
      new Promise<Response>((r) => {
        resolve = r;
      }),
    );
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    open();
    paint(await screen.findByRole("img"));
    fireEvent.click(screen.getByRole("button", { name: "下载" }));
    close();
    expect(revoke).toHaveBeenCalledWith("blob:img-1");
    expect(click).not.toHaveBeenCalled();
    resolve(response());
    await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
    expect(click.mock.contexts[0]).toMatchObject({ download: "稿.png", href: "blob:img-2" });
    expect(objectUrls[1]).toMatchObject({ size: original.length, type: "image/png" });
    expect(fetch).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(revoke).toHaveBeenCalledWith("blob:img-2"));
  });

  it("discards a displayed art image when the background original detects a newer version", async () => {
    const loader = new ImagePreviewLoader();
    requestRemoteFileUrl
      .mockResolvedValueOnce(ticket(loader, 1))
      .mockResolvedValueOnce(ticket(loader, 2));
    fetch
      .mockResolvedValueOnce(response(true))
      .mockResolvedValueOnce(new Response(null, { status: 409 }))
      .mockResolvedValueOnce(response());
    open();
    paint(await screen.findByRole("img"));
    await waitFor(() => expect(screen.getByRole("img")).toHaveAttribute("src", "blob:img-2"));
    paint(screen.getByRole("img"));
    expect(revoke.mock.calls).toEqual([["blob:img-1"]]);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(requestRemoteFileUrl).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("re-resolves the absolute path once on conflict, never loops", async () => {
    fetch.mockImplementation(async () => new Response(null, { status: 409 }));
    open();
    expect(await screen.findByRole("alert")).toHaveTextContent("文件版本已改变");
    expect(requestRemoteFileUrl).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(objectUrls).toHaveLength(0);
  });

  it("aborts metadata on close and ignores late responses", async () => {
    let resolve!: (value: unknown) => void;
    requestRemoteFileUrl.mockReturnValueOnce(
      new Promise((r) => {
        resolve = r;
      }),
    );
    open();
    const signal = requestRemoteFileUrl.mock.calls[0]![4] as AbortSignal;
    close();
    expect(signal.aborted).toBe(true);
    await act(async () => resolve(ticket()));
    expect(fetch).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("uses only the preview URI on a card, never pins a full-size lease or revokes a caller URL", async () => {
    const { unmount } = render(
      <MediaPreviewProvider sessionId="s1">
        <UserMessageAttachments attachments={[{ kind: "image", path }]} />
      </MediaPreviewProvider>,
    );
    const button = screen.getByRole("button", { name: "打开图片" });
    await waitFor(() => expect(button.querySelector("img")).toHaveAttribute("src", previewUrl));
    fireEvent.load(button.querySelector("img")!);
    expect(fetch).not.toHaveBeenCalled();
    unmount();
    expect(revoke).not.toHaveBeenCalled();
    requestRemoteFileUrl.mockResolvedValueOnce({ success: true, path, url: "blob:local-input" });
    open();
    expect(await screen.findByRole("img")).toHaveAttribute("src", "blob:local-input");
    close();
    expect(revoke).not.toHaveBeenCalled();
  });
});
