import { createUuid } from "./uuid.ts";

type AttrValue = string | number | boolean | null;
type Attrs = Record<string, AttrValue | AttrValue[]>;

export type DisplayMode = "pwa" | "browser";

export type RumEvent = {
  ts?: string;
  sessionId?: string;
  friendCode?: string;
  routeTemplate: string;
  pageUrlHash?: string;
  referrerHash?: string;
  browser?: string;
  os?: string;
  deviceType?: string;
  fcpMs?: number;
  lcpMs?: number;
  inpMs?: number;
  cls?: number;
  ttfbMs?: number;
  loadMs?: number;
  apiWaitMs?: number;
  jsError?: boolean;
  networkError?: boolean;
  errorName?: string;
  errorMessage?: string;
  errorMessageHash?: string;
  errorStack?: string;
  appVersion?: string;
  displayMode?: DisplayMode;
  traceId?: string;
  attrs?: Attrs;
};

export type AnalyticsEvent = {
  ts?: string;
  eventName: string;
  friendCode?: string;
  sessionId?: string;
  routeTemplate?: string;
  source?: string;
  appVersion?: string;
  displayMode?: DisplayMode;
  properties?: Attrs;
};

const API_V1_PATH = "/api/v1";
const ACCESS_TOKEN_KEY = "netbot_token";
const SESSION_KEY = "msh_observability_session";
const MAX_BATCH_SIZE = 50;
const FLUSH_INTERVAL_MS = 10_000;
const MAX_ERROR_MESSAGE_LENGTH = 300;
const MAX_ERROR_STACK_LENGTH = 1500;
const TRACE_HEADER = "X-Trace-Id";

let currentRoute = "/";
let currentFriendCode = "";
let installed = false;
let flushing = false;
let flushTimerId: number | null = null;
let rawFetch: typeof window.fetch | null = null;
let maxInpMs = 0;
let lastReportedInpMs = 0;
const rumQueue: RumEvent[] = [];
const analyticsQueue: AnalyticsEvent[] = [];

export function setObservabilityContext(input: {
  routeTemplate?: string;
  friendCode?: string | null;
}): void {
  if (input.routeTemplate) {
    currentRoute = input.routeTemplate;
  }
  if (input.friendCode !== undefined) {
    currentFriendCode = input.friendCode ?? "";
  }
}

export function detectDisplayMode(): DisplayMode {
  if (typeof window === "undefined") {
    return "browser";
  }
  try {
    const standaloneMedia =
      typeof window.matchMedia === "function" &&
      window.matchMedia("(display-mode: standalone)").matches;
    const iosStandalone =
      typeof navigator !== "undefined" &&
      (navigator as Navigator & { standalone?: boolean }).standalone === true;
    return standaloneMedia || iosStandalone ? "pwa" : "browser";
  } catch {
    return "browser";
  }
}

export function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return false;
  }
  return "name" in err && (err as { name?: unknown }).name === "AbortError";
}

export function truncateText(value: string, maxLength: number): string {
  if (!value) {
    return "";
  }
  return value.length > maxLength ? value.slice(0, maxLength) : value;
}

export function installObservability(): void {
  if (installed || typeof window === "undefined") {
    return;
  }
  installed = true;
  installFetchObserver();
  installErrorObservers();
  installWebVitalObservers();
  flushTimerId = window.setInterval(
    () => void flushObservability(),
    FLUSH_INTERVAL_MS,
  );
  window.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      flushPendingInp();
      void flushObservability(true);
    }
  });
  window.addEventListener("beforeunload", () => {
    flushPendingInp();
    void flushObservability(true);
  });
}

export function recordRumEvent(event: Omit<RumEvent, "sessionId">): void {
  rumQueue.push(withCommonRumFields(event));
  if (rumQueue.length >= MAX_BATCH_SIZE) {
    void flushObservability();
  }
}

export function recordReactError(
  error: unknown,
  componentStack?: string | null,
  attrs?: Attrs,
): void {
  if (isAbortError(error)) {
    return;
  }
  const details = extractErrorDetails(error, "ReactError");
  const combinedStack = componentStack
    ? [details.stack, `ComponentStack:${componentStack.trim()}`]
        .filter(Boolean)
        .join("\n")
    : details.stack;
  recordRumEvent({
    routeTemplate: currentRoute,
    jsError: true,
    networkError: false,
    errorName: details.name,
    errorMessage: truncateText(details.message, MAX_ERROR_MESSAGE_LENGTH),
    errorMessageHash: hashString(details.message),
    errorStack: truncateText(combinedStack, MAX_ERROR_STACK_LENGTH),
    attrs: {
      source: "error_boundary",
      ...(attrs ?? {}),
    },
  });
}

