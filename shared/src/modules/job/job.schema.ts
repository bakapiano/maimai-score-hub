import { z } from "zod";

export const DXNET_ALL_DIFFICULTIES = [0, 1, 2, 3, 4, 10] as const;
export const DXNET_DEFAULT_DIFFICULTIES = [2, 3, 4, 10] as const;
export type DxnetDifficulty = (typeof DXNET_ALL_DIFFICULTIES)[number];

export const JobStatusSchema = z.enum([
  "queued",
  "processing",
  "completed",
  "failed",
  "canceled",
]);

export const JobStageSchema = z.enum([
  "send_request",
  "wait_acceptance",
  "wait_user_request",
  "accept_request",
  "update_score",
  "get_full_friend_list",
]);

export const JobTypeSchema = z.enum([
  "send_friend_request",
  "accept_friend_request",
  "update_score",
  "get_full_friend_list",
]);

export const ScoreFetchTargetSchema = z.object({
  /** Chart-specific catalog id (`MusicEntity.charts[].cid`). */
  musicId: z.string().min(1),
  title: z.string(),
  type: z.enum(["standard", "dx", "utage"]),
  category: z.string(),
  diff: z.number().int().min(0).max(10),
  genre: z.number().int().nullable(),
  level: z.number().int().min(1).max(23).nullable(),
});

export const DxnetJobSourceSchema = z.enum([
  "user_interaction",
  "user_sync",
  "qr_login",
  "cabinet_binding",
  "auto_update",
  "maintenance",
]);

export const DxnetExecutionLaneSchema = z.enum([
  "interactive",
  "user_sync",
  "background",
]);

export const DxnetAssignmentModeSchema = z.enum(["claim", "pinned"]);
export const DxnetDeliveryModeSchema = z.enum(["shared", "pinned"]);

export const DxnetJobRoutingSchema = z.object({
  version: z.literal(2),
  deliveryEpoch: z.number().int().positive(),
  source: DxnetJobSourceSchema,
  lane: DxnetExecutionLaneSchema,
  assignmentMode: DxnetAssignmentModeSchema,
  deliveryMode: DxnetDeliveryModeSchema,
});

export const DxnetExecutionRequestSchema = z.object({
  deliveryEpoch: z.number().int().positive(),
  attemptsStarted: z.number().int().positive(),
  queueName: z.string().min(1),
  workerId: z.string().min(1),
});

export const DxnetExecutionSchema = DxnetExecutionRequestSchema.omit({
  queueName: true,
}).extend({
  startedAt: z.string(),
});

export const CabinetFriendshipStatusSchema = z.enum([
  "not_required",
  "pending",
  "running",
  "ready",
  "uncertain",
  "failed",
]);

export const DxnetJobErrorCodeSchema = z.enum([
  "cabinet_bot_unavailable",
  "cabinet_friend_limit_reached",
  "cabinet_friendship_failed",
  "cabinet_friendship_unconfirmed",
  "job_deadline_exceeded",
  "upstream_maintenance",
]);

export const ScoreProgressSchema = z.object({
  completedDiffs: z.array(z.number().int().min(0).max(14)),
  totalDiffs: z.number().int().min(0),
});

