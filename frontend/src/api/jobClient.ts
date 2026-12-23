import { initClient } from "@ts-rest/core";
import * as sharedContract from "@maimai-score-hub/shared";
import {
  type JobCreateBody,
  type JobCreateResponse,
  type JobFriendshipStatusResponse,
  type JobResponse,
  type JobVerifyResponse,
} from "@maimai-score-hub/shared";
import { API_BASE_URL } from "./baseUrl";
import { formatUserFacingError } from "../utils/errorMessages";

const { jobContract } = sharedContract;

const client = initClient(jobContract, {
  baseUrl: API_BASE_URL,
});

export class JobApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly recommendedBotFriendCode?: string | null;

  constructor(
    message: string,
    status: number,
    code?: string,
    recommendedBotFriendCode?: string | null,
  ) {
    super(message);
    this.name = "JobApiError";
    this.status = status;
    this.code = code;
    this.recommendedBotFriendCode = recommendedBotFriendCode;
  }
}

function toJobApiError(response: { status: number; body?: unknown }) {
  const body = response.body as
    | {
        code?: string;
        message?: string | string[];
        recommendedBotFriendCode?: string | null;
      }
    | undefined;
  const rawMessage = Array.isArray(body?.message)
    ? body.message.join(", ")
    : body?.message;
  const message = formatUserFacingError(rawMessage, {
    status: response.status,
  });
  return new JobApiError(
    message,
    response.status,
    body?.code,
    body?.recommendedBotFriendCode,
  );
}

export async function createJob(
  body: JobCreateBody,
  authToken: string,
): Promise<JobCreateResponse> {
  const response = await client.create({
    body,
    headers: { authorization: `Bearer ${authToken}` },
  });
  if (response.status !== 201) {
    throw toJobApiError(response);
  }
  return response.body;
}

export async function getFriendshipStatus(
  authToken: string,
): Promise<JobFriendshipStatusResponse> {
  const response = await client.getFriendshipStatus({
    headers: { authorization: `Bearer ${authToken}` },
  });
  if (response.status !== 200) {
    throw toJobApiError(response);
  }
  return response.body;
}

export async function getJobById(
  jobId: string,
  authToken: string,
  signal?: AbortSignal,
): Promise<JobResponse> {
  const response = await client.getById({
    params: { jobId },
    headers: { authorization: `Bearer ${authToken}` },
    fetchOptions: { signal },
  });
  if (response.status !== 200) {
    throw toJobApiError(response);
  }
  return response.body;
}

export async function getActiveJobByFriendCode(
  _friendCode: string,
  authToken: string,
): Promise<{ job: JobResponse | null }> {
  const response = await client.getActiveByFriendCode({
    headers: { authorization: `Bearer ${authToken}` },
  });

  if (response.status !== 200) {
    throw toJobApiError(response);
  }

  return response.body;
}

export async function verifyJob(
  jobId: string,
  authToken: string,
): Promise<JobVerifyResponse> {
  const response = await client.verify({
    params: { jobId },
    headers: { authorization: `Bearer ${authToken}` },
  });

  if (response.status !== 200) {
    throw toJobApiError(response);
  }

  return response.body;
}