export function recordAnalyticsEvent(
  eventName: string,
  properties: Attrs = {},
): void {
  analyticsQueue.push({
    ts: new Date().toISOString(),
    eventName,
    friendCode: currentFriendCode,
    sessionId: getSessionId(),
    routeTemplate: currentRoute,
    source: "frontend",
    appVersion: getAppVersion(),
    displayMode: detectDisplayMode(),
    properties,
  });
  if (analyticsQueue.length >= MAX_BATCH_SIZE) {
    void flushObservability();
  }
}

export function recordPageView(routeTemplate: string): void {
  setObservabilityContext({ routeTemplate });
  const displayMode = detectDisplayMode();
  recordAnalyticsEvent("page_view", {
    routeTemplate,
    displayMode,
  });
  recordRumEvent({
    routeTemplate,
    displayMode,
    pageUrlHash: hashString(window.location.href),
    referrerHash: hashString(document.referrer),
    browser: getBrowser(),
    os: getOs(),
    deviceType: getDeviceType(),
    loadMs: getNavigationLoadMs(),
    ttfbMs: getNavigationTtfbMs(),
  });
}

export async function flushObservability(useBeacon = false): Promise<void> {
  if (flushing) {
    return;
  }
  const rum = rumQueue.splice(0, rumQueue.length);
  const analytics = analyticsQueue.splice(0, analyticsQueue.length);
  if (!rum.length && !analytics.length) {
    return;
  }
  flushing = true;
  try {
    await Promise.all([
      postBatch("/api/v1/observability/rum", { events: rum }, useBeacon),
      postBatch("/api/v1/observability/events", { events: analytics }, useBeacon),
    ]);
  } catch {
    // Observability must never affect product flows.
  } finally {
    flushing = false;
  }
}

async function postBatch(
  path: string,
  body: { events: unknown[] },
  useBeacon: boolean,
): Promise<void> {
  if (!body.events.length) {
    return;
  }
  const endpoint = resolveApiUrl(path);
  const raw = JSON.stringify(body);
  const endpointOrigin = new URL(endpoint, window.location.href).origin;
  if (
    useBeacon &&
    endpointOrigin === window.location.origin &&
    typeof navigator !== "undefined" &&
    typeof navigator.sendBeacon === "function"
  ) {
    const sent = navigator.sendBeacon(
      endpoint,
      new Blob([raw], { type: "application/json" }),
    );
    if (sent) {
      return;
    }
  }
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  const token = getAccessToken();
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  const fetchImpl = rawFetch ?? window.fetch.bind(window);
  await fetchImpl(endpoint, {
    method: "POST",
    headers,
    body: raw,
    keepalive: useBeacon,
  });
}

function withCommonRumFields(event: Omit<RumEvent, "sessionId">): RumEvent {
  return {
    ...event,
    ts: event.ts ?? new Date().toISOString(),
    friendCode: event.friendCode ?? currentFriendCode,
    sessionId: getSessionId(),
    routeTemplate: event.routeTemplate || currentRoute,
    appVersion: event.appVersion ?? getAppVersion(),
    displayMode: event.displayMode ?? detectDisplayMode(),
  };
}

function installFetchObserver(): void {
  const originalFetch = window.fetch.bind(window);
  rawFetch = originalFetch;
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const startedAt = performance.now();
    const requestUrl = getRequestUrl(input);
    const { nextInit, traceId } = attachTraceHeaderIfAllowed(
      input,
      init,
      requestUrl,
    );
    try {
      const response = await originalFetch(input, nextInit);
      const responseTraceId = readResponseTraceId(response) || traceId;
      recordFetchRum(
        input,
        nextInit,
        requestUrl,
        performance.now() - startedAt,
        response.status,
        undefined,
        responseTraceId,
      );
      return response;
    } catch (err) {
      recordFetchRum(
        input,
        nextInit,
        requestUrl,
        performance.now() - startedAt,
        0,
        err,
        traceId,
      );
      throw err;
    }
  };
}

