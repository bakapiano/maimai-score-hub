import assert from "node:assert/strict";
import test from "node:test";
import type { ApiFetcher, ApiFetcherArgs } from "@ts-rest/core";

import {
  createCdnFallbackApiFetcher,
  toOriginFallbackPath,
} from "../src/api/cdnFallback.ts";

const CDN_API = "https://cdn.maiscorehub.bakapiano.com/api/v1";
const ORIGIN_API = "/api/v1";

function makeArgs(
  path: string,
  method: ApiFetcherArgs["method"] = "GET",
): ApiFetcherArgs {
  return {
    path,
    method,
    headers: {},
    route: {} as ApiFetcherArgs["route"],
  };
}

test("toOriginFallbackPath rewrites CDN catalog paths to origin and ignores non-matching paths", () => {
  assert.equal(
    toOriginFallbackPath(`${CDN_API}/catalog/music`, CDN_API, ORIGIN_API),
    "/api/v1/catalog/music",
  );
  assert.equal(
    toOriginFallbackPath(
      `${CDN_API}/catalog/music/aliases?v=1`,
      CDN_API,
      ORIGIN_API,
    ),
    "/api/v1/catalog/music/aliases?v=1",
  );
  assert.equal(
    toOriginFallbackPath("/api/v1/catalog/music", ORIGIN_API, ORIGIN_API),
    null,
  );
  assert.equal(
    toOriginFallbackPath("https://other.example/api/v1/catalog/music", CDN_API, ORIGIN_API),
    null,
  );
});

test("createCdnFallbackApiFetcher returns CDN response directly on valid 200 JSON", async () => {
  const calls: string[] = [];
  const baseFetcher: ApiFetcher = async (args) => {
    calls.push(args.path);
    return { status: 200, body: [{ id: "17" }], headers: new Headers() };
  };

  const fetcher = createCdnFallbackApiFetcher(baseFetcher, CDN_API, ORIGIN_API);
  const res = await fetcher(makeArgs(`${CDN_API}/catalog/music`));

  assert.equal(res.status, 200);
  assert.deepEqual(res.body, [{ id: "17" }]);
  assert.deepEqual(calls, [`${CDN_API}/catalog/music`]);
});

test("createCdnFallbackApiFetcher falls back to origin on CDN network error", async () => {
  const calls: string[] = [];
  const baseFetcher: ApiFetcher = async (args) => {
    calls.push(args.path);
    if (args.path.startsWith(CDN_API)) {
      throw new TypeError("Failed to fetch");
    }
    return { status: 200, body: [{ id: "17" }], headers: new Headers() };
  };

  const fetcher = createCdnFallbackApiFetcher(baseFetcher, CDN_API, ORIGIN_API);
  const res = await fetcher(makeArgs(`${CDN_API}/catalog/music`));

  assert.equal(res.status, 200);
  assert.deepEqual(res.body, [{ id: "17" }]);
  assert.deepEqual(calls, [
    `${CDN_API}/catalog/music`,
    "/api/v1/catalog/music",
  ]);
});

test("createCdnFallbackApiFetcher falls back to origin on CDN non-2xx or non-JSON 200 body", async () => {
  const non2xxCalls: string[] = [];
  const non2xxFetcher = createCdnFallbackApiFetcher(
    async (args) => {
      non2xxCalls.push(args.path);
      if (args.path.startsWith(CDN_API)) {
        return { status: 502, body: "Bad Gateway", headers: new Headers() };
      }
      return {
        status: 200,
        body: { aliases: [] },
        headers: new Headers(),
      };
    },
    CDN_API,
    ORIGIN_API,
  );
  const res1 = await non2xxFetcher(makeArgs(`${CDN_API}/catalog/music/aliases`));
  assert.equal(res1.status, 200);
  assert.deepEqual(non2xxCalls, [
    `${CDN_API}/catalog/music/aliases`,
    "/api/v1/catalog/music/aliases",
  ]);

  const htmlCalls: string[] = [];
  const htmlFetcher = createCdnFallbackApiFetcher(
    async (args) => {
      htmlCalls.push(args.path);
      if (args.path.startsWith(CDN_API)) {
        return { status: 200, body: "<html>portal</html>", headers: new Headers() };
      }
      return { status: 200, body: [{ id: "1" }], headers: new Headers() };
    },
    CDN_API,
    ORIGIN_API,
  );
  const res2 = await htmlFetcher(makeArgs(`${CDN_API}/catalog/music`));
  assert.equal(res2.status, 200);
  assert.deepEqual(res2.body, [{ id: "1" }]);
  assert.deepEqual(htmlCalls, [
    `${CDN_API}/catalog/music`,
    "/api/v1/catalog/music",
  ]);
});

test("createCdnFallbackApiFetcher does not fall back on non-GET requests", async () => {
  const calls: string[] = [];
  const fetcher = createCdnFallbackApiFetcher(
    async (args) => {
      calls.push(args.path);
      return { status: 500, body: { error: "fail" }, headers: new Headers() };
    },
    CDN_API,
    ORIGIN_API,
  );

  const res = await fetcher(makeArgs(`${CDN_API}/admin/catalog/music/sync`, "POST"));
  assert.equal(res.status, 500);
  assert.deepEqual(calls, [`${CDN_API}/admin/catalog/music/sync`]);
});
