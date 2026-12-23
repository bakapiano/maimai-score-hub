import { formatUserFacingError } from "./errorMessages";

export type FetchResult<T> = {
  ok: boolean;
  status: number;
  data: T;
};

const NETWORK_ERROR_PATTERNS = [
  /failed to fetch/i,
  /load failed/i,
  /networkerror/i,
  /network request failed/i,
  /fetch failed/i,
  /internet connection appears to be offline/i,
  /network connection was lost/i,
];

const GENERIC_ABORT_PATTERNS = [
  /^the user aborted a request\.?$/i,
  /^signal is aborted without reason$/i,
  /^the operation was aborted\.?$/i,
  /^aborted$/i,
];

export function formatRequestErrorMessage(
  error: unknown,
  fallback = "请求失败，请稍后重试",
): string {
  const rawMessage =
    error instanceof Error
      ? error.message.trim()
      : typeof error === "string"
        ? error.trim()
        : "";

  const isOffline =
    typeof navigator !== "undefined" && navigator.onLine === false;

  if (NETWORK_ERROR_PATTERNS.some((pattern) => pattern.test(rawMessage))) {
    return isOffline
      ? "当前处于离线状态，请检查网络连接后重试"
      : "网络连接失败，请检查网络连接后重试";
  }

  if (
    error instanceof DOMException &&
    error.name === "AbortError" &&
    (!rawMessage ||
      GENERIC_ABORT_PATTERNS.some((pattern) => pattern.test(rawMessage)))
  ) {
    return "请求超时，请检查网络连接后重试";
  }

  if (rawMessage) {
    return formatUserFacingError(rawMessage, { fallback });
  }

  return isOffline ? "当前处于离线状态，请检查网络连接后重试" : fallback;
}

export async function fetchJson<T>(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<FetchResult<T>> {
  const res = await fetch(input, init);
  const text = await res.text();
  const data = text ? (JSON.parse(text) as T) : (null as T);
  return { ok: res.ok, status: res.status, data };
}
