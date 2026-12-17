import { z } from "zod";

import { ManualScoreFcSchema, ManualScoreFsSchema } from "../sync/sync.schema";

export const OcrDifficultySchema = z.enum([
  "basic",
  "advanced",
  "expert",
  "master",
  "remaster",
  "utage",
]);

export const OcrCandidateSchema = z.object({
  title: z.string().min(1),
  confidence: z.number().finite().min(0).max(1).nullable().optional(),
  sources: z.array(z.enum(["cover", "title"])),
});

export const OcrRecognitionItemSchema = z.object({
  index: z.number().int().nonnegative(),
  filename: z.string().min(1),
  status: z.enum(["ok", "unrecognized", "error"]),
  candidates: z.array(OcrCandidateSchema).max(3),
  achievement: z.number().finite().min(0).max(101).nullable().optional(),
  dxScore: z.number().int().safe().nonnegative().nullable().optional(),
  difficulty: OcrDifficultySchema.nullable().optional(),
  level: z.string().nullable().optional(),
  isDx: z.boolean().nullable().optional(),
  fc: ManualScoreFcSchema.nullable().optional(),
  fs: ManualScoreFsSchema.nullable().optional(),
  error: z.string().nullable().optional(),
});

export const OcrBatchRecognitionResponseSchema = z.object({
  results: z.array(OcrRecognitionItemSchema).min(1).max(20),
});

export const OcrJobStatusSchema = z.enum([
  "queued",
  "processing",
  "completed",
  "failed",
]);

export const OcrJobCreatedResponseSchema = z.object({
  jobId: z.string().min(1),
  status: OcrJobStatusSchema,
  totalImages: z.number().int().min(1).max(20),
  completedImages: z.number().int().nonnegative(),
  createdAt: z.string().min(1),
});

export const OcrJobDetailResponseSchema = z.object({
  jobId: z.string().min(1),
  status: OcrJobStatusSchema,
  totalImages: z.number().int().min(1).max(20),
  completedImages: z.number().int().nonnegative(),
  results: z.array(OcrRecognitionItemSchema),
  error: z.string().nullable().optional(),
  workerId: z.string().nullable().optional(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
  completedAt: z.string().nullable().optional(),
});

export type OcrDifficulty = z.infer<typeof OcrDifficultySchema>;
export type OcrCandidate = z.infer<typeof OcrCandidateSchema>;
export type OcrRecognitionItem = z.infer<typeof OcrRecognitionItemSchema>;
export type OcrBatchRecognitionResponse = z.infer<
  typeof OcrBatchRecognitionResponseSchema
>;
export type OcrJobStatus = z.infer<typeof OcrJobStatusSchema>;
export type OcrJobCreatedResponse = z.infer<typeof OcrJobCreatedResponseSchema>;
export type OcrJobDetailResponse = z.infer<typeof OcrJobDetailResponseSchema>;
