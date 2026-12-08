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
      keys: async () => ["maimai-score-hub-app-v4", "maimai-score-hub-app-v5"],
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
      assert.equal(writes[0].cacheName, "maimai-score-hub-app-v5");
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
  assert.deepEqual(deleted, ["maimai-score-hub-app-v4"]);
});
