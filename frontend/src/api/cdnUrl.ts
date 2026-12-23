const DEFAULT_PROD_CDN_BASE_URL = "https://cdn.maiscorehub.bakapiano.com";

const env = (import.meta as { env?: Record<string, unknown> }).env;
const configuredCdnBaseUrl =
  typeof env?.VITE_CDN_BASE_URL === "string"
    ? env.VITE_CDN_BASE_URL.trim()
    : undefined;

export const CDN_BASE_URL = (
  configuredCdnBaseUrl !== undefined
    ? configuredCdnBaseUrl
    : env?.PROD
      ? DEFAULT_PROD_CDN_BASE_URL
      : ""
).replace(/\/+$/, "");

/** Build a CDN URL for static/public assets in production, staying relative in dev. */
export function cdnUrl(path: string): string {
  if (!CDN_BASE_URL || /^https?:\/\//i.test(path)) {
    return path;
  }
  const normalized = path.startsWith("/") ? path : `/${path}`;
  return `${CDN_BASE_URL}${normalized}`;
}
