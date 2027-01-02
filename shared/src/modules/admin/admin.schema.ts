import { z } from "zod";

export const AdminHeaderSchema = z.object({
  "x-api-secret": z.string(),
});

export const BotStatusItemSchema = z
  .object({
    friendCode: z.string(),
    available: z.boolean(),
    friendCount: z.number().int().nonnegative().nullable().optional(),
    friendsUpdatedAt: z.string().nullable().optional(),
    lastReportedAt: z.string().optional(),
    remark: z.string().nullable().optional(),
    cabinetUserId: z.number().int().nullable().optional(),
    workerId: z.string().nullable().optional(),
    revision: z.string().nullable().optional(),
    consumersReady: z.array(z.string()).optional(),
  })
  .passthrough();

export const UpstreamChannelSchema = z.enum(["dxnet", "sdgb"]);
export type UpstreamChannel = z.infer<typeof UpstreamChannelSchema>;

export const UpstreamCircuitStateSchema = z.enum([
  "closed",
  "open",
  "half_open",
  "recovering",
]);
export type UpstreamCircuitState = z.infer<typeof UpstreamCircuitStateSchema>;

export const BotUpstreamHealthSchema = z.object({
  state: z.enum(["ok", "maintenance", "error"]),
  reason: z.string().max(120).optional(),
  observedAt: z.string().datetime().optional(),
});
export type BotUpstreamHealth = z.infer<typeof BotUpstreamHealthSchema>;

export const UpstreamChannelStatusSchema = z.object({
  channel: UpstreamChannelSchema,
  state: UpstreamCircuitStateSchema,
  maintenance: z.boolean(),
  softWindow: z.boolean(),
  allowInteractive: z.boolean(),
  allowBackgroundDispatch: z.boolean(),
  backgroundScale: z.number().min(0).max(1),
  heavyScale: z.number().min(0).max(1),
  reason: z.string().nullable(),
  since: z.string().nullable(),
  retryAfterSec: z.number().int().nonnegative(),
});
export type UpstreamChannelStatus = z.infer<typeof UpstreamChannelStatusSchema>;

export const UpstreamStatusResponseSchema = z.object({
  dxnet: UpstreamChannelStatusSchema,
  sdgb: UpstreamChannelStatusSchema,
  evaluatedAt: z.string(),
});
export type UpstreamStatusResponse = z.infer<
  typeof UpstreamStatusResponseSchema
>;

export const ReportBotStatusBodySchema = z.object({
  bots: z.array(
    z.object({
      friendCode: z.string(),
      available: z.boolean(),
      friendCount: z.number().int().nonnegative().optional(),
      friendsUpdatedAt: z.string().datetime().optional(),
      workerId: z.string().min(1).optional(),
      revision: z.string().min(1).optional(),
      consumersReady: z.array(z.string().min(1)).max(6).optional(),
      upstreamHealth: BotUpstreamHealthSchema.optional(),
      /**
       * Optional rich friend list for the QR-login reverse-mapping
       * feature. Workers populate this on every status tick when the bot
       * cookie is healthy; absent → backend leaves the existing snapshot
       * untouched.
       */
      friends: z
        .array(
          z.object({
            friendCode: z.string(),
            userName: z.string().nullable().optional(),
            rating: z.number().int().nullable().optional(),
            // Profile fields scraped from the friend list block. Backend
            // uses these to populate user.profile for users who joined
            // via QR login and never went through getUserProfile RPC.
            avatarUrl: z.string().nullable().optional(),
            title: z.string().nullable().optional(),
            titleColor: z.string().nullable().optional(),
            ratingBgUrl: z.string().nullable().optional(),
            courseRankUrl: z.string().nullable().optional(),
            classRankUrl: z.string().nullable().optional(),
            awakeningCount: z.number().int().nullable().optional(),
          }),
        )
        .optional(),
    }),
  ),
});

export const UpdateBotRemarkBodySchema = z.object({
  remark: z.string().nullable(),
});

export const UpdateBotCabinetUserIdBodySchema = z.object({
  cabinetUserId: z.number().int().positive().nullable(),
});

export const BotDeviceStatusSchema = z.object({
  friendCode: z.string(),
  workerId: z.string().nullable(),
  available: z.boolean(),
  cookieState: z.enum(["valid", "expired", "unknown"]),
  lastReportedAt: z.string().nullable(),
  stale: z.boolean(),
});