function attachTraceHeaderIfAllowed(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  requestUrl: string,
): { nextInit: RequestInit | undefined; traceId: string } {
  if (!shouldAttachTraceHeader(requestUrl)) {
    return { nextInit: init, traceId: "" };
  }
  const existing = readExistingTraceId(input, init);
  if (existing) {
    return { nextInit: init, traceId: existing };
  }
  const traceId = createTraceId();
  try {
    const mergedHeaders = new Headers(
      input instanceof Request ? input.headers : undefined,
    );
    if (init?.headers) {
      new Headers(init.headers).forEach((value, key) => {
        mergedHeaders.set(key, value);
      });
    }
    mergedHeaders.set(TRACE_HEADER, traceId);
    return {
      nextInit: {
        ...(init ?? {}),
        headers: mergedHeaders,
      },
      traceId,
    };
  } catch {
    return { nextInit: init, traceId: "" };
  }
}

function readExistingTraceId(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
): string {
  try {
    if (init?.headers) {
      const fromInit = new Headers(init.headers).get(TRACE_HEADER);
      if (fromInit) {
        return fromInit.trim();
      }
    }
    if (input instanceof Request) {
      const fromRequest = input.headers.get(TRACE_HEADER);
      if (fromRequest) {
        return fromRequest.trim();
      }
    }
  } catch {
    // Ignore malformed header bags.
  }
  return "";
}

function readResponseTraceId(response: Response): string {
  try {
    return response.headers?.get(TRACE_HEADER)?.trim() || "";
  } catch {
    return "";
  }
}

function shouldAttachTraceHeader(requestUrl: string): boolean {
  if (typeof window === "undefined") {
    return false;
  }
  try {
    const parsed = new URL(requestUrl, window.location.href);
    if (
      !parsed.pathname.includes("/api/") ||
      parsed.pathname.includes("/observability/")
    ) {
      return false;
    }
    if (parsed.origin === window.location.origin) {
      return true;
    }
    const configuredApiOrigin = getConfiguredApiOrigin();
    return Boolean(configuredApiOrigin && parsed.origin === configuredApiOrigin);
  } catch {
    return false;
  }
}

function recordFetchRum(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  requestUrl: string,
  durationMs: number,
  statusCode: number,
  err?: unknown,
  traceId?: string,
): void {
  if (!requestUrl.includes("/api/") || requestUrl.includes("/observability/")) {
    return;
  }
  // Never report caller-initiated AbortError as a JS or network error.
  if (err && isAbortError(err)) {
    return;
  }
  const method = getRequestMethod(input, init);
  const baseAttrs: Attrs = {
    apiRoute: normalizeApiPath(requestUrl),
    method,
    statusCode,
  };
  if (err) {
    const details = extractErrorDetails(err, "NetworkError");
    recordRumEvent({
      routeTemplate: currentRoute,
      apiWaitMs: durationMs,
      jsError: false,
      networkError: true,
      errorName: details.name,
      errorMessage: truncateText(details.message, MAX_ERROR_MESSAGE_LENGTH),
      errorMessageHash: hashString(details.message),
      errorStack: truncateText(details.stack, MAX_ERROR_STACK_LENGTH),
      traceId: traceId || undefined,
      attrs: baseAttrs,
    });
    return;
  }
  recordRumEvent({
    routeTemplate: currentRoute,
    apiWaitMs: durationMs,
    jsError: false,
    networkError: false,
    traceId: traceId || undefined,
    attrs: baseAttrs,
  });
}

