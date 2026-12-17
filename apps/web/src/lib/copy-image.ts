type CopyImageResult = "copied" | "not-ready" | "insecure" | "unsupported" | "failed";

export async function copyLoadedImageToClipboard(
  image: HTMLImageElement,
): Promise<CopyImageResult> {
  if (!image.complete || image.naturalWidth <= 0 || image.naturalHeight <= 0) return "not-ready";
  return writePng(() => convertLoadedImageToPng(image));
}

export function copyOriginalImageToClipboard(
  load: () => Promise<Blob>,
  signal: AbortSignal,
  decodedOriginal?: HTMLImageElement,
): Promise<CopyImageResult> {
  let loadedOriginal: Promise<Blob> | null = null;
  let passedRawPng = false;
  const getOriginal = () => {
    loadedOriginal ??= load();
    return loadedOriginal;
  };
  const reencodeOriginal = async (): Promise<Blob> => {
    const blob = await getOriginal();
    signal.throwIfAborted();
    if (decodedOriginal) {
      // This also preserves the local HEIC decoder fallback on browsers
      // that cannot decode the original container in a detached Image.
      const png = await convertLoadedImageToPng(decodedOriginal);
      signal.throwIfAborted();
      return png;
    }
    const url = URL.createObjectURL(blob);
    const image = new Image();
    const abort = () => image.removeAttribute("src");
    signal.addEventListener("abort", abort, { once: true });
    try {
      image.src = url;
      await image.decode();
      signal.throwIfAborted();
      const png = await convertLoadedImageToPng(image);
      signal.throwIfAborted();
      return png;
    } finally {
      signal.removeEventListener("abort", abort);
      URL.revokeObjectURL(url);
    }
  };
  return writePng(
    async () => {
      const blob = await getOriginal();
      signal.throwIfAborted();
      if (blob.type === "image/png") {
        passedRawPng = true;
        return blob;
      }
      return reencodeOriginal();
    },
    // Android Chrome's clipboard sanitizer rejects valid non-RGBA raw PNGs
    // (e.g. grayscale+alpha colorType=4) with DataError; re-encoding the
    // original pixels via canvas produces a browser-native RGBA PNG.
    () => (!passedRawPng || signal.aborted ? null : reencodeOriginal()),
  );
}

async function writePng(
  encode: () => Promise<Blob>,
  fallbackOnDataError?: () => Promise<Blob> | null,
): Promise<CopyImageResult> {
  if (window.isSecureContext === false) return "insecure";

  const write = navigator.clipboard?.write?.bind(navigator.clipboard);
  if (!write || typeof ClipboardItem === "undefined") return "unsupported";

  try {
    // Keep write() in the click's activation stack, even while the lossless
    // file is still in flight. Permission denial can precede a rejected PNG.
    const png = encode();
    void png.catch(() => {});

    await write([new ClipboardItem({ "image/png": png })]);
    return "copied";
  } catch (error) {
    if (fallbackOnDataError && isClipboardDataError(error)) {
      const fallback = fallbackOnDataError();
      if (fallback) {
        void fallback.catch(() => {});
        try {
          await write([new ClipboardItem({ "image/png": fallback })]);
          return "copied";
        } catch {
          return "failed";
        }
      }
    }
    return "failed";
  }
}

function isClipboardDataError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    (error as { name?: unknown }).name === "DataError"
  );
}

function convertLoadedImageToPng(image: HTMLImageElement): Promise<Blob> {
  const canvas = document.createElement("canvas");
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;

  const context = canvas.getContext("2d");
  if (!context) throw new Error("Canvas 2D context is unavailable");
  context.drawImage(image, 0, 0);

  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error("Image conversion failed"));
    }, "image/png");
  });
}
