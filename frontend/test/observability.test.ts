import assert from "node:assert/strict";
import test from "node:test";

import {
  __resetObservabilityForTests,
  detectDisplayMode,
  flushObservability,
  installObservability,
  isAbortError,
  isChunkLoadError,
  recordChunkLoadError,
  recordPageView,
  recordReactError,
  setObservabilityContext,
  truncateText,
  type AnalyticsEvent,
  type RumEvent,
} from "../src/utils/observability.ts";

type CapturedFetchCall = {
  input: RequestInfo | URL;
  init?: RequestInit;
};

type EnvHarness = {
  listeners: Map<string, ((event: unknown) => void)[]>;
  fetchCalls: CapturedFetchCall[];
  rumBatches: RumEvent[][];
  analyticsBatches: AnalyticsEvent[][];
  batchAuthHeaders: (string | null)[];
  cleanup: () => void;
};

type HarnessOptions = {
  standaloneMedia?: boolean;
  iosStandalone?: boolean;
  accessToken?: string;
  fetchImpl?: (
    input: RequestInfo | URL,
    init?: RequestInit,
  ) => Promise<Response>;
};

function createMemoryStorage(initial?: Record<string, string>) {
  const map = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    getItem: (key: string) => (map.has(key) ? map.get(key)! : null),
    setItem: (key: string, value: string) => {
      map.set(key, String(value));
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
    clear: () => {
      map.clear();
    },
    key: () => null,
    length: 0,
  };
}

function createHarnessFetch(
  options: HarnessOptions | undefined,
  state: Pick<
    EnvHarness,
    "fetchCalls" | "rumBatches" | "analyticsBatches" | "batchAuthHeaders"
  >,
) {
  return async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof Request
          ? input.url
          : input.toString();
    if (url.includes("/observability/rum")) {
      state.batchAuthHeaders.push(new Headers(init?.headers).get("Authorization"));
      const parsed = JSON.parse(String(init?.body ?? "{}")) as {
        events?: RumEvent[];
      };
      state.rumBatches.push(parsed.events ?? []);
      return new Response(JSON.stringify({ accepted: parsed.events?.length ?? 0 }), {
        status: 200,
      });
    }
    if (url.includes("/observability/events")) {
      state.batchAuthHeaders.push(new Headers(init?.headers).get("Authorization"));
      const parsed = JSON.parse(String(init?.body ?? "{}")) as {
        events?: AnalyticsEvent[];
      };
      state.analyticsBatches.push(parsed.events ?? []);
      return new Response(JSON.stringify({ accepted: parsed.events?.length ?? 0 }), {
        status: 200,
      });
    }
    state.fetchCalls.push({ input, init });
    return options?.fetchImpl
      ? options.fetchImpl(input, init)
      : new Response("{}", { status: 200 });
  };
}

function setGlobalProp(key: string, value: unknown): void {
  Object.defineProperty(globalThis, key, {
    value,
    configurable: true,
    writable: true,
  });
}

function setupBrowserHarness(options?: HarnessOptions): EnvHarness {
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    navigator: globalThis.navigator,
    sessionStorage: globalThis.sessionStorage,
    localStorage: globalThis.localStorage,
    performance: globalThis.performance,
  };
  const listeners = new Map<string, ((event: unknown) => void)[]>();
  const state = {
    fetchCalls: [] as CapturedFetchCall[],
    rumBatches: [] as RumEvent[][],
    analyticsBatches: [] as AnalyticsEvent[][],
    batchAuthHeaders: [] as (string | null)[],
  };

  setGlobalProp("window", {
    location: {
      origin: "https://maiscorehub.bakapiano.com",
      href: "https://maiscorehub.bakapiano.com/app/scores",
    },
    fetch: createHarnessFetch(options, state),
    addEventListener: (name: string, fn: (event: unknown) => void) => {
      const existing = listeners.get(name) ?? [];
      existing.push(fn);
      listeners.set(name, existing);
    },
    setInterval: () => 123,
    clearInterval: () => {},
    matchMedia: (query: string) => ({
      matches:
        query === "(display-mode: standalone)"
          ? Boolean(options?.standaloneMedia)
          : false,
    }),
  });
  setGlobalProp("document", {
    referrer: "https://maiscorehub.bakapiano.com/login",
    visibilityState: "visible",
  });
  setGlobalProp("navigator", {
    userAgent: "Mozilla/5.0 Chrome/120.0.0.0",
    standalone: Boolean(options?.iosStandalone),
  });
  setGlobalProp("sessionStorage", createMemoryStorage());
  setGlobalProp(
    "localStorage",
    createMemoryStorage(
      options?.accessToken ? { netbot_token: options.accessToken } : undefined,
    ),
  );
  setGlobalProp("performance", {
    now: () => 100,
    getEntriesByType: () => [],
  });

  return {
    listeners,
    ...state,
    cleanup: () => {
      __resetObservabilityForTests();
      for (const [key, value] of Object.entries(saved)) {
        setGlobalProp(key, value);
      }
    },
  };
}