const JobResponseBaseSchema = z.object({
  id: z.string(),
  jobType: JobTypeSchema,
  priority: z.number().int().min(0).max(4).optional(),
  botUserFriendCode: z.string().nullable().optional(),
  friendRequestSentAt: z.string().nullable().optional(),
  friendRequestWaitStartedAt: z.string().nullable().optional(),
  status: JobStatusSchema,
  stage: JobStageSchema,
  profile: z.unknown().optional(),
  error: z.string().nullable().optional(),
  errorCode: DxnetJobErrorCodeSchema.nullable().optional(),
  scoreProgress: ScoreProgressSchema.nullable().optional(),
  updateScoreDuration: z.number().nullable().optional(),
  diffsToScrape: z.array(z.number().int()).nullable().optional(),
  musicIds: z.array(z.string()).nullable().optional(),
  scoreFetchTargets: z.array(ScoreFetchTargetSchema).nullable().optional(),
  fcfsOnly: z.boolean().optional(),
  context: z.record(z.unknown()).nullable().optional(),
  runAt: z.string().nullable().optional(),
  deadlineAt: z.string().nullable().optional(),
  cabinetFriendshipStatus: CabinetFriendshipStatusSchema.optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

/** Public `/me` shape. A user job always has a concrete friend code. */
export const PublicJobResponseSchema = JobResponseBaseSchema.extend({
  friendCode: z.string().min(1),
});

/** Worker shape additionally exposes routing/fencing state and internal null FC. */
export const WorkerJobResponseSchema = JobResponseBaseSchema.extend({
  friendCode: z.string().nullable(),
  result: z.unknown().optional(),
  routing: DxnetJobRoutingSchema.nullable().optional(),
  execution: DxnetExecutionSchema.nullable().optional(),
});

/** Default public response alias. */
export const JobResponseSchema = PublicJobResponseSchema;

export const JobCreateBodySchema = z
  .object({
    jobType: z
      .enum(["update_score", "send_friend_request"])
      .optional()
      .default("update_score"),
    /**
     * Optional proof from a just-completed send_friend_request job. This lets the
     * frontend immediately start update_score even before the next bot friend
     * snapshot heartbeat lands.
     */
    friendshipJobId: z.string().optional(),
    /** Chart-specific ids such as `100_3`; present means targeted fetching. */
    musicIds: z.array(z.string().min(1)).min(1).max(6000).optional(),
    /** Fetch one Friend VS score type and merge only FC/FS fields. */
    fcfsOnly: z.boolean().optional(),
    /** Difficulty-scoped full-score fetching; omitted defaults to 2/3/4/10. */
    diffsToScrape: z
      .array(
        z.union([
          z.literal(0),
          z.literal(1),
          z.literal(2),
          z.literal(3),
          z.literal(4),
          z.literal(10),
        ]),
      )
      .min(1)
      .max(6)
      .optional(),
  })
  .superRefine((body, ctx) => {
    if (body.musicIds && body.diffsToScrape) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["diffsToScrape"],
        message: "diffsToScrape and musicIds are mutually exclusive",
      });
    }
  });

export const JobCreateResponseSchema = z.object({
  jobId: z.string(),
  job: JobResponseSchema,
});

export const JobByFriendCodeActiveResponseSchema = z.object({
  job: JobResponseSchema.nullable(),
});

export const JobFriendshipStatusResponseSchema = z.object({
  isFriend: z.boolean(),
  hasCabinetUserId: z.boolean(),
  botFriendCode: z.string().nullable(),
  recommendedBotFriendCode: z.string().nullable(),
  availableBotCount: z.number().int().nonnegative(),
  friendsUpdatedAt: z.string().nullable(),
  checkedAt: z.string(),
});

export const JobVerifyResponseSchema = z.object({
  job: JobResponseSchema,
});

export const JobPatchBodySchema = z.object({
  botUserFriendCode: z.string().nullable().optional(),
  status: JobStatusSchema.optional(),
  stage: JobStageSchema.optional(),
  result: z.unknown().optional(),
  profile: z.unknown().optional(),
  error: z.string().nullable().optional(),
  errorCode: DxnetJobErrorCodeSchema.nullable().optional(),
  friendRequestSentAt: z.string().nullable().optional(),
  friendRequestWaitStartedAt: z.string().nullable().optional(),
  runAt: z.string().nullable().optional(),
  updatedAt: z.string().optional(),
  scoreProgress: ScoreProgressSchema.nullable().optional(),
  addCompletedDiff: z.number().int().min(0).max(14).optional(),
  updateScoreDuration: z.number().nullable().optional(),
  execution: DxnetExecutionRequestSchema,
});

export const PrepareCabinetFriendshipBodySchema = z.object({
  execution: DxnetExecutionRequestSchema.omit({ queueName: true }),
  /**
   * When true, forces re-running addRival even if cabinetFriendship.status is
   * currently `not_required` or `ready` (bad-connection self-heal on DXNet).
   */
  force: z.boolean().optional(),
});

export const PrepareCabinetFriendshipResponseSchema = z.object({
  status: CabinetFriendshipStatusSchema,
});

export const ObservedBotFriendSchema = z.object({
  friendCode: z.string().min(1),
  userName: z.string().nullable().optional(),
});

export const ClaimFriendshipEvictionsBodySchema = z.object({
  observedFriends: z.array(ObservedBotFriendSchema),
  softLimit: z.number().int().min(1).max(100).optional(),
});

export const ClaimFriendshipEvictionsResponseSchema = z.object({
  evictFriendCodes: z.array(z.string()),
});

export const CompleteFriendshipEvictionBodySchema = z.object({
  friendCode: z.string().min(1),
  succeeded: z.boolean(),
});

export const AcquireFriendScanFreezeBodySchema = z.object({
  holderId: z.string().min(1).max(128),
  ttlMs: z.number().int().min(1000).max(30000).optional(),
  waitTimeoutMs: z.number().int().min(0).max(30000).optional(),
  drainTimeoutMs: z.number().int().min(0).max(10000).optional(),
});

