import assert from "node:assert/strict";
import test from "node:test";

import {
  buildDxnetNatsConnectionOptions,
  getDxnetLaneConcurrency,
} from "../common/nats.ts";

test("DXNet queues use the 8/16/4 concurrency defaults", () => {
  const names = [
    "DXNET_LANE_INTERACTIVE_CONCURRENCY",
    "DXNET_LANE_USER_SYNC_CONCURRENCY",
    "DXNET_LANE_BACKGROUND_CONCURRENCY",
  ] as const;
  const previous = names.map((name) => process.env[name]);
  try {
    for (const name of names) delete process.env[name];
    assert.equal(getDxnetLaneConcurrency("interactive"), 8);
    assert.equal(getDxnetLaneConcurrency("user_sync"), 16);
    assert.equal(getDxnetLaneConcurrency("background"), 4);
  } finally {
    names.forEach((name, index) => {
      const value = previous[index];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    });
  }
});

test("buildDxnetNatsConnectionOptions configures TLS and token cleanly", () => {
  const keys = [
    "NATS_URL",
    "NATS_TOKEN",
    "NATS_TLS_ENABLED",
    "NATS_TLS_SERVERNAME",
    "WORKER_ID",
  ] as const;
  const prev = keys.map((k) => process.env[k]);
  try {
    process.env.NATS_URL = "tls://api.maiscorehub.bakapiano.com:4222";
    process.env.NATS_TOKEN = "test-secret-token";
    process.env.NATS_TLS_ENABLED = "true";
    process.env.NATS_TLS_SERVERNAME = "api.maiscorehub.bakapiano.com";
    process.env.WORKER_ID = "dxnet-worker-test";

    const opts = buildDxnetNatsConnectionOptions();
    assert.deepEqual(opts.servers, [
      "tls://api.maiscorehub.bakapiano.com:4222",
    ]);
    assert.equal(opts.token, "test-secret-token");
    assert.equal(opts.name, "dxnet-worker-test");
    assert.equal(opts.maxReconnectAttempts, -1);
    assert.ok(opts.tls);
  } finally {
    keys.forEach((k, i) => {
      if (prev[i] === undefined) delete process.env[k];
      else process.env[k] = prev[i];
    });
  }
});