test("isAbortError and truncateText handle edge cases cleanly", () => {
  const domAbort = new DOMException("The user aborted a request.", "AbortError");
  const plainAbort = Object.assign(new Error("aborted"), { name: "AbortError" });
  assert.equal(isAbortError(domAbort), true);
  assert.equal(isAbortError(plainAbort), true);
  assert.equal(isAbortError(new TypeError("Failed to fetch")), false);
  assert.equal(isAbortError(null), false);

  assert.equal(truncateText("hello", 10), "hello");
  assert.equal(truncateText("a".repeat(400), 300).length, 300);
  assert.equal(truncateText("b".repeat(2000), 1500).length, 1500);
});

test("detectDisplayMode distinguishes browser vs PWA standalone", () => {
  let harness = setupBrowserHarness({ standaloneMedia: false, iosStandalone: false });
  try {
    assert.equal(detectDisplayMode(), "browser");
  } finally {
    harness.cleanup();
  }

  harness = setupBrowserHarness({ standaloneMedia: true });
  try {
    assert.equal(detectDisplayMode(), "pwa");
  } finally {
    harness.cleanup();
  }

  harness = setupBrowserHarness({ iosStandalone: true });
  try {
    assert.equal(detectDisplayMode(), "pwa");
  } finally {
    harness.cleanup();
  }
});

test("AbortError is never recorded as jsError in fetch or unhandledrejection", async () => {
  const abortError = new DOMException("aborted", "AbortError");
  const harness = setupBrowserHarness({
    fetchImpl: async () => {
      throw abortError;
    },
  });
  try {
    installObservability();
    setObservabilityContext({ routeTemplate: "/app/scores" });

    await assert.rejects(
      () => window.fetch("/api/v1/me/sync/latest"),
      (err: unknown) => isAbortError(err),
    );

    const rejectionListeners = harness.listeners.get("unhandledrejection") ?? [];
    for (const fn of rejectionListeners) {
      fn({ reason: abortError });
    }

    const errorListeners = harness.listeners.get("error") ?? [];
    for (const fn of errorListeners) {
      fn({ error: abortError, message: "aborted" });
    }

    recordReactError(abortError, "\n at ScorePage");

    await flushObservability();
    assert.equal(harness.rumBatches.length, 0);
  } finally {
    harness.cleanup();
  }
});

test("fetch network failure records networkError=true, jsError=false, and traceId", async () => {
  const networkFailure = new TypeError("Failed to fetch");
  const harness = setupBrowserHarness({
    standaloneMedia: true,
    fetchImpl: async () => {
      throw networkFailure;
    },
  });
  try {
    installObservability();
    setObservabilityContext({ routeTemplate: "/app/sync" });

    await assert.rejects(() => window.fetch("/api/v1/jobs/1234567890"));
    await flushObservability();

    assert.equal(harness.rumBatches.length, 1);
    const [event] = harness.rumBatches[0]!;
    assert.equal(event.jsError, false);
    assert.equal(event.networkError, true);
    assert.equal(event.errorName, "TypeError");
    assert.equal(event.errorMessage, "Failed to fetch");
    assert.equal(event.displayMode, "pwa");
    assert.ok(event.appVersion);
    assert.ok(event.traceId && event.traceId.length > 0);
    assert.equal(event.attrs?.apiRoute, "/api/v1/jobs/:id");
    assert.equal(event.attrs?.statusCode, 0);
  } finally {
    harness.cleanup();
  }
});

test("fetch observer attaches X-Trace-Id on same-origin /api/, preserves caller header, reads response header, skips third-party origins", async () => {
  const harness = setupBrowserHarness({
    fetchImpl: async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/echo-trace")) {
        return new Response("{}", {
          status: 200,
          headers: { "X-Trace-Id": "server-trace-999" },
        });
      }
      return new Response("{}", { status: 200 });
    },
  });
  try {
    installObservability();

    // 1. Same-origin /api/ request gets auto-generated X-Trace-Id and prefers server echo
    await window.fetch("/api/v1/echo-trace");
    const firstHeaders = new Headers(harness.fetchCalls[0]!.init?.headers);
    assert.ok(firstHeaders.get("X-Trace-Id"));

    // 2. Caller-supplied X-Trace-Id is preserved
    await window.fetch("/api/v1/me", {
      headers: { "X-Trace-Id": "caller-trace-123", "X-Custom": "1" },
    });
    const secondHeaders = new Headers(harness.fetchCalls[1]!.init?.headers);
    assert.equal(secondHeaders.get("X-Trace-Id"), "caller-trace-123");
    assert.equal(secondHeaders.get("X-Custom"), "1");

    // 3. Third-party origin is NOT given X-Trace-Id
    await window.fetch("https://third-party.example.com/api/v1/external");
    const thirdHeaders = new Headers(harness.fetchCalls[2]!.init?.headers);
    assert.equal(thirdHeaders.get("X-Trace-Id"), null);

    await flushObservability();
    assert.equal(harness.rumBatches.length, 1);
    const events = harness.rumBatches[0]!;
    assert.equal(events[0]!.traceId, "server-trace-999");
    assert.equal(events[1]!.traceId, "caller-trace-123");
  } finally {
    harness.cleanup();
  }
});

