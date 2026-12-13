import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { connect, StringCodec } from "nats";
import {
  DXNET_JETSTREAM_STREAM,
  getDxnetPinnedSubject,
  getDxnetSharedSubject,
} from "@maimai-score-hub/shared";

import {
  DxnetQueueFleet,
  type DxnetQueueDelivery,
} from "../worker/runtime/queue-fleet.ts";

const sc = StringCodec();

function findNatsServerBinary(): string | null {
  const candidates = [
    process.env.NATS_SERVER_BIN,
    path.resolve(process.cwd(), "../.local-dev/tools/nats/nats-server.exe"),
    path.resolve(
      process.cwd(),
      "../../../.local-dev/tools/nats/nats-server.exe",
    ),
  ].filter((p): p is string => Boolean(p));
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

async function allocatePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close(() => {
        if (addr && typeof addr === "object") resolve(addr.port);
        else reject(new Error("failed to allocate port"));
      });
    });
  });
}

async function waitUntil(
  predicate: () => boolean,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`condition not met within ${timeoutMs}ms`);
}

test("DxnetQueueFleet consumes shared/pinned lanes, respects pauseShared, and supports delay/ack on real NATS JetStream", async (t) => {
  const bin = findNatsServerBinary();
  if (!bin) {
    t.skip("local nats-server binary not present");
    return;
  }

  const port = await allocatePort();
  const storeDir = mkdtempSync(path.join(tmpdir(), "msh-dxnet-js-test-"));
  const proc = spawn(bin, ["-a", "127.0.0.1", "-p", String(port), "-js", "-sd", storeDir], {
    stdio: "ignore",
  });

  const prevUrl = process.env.NATS_URL;
  const prevToken = process.env.NATS_TOKEN;
  const prevTls = process.env.NATS_TLS_ENABLED;

  try {
    // Wait for NATS server to accept connections.
    let nc: Awaited<ReturnType<typeof connect>> | null = null;
    for (let i = 0; i < 40; i++) {
      try {
        nc = await connect({ servers: `nats://127.0.0.1:${port}`, timeout: 500 });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    assert.ok(nc, "failed to connect to local test nats-server");

    process.env.NATS_URL = `nats://127.0.0.1:${port}`;
    delete process.env.NATS_TOKEN;
    process.env.NATS_TLS_ENABLED = "false";

    const received: Array<{ queue: string; jobId: string; attempt: number }> =
      [];
    const fleet = new DxnetQueueFleet(
      async (delivery: DxnetQueueDelivery) => {
        received.push({
          queue: delivery.queueName,
          jobId: delivery.data.jobId,
          attempt: delivery.attemptsStarted,
        });
        if (
          delivery.data.jobId === "job-delay" &&
          delivery.attemptsStarted === 1
        ) {
          delivery.delay(Date.now() + 150);
          return;
        }
        delivery.ack();
      },
      () => {},
    );

    try {
      await fleet.syncBot("848172199864100");
      await waitUntil(() => fleet.getReadyQueues().length === 6, 8_000);

      const js = nc.jetstream();
      // 1. Pinned interactive delivery + shared user_sync delayed redelivery.
      await js.publish(
        getDxnetPinnedSubject("848172199864100", "interactive"),
        sc.encode(JSON.stringify({ jobId: "job-pinned", deliveryEpoch: 1 })),
        { msgID: "job-pinned-e1" },
      );
      await js.publish(
        getDxnetSharedSubject("user_sync"),
        sc.encode(JSON.stringify({ jobId: "job-delay", deliveryEpoch: 1 })),
        { msgID: "job-delay-e1" },
      );

      await waitUntil(
        () =>
          received.some((r) => r.jobId === "job-pinned") &&
          received.filter((r) => r.jobId === "job-delay").length >= 2,
        8_000,
      );

      // 2. Verify WorkQueue stream deleted acked messages immediately.
      const jsm = await nc.jetstreamManager();
      const info = await jsm.streams.info(DXNET_JETSTREAM_STREAM);
      assert.equal(info.state.messages, 0);

      // 3. Verify pauseShared holds shared messages while pinned still flows, then resumeShared drains.
      await fleet.pauseShared();
      await js.publish(
        getDxnetSharedSubject("background"),
        sc.encode(JSON.stringify({ jobId: "job-paused-shared", deliveryEpoch: 1 })),
        { msgID: "job-paused-shared-e1" },
      );
      await js.publish(
        getDxnetPinnedSubject("848172199864100", "background"),
        sc.encode(JSON.stringify({ jobId: "job-pinned-while-paused", deliveryEpoch: 1 })),
        { msgID: "job-pinned-while-paused-e1" },
      );
      await waitUntil(
        () => received.some((r) => r.jobId === "job-pinned-while-paused"),
        5_000,
      );
      assert.equal(
        received.some((r) => r.jobId === "job-paused-shared"),
        false,
      );

      await fleet.resumeShared();
      await waitUntil(
        () => received.some((r) => r.jobId === "job-paused-shared"),
        5_000,
      );
    } finally {
      await fleet.close(true);
      await nc.close();
    }
  } finally {
    if (prevUrl === undefined) delete process.env.NATS_URL;
    else process.env.NATS_URL = prevUrl;
    if (prevToken === undefined) delete process.env.NATS_TOKEN;
    else process.env.NATS_TOKEN = prevToken;
    if (prevTls === undefined) delete process.env.NATS_TLS_ENABLED;
    else process.env.NATS_TLS_ENABLED = prevTls;
    proc.kill();
    rmSync(storeDir, { recursive: true, force: true });
  }
});
