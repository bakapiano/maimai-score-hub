import { useEffect, useRef, useState } from "react";

export const SOFT_LOADING_PLACEHOLDER =
  "data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='96' height='96'><rect width='100%25' height='100%25' fill='rgba(128,128,128,0.14)'/></svg>";

export const DEFAULT_IMAGE_PLACEHOLDER =
  "data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='96' height='96'><rect width='100%25' height='100%25' fill='rgba(128,128,128,0.16)'/><text x='50%25' y='50%25' dominant-baseline='middle' text-anchor='middle' fill='rgba(128,128,128,0.72)' font-size='12'>Cover</text></svg>";

const MAX_LOADED_IMAGE_CACHE = 2000;
const loadedImageSrcs = new Set<string>();

export function isImageSrcLoaded(src: string | null | undefined): boolean {
  return Boolean(src) && loadedImageSrcs.has(src as string);
}

export function markImageSrcLoaded(src: string | null | undefined): void {
  if (!src) {
    return;
  }
  if (loadedImageSrcs.size >= MAX_LOADED_IMAGE_CACHE && !loadedImageSrcs.has(src)) {
    const oldest = loadedImageSrcs.values().next().value;
    if (oldest !== undefined) {
      loadedImageSrcs.delete(oldest);
    }
  }
  loadedImageSrcs.add(src);
}

export function clearLoadedImageSrcCache(): void {
  loadedImageSrcs.clear();
}

type IdleCallbackHandle = number;
type IdleDeadlineLike = {
  didTimeout: boolean;
  timeRemaining: () => number;
};
type WindowWithIdleCallback = Window &
  typeof globalThis & {
    requestIdleCallback?: (
      callback: (deadline: IdleDeadlineLike) => void,
      options?: { timeout?: number },
    ) => IdleCallbackHandle;
    cancelIdleCallback?: (handle: IdleCallbackHandle) => void;
  };

type DeferredVisibleSrcOptions = {
  disabled?: boolean;
  rootMargin?: string;
  idleTimeout?: number;
};

export function useDeferredVisibleSrc<T extends Element>(
  src: string | null | undefined,
  {
    disabled = false,
    rootMargin = "500px",
    idleTimeout = 700,
  }: DeferredVisibleSrcOptions = {},
) {
  const ref = useRef<T | null>(null);
  const alreadyLoaded = isImageSrcLoaded(src);
  const immediate = disabled || alreadyLoaded;
  const [loadedSrc, setLoadedSrc] = useState<string | undefined>(undefined);
  const resolvedSrc = immediate
    ? (src ?? undefined)
    : loadedSrc === src
      ? loadedSrc
      : undefined;

  useEffect(() => {
    if (!src || immediate) {
      return;
    }

    let cancelled = false;
    let observer: IntersectionObserver | null = null;
    let timeoutId: number | null = null;
    let idleId: IdleCallbackHandle | null = null;

    const requestLoad = () => {
      if (cancelled) {
        return;
      }

      const win = window as WindowWithIdleCallback;
      if (win.requestIdleCallback) {
        idleId = win.requestIdleCallback(
          () => {
            if (!cancelled) {
              setLoadedSrc(src);
            }
          },
          { timeout: idleTimeout },
        );
      } else {
        timeoutId = window.setTimeout(() => {
          if (!cancelled) {
            setLoadedSrc(src);
          }
        }, 0);
      }
    };

    const node = ref.current;
    if (!node || typeof IntersectionObserver === "undefined") {
      requestLoad();
    } else {
      observer = new IntersectionObserver(
        (entries) => {
          if (entries.some((entry) => entry.isIntersecting)) {
            observer?.disconnect();
            requestLoad();
          }
        },
        { rootMargin },
      );
      observer.observe(node);
    }

    return () => {
      cancelled = true;
      observer?.disconnect();
      if (timeoutId !== null) {
        window.clearTimeout(timeoutId);
      }
      const win = window as WindowWithIdleCallback;
      if (idleId !== null && win.cancelIdleCallback) {
        win.cancelIdleCallback(idleId);
      }
    };
  }, [immediate, idleTimeout, rootMargin, src]);

  return [
    ref,
    resolvedSrc,
    Boolean(src) && resolvedSrc !== src,
    alreadyLoaded,
  ] as const;
}