export const AcquireFriendScanFreezeResponseSchema = z.object({
  acquired: z.boolean(),
  drained: z.boolean(),
  inFlightRemaining: z.number().int().nonnegative(),
});

export const ReleaseFriendScanFreezeBodySchema = z.object({
  holderId: z.string().min(1).max(128),
});

export const ReleaseFriendScanFreezeResponseSchema = z.object({
  released: z.boolean(),
});

export const CompleteFriendshipEvictionResponseSchema = z.object({
  ok: z.boolean(),
});

export const DxnetWorkerMutationErrorSchema = z.object({
  code: z.enum([
    "stale_execution",
    "bot_ineligible",
    "invalid_route",
    "job_terminal",
    "bot_assignment_busy",
  ]),
  reason: z
    .enum([
      "heartbeat",
      "allowlist",
      "cabinet_binding",
      "snapshot_stale",
      "capacity",
    ])
    .optional(),
  message: z.string().optional(),
});

export const JobRecentStatsSchema = z.object({
  totalCount: z.number().int().nonnegative(),
  completedCount: z.number().int().nonnegative(),
  failedCount: z.number().int().nonnegative(),
  successRate: z.number(),
  avgDuration: z.number().nullable(),
});

export type JobStatus = z.infer<typeof JobStatusSchema>;
export type JobStage = z.infer<typeof JobStageSchema>;
export type JobType = z.infer<typeof JobTypeSchema>;
export type DxnetJobSource = z.infer<typeof DxnetJobSourceSchema>;
export type DxnetExecutionLane = z.infer<typeof DxnetExecutionLaneSchema>;
export type DxnetAssignmentMode = z.infer<typeof DxnetAssignmentModeSchema>;
export type DxnetDeliveryMode = z.infer<typeof DxnetDeliveryModeSchema>;
export type DxnetJobRouting = z.infer<typeof DxnetJobRoutingSchema>;
export type DxnetExecutionRequest = z.infer<typeof DxnetExecutionRequestSchema>;
export type DxnetExecution = z.infer<typeof DxnetExecutionSchema>;
export type CabinetFriendshipStatus = z.infer<
  typeof CabinetFriendshipStatusSchema
>;
export type DxnetJobErrorCode = z.infer<typeof DxnetJobErrorCodeSchema>;
export type ScoreProgress = z.infer<typeof ScoreProgressSchema>;
export type ScoreFetchTarget = z.infer<typeof ScoreFetchTargetSchema>;
export type JobResponse = z.infer<typeof JobResponseSchema>;
export type PublicJobResponse = z.infer<typeof PublicJobResponseSchema>;
export type WorkerJobResponse = z.infer<typeof WorkerJobResponseSchema>;
export type JobCreateBody = z.infer<typeof JobCreateBodySchema>;
export type JobCreateResponse = z.infer<typeof JobCreateResponseSchema>;
export type JobFriendshipStatusResponse = z.infer<
  typeof JobFriendshipStatusResponseSchema
>;
export type JobVerifyResponse = z.infer<typeof JobVerifyResponseSchema>;
export type JobPatchBody = z.infer<typeof JobPatchBodySchema>;
export type PrepareCabinetFriendshipBody = z.infer<
  typeof PrepareCabinetFriendshipBodySchema
>;
export type ObservedBotFriend = z.infer<typeof ObservedBotFriendSchema>;
export type ClaimFriendshipEvictionsBody = z.infer<
  typeof ClaimFriendshipEvictionsBodySchema
>;
export type ClaimFriendshipEvictionsResponse = z.infer<
  typeof ClaimFriendshipEvictionsResponseSchema
>;
export type CompleteFriendshipEvictionBody = z.infer<
  typeof CompleteFriendshipEvictionBodySchema
>;
export type CompleteFriendshipEvictionResponse = z.infer<
  typeof CompleteFriendshipEvictionResponseSchema
>;
export type AcquireFriendScanFreezeBody = z.infer<
  typeof AcquireFriendScanFreezeBodySchema
>;
export type AcquireFriendScanFreezeResponse = z.infer<
  typeof AcquireFriendScanFreezeResponseSchema
>;
export type ReleaseFriendScanFreezeBody = z.infer<
  typeof ReleaseFriendScanFreezeBodySchema
>;
export type ReleaseFriendScanFreezeResponse = z.infer<
  typeof ReleaseFriendScanFreezeResponseSchema
>;
export type JobRecentStats = z.infer<typeof JobRecentStatsSchema>;
