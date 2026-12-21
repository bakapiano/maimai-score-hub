import {
  ManualScoreUpdateResponseSchema,
  OCR_DIRECT_UPLOAD_MAX_BYTES,
  OcrJobCreatedResponseSchema,
  OcrJobDetailResponseSchema,
  OcrUploadGrantResponseSchema,
  type ManualScoreUpdateItem,
  type ManualScoreUpdateResponse,
  type OcrBatchRecognitionResponse,
  type OcrJobCreatedResponse,
  type OcrJobDetailResponse,
  type OcrUploadGrantItem,
} from "@maimai-score-hub/shared";

import { apiUrl } from "./baseUrl";
import {
  runScoreOcrPolling,
  ScoreOcrApiError,
  type OcrRecognitionProgress,
} from "./scoreOcrPolling";

export { ScoreOcrApiError, type OcrRecognitionProgress };

const OSS_UPLOAD_CONCURRENCY = 4;
const ALLOWED_OCR_MIME = new Set(["image/jpeg", "image/png", "image/webp"]);

async function readJson(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) {
    return null;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ScoreOcrApiError(response.status, "服务器返回了无法解析的响应");
  }
}

function errorMessage(payload: unknown, fallback: string): string {
  if (!payload || typeof payload !== "object") {
    return fallback;
  }
  const body = payload as { message?: unknown; detail?: unknown };
  if (typeof body.message === "string") {
    return body.message;
  }
  if (typeof body.detail === "string") {
    return body.detail;
  }
  return fallback;
}

function resolveFileMime(file: File): "image/jpeg" | "image/png" | "image/webp" {
  if (ALLOWED_OCR_MIME.has(file.type)) {
    return file.type as "image/jpeg" | "image/png" | "image/webp";
  }
  return "image/jpeg";
}

async function uploadSingleFileToOss(
  grant: OcrUploadGrantItem,
  file: File,
  signal?: AbortSignal,
): Promise<void> {
  const form = new FormData();
  for (const [key, value] of Object.entries(grant.fields)) {
    form.append(key, value);
  }
  // Aliyun OSS PostObject requires `file` to be the final form field.
  form.append("file", file, file.name);
  const res = await fetch(grant.uploadUrl, {
    method: "POST",
    body: form,
    signal,
  });
  if (!res.ok) {
    throw new ScoreOcrApiError(
      res.status,
      `图片直传失败 (HTTP ${res.status})`,
    );
  }
}

async function tryCreateScoreOcrJobViaOss(input: {
  token: string;
  files: readonly File[];
  signal?: AbortSignal;
}): Promise<OcrJobCreatedResponse | null> {
  if (
    input.files.some(
      (f) => f.size <= 0 || f.size > OCR_DIRECT_UPLOAD_MAX_BYTES,
    )
  ) {
    return null;
  }

  const grantRes = await fetch(apiUrl("/me/ocr/upload-grants"), {
    method: "POST",
    headers: {
      Authorization: `Bearer ${input.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      files: input.files.map((file) => ({
        filename: file.name || "image.jpg",
        contentType: resolveFileMime(file),
        sizeBytes: file.size,
      })),
    }),
    signal: input.signal,
  });

  // Fall back to multipart upload when OSS direct upload is not enabled.
  if (grantRes.status === 404 || grantRes.status === 501) {
    return null;
  }

  const grantPayload = await readJson(grantRes);
  if (!grantRes.ok) {
    throw new ScoreOcrApiError(
      grantRes.status,
      errorMessage(grantPayload, `获取上传凭证失败 (HTTP ${grantRes.status})`),
    );
  }
  const parsedGrants = OcrUploadGrantResponseSchema.safeParse(grantPayload);
  if (!parsedGrants.success) {
    return null;
  }

  const { jobId, grants } = parsedGrants.data;
  let cursor = 0;
  const workerCount = Math.min(OSS_UPLOAD_CONCURRENCY, grants.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < grants.length) {
        const idx = cursor++;
        const grant = grants[idx];
        const file = input.files[grant.index];
        await uploadSingleFileToOss(grant, file, input.signal);
      }
    }),
  );

  const commitRes = await fetch(apiUrl("/me/ocr/jobs/from-oss"), {
    method: "POST",
    headers: {
      Authorization: `Bearer ${input.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      jobId,
      objects: grants.map((g) => ({
        index: g.index,
        filename: g.filename,
        contentType: g.contentType,
        objectKey: g.objectKey,
      })),
    }),
    signal: input.signal,
  });
  const commitPayload = await readJson(commitRes);
  if (!commitRes.ok) {
    throw new ScoreOcrApiError(
      commitRes.status,
      errorMessage(commitPayload, `提交识别任务失败 (HTTP ${commitRes.status})`),
    );
  }
  const parsedJob = OcrJobCreatedResponseSchema.safeParse(commitPayload);
  if (!parsedJob.success) {
    throw new ScoreOcrApiError(commitRes.status, "成绩图识别任务响应格式错误");
  }
  return parsedJob.data;
}

