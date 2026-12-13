import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { gunzipSync } from "node:zlib";
import express from "express";
import { fetch as undiciFetch } from "undici";

import { prepareBackendRequestPayload } from "../common/backend/http.ts";

function makeScorePayload(count: number): string {
  const scores = Array.from({ length: count }, (_, idx) => ({
    musicId: String(11000 + idx),
    type: idx % 2 === 0 ? "DX" : "SD",
    levelIndex: idx % 4,
    achievement: 100.5123,
    dxScore: 2100 + (idx % 300),
    fc: idx % 3 === 0 ? "fc" : null,
    fs: idx % 5 === 0 ? "fs" : null,
  }));
  return JSON.stringify({ status: "completed", scores });
}

test("leaves small payloads below threshold uncompressed", () => {
  const small = JSON.stringify({ status: "processing", stage: "send_request" });
  const prepared = prepareBackendRequestPayload(small, {
    "Content-Type": "application/json",
  });
  assert.equal(prepared.compressed, false);
  assert.equal(prepared.body, small);
  assert.equal(prepared.headers["Content-Encoding"], undefined);
});

test("gzip-compresses large score JSON payloads by >80% and round-trips", () => {
  const large = makeScorePayload(1_500);
  const prepared = prepareBackendRequestPayload(large, {
    "Content-Type": "application/json",
  });
  assert.equal(prepared.compressed, true);
  assert.equal(prepared.headers["Content-Encoding"], "gzip");
  assert.equal(prepared.headers["Content-Type"], "application/json");
  assert.ok(Buffer.isBuffer(prepared.body));
  assert.ok(
    prepared.wireBytes < prepared.rawBytes * 0.2,
    `expected >80% compression, got ${prepared.wireBytes}/${prepared.rawBytes}`,
  );
  const inflated = gunzipSync(prepared.body).toString("utf8");
  assert.equal(inflated, large);
});

test("respects disabled flag and existing Content-Encoding header", () => {
  const large = makeScorePayload(400);

  const disabled = prepareBackendRequestPayload(
    large,
    { "Content-Type": "application/json" },
    { enabled: false },
  );
  assert.equal(disabled.compressed, false);
  assert.equal(disabled.headers["Content-Encoding"], undefined);

  const alreadyEncoded = prepareBackendRequestPayload(large, {
    "Content-Type": "application/json",
    "content-encoding": "br",
  });
  assert.equal(alreadyEncoded.compressed, false);
  assert.equal(alreadyEncoded.headers["content-encoding"], "br");
});

test("Express json({ inflate: true }) transparently inflates gzipped worker uploads", async () => {
  const app = express();
  app.use(express.json({ limit: "100mb", inflate: true }));
  let receivedEncoding: string | undefined;
  let receivedBody: unknown;
  app.patch("/workers/dxnet/jobs/job-1", (req, res) => {
    receivedEncoding = req.headers["content-encoding"];
    receivedBody = req.body;
    res.json({ ok: true, count: (req.body as { scores: unknown[] }).scores.length });
  });

  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const large = makeScorePayload(500);
    const prepared = prepareBackendRequestPayload(large, {
      "Content-Type": "application/json",
    });
    assert.equal(prepared.compressed, true);

    const res = await undiciFetch(
      `http://127.0.0.1:${addr.port}/workers/dxnet/jobs/job-1`,
      {
        method: "PATCH",
        headers: prepared.headers,
        body: prepared.body as Buffer,
      },
    );
    assert.equal(res.status, 200);
    const json = (await res.json()) as { ok: boolean; count: number };
    assert.equal(json.ok, true);
    assert.equal(json.count, 500);
    assert.equal(receivedEncoding, "gzip");
    assert.equal(
      ((receivedBody as { scores: unknown[] }).scores).length,
      500,
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
