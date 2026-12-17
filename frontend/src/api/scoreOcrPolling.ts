import type {
  OcrBatchRecognitionResponse,
  OcrJobCreatedResponse,
  OcrJobDetailResponse,
  OcrJobStatus,
} from "@maimai-score-hub/shared";

export const DEFAULT_POLL_INTERVAL_MS = 700;
export const MAX_CONSECUTIVE_POLL_ERRORS = 5;
export const MAX_POLL_DURATION_MS = 210_000;

export type OcrRecognitionProgress = {
  status: OcrJobStatus;
  completedImages: number;
  totalImages: number;
};

export class ScoreOcrApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "ScoreOcrApiError";
    this.status = status;
  }
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException("Aborted", "AbortError"));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function isRetryablePollError(error: unknown): boolean {
  if (error instanceof DOMException && error.name === "AbortError") {
    return false;
  }
  if (error instanceof ScoreOcrApiError) {
    return error.status === 502 || error.status === 503 || error.status === 504;
  }
  return true;
}

export async function runScoreOcrPolling(input: {
  createJob: () => Promise<OcrJobCreatedResponse>;
  getJob: (jobId: string) => Promise<OcrJobDetailResponse>;
  signal?: AbortSignal;
  onProgress?: (progress: OcrRecognitionProgress) => void;
  pollIntervalMs?: number;
  maxPollDurationMs?: number;
}): Promise<OcrBatchRecognitionResponse> {
  const created = await input.createJob();
  input.onProgress?.({
    status: created.status,
    completedImages: created.completedImages,
    totalImages: created.totalImages,
  });

  const pollIntervalMs = input.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const deadline =
    Date.now() + (input.maxPollDurationMs ?? MAX_POLL_DURATION_MS);
  let consecutiveErrors = 0;

  while (Date.now() < deadline) {
    await sleepWithSignal(pollIntervalMs, input.signal);
    let detail: OcrJobDetailResponse;
    try {
      detail = await input.getJob(created.jobId);
      consecutiveErrors = 0;
    } catch (error) {
      consecutiveErrors += 1;
      if (
        !isRetryablePollError(error) ||
        consecutiveErrors >= MAX_CONSECUTIVE_POLL_ERRORS
      ) {
        throw error;
      }
      continue;
    }

    input.onProgress?.({
      status: detail.status,
      completedImages: detail.completedImages,
      totalImages: detail.totalImages,
    });

    if (detail.status === "completed") {
      return { results: detail.results };
    }
    if (detail.status === "failed") {
      throw new ScoreOcrApiError(502, detail.error || "成绩图识别失败");
    }
  }

  throw new ScoreOcrApiError(504, "成绩图识别超时，请稍后重试");
}
