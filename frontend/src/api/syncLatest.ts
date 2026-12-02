import { syncApi } from "./appClient";

const LATEST_SYNC_CACHE_TTL_MS = 10_000;

export type LatestSyncResult<T> = {
  ok: boolean;
  status: number;
  data: T | null;
  etag?: string | null;
  notModified?: boolean;
};

type FetchLatestSyncOptions = {
  force?: boolean;
  ifNoneMatch?: string | null;
  fallbackData?: unknown;
};

const latestSyncRequests = new Map<string, Promise<LatestSyncResult<unknown>>>();
const latestSyncCache = new Map<
  string,
  { value: LatestSyncResult<unknown>; expiresAt: number }
>();

function readHeader(
  headers: Headers | Record<string, string> | undefined,
  name: string,
): string | null {
  if (!headers) {
    return null;
  }
  if (typeof (headers as Headers).get === "function") {
    return (headers as Headers).get(name);
  }
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) {
      return value;
    }
  }
  return null;
}

export function clearLatestSyncMemoryCache(token?: string): void {
  if (token) {
    latestSyncCache.delete(token);
    latestSyncRequests.delete(token);
    return;
  }
  latestSyncCache.clear();
  latestSyncRequests.clear();
}

export async function fetchLatestSync<T>(
  token: string,
  options: FetchLatestSyncOptions = {},
): Promise<LatestSyncResult<T>> {
  const cachedEntry = latestSyncCache.get(token);

  if (!options.force) {
    if (cachedEntry && cachedEntry.expiresAt > Date.now()) {
      return cachedEntry.value as LatestSyncResult<T>;
    }

    const inflight = latestSyncRequests.get(token);
    if (inflight) {
      return inflight as Promise<LatestSyncResult<T>>;
    }
  }

  const knownEtag = cachedEntry?.value.etag ?? options.ifNoneMatch ?? null;
  const fallbackData = cachedEntry?.value.data ?? options.fallbackData ?? null;
  const headers: { authorization: string; "if-none-match"?: string } = {
    authorization: `Bearer ${token}`,
  };
  if (knownEtag && fallbackData !== null) {
    headers["if-none-match"] = knownEtag;
  }

  const request = syncApi
    .latest({ headers })
    .then(
      (res: {
        status: number;
        body?: unknown;
        headers?: Headers | Record<string, string>;
      }) => {
        const responseEtag = readHeader(res.headers, "etag") ?? knownEtag;

        if (res.status === 304 && fallbackData !== null) {
          return {
            ok: true,
            status: 200,
            data: fallbackData,
            etag: responseEtag,
            notModified: true,
          } satisfies LatestSyncResult<unknown>;
        }

        return {
          ok: res.status === 200,
          status: res.status,
          data: (res.body ?? null) as unknown,
          etag: res.status === 200 ? responseEtag : null,
          notModified: false,
        } satisfies LatestSyncResult<unknown>;
      },
    )
    .then((result: LatestSyncResult<unknown>) => {
      if (result.status === 200 && result.data !== null) {
        latestSyncCache.set(token, {
          value: result,
          expiresAt: Date.now() + LATEST_SYNC_CACHE_TTL_MS,
        });
      }
      return result;
    })
    .finally(() => {
      if (latestSyncRequests.get(token) === request) {
        latestSyncRequests.delete(token);
      }
    });

  latestSyncRequests.set(token, request);
  return request as Promise<LatestSyncResult<T>>;
}
