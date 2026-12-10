import { useEffect, useRef, type ReactNode } from "react";

const TRANSITION_DURATION_MS = 180;
const TRANSITION_EASING = "cubic-bezier(0.22, 1, 0.36, 1)";
const FALLBACK_CLEANUP_MS = TRANSITION_DURATION_MS + 80;

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/**
 * Smoothly animates vertical height changes (e.g. skeleton -> list or item add/remove)
 * without animating on initial mount and without clipping shadows/focus rings at rest.
 */
export function SmoothHeightContainer({ children }: { children: ReactNode }) {
  const outerRef = useRef<HTMLDivElement | null>(null);
  const innerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const outer = outerRef.current;
    const inner = innerRef.current;
    if (!outer || !inner || typeof ResizeObserver === "undefined") {
      return;
    }

    let lastHeight: number | null = null;
    let cleanupTimer: number | null = null;

    const resetStyles = () => {
      if (cleanupTimer !== null) {
        window.clearTimeout(cleanupTimer);
        cleanupTimer = null;
      }
      outer.style.height = "";
      outer.style.overflow = "";
      outer.style.transition = "";
    };

    const handleTransitionEnd = (event: TransitionEvent) => {
      if (event.target === outer && event.propertyName === "height") {
        resetStyles();
      }
    };

    outer.addEventListener("transitionend", handleTransitionEnd);

    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      const nextHeight = entry
        ? entry.borderBoxSize?.[0]?.blockSize ?? inner.getBoundingClientRect().height
        : inner.getBoundingClientRect().height;

      if (lastHeight === null) {
        lastHeight = nextHeight;
        return;
      }

      if (Math.abs(nextHeight - lastHeight) < 1) {
        return;
      }

      if (prefersReducedMotion()) {
        lastHeight = nextHeight;
        resetStyles();
        return;
      }

      const currentVisualHeight =
        outer.style.height !== ""
          ? outer.getBoundingClientRect().height
          : lastHeight;

      lastHeight = nextHeight;

      if (cleanupTimer !== null) {
        window.clearTimeout(cleanupTimer);
        cleanupTimer = null;
      }

      outer.style.overflow = "hidden";
      outer.style.transition = "none";
      outer.style.height = `${currentVisualHeight}px`;
      // Force reflow so the browser transitions cleanly from currentVisualHeight -> nextHeight.
      void outer.offsetHeight;
      outer.style.transition = `height ${TRANSITION_DURATION_MS}ms ${TRANSITION_EASING}`;
      outer.style.height = `${nextHeight}px`;

      cleanupTimer = window.setTimeout(resetStyles, FALLBACK_CLEANUP_MS);
    });

    observer.observe(inner);

    return () => {
      observer.disconnect();
      outer.removeEventListener("transitionend", handleTransitionEnd);
      resetStyles();
    };
  }, []);

  return (
    <div ref={outerRef}>
      <div ref={innerRef}>{children}</div>
    </div>
  );
}
