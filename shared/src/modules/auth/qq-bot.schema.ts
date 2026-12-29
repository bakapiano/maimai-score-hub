import { z } from 'zod';

export const QqBotIdTypeSchema = z.enum(['openid', 'guild_user']);
export type QqBotIdType = z.infer<typeof QqBotIdTypeSchema>;

export const QqBotIdentityKeySchema = z.object({
  botAppId: z.string().trim().min(1).max(64),
  idType: QqBotIdTypeSchema.default('openid'),
  externalId: z.string().trim().min(1).max(128),
});
export type QqBotIdentityKey = z.infer<typeof QqBotIdentityKeySchema>;

export const QqBotBindingItemSchema = z.object({
  id: z.string(),
  botAppId: z.string(),
  idType: QqBotIdTypeSchema,
  externalIdMasked: z.string(),
  notifyEnabled: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type QqBotBindingItem = z.infer<typeof QqBotBindingItemSchema>;

export const QqBotBindingsResponseSchema = z.object({
  bindings: z.array(QqBotBindingItemSchema),
});
export type QqBotBindingsResponse = z.infer<typeof QqBotBindingsResponseSchema>;

export const QqBotSessionRequestSchema = QqBotIdentityKeySchema;
export type QqBotSessionRequest = z.infer<typeof QqBotSessionRequestSchema>;

export const QqBotSessionUserSchema = z.object({
  id: z.string(),
  friendCode: z.string(),
  displayName: z.string(),
  hasCabinetUserId: z.boolean(),
  autoUpdate: z.boolean(),
  hasDivingFishImportToken: z.boolean(),
  hasLxnsImportToken: z.boolean(),
});
export type QqBotSessionUser = z.infer<typeof QqBotSessionUserSchema>;

export const QqBotSessionResponseSchema = z.object({
  token: z.string(),
  expiresInSeconds: z.number().int(),
  binding: QqBotBindingItemSchema,
  user: QqBotSessionUserSchema,
});
export type QqBotSessionResponse = z.infer<typeof QqBotSessionResponseSchema>;

export const QqBotBindByTokenRequestSchema = QqBotIdentityKeySchema.extend({
  userToken: z.string().trim().min(1),
  forceRebind: z.boolean().optional(),
});
export type QqBotBindByTokenRequest = z.infer<
  typeof QqBotBindByTokenRequestSchema
>;

export const QqBotCreateBindTicketRequestSchema = QqBotIdentityKeySchema;
export type QqBotCreateBindTicketRequest = z.infer<
  typeof QqBotCreateBindTicketRequestSchema
>;

export const QqBotCreateBindTicketResponseSchema = z.object({
  ticket: z.string(),
  expiresInSeconds: z.number().int(),
});
export type QqBotCreateBindTicketResponse = z.infer<
  typeof QqBotCreateBindTicketResponseSchema
>;

export const QqBotInspectBindTicketResponseSchema = z.object({
  valid: z.boolean(),
  botAppId: z.string(),
  idType: QqBotIdTypeSchema,
  externalIdMasked: z.string(),
  alreadyBoundToCurrentUser: z.boolean(),
  existingBoundToAnotherUser: z.boolean(),
  existingFriendCode: z.string().nullable(),
  currentUserAlreadyBoundOtherExternalId: z.boolean(),
});
export type QqBotInspectBindTicketResponse = z.infer<
  typeof QqBotInspectBindTicketResponseSchema
>;

export const QqBotConsumeBindTicketBodySchema = z.object({
  ticket: z.string().trim().min(8).max(128),
  forceRebind: z.boolean().optional(),
  notifyEnabled: z.boolean().optional(),
});
export type QqBotConsumeBindTicketBody = z.infer<
  typeof QqBotConsumeBindTicketBodySchema
>;

export const QqBotUnbindRequestSchema = QqBotIdentityKeySchema;
export type QqBotUnbindRequest = z.infer<typeof QqBotUnbindRequestSchema>;

export const QqBotUpdatePreferencesBodySchema = z.object({
  notifyEnabled: z.boolean(),
});
export type QqBotUpdatePreferencesBody = z.infer<
  typeof QqBotUpdatePreferencesBodySchema
>;

export const QqBotInternalUpdatePreferencesBodySchema =
  QqBotIdentityKeySchema.extend({
    notifyEnabled: z.boolean(),
  });
export type QqBotInternalUpdatePreferencesBody = z.infer<
  typeof QqBotInternalUpdatePreferencesBodySchema
>;
