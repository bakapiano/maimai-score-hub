import assert from "node:assert/strict";
import test from "node:test";

import {
  runScoreOcrPolling,
  ScoreOcrApiError,
  type OcrRecognitionProgress,
} from "../src/api/scoreOcrPolling.ts";

const sampleItem = {
  index: 0,
  filename: "score.jpg",
  status: "ok" as const,
  candidates: [
    {
      title: "METATRON",
      confidence: 0.99,
      sources: ["cover" as const, "title" as const],
    },
  ],
  achievement: 100.8039,
  dxScore: 2575,
  difficulty: "master" as const,
  level: "14",
  isDx: false,
  fc: null,
  fs: null,
  error: null,
};

test("runScoreOcrPolling reports progress and returns final results", async () => {
  const progressEvents: OcrRecognitionProgress[] = [];
  let pollCount = 0;

  const result = await runScoreOcrPolling({
    createJob: async () => ({
      jobId: "job-1",
      status: "queued",
      totalImages: 2,
      completedImages: 0,
      createdAt: "2026-12-17T08:00:00.000Z",
    }),
    getJob: async (jobId) => {
      assert.equal(jobId, "job-1");
      pollCount += 1;
      if (pollCount === 1) {
        return {
          jobId,
          status: "processing",
          totalImages: 2,
          completedImages: 1,
          results: [sampleItem],
          createdAt: "2026-12-17T08:00:00.000Z",
          updatedAt: "2026-12-17T08:00:01.000Z",
          completedAt: null,
        };
      }
      return {
        jobId,
        status: "completed",
        totalImages: 2,
        completedImages: 2,
        results: [sampleItem, { ...sampleItem, index: 1, filename: "b.jpg" }],
        createdAt: "2026-12-17T08:00:00.000Z",
        updatedAt: "2026-12-17T08:00:02.000Z",
        completedAt: "2026-12-17T08:00:02.000Z",
      };
    },
    onProgress: (p) => progressEvents.push(p),
    pollIntervalMs: 5,
  });

  assert.equal(result.results.length, 2);
  assert.deepEqual(progressEvents, [
    { status: "queued", completedImages: 0, totalImages: 2 },
    { status: "processing", completedImages: 1, totalImages: 2 },
    { status: "completed", completedImages: 2, totalImages: 2 },
  ]);
});

test("runScoreOcrPolling retries transient 502 poll errors and surfaces job failure", async () => {
  let pollCount = 0;
  await assert.rejects(
    () =>
      runScoreOcrPolling({
        createJob: async () => ({
          jobId: "job-2",
          status: "queued",
          totalImages: 1,
          completedImages: 0,
          createdAt: "2026-12-17T08:00:00.000Z",
        }),
        getJob: async (jobId) => {
          pollCount += 1;
          if (pollCount === 1) {
            throw new ScoreOcrApiError(502, "transient");
          }
          return {
            jobId,
            status: "failed",
            totalImages: 1,
            completedImages: 0,
            results: [],
            error: "OCR recognition timed out",
            createdAt: "2026-12-17T08:00:00.000Z",
            updatedAt: "2026-12-17T08:00:01.000Z",
            completedAt: "2026-12-17T08:00:01.000Z",
          };
        },
        pollIntervalMs: 5,
      }),
    (err: unknown) =>
      err instanceof ScoreOcrApiError &&
      err.message === "OCR recognition timed out",
  );
  assert.equal(pollCount, 2);
});

test("runScoreOcrPolling stops promptly when aborted", async () => {
  const controller = new AbortController();
  const promise = runScoreOcrPolling({
    createJob: async () => ({
      jobId: "job-3",
      status: "queued",
      totalImages: 1,
      completedImages: 0,
      createdAt: "2026-12-17T08:00:00.000Z",
    }),
    getJob: async () => {
      throw new Error("should not be called");
    },
    signal: controller.signal,
    pollIntervalMs: 5_000,
  });

  setTimeout(() => controller.abort(), 15);
  await assert.rejects(() => promise, { name: "AbortError" });
});
