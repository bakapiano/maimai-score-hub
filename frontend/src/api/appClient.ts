import {
  initClient,
  tsRestFetchApi,
  type ApiFetcher,
} from "@ts-rest/core";
import {
  appContract,
  authContract,
  jobContract,
  musicContract,
  syncContract,
  usersContract,
  type AppStatistics,
} from "@maimai-score-hub/shared";
import { API_BASE_URL, apiUrl } from "./baseUrl";
import {
  createCdnFallbackApiFetcher,
  type CdnFallbackEvent,
} from "./cdnFallback";
import { CDN_BASE_URL } from "./cdnUrl";
import { refreshSessionTokens } from "../utils/authSession";
import {
  recordAnalyticsEvent,
  recordRumEvent,
  truncateText,
} from "../utils/observability";

const authedTsRestApi: ApiFetcher = async (args) => {
  const response = await tsRestFetchApi(args);
  const authHeader =
    args.headers?.authorization ?? args.headers?.Authorization;
  if (
    response.status === 401 &&
    typeof authHeader === "string" &&
    authHeader.toLowerCase().startsWith("bearer ") &&
    !args.path.includes("/auth/refresh") &&
    !args.path.includes("/auth/upgrade") &&
    !args.path.includes("/auth/logout")
  ) {
    const nextToken = await refreshSessionTokens();
    if (nextToken) {
      return tsRestFetchApi({
        ...args,
        headers: {
          ...args.headers,
          authorization: `Bearer ${nextToken}`,
        },
      });
    }
  }
  return response;
};

const withApiBase = (baseUrl = API_BASE_URL) => ({
  baseUrl,
  api: authedTsRestApi,
});

function reportMusicCdnFallback(event: CdnFallbackEvent): void {
  const online =
    typeof navigator !== "undefined" ? navigator.onLine : true;
  const cdnHost = (() => {
    try {
      return new URL(event.cdnPath).host;
    } catch {
      return "";
    }
  })();
  const errorMessage = truncateText(
    event.cdnErrorMessage ??
      `CDN ${event.reason}${event.cdnStatus !== null ? ` (HTTP ${event.cdnStatus})` : ""}`,
    300,
  );

  recordAnalyticsEvent("music_cdn_fallback", {
    reason: event.reason,
    cdnHost,
    fallbackPath: event.fallbackPath,
    cdnStatus: event.cdnStatus,
    cdnErrorName: event.cdnErrorName,
    cdnErrorMessage: event.cdnErrorMessage
      ? truncateText(event.cdnErrorMessage, 200)
      : null,
    cdnDurationMs: event.cdnDurationMs,
    fallbackStatus: event.fallbackStatus,
    fallbackOk: event.fallbackOk,
    fallbackErrorMessage: event.fallbackErrorMessage
      ? truncateText(event.fallbackErrorMessage, 200)
      : null,
    fallbackDurationMs: event.fallbackDurationMs,
    online,
  });

  recordRumEvent({
    routeTemplate:
      typeof window !== "undefined" ? window.location.pathname : "/",
    jsError: false,
    networkError: true,
    errorName: event.cdnErrorName ?? "MusicCdnFallback",
    errorMessage,
    attrs: {
      source: "music_cdn_fallback",
      reason: event.reason,
      cdnHost,
      fallbackPath: event.fallbackPath,
      cdnStatus: event.cdnStatus,
      cdnDurationMs: event.cdnDurationMs,
      fallbackStatus: event.fallbackStatus,
      fallbackOk: event.fallbackOk,
      fallbackDurationMs: event.fallbackDurationMs,
      online,
    },
  });
}

const MUSIC_API_BASE_URL = CDN_BASE_URL
  ? `${CDN_BASE_URL}/api/v1`
  : API_BASE_URL;

const musicTsRestApi = createCdnFallbackApiFetcher(
  authedTsRestApi,
  MUSIC_API_BASE_URL,
  API_BASE_URL,
  reportMusicCdnFallback,
);

export const appApi = initClient(appContract as any, withApiBase()) as any;
export const authApi = initClient(authContract as any, withApiBase()) as any;
export const usersApi = initClient(usersContract as any, withApiBase()) as any;
export const syncApi = initClient(syncContract as any, withApiBase()) as any;
export const musicApi = initClient(musicContract as any, {
  baseUrl: MUSIC_API_BASE_URL,
  api: musicTsRestApi,
}) as any;
export const jobApi = initClient(jobContract as any, withApiBase()) as any;

export async function getHealthStatus() {
  const res = await fetch(apiUrl("/health"));
  const text = await res.text();
  return {
    ok: res.ok,
    status: res.status,
    data: text ? (JSON.parse(text) as { status?: string }) : null,
  };
}

export async function getStatistics(): Promise<AppStatistics> {
  const response = await appApi.getStatistics({});
  if (response.status !== 200) {
    throw new Error(`Unexpected status: ${response.status}`);
  }
  return response.body as AppStatistics;
}