test("JS errors and React ErrorBoundary capture truncated message/stack, appVersion, and displayMode", async () => {
  const harness = setupBrowserHarness({ standaloneMedia: false });
  try {
    installObservability();
    setObservabilityContext({ routeTemplate: "/app/scores" });

    const longMessage = "M".repeat(450);
    const longStack = "Error: boom\n" + "    at fn (app.js:1:1)\n".repeat(120);
    const realErr = new ReferenceError(longMessage);
    realErr.stack = longStack;

    const rejectionListeners = harness.listeners.get("unhandledrejection") ?? [];
    for (const fn of rejectionListeners) {
      fn({ reason: realErr });
    }

    recordReactError(realErr, "\n    at ScorePage\n    at App");

    await flushObservability();
    assert.equal(harness.rumBatches.length, 1);
    const [rejectionEvent, reactEvent] = harness.rumBatches[0]!;

    assert.equal(rejectionEvent.jsError, true);
    assert.equal(rejectionEvent.networkError, false);
    assert.equal(rejectionEvent.errorName, "ReferenceError");
    assert.equal(rejectionEvent.errorMessage?.length, 300);
    assert.equal(rejectionEvent.errorStack?.length, 1500);
    assert.equal(rejectionEvent.displayMode, "browser");
    assert.ok(rejectionEvent.appVersion);

    assert.equal(reactEvent.jsError, true);
    assert.equal(reactEvent.networkError, false);
    assert.equal(reactEvent.errorName, "ReferenceError");
    assert.equal(reactEvent.errorMessage?.length, 300);
    assert.equal(reactEvent.errorStack?.length, 1500);
    assert.equal(reactEvent.attrs?.source, "error_boundary");
  } finally {
    harness.cleanup();
  }
});

test("recordPageView includes routeTemplate & displayMode and flushes with Authorization header", async () => {
  const harness = setupBrowserHarness({
    standaloneMedia: true,
    accessToken: "jwt-token-abc",
  });
  try {
    installObservability();
    recordPageView("/app/scores");
    await flushObservability();

    assert.equal(harness.analyticsBatches.length, 1);
    const [pv] = harness.analyticsBatches[0]!;
    assert.equal(pv.eventName, "page_view");
    assert.equal(pv.routeTemplate, "/app/scores");
    assert.equal(pv.displayMode, "pwa");
    assert.equal(pv.properties?.routeTemplate, "/app/scores");
    assert.equal(pv.properties?.displayMode, "pwa");

    assert.equal(harness.rumBatches.length, 1);
    const [rumPv] = harness.rumBatches[0]!;
    assert.equal(rumPv.routeTemplate, "/app/scores");
    assert.equal(rumPv.displayMode, "pwa");
    assert.ok(rumPv.appVersion);

    assert.deepEqual(harness.batchAuthHeaders, [
      "Bearer jwt-token-abc",
      "Bearer jwt-token-abc",
    ]);
  } finally {
    harness.cleanup();
  }
});

test("chunk load errors are classified as networkError=true, jsError=false, and bare cross-origin Script error. is dropped", async () => {
  const harness = setupBrowserHarness({ standaloneMedia: false });
  try {
    installObservability();
    setObservabilityContext({ routeTemplate: "/app/scores" });

    const dynamicImportErr = new TypeError(
      "Failed to fetch dynamically imported module: https://cdn.maiscorehub.bakapiano.com/assets/AllScoresTab-abc.js",
    );
    assert.equal(isChunkLoadError(dynamicImportErr), true);
    assert.equal(isChunkLoadError(new TypeError("Cannot read properties of null")), false);

    recordChunkLoadError(dynamicImportErr, { boundary: "chunk_error_boundary" });

    // Unhandled rejection from a dynamic import chunk load -> networkError, not jsError
    const rejectionListeners = harness.listeners.get("unhandledrejection") ?? [];
    for (const fn of rejectionListeners) {
      fn({ reason: new Error("Importing a module script failed.") });
    }

    // Bare opaque cross-origin "Script error." -> suppressed
    const errorListeners = harness.listeners.get("error") ?? [];
    for (const fn of errorListeners) {
      fn({ error: null, message: "Script error.", filename: "", lineno: 0, colno: 0 });
    }

    await flushObservability();
    assert.equal(harness.rumBatches.length, 1);
    const events = harness.rumBatches[0]!;
    assert.equal(events.length, 2);
    for (const ev of events) {
      assert.equal(ev.jsError, false);
      assert.equal(ev.networkError, true);
    }
    assert.equal(events[0]!.attrs?.boundary, "chunk_error_boundary");
    assert.equal(events[1]!.attrs?.source, "unhandledrejection");
  } finally {
    harness.cleanup();
  }
});