export async function createScoreOcrJob(input: {
  token: string;
  files: readonly File[];
  signal?: AbortSignal;
}): Promise<OcrJobCreatedResponse> {
  const ossJob = await tryCreateScoreOcrJobViaOss(input);
  if (ossJob) {
    return ossJob;
  }

  const form = new FormData();
  input.files.forEach((file) => form.append("images", file, file.name));
  const response = await fetch(apiUrl("/me/ocr/jobs"), {
    method: "POST",
    headers: { Authorization: `Bearer ${input.token}` },
    body: form,
    signal: input.signal,
  });
  const payload = await readJson(response);
  if (!response.ok) {
    throw new ScoreOcrApiError(
      response.status,
      errorMessage(payload, `成绩图识别失败 (HTTP ${response.status})`),
    );
  }
  const parsed = OcrJobCreatedResponseSchema.safeParse(payload);
  if (!parsed.success) {
    throw new ScoreOcrApiError(response.status, "成绩图识别任务响应格式错误");
  }
  return parsed.data;
}

export async function getScoreOcrJob(input: {
  token: string;
  jobId: string;
  signal?: AbortSignal;
}): Promise<OcrJobDetailResponse> {
  const response = await fetch(
    apiUrl(`/me/ocr/jobs/${encodeURIComponent(input.jobId)}`),
    {
      method: "GET",
      headers: { Authorization: `Bearer ${input.token}` },
      signal: input.signal,
    },
  );
  const payload = await readJson(response);
  if (!response.ok) {
    throw new ScoreOcrApiError(
      response.status,
      errorMessage(payload, `查询识别进度失败 (HTTP ${response.status})`),
    );
  }
  const parsed = OcrJobDetailResponseSchema.safeParse(payload);
  if (!parsed.success) {
    throw new ScoreOcrApiError(response.status, "成绩图识别进度格式错误");
  }
  return parsed.data;
}

export async function recognizeScoreImages(input: {
  token: string;
  files: readonly File[];
  signal?: AbortSignal;
  onProgress?: (progress: OcrRecognitionProgress) => void;
  pollIntervalMs?: number;
  maxPollDurationMs?: number;
}): Promise<OcrBatchRecognitionResponse> {
  return runScoreOcrPolling({
    createJob: () =>
      createScoreOcrJob({
        token: input.token,
        files: input.files,
        signal: input.signal,
      }),
    getJob: (jobId) =>
      getScoreOcrJob({
        token: input.token,
        jobId,
        signal: input.signal,
      }),
    signal: input.signal,
    onProgress: input.onProgress,
    pollIntervalMs: input.pollIntervalMs,
    maxPollDurationMs: input.maxPollDurationMs,
  });
}

export async function submitRecognizedScores(input: {
  token: string;
  scores: readonly ManualScoreUpdateItem[];
}): Promise<ManualScoreUpdateResponse> {
  const response = await fetch(apiUrl("/me/sync/scores"), {
    method: "POST",
    headers: {
      Authorization: `Bearer ${input.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ scores: input.scores }),
  });
  const payload = await readJson(response);
  if (!response.ok) {
    throw new ScoreOcrApiError(
      response.status,
      errorMessage(payload, `成绩更新失败 (HTTP ${response.status})`),
    );
  }
  const parsed = ManualScoreUpdateResponseSchema.safeParse(payload);
  if (!parsed.success) {
    throw new ScoreOcrApiError(response.status, "成绩更新结果格式错误");
  }
  return parsed.data;
}