export const BotPlayerQrControlStatusSchema = z.enum([
  "idle",
  "requested",
  "processing",
  "completed",
  "failed",
]);

export const BotPlayerQrControlSchema = z.object({
  friendCode: z.string(),
  requested: z.boolean(),
  requestId: z.string().nullable(),
  status: BotPlayerQrControlStatusSchema,
  requestedAt: z.string().nullable(),
  requestExpiresAt: z.string().nullable(),
  processingAt: z.string().nullable(),
  completedAt: z.string().nullable(),
  qrCode: z.string().nullable(),
  qrExpiresAt: z.string().nullable(),
  errorCode: z.string().nullable(),
});

export const UpdateBotPlayerQrControlBodySchema = z
  .object({
    requestId: z.string().uuid(),
    status: z.enum(["processing", "completed", "failed"]),
    qrCode: z.string().min(1).max(1024).optional(),
    qrExpiresAt: z.string().datetime().optional(),
    errorCode: z.string().min(1).max(100).optional(),
  })
  .superRefine((value, context) => {
    if (value.status === "completed" && !value.qrCode) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["qrCode"],
        message: "qrCode is required when status is completed",
      });
    }
    if (value.status === "failed" && !value.errorCode) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["errorCode"],
        message: "errorCode is required when status is failed",
      });
    }
  });

export const DxnetClaimFlowSchema = z.enum(["manual_update", "qr_identity"]);

const DxnetClaimCanaryByFlowSchema = z
  .object({
    manual_update: z.array(z.string()).nullable().optional(),
  })
  .default({});

export const DxnetRoutingControlSchema = z.object({
  epoch: z.number().int().nonnegative(),
  botAllowlist: z.array(z.string()).nullable(),
  enabledClaimFlows: z.array(DxnetClaimFlowSchema),
  claimCanaryByFlow: DxnetClaimCanaryByFlowSchema,
});

export const PatchDxnetRoutingControlBodySchema = z.object({
  expectedEpoch: z.number().int().nonnegative(),
  botAllowlist: z.array(z.string()).nullable().optional(),
  enabledClaimFlows: z.array(DxnetClaimFlowSchema).optional(),
  claimCanaryByFlow: DxnetClaimCanaryByFlowSchema.optional(),
});

export const AdminStatsSchema = z
  .object({
    userCount: z.number().optional(),
    musicCount: z.number().optional(),
    syncCount: z.number().optional(),
    coverCount: z.number().optional(),
  })
  .passthrough();

export const JobStatsSchema = z.unknown();
export const JobTrendSchema = z.unknown();
export const JobErrorStatsSchema = z.unknown();
export const AdminUsersSchema = z.array(z.unknown());
export const ActiveJobsSchema = z.unknown();

export const SearchJobsQuerySchema = z.object({
  friendCode: z.string().optional(),
  status: z.string().optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(10),
});

export const SearchJobsResponseSchema = z.unknown();
export const ObservabilityStatusSchema = z.unknown();
export const RealtimeOverviewSchema = z.unknown();
export const RealtimeWorkerGroupsSchema = z.unknown();
export const HistoryRowsSchema = z.array(z.unknown());
export const HistoryLogWorkersSchema = z.array(
  z.object({
    workerId: z.string(),
    workerKind: z.string(),
    lastSeenAt: z.string(),
  }),
);
export const JobDebugSchema = z.unknown();

export type ReportBotStatusBody = z.infer<typeof ReportBotStatusBodySchema>;
export type UpdateBotRemarkBody = z.infer<typeof UpdateBotRemarkBodySchema>;
export type UpdateBotCabinetUserIdBody = z.infer<
  typeof UpdateBotCabinetUserIdBodySchema
>;
export type BotDeviceStatus = z.infer<typeof BotDeviceStatusSchema>;
export type BotPlayerQrControl = z.infer<typeof BotPlayerQrControlSchema>;
export type UpdateBotPlayerQrControlBody = z.infer<
  typeof UpdateBotPlayerQrControlBodySchema
>;
export type SearchJobsQuery = z.infer<typeof SearchJobsQuerySchema>;
export type DxnetRoutingControl = z.infer<typeof DxnetRoutingControlSchema>;
export type PatchDxnetRoutingControlBody = z.infer<
  typeof PatchDxnetRoutingControlBodySchema
>;
