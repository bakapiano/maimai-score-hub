import type { ApiFetcher, ApiFetcherArgs } from "@ts-rest/core";

export function toOriginFallbackPath(
  path: string,
  cdnApiBaseUrl: string,
  originApiBaseUrl: string,
): string | null {
  if (!cdnApiBaseUrl || cdnApiBaseUrl === originApiBaseUrl) {
    return null;
  }
  const normalizedCdn = cdnApiBaseUrl.replace(/\/+$/, "");
  const normalizedOrigin = originApiBaseUrl.replace(/\/+$/, "");
  if (normalizedCdn === normalizedOrigin) {
    return null;
  }
  if (
    path !== normalizedCdn &&
    !path.startsWith(`${normalizedCdn}/`) &&
    !path.startsWith(`${normalizedCdn}?`)
  ) {
    return null;
  }
  return `${normalizedOrigin}${path.slice(normalizedCdn.length)}`;
}

function isValidCatalogJsonResponse(response: {
  status: number;
  body?: unknown;
}): boolean {
  return (
    response.status >= 200 &&
    response.status < 300 &&
    typeof response.body === "object" &&
    response.body !== null
  );
}

/**
 * Wraps a ts-rest ApiFetcher so GET requests targeting the CDN base URL
 * automatically fall back to the same-origin API base URL on network errors,
 * non-2xx statuses, or non-JSON payloads.
 */
export function createCdnFallbackApiFetcher(
  baseFetcher: ApiFetcher,
  cdnApiBaseUrl: string,
  originApiBaseUrl: string,
): ApiFetcher {
  return async (args: ApiFetcherArgs) => {
    const fallbackPath = toOriginFallbackPath(
      args.path,
      cdnApiBaseUrl,
      originApiBaseUrl,
    );
    if (!fallbackPath || args.method.toUpperCase() !== "GET") {
      return baseFetcher(args);
    }

    try {
      const response = await baseFetcher(args);
      if (isValidCatalogJsonResponse(response)) {
        return response;
      }
      return await baseFetcher({ ...args, path: fallbackPath });
    } catch {
      return baseFetcher({ ...args, path: fallbackPath });
    }
  };
}
