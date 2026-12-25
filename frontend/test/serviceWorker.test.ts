import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

type WorkerEvent = {
  request?: { method: string; url: string; mode: string; destination: string };
  respondWith?: (response: Promise<Response>) => void;
  waitUntil?: (promise: Promise<unknown>) => void;
};
const source = readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");

function createWorker(response = new Response("main shell")) {
  const handlers = new Map<string, (event: WorkerEvent) => void>();
  const writes: { cacheName: string; key: string; response: Response }[] = [];
  const deleted: string[] = [];
  runInNewContext(source, {
    URL,
    self: {
      location: { origin: "https://local.test" },
      addEventListener: (name: string, handler: (event: WorkerEvent) => void) =>
        handlers.set(name, handler),
      clients: { claim: async () => {} },
    },
    fetch: async () => response,
    caches: {
      open: async (cacheName: string) => ({
        put: async (key: string, cachedResponse: Response) => {
          writes.push({ cacheName, key, response: cachedResponse });
        },
      }),
      keys: async () => ["maimai-score-hub-app-v5", "maimai-score-hub-app-v6"],
      delete: async (key: string) => {
        deleted.push(key);
        return true;
      },
    },
  });
  return { handlers, writes, deleted };
}

for (const pathname of [
  "/admin",
  "/admin/",
  "/admin/users",
  "/admin/assets/app.js",
  "/grafana",
  "/grafana/",
  "/grafana/d/overview",
  "/grafana/public/build/app.js",
]) {
  for (const [mode, destination] of [
    ["navigate", "document"],
    ["no-cors", "script"],
  ]) {
    test(`service worker bypasses ${pathname}: ${mode}`, () => {
      const { handlers, writes } = createWorker();
      let intercepted = false;
      handlers.get("fetch")!({
        request: {
          method: "GET", url: "https://local.test" + pathname, mode, destination,
        },
        respondWith: () => {
          intercepted = true;
        },
      });
      assert.equal(intercepted, false);
      assert.deepEqual(writes, []);
    });
  }
}

for (const { status, redirected, shouldCache } of [
  { status: 200, redirected: false, shouldCache: true },
  { status: 200, redirected: true, shouldCache: false },
  { status: 301, redirected: false, shouldCache: false },
  { status: 404, redirected: false, shouldCache: false },
  { status: 500, redirected: false, shouldCache: false },
]) {
  test(`navigation shell cache: status=${status}, redirected=${redirected}`, async () => {
    const response = new Response("main shell", { status });
    Object.defineProperty(response, "redirected", { value: redirected });
    const { handlers, writes } = createWorker(response);
    let result: Promise<Response> | undefined;
    handlers.get("fetch")!({
      request: {
        method: "GET", url: "https://local.test/app",
        mode: "navigate", destination: "document",
      },
      respondWith: (promise) => {
        result = promise;
      },
    });
    assert.equal(await result, response);
    assert.equal(writes.length, shouldCache ? 1 : 0);
    if (shouldCache) {
      assert.equal(writes[0].cacheName, "maimai-score-hub-app-v6");
      assert.equal(writes[0].key, "/index.html");
      assert.notEqual(writes[0].response, response);
      assert.equal(await writes[0].response.text(), "main shell");
    }
  });
}

test("service worker activation evicts the previous shell cache", async () => {
  const { handlers, deleted } = createWorker();
  let activation: Promise<unknown> | undefined;
  handlers.get("activate")!({
    waitUntil: (promise) => {
      activation = promise;
    },
  });
  await activation;
  assert.deepEqual(deleted, ["maimai-score-hub-app-v5"]);
});

function createWorkerWithCustomFetch(
  customFetch: (input: Request | { url: string }) => Promise<Response>,
) {
  const handlers = new Map<string, (event: WorkerEvent) => void>();
  const writes: { cacheName: string; key: unknown; response: Response }[] = [];
  runInNewContext(source, {
    URL,
    Request,
    Response,
    Headers,
    self: {
      location: { origin: "https://local.test" },
      addEventListener: (name: string, handler: (event: WorkerEvent) => void) =>
        handlers.set(name, handler),
      clients: { claim: async () => {} },
    },
    fetch: customFetch,
    caches: {
      match: async () => undefined,
      open: async (cacheName: string) => ({
        put: async (key: unknown, cachedResponse: Response) => {
          writes.push({ cacheName, key, response: cachedResponse });
        },
      }),
      keys: async () => ["maimai-score-hub-app-v6"],
      delete: async () => true,
    },
  });
  return { handlers, writes };
}

test("service worker falls back CDN /assets/* to same-origin on network error or non-2xx", async () => {
  const requestedUrls: string[] = [];
  const { handlers, writes } = createWorkerWithCustomFetch(async (input) => {
    const reqUrl = typeof input === "string" ? input : input.url;
    requestedUrls.push(reqUrl);
    if (reqUrl.startsWith("https://cdn.maiscorehub.bakapiano.com/")) {
      throw new TypeError("Failed to fetch");
    }
    const originRes = new Response("origin chunk", {
      status: 200,
      headers: { "content-type": "application/javascript" },
    });
    Object.defineProperty(originRes, "url", { value: reqUrl });
    return originRes;
  });

  let networkErrResult: Promise<Response> | undefined;
  handlers.get("fetch")!({
    request: {
      method: "GET",
      url: "https://cdn.maiscorehub.bakapiano.com/assets/index-test.js",
      mode: "cors",
      destination: "script",
    },
    respondWith: (promise) => {
      networkErrResult = promise;
    },
  });

  const res1 = await networkErrResult!;
  assert.equal(res1.status, 200);
  assert.equal(res1.url, "");
  assert.equal(res1.headers.get("content-type"), "application/javascript");
  assert.equal(await res1.text(), "origin chunk");
  assert.deepEqual(requestedUrls, [
    "https://cdn.maiscorehub.bakapiano.com/assets/index-test.js",
    "https://local.test/assets/index-test.js",
  ]);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].response.url, "");

  const non2xxUrls: string[] = [];
  const w2 = createWorkerWithCustomFetch(async (input) => {
    const reqUrl = typeof input === "string" ? input : input.url;
    non2xxUrls.push(reqUrl);
    if (reqUrl.startsWith("https://cdn.maiscorehub.bakapiano.com/")) {
      return new Response("Bad Gateway", { status: 502 });
    }
    return new Response("origin css", { status: 200 });
  });

  let non2xxResult: Promise<Response> | undefined;
  w2.handlers.get("fetch")!({
    request: {
      method: "GET",
      url: "https://cdn.maiscorehub.bakapiano.com/assets/style-test.css",
      mode: "cors",
      destination: "style",
    },
    respondWith: (promise) => {
      non2xxResult = promise;
    },
  });

  const res2 = await non2xxResult!;
  assert.equal(res2.status, 200);
  assert.equal(await res2.text(), "origin css");
  assert.deepEqual(non2xxUrls, [
    "https://cdn.maiscorehub.bakapiano.com/assets/style-test.css",
    "https://local.test/assets/style-test.css",
  ]);
});
