import type { ApiFetcher, ApiFetcherArgs } from "@ts-rest/core";

export type CdnFallbackReason = "network_error" | "non_2xx" | "invalid_body";

export type CdnFallbackEvent = {
  cdnPath: string;
  fallbackPath: string;
  reason: CdnFallbackReason;
  cdnStatus: number | null;
  cdnErrorName: string | null;
  cdnErrorMessage: string | null;
  cdnDurationMs: number;
  fallbackStatus: number | null;
  fallbackOk: boolean;
  fallbackErrorMessage: string | null;
  fallbackDurationMs: number;
};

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

function safeNotify(
  onFallback: ((event: CdnFallbackEvent) => void) | undefined,
  event: CdnFallbackEvent,
): void {
  if (!onFallback) {
    return;
  }
  try {
    onFallback(event);
  } catch {
    // telemetry must never break the fallback request
  }
}

/**
 * Wraps a ts-rest ApiFetcher so GET requests targeting the CDN base URL
 * automatically fall back to the same-origin API base URL on network errors,
 * non-2xx statuses, or non-JSON payloads, and emits diagnostic telemetry.
 */
export function createCdnFallbackApiFetcher(
  baseFetcher: ApiFetcher,
  cdnApiBaseUrl: string,
  originApiBaseUrl: string,
  onFallback?: (event: CdnFallbackEvent) => void,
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

    const cdnStartedAt = Date.now();
    let reason: CdnFallbackReason;
    let cdnStatus: number | null = null;
    let cdnErrorName: string | null = null;
    let cdnErrorMessage: string | null = null;

    try {
      const response = await baseFetcher(args);
      if (isValidCatalogJsonResponse(response)) {
        return response;
      }
      cdnStatus = response.status;
      reason =
        response.status >= 200 && response.status < 300
          ? "invalid_body"
          : "non_2xx";
    } catch (err) {
      reason = "network_error";
      cdnErrorName = err instanceof Error ? err.name : "Error";
      cdnErrorMessage = err instanceof Error ? err.message : String(err);
    }

    const cdnDurationMs = Date.now() - cdnStartedAt;
    const fallbackStartedAt = Date.now();

    try {
      const fallbackRes = await baseFetcher({ ...args, path: fallbackPath });
      safeNotify(onFallback, {
        cdnPath: args.path,
        fallbackPath,
        reason,
        cdnStatus,
        cdnErrorName,
        cdnErrorMessage,
        cdnDurationMs,
        fallbackStatus: fallbackRes.status,
        fallbackOk: isValidCatalogJsonResponse(fallbackRes),
        fallbackErrorMessage: null,
        fallbackDurationMs: Date.now() - fallbackStartedAt,
      });
      return fallbackRes;
    } catch (fallbackErr) {
      safeNotify(onFallback, {
        cdnPath: args.path,
        fallbackPath,
        reason,
        cdnStatus,
        cdnErrorName,
        cdnErrorMessage,
        cdnDurationMs,
        fallbackStatus: null,
        fallbackOk: false,
        fallbackErrorMessage:
          fallbackErr instanceof Error
            ? fallbackErr.message
            : String(fallbackErr),
        fallbackDurationMs: Date.now() - fallbackStartedAt,
      });
      throw fallbackErr;
    }
  };
}
