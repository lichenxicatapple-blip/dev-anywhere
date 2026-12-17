import { useLayoutEffect, useRef, useState } from "react";
import type { ImageLease, ImageSnapshot } from "@/lib/image-preview-loader";
import { FileVersionConflict } from "@dev-anywhere/shared";

type View = {
  snapshot: ImageSnapshot;
  first?: string;
  art?: boolean;
  candidate?: string;
  promoted?: boolean;
  error?: Error;
};

// Object URLs have a shorter lifetime than the underlying cached Blob. In
// particular an open thumbnail must never keep a full-size transfer alive.
export function useImageSnapshot(snapshot?: ImageSnapshot, onConflict?: () => void) {
  const [view, setView] = useState<View>();
  const subscription = useRef<ImageLease | undefined>(undefined);
  const urls = useRef(new Set<string>());
  const current = view?.snapshot === snapshot ? view : undefined;
  const quick = !!current?.art && !current.promoted;

  useLayoutEffect(() => {
    if (!snapshot) return;
    const owned = urls.current;
    setView({ snapshot });
    try {
      subscription.current = snapshot.loader.acquire(snapshot, (result) => {
        if (result instanceof Error) {
          if (result.name === "AbortError" || result instanceof FileVersionConflict)
            setView({ snapshot, error: result });
          else setView((prev) => (prev?.snapshot === snapshot ? { ...prev, error: result } : prev));
          return;
        }
        const url = URL.createObjectURL(result.blob);
        owned.add(url);
        setView((prev) =>
          prev?.snapshot === snapshot && prev.first && prev.art
            ? { ...prev, candidate: url, error: undefined }
            : { snapshot, first: url, art: !result.original },
        );
      });
    } catch (error) {
      setView({ snapshot, error: error instanceof Error ? error : new Error("图片加载失败") });
    }
    return () => {
      subscription.current?.release();
      subscription.current = undefined;
      for (const url of owned) URL.revokeObjectURL(url);
      owned.clear();
    };
  }, [snapshot]);

  useLayoutEffect(() => {
    if (!current) return;
    // The new DOM layer is already committed. Retire the old URL now,
    // without changing the stable identity used by the zoom surface.
    for (const url of urls.current) {
      if ((current.first === url && !current.promoted) || current.candidate === url) continue;
      URL.revokeObjectURL(url);
      urls.current.delete(url);
    }
    if (current.error instanceof FileVersionConflict) onConflict?.();
  }, [current, onConflict]);

  const confirm = async (image: HTMLImageElement, width: number, height: number) => {
    const url = current?.candidate;
    if (!url || current.promoted) return;
    let ok = false;
    try {
      await image.decode();
      ok = image.naturalWidth === width && image.naturalHeight === height;
    } catch {
      // Keep the already-displayed image if the browser cannot decode the original.
    }
    if (!image.isConnected || image.getAttribute("src") !== url) return;
    setView((prev) =>
      prev?.candidate === url
        ? ok
          ? { ...prev, promoted: true }
          : { ...prev, candidate: undefined }
        : prev,
    );
  };

  return {
    subscription,
    first: current?.first,
    candidate: current?.candidate,
    promoted: current?.promoted,
    quick,
    error: !current?.first ? current?.error?.message : undefined,
    confirm,
    failedCandidate: () =>
      setView((prev) =>
        prev?.candidate === current?.candidate && prev ? { ...prev, candidate: undefined } : prev,
      ),
    failedPreview: () => {
      // A browser without WebP support can still display the original.
      setView((prev) =>
        prev?.first === current?.first && prev
          ? { snapshot: prev.snapshot, first: prev.candidate, error: prev.error }
          : prev,
      );
      subscription.current?.displayed();
    },
  };
}
