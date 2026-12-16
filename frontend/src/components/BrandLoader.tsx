import { forwardRef, type CSSProperties } from "react";
import type { MantineLoaderComponent } from "@mantine/core";
import { BRAND_LOGO_DATA_URI } from "./brandLogoDataUri";
import "./BrandLoader.css";

/**
 * Custom Mantine Loader component implementing Scheme B:
 * 4 bottom-aligned rhythm bars. Uses Mantine's `--loader-color` when an
 * explicit `color` prop is passed (e.g. orange status icon, button loader),
 * and falls back to the signature blue->cyan gradient otherwise.
 */
export const MshBarsLoader: MantineLoaderComponent = forwardRef(
  function MshBarsLoader({ className, style, ...others }, ref) {
    const mergedClass = className
      ? `msh-rhythm-bars ${className}`
      : "msh-rhythm-bars";
    const loaderColor = (style as Record<string, unknown> | undefined)?.[
      "--loader-color"
    ];
    const hasExplicitColor =
      typeof loaderColor === "string" && loaderColor.length > 0;
    const mergedStyle: CSSProperties | undefined = hasExplicitColor
      ? ({
          ...style,
          "--msh-loader-fill": loaderColor,
        } as CSSProperties)
      : style;
    return (
      <span
        ref={ref}
        className={mergedClass}
        style={mergedStyle}
        role="status"
        aria-label="Loading"
        {...others}
      >
        <span />
        <span />
        <span />
        <span />
      </span>
    );
  },
);

export function BrandLoader({
  compact = false,
}: {
  compact?: boolean;
}) {
  return (
    <div className="msh-brand-loader" role="status" aria-label="Loading">
      <img
        className="msh-brand-loader-logo"
        data-compact={compact ? "true" : undefined}
        src={BRAND_LOGO_DATA_URI}
        alt=""
      />
      <span
        className="msh-rhythm-bars"
        style={
          {
            "--loader-size": compact ? "18px" : "22px",
          } as CSSProperties
        }
        aria-hidden="true"
      >
        <span />
        <span />
        <span />
        <span />
      </span>
    </div>
  );
}
