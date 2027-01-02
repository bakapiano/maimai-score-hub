import {
  TempCacheBodySchema,
  TempCacheResponseSchema,
} from "./job-extra.schema";
import {
  ClaimFriendshipEvictionsBodySchema,
  ClaimFriendshipEvictionsResponseSchema,
  CompleteFriendshipEvictionBodySchema,
  CompleteFriendshipEvictionResponseSchema,
  AcquireFriendScanFreezeBodySchema,
  AcquireFriendScanFreezeResponseSchema,
  ReleaseFriendScanFreezeBodySchema,
  ReleaseFriendScanFreezeResponseSchema,
  JobByFriendCodeActiveResponseSchema,
  JobCreateBodySchema,
  JobCreateResponseSchema,
  JobFriendshipStatusResponseSchema,
  JobPatchBodySchema,
  JobResponseSchema,
  WorkerJobResponseSchema,
  DxnetWorkerMutationErrorSchema,
  PrepareCabinetFriendshipBodySchema,
  PrepareCabinetFriendshipResponseSchema,
  JobVerifyResponseSchema,
} from "./job.schema";

import { initContract } from "@ts-rest/core";
import { z } from "zod";

const c = initContract();

export const jobContract = c.router({
  create: {
    method: "POST",
    path: "/me/dxnet-jobs",
    headers: z.object({ authorization: z.string() }),
    body: JobCreateBodySchema,
    responses: {
      201: JobCreateResponseSchema,
      400: z.object({
        code: z.string().optional(),
        message: z.union([z.string(), z.array(z.string())]).optional(),
        recommendedBotFriendCode: z.string().nullable().optional(),
      }),
      503: z.object({
        code: z.literal("bot_assignment_busy"),
        message: z.string().optional(),
      }),
    },
  },
  getById: {
    method: "GET",
    path: "/me/dxnet-jobs/:jobId",
    headers: z.object({ authorization: z.string() }),
    pathParams: z.object({ jobId: z.string() }),
    responses: {
      200: JobResponseSchema,
    },
  },
  getActiveByFriendCode: {
    method: "GET",
    path: "/me/dxnet-jobs/active",
    headers: z.object({ authorization: z.string() }),
    responses: {
      200: JobByFriendCodeActiveResponseSchema,
    },
  },
  getFriendshipStatus: {
    method: "GET",
    path: "/me/dxnet-jobs/friendship",
    headers: z.object({ authorization: z.string() }),
    responses: {
      200: JobFriendshipStatusResponseSchema,
    },
  },
  verify: {
    method: "POST",
    path: "/me/dxnet-jobs/:jobId/verify",
    headers: z.object({ authorization: z.string() }),
    pathParams: z.object({ jobId: z.string() }),
    body: z.undefined(),
    responses: {
      200: JobVerifyResponseSchema,
    },
  },
  getWorkerJob: {
    method: "GET",
    path: "/workers/dxnet/jobs/:jobId",
    pathParams: z.object({ jobId: z.string() }),
    responses: {
      200: WorkerJobResponseSchema,
    },
  },
  prepareCabinetFriendship: {
    method: "POST",
    path: "/workers/dxnet/jobs/:jobId/prepare-cabinet-friendship",
    pathParams: z.object({ jobId: z.string() }),
    body: PrepareCabinetFriendshipBodySchema,
    responses: {
      200: PrepareCabinetFriendshipResponseSchema,
      409: DxnetWorkerMutationErrorSchema,
      410: DxnetWorkerMutationErrorSchema,
      503: DxnetWorkerMutationErrorSchema,
    },
  },
  patch: {
    method: "PATCH",
    path: "/workers/dxnet/jobs/:jobId",
    pathParams: z.object({ jobId: z.string() }),
    body: JobPatchBodySchema,
    responses: {
      200: WorkerJobResponseSchema,
      409: DxnetWorkerMutationErrorSchema,
      410: DxnetWorkerMutationErrorSchema,
      503: DxnetWorkerMutationErrorSchema,
    },
  },
  getActiveByBot: {
    method: "GET",
    path: "/workers/dxnet/bots/:botUserFriendCode/active-friend-codes",
    pathParams: z.object({ botUserFriendCode: z.string() }),
    responses: {
      200: z.array(z.string()),
    },
  },
  claimFriendshipEvictions: {
    method: "POST",
    path: "/workers/dxnet/bots/:botUserFriendCode/friendships/claim-evictions",
    pathParams: z.object({ botUserFriendCode: z.string() }),
    body: ClaimFriendshipEvictionsBodySchema,
    responses: {
      200: ClaimFriendshipEvictionsResponseSchema,
    },
  },
  completeFriendshipEviction: {
    method: "POST",
    path: "/workers/dxnet/bots/:botUserFriendCode/friendships/complete-eviction",
    pathParams: z.object({ botUserFriendCode: z.string() }),
    body: CompleteFriendshipEvictionBodySchema,
    responses: {
      200: CompleteFriendshipEvictionResponseSchema,
    },
  },
  acquireFriendScanFreeze: {
    method: "POST",
    path: "/workers/dxnet/bots/:botUserFriendCode/friendships/scan-freeze",
    pathParams: z.object({ botUserFriendCode: z.string() }),
    body: AcquireFriendScanFreezeBodySchema,
    responses: {
      200: AcquireFriendScanFreezeResponseSchema,
    },
  },
  releaseFriendScanFreeze: {
    method: "POST",
    path: "/workers/dxnet/bots/:botUserFriendCode/friendships/scan-unfreeze",
    pathParams: z.object({ botUserFriendCode: z.string() }),
    body: ReleaseFriendScanFreezeBodySchema,
    responses: {
      200: ReleaseFriendScanFreezeResponseSchema,
    },
  },
  getTempCache: {
    method: "GET",
    path: "/workers/dxnet/jobs/:jobId/cache/:diff/:type",
    pathParams: z.object({
      jobId: z.string(),
      diff: z.string(),
      type: z.string(),
    }),
    responses: {
      200: TempCacheResponseSchema,
    },
  },
  setTempCache: {
    method: "PUT",
    path: "/workers/dxnet/jobs/:jobId/cache/:diff/:type",
    pathParams: z.object({
      jobId: z.string(),
      diff: z.string(),
      type: z.string(),
    }),
    body: TempCacheBodySchema,
    responses: {
      201: z.object({ success: z.boolean() }),
    },
  },
});
