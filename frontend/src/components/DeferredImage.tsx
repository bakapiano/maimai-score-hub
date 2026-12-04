import { Image, type ImageProps } from "@mantine/core";
import { useState, type ImgHTMLAttributes } from "react";

import {
  DEFAULT_IMAGE_PLACEHOLDER,
  SOFT_LOADING_PLACEHOLDER,
  markImageSrcLoaded,
  useDeferredVisibleSrc,
} from "../utils/deferredImage";

type DeferredImageProps = Omit<ImageProps, "src" | "fallbackSrc"> & {
  src: string;
  fallbackSrc?: string;
  alt?: string;
  referrerPolicy?: ImgHTMLAttributes<HTMLImageElement>["referrerPolicy"];
  onLoad?: ImgHTMLAttributes<HTMLImageElement>["onLoad"];
  onError?: ImgHTMLAttributes<HTMLImageElement>["onError"];
  eager?: boolean;
  rootMargin?: string;
  idleTimeout?: number;
};

export function DeferredImage({
  src,
  fallbackSrc = DEFAULT_IMAGE_PLACEHOLDER,
  eager = false,
  rootMargin,
  idleTimeout,
  style,
  onLoad,
  onError,
  ...props
}: DeferredImageProps) {
  const [imageRef, deferredSrc, isDeferred, alreadyLoaded] =
    useDeferredVisibleSrc<HTMLImageElement>(src, {
      disabled: eager,
      rootMargin,
      idleTimeout,
    });
  const [loadedSrc, setLoadedSrc] = useState<string | null>(() =>
    alreadyLoaded ? src : null,
  );
  const [erroredSrc, setErroredSrc] = useState<string | null>(null);

  const isReady = alreadyLoaded || loadedSrc === deferredSrc;
  const hasError = erroredSrc === deferredSrc;
  const shouldFade = !alreadyLoaded;

  return (
    <Image
      {...props}
      ref={imageRef}
      src={deferredSrc}
      fallbackSrc={isDeferred ? SOFT_LOADING_PLACEHOLDER : fallbackSrc}
      loading={eager || alreadyLoaded ? "eager" : "lazy"}
      decoding={alreadyLoaded ? "sync" : "async"}
      data-deferred-image={isDeferred || undefined}
      style={{
        backgroundColor:
          isReady || hasError
            ? undefined
            : "light-dark(rgba(0, 0, 0, 0.06), rgba(255, 255, 255, 0.08))",
        opacity: shouldFade ? (isReady || hasError ? 1 : 0) : 1,
        transition: shouldFade
          ? "opacity var(--msh-enter-duration, 180ms) var(--msh-enter-easing, cubic-bezier(0.22, 1, 0.36, 1))"
          : undefined,
        ...(style && typeof style === "object" && !Array.isArray(style)
          ? style
          : undefined),
      }}
      onLoad={(event) => {
        if (deferredSrc) {
          markImageSrcLoaded(deferredSrc);
          setLoadedSrc(deferredSrc);
        }
        onLoad?.(event);
      }}
      onError={(event) => {
        if (deferredSrc) {
          setErroredSrc(deferredSrc);
        }
        onError?.(event);
      }}
    />
  );
}
