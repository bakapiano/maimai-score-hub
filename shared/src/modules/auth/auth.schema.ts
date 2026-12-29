import { z } from "zod";

import { JobCreateResponseSchema } from "../job/job.schema";

export const PasswordSchema = z.string().min(8).max(72);

export const PasswordLoginBodySchema = z
  .object({
    friendCode: z
      .string()
      .trim()
      .regex(/^\d{15}$/)
      .optional(),
    username: z
      .string()
      .trim()
      .min(3)
      .max(32)
      .regex(/^[A-Za-z0-9_]+$/)
      .refine((value) => !/^\d{15}$/.test(value), {
        message: "username cannot be a 15-digit friendCode",
      })
      .optional(),
    password: PasswordSchema,
  })
  .refine((body) => !!body.friendCode !== !!body.username, {
    message: "friendCode or username is required",
  });

export const AuthUserSchema = z
  .object({
    id: z.string().optional(),
    friendCode: z.string(),
    username: z.string().nullable().optional(),
  })
  .passthrough();

export const TokenLoginResponseSchema = z.object({
  token: z.string(),
  refreshToken: z.string().optional(),
  user: AuthUserSchema,
});

export const RefreshTokenBodySchema = z.object({
  refreshToken: z.string().min(1),
});

export const RefreshTokenResponseSchema = z.object({
  token: z.string(),
  refreshToken: z.string(),
});

export const LogoutBodySchema = z.object({
  refreshToken: z.string().min(1).optional(),
});

export const LogoutResponseSchema = z.object({
  ok: z.literal(true),
});

export const WebAuthnJsonSchema = z.record(z.unknown());

export const PasskeyOptionsResponseSchema = z.object({
  ceremonyId: z.string().uuid(),
  options: WebAuthnJsonSchema,
});

export const PasskeyAuthenticationVerifyBodySchema = z.object({
  ceremonyId: z.string().uuid(),
  response: WebAuthnJsonSchema,
});

export const PasskeyErrorSchema = z.object({
  code: z.string(),
  message: z.string(),
});

export const LoginRequestBodySchema = z.object({
  friendCode: z.string().min(1),
  method: z.enum(["bot_sends_request", "user_sends_request"]),
});

export const LoginRequestResponseSchema = z
  .object({
    jobId: z.string(),
    authUrl: z.string().optional(),
    authToken: z.string().optional(),
    message: z.string().optional(),
    reused: z.boolean().optional(),
    botFriendCode: z.string().optional(),
    createdAt: z.string().optional(),
    job: JobCreateResponseSchema.shape.job.optional(),
  })
  .passthrough();

export const LoginRequestVerifyResponseSchema = z.object({
  job: JobCreateResponseSchema.shape.job,
});

export const LoginStatusQuerySchema = z.object({
  jobId: z.string().min(1),
});

export const LoginStatusResponseSchema = z
  .object({
    done: z.boolean().optional(),
    status: z.string().optional(),
    friendCode: z.string().optional(),
    message: z.string().optional(),
  })
  .passthrough();

export type LoginRequestBody = z.infer<typeof LoginRequestBodySchema>;
export type LoginStatusQuery = z.infer<typeof LoginStatusQuerySchema>;

/**
 * QR-code login. Body accepts EITHER multipart with field `image`
 * (handled at controller level, not in this zod schema) OR JSON
 * `{ qrCode }` with the SGWCMAID... string.
 */
export const LoginByQrBodySchema = z.object({
  qrCode: z.string().min(1).optional(),
});

export const LoginByQrResponseSchema = z.union([
  z.object({
    kind: z.literal("fast"),
    token: z.string(),
    refreshToken: z.string().optional(),
    user: AuthUserSchema,
  }),
  z.object({
    kind: z.literal("async"),
    attemptId: z.string(),
  }),
]);

export const CabinetIdentityAttemptStatusSchema = z.enum([
  "pending",
  "adding_rival",
  "waiting_snapshot",
  "matched",
  "failed",
]);

export const QrLoginPollResponseSchema = z.object({
  attemptId: z.string(),
  status: CabinetIdentityAttemptStatusSchema,
  token: z.string().nullable(),
  refreshToken: z.string().nullable().optional(),
  error: z.string().nullable(),
  user: AuthUserSchema.optional(),
});

export type LoginByQrBody = z.infer<typeof LoginByQrBodySchema>;
export type PasswordLoginBody = z.infer<typeof PasswordLoginBodySchema>;
export type PasskeyAuthenticationVerifyBody = z.infer<
  typeof PasskeyAuthenticationVerifyBodySchema
>;
export type RefreshTokenBody = z.infer<typeof RefreshTokenBodySchema>;
export type RefreshTokenResponse = z.infer<typeof RefreshTokenResponseSchema>;
export type LogoutBody = z.infer<typeof LogoutBodySchema>;

export const MiniProgramProviderSchema = z.enum(["wechat", "qq"]);

export const MiniProgramLoginBodySchema = z
  .object({
    provider: MiniProgramProviderSchema.optional(),
    code: z.string().trim().min(1).max(256).optional(),
    checkOnly: z.boolean().optional(),
    loginTicket: z.string().trim().min(16).max(128).optional(),
  })
  .refine((b) => Boolean(b.loginTicket) !== Boolean(b.provider && b.code), {
    message: "Provide either loginTicket or provider + code",
  });

export const MiniProgramBindBodySchema = z
  .object({
    bindTicket: z.string().trim().min(16).max(128).optional(),
    provider: MiniProgramProviderSchema.optional(),
    code: z.string().trim().min(1).max(256).optional(),
    replace: z.boolean().optional(),
  })
  .refine((b) => Boolean(b.bindTicket) !== Boolean(b.provider && b.code), {
    message: "Provide either bindTicket or provider + code",
  });

export const MiniProgramProviderParamSchema = z.object({
  provider: MiniProgramProviderSchema,
});

export const MiniProgramBindingSummarySchema = z.object({
  bound: z.boolean(),
  boundAt: z.string().nullable(),
});

export const MiniProgramBindingsResponseSchema = z.object({
  wechat: MiniProgramBindingSummarySchema,
  qq: MiniProgramBindingSummarySchema,
});

export type MiniProgramProvider = z.infer<typeof MiniProgramProviderSchema>;
export type MiniProgramLoginBody = z.infer<typeof MiniProgramLoginBodySchema>;
export type MiniProgramBindBody = z.infer<typeof MiniProgramBindBodySchema>;
export type MiniProgramBindingSummary = z.infer<
  typeof MiniProgramBindingSummarySchema
>;
export type MiniProgramBindingsResponse = z.infer<
  typeof MiniProgramBindingsResponseSchema
>;