function installErrorObservers(): void {
  window.addEventListener("error", (event) => {
    if (isAbortError(event.error)) {
      return;
    }
    const details = event.error
      ? extractErrorDetails(event.error, "Error")
      : {
          name: "Error",
          message: event.message || "",
          stack: "",
        };
    const message = details.message || event.message || "";
    recordRumEvent({
      routeTemplate: currentRoute,
      jsError: true,
      networkError: false,
      errorName: details.name,
      errorMessage: truncateText(message, MAX_ERROR_MESSAGE_LENGTH),
      errorMessageHash: hashString(message),
      errorStack: truncateText(details.stack, MAX_ERROR_STACK_LENGTH),
      attrs: {
        source: "window_error",
        ...(event.filename
          ? { filename: truncateText(event.filename, 200) }
          : {}),
        ...(event.lineno ? { lineno: event.lineno } : {}),
        ...(event.colno ? { colno: event.colno } : {}),
      },
    });
  });
  window.addEventListener("unhandledrejection", (event) => {
    const reason = event.reason;
    if (isAbortError(reason)) {
      return;
    }
    const details = extractErrorDetails(reason, "UnhandledRejection");
    recordRumEvent({
      routeTemplate: currentRoute,
      jsError: true,
      networkError: false,
      errorName: details.name,
      errorMessage: truncateText(details.message, MAX_ERROR_MESSAGE_LENGTH),
      errorMessageHash: hashString(details.message),
      errorStack: truncateText(details.stack, MAX_ERROR_STACK_LENGTH),
      attrs: {
        source: "unhandledrejection",
      },
    });
  });
}

function installWebVitalObservers(): void {
  if (!("PerformanceObserver" in window)) {
    return;
  }
  observePerformance("paint", (entry) => {
    if (entry.name === "first-contentful-paint") {
      recordRumEvent({ routeTemplate: currentRoute, fcpMs: entry.startTime });
    }
  });
  observePerformance("largest-contentful-paint", (entry) => {
    recordRumEvent({ routeTemplate: currentRoute, lcpMs: entry.startTime });
  });
  let cls = 0;
  observePerformance("layout-shift", (entry) => {
    const layoutShift = entry as PerformanceEntry & {
      value?: number;
      hadRecentInput?: boolean;
    };
    if (!layoutShift.hadRecentInput) {
      cls += layoutShift.value ?? 0;
      recordRumEvent({ routeTemplate: currentRoute, cls });
    }
  });
  observePerformance(
    "event",
    (entry) => {
      const eventTiming = entry as PerformanceEntry & {
        interactionId?: number;
      };
      if (
        typeof eventTiming.interactionId === "number" &&
        eventTiming.interactionId > 0 &&
        entry.duration > maxInpMs
      ) {
        maxInpMs = entry.duration;
      }
    },
    { durationThreshold: 40 },
  );
}

function flushPendingInp(): void {
  if (maxInpMs > 0 && maxInpMs !== lastReportedInpMs) {
    lastReportedInpMs = maxInpMs;
    recordRumEvent({
      routeTemplate: currentRoute,
      inpMs: maxInpMs,
    });
  }
}

function observePerformance(
  type: string,
  callback: (entry: PerformanceEntry) => void,
  extraOptions?: Record<string, unknown>,
): void {
  try {
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        callback(entry);
      }
    });
    observer.observe({
      type,
      buffered: true,
      ...(extraOptions ?? {}),
    } as PerformanceObserverInit);
  } catch {
    // Unsupported browser or entry type.
  }
}

function extractErrorDetails(
  err: unknown,
  fallbackName: string,
): { name: string; message: string; stack: string } {
  if (err instanceof Error) {
    return {
      name: err.name || fallbackName,
      message: err.message || "",
      stack: err.stack || "",
    };
  }
  if (err && typeof err === "object") {
    const record = err as {
      name?: unknown;
      message?: unknown;
      stack?: unknown;
    };
    return {
      name:
        typeof record.name === "string" && record.name
          ? record.name
          : fallbackName,
      message:
        typeof record.message === "string"
          ? record.message
          : safeStringify(err),
      stack: typeof record.stack === "string" ? record.stack : "",
    };
  }
  return {
    name: fallbackName,
    message: err === undefined || err === null ? "" : String(err),
    stack: "",
  };
}

function safeStringify(value: unknown): string {
  try {
    return String(value);
  } catch {
    return "";
  }
}

function getRequestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") {
    return input;
  }
  if (typeof Request !== "undefined" && input instanceof Request) {
    return input.url;
  }
  return input.toString();
}

function getRequestMethod(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
): string {
  if (init?.method) {
    return init.method.toUpperCase();
  }
  if (typeof Request !== "undefined" && input instanceof Request && input.method) {
    return input.method.toUpperCase();
  }
  return "GET";
}

function createTraceId(): string {
  return createUuid().replace(/-/g, "").slice(0, 16);
}

