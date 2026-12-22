import { SetMetadata } from '@nestjs/common';

export const EXTERNAL_API_COMPAT_KEY = 'external_api_compat';

export type ExternalApiStability = 'stable' | 'legacy';

export interface ExternalApiCompatOptions {
  /** Known external apps, bots, or public consumers depending on this route. */
  consumers: readonly string[];
  /**
   * - `stable`: active public/user API relied on by external developers.
   * - `legacy`: older route kept alive specifically for external backward compatibility
   *   (e.g. `POST /me/ocr/recognize`, `POST /auth/upgrade`).
   */
  stability?: ExternalApiStability;
  /** Compatibility constraints (trailing slash, response fields, status codes, etc.). */
  notes?: string;
}

export interface ExternalApiCompatMetadata extends ExternalApiCompatOptions {
  stability: ExternalApiStability;
}

/**
 * Marks a controller handler as relied upon by external developers (third-party apps,
 * QQ bots, public data syncers).
 *
 * Rules for any change touching an `@ExternalApiCompat` route:
 * - Do not rename/remove the route path or change its HTTP method.
 * - Do not remove/rename response fields or turn optional request fields into required ones.
 * - Keep trailing-slash compatibility (e.g. Airmai iOS appends `/`) and existing HTTP status codes.
 * - See `docs/backend/external-api-compatibility.md` for the full consumer inventory.
 */
export function ExternalApiCompat(options: ExternalApiCompatOptions) {
  const metadata: ExternalApiCompatMetadata = {
    stability: options.stability ?? 'stable',
    consumers: options.consumers,
    ...(options.notes ? { notes: options.notes } : {}),
  };
  return SetMetadata(EXTERNAL_API_COMPAT_KEY, metadata);
}