function getConfiguredApiBaseUrl(): string {
  const env = (import.meta as { env?: Record<string, string | undefined> }).env;
  const configured = env?.VITE_API_BASE_URL?.trim();
  return (configured || API_V1_PATH).replace(/\/+$/, "");
}

function getConfiguredApiOrigin(): string | null {
  const baseUrl = getConfiguredApiBaseUrl();
  if (!/^https?:\/\//i.test(baseUrl)) {
    return null;
  }
  try {
    return new URL(baseUrl).origin;
  } catch {
    return null;
  }
}

function resolveApiUrl(path: string): string {
  if (/^https?:\/\//i.test(path)) {
    return path;
  }
  const baseUrl = getConfiguredApiBaseUrl();
  const withoutApiPrefix = path.replace(/^\/?api\/v1(?=\/|$)/, "");
  if (!withoutApiPrefix) {
    return baseUrl;
  }
  return `${baseUrl}${withoutApiPrefix.startsWith("/") ? "" : "/"}${withoutApiPrefix}`;
}

function getAccessToken(): string | null {
  try {
    return typeof localStorage !== "undefined"
      ? localStorage.getItem(ACCESS_TOKEN_KEY)
      : null;
  } catch {
    return null;
  }
}

function getSessionId(): string {
  try {
    const existing = sessionStorage.getItem(SESSION_KEY);
    if (existing) {
      return existing;
    }
    const next = createUuid();
    sessionStorage.setItem(SESSION_KEY, next);
    return next;
  } catch {
    return "unknown";
  }
}

function getNavigationLoadMs(): number {
  const nav = performance.getEntriesByType("navigation")[0] as
    | PerformanceNavigationTiming
    | undefined;
  return nav ? Math.max(0, nav.loadEventEnd - nav.startTime) : 0;
}

function getNavigationTtfbMs(): number {
  const nav = performance.getEntriesByType("navigation")[0] as
    | PerformanceNavigationTiming
    | undefined;
  return nav ? Math.max(0, nav.responseStart - nav.requestStart) : 0;
}

function normalizeApiPath(url: string): string {
  const pathname = toPathname(url);
  return pathname
    .replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, ":id")
    .replace(/\b\d{9,}\b/g, ":id");
}

function toPathname(url: string): string {
  try {
    return new URL(url, window.location.origin).pathname;
  } catch {
    return url.split("?")[0] || url;
  }
}

function hashString(value: string): string {
  let hash = 5381;
  for (let i = 0; i < value.length; i++) {
    hash = (hash * 33) ^ value.charCodeAt(i);
  }
  return (hash >>> 0).toString(16);
}

function getBrowser(): string {
  const ua = navigator.userAgent;
  if (ua.includes("Edg/")) {
    return "edge";
  }
  if (ua.includes("Chrome/")) {
    return "chrome";
  }
  if (ua.includes("Firefox/")) {
    return "firefox";
  }
  if (ua.includes("Safari/")) {
    return "safari";
  }
  return "other";
}

function getOs(): string {
  const ua = navigator.userAgent;
  if (ua.includes("Windows")) {
    return "windows";
  }
  if (ua.includes("Android")) {
    return "android";
  }
  if (ua.includes("iPhone") || ua.includes("iPad")) {
    return "ios";
  }
  if (ua.includes("Mac OS")) {
    return "macos";
  }
  if (ua.includes("Linux")) {
    return "linux";
  }
  return "other";
}

function getDeviceType(): string {
  return /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent)
    ? "mobile"
    : "desktop";
}

export function getAppVersion(): string {
  if (typeof __APP_VERSION__ !== "undefined" && __APP_VERSION__) {
    return __APP_VERSION__;
  }
  const env = (import.meta as { env?: Record<string, string | undefined> }).env;
  const fromEnv = env?.VITE_APP_VERSION?.trim();
  return fromEnv || "dev";
}

export function __resetObservabilityForTests(): void {
  if (flushTimerId !== null && typeof window !== "undefined") {
    window.clearInterval(flushTimerId);
    flushTimerId = null;
  }
  currentRoute = "/";
  currentFriendCode = "";
  installed = false;
  flushing = false;
  rawFetch = null;
  maxInpMs = 0;
  lastReportedInpMs = 0;
  rumQueue.length = 0;
  analyticsQueue.length = 0;
}
