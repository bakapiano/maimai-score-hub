import { z } from 'zod';

export const SCORE_VIEW_DIFFICULTIES = [
  'Basic',
  'Advanced',
  'Expert',
  'Master',
  'Re:Master',
  'Utage',
] as const;
export const ScoreViewDifficultySchema = z.enum(SCORE_VIEW_DIFFICULTIES);
export type ScoreViewDifficulty = z.infer<typeof ScoreViewDifficultySchema>;

export const SCORE_VIEW_CHART_TYPES = ['STANDARD', 'DX'] as const;
export const ScoreViewChartTypeSchema = z.enum(SCORE_VIEW_CHART_TYPES);
export type ScoreViewChartType = z.infer<typeof ScoreViewChartTypeSchema>;

export const SCORE_VIEW_FC_STATUSES = ['none', 'fc', 'fcp', 'ap', 'app'] as const;
export const ScoreViewFcStatusSchema = z.enum(SCORE_VIEW_FC_STATUSES);
export type ScoreViewFcStatus = z.infer<typeof ScoreViewFcStatusSchema>;

export const SCORE_VIEW_FS_STATUSES = ['none', 'fs', 'fsp', 'fdx', 'fdxp'] as const;
export const ScoreViewFsStatusSchema = z.enum(SCORE_VIEW_FS_STATUSES);
export type ScoreViewFsStatus = z.infer<typeof ScoreViewFsStatusSchema>;

export const SCORE_VIEW_SORT_KEYS = [
  'score',
  'detailLevel',
  'rating',
  'dxScore',
  'dxPercent',
  'dxStars',
  'playCount',
  'bpm',
  'title',
  'totalNotes',
  'tapCount',
  'holdCount',
  'slideCount',
  'touchCount',
  'breakCount',
] as const;
export const ScoreViewSortBySchema = z.enum(SCORE_VIEW_SORT_KEYS);
export type ScoreViewSortBy = z.infer<typeof ScoreViewSortBySchema>;

export const ScoreViewSortOrderSchema = z.enum(['asc', 'desc']);
export type ScoreViewSortOrder = z.infer<typeof ScoreViewSortOrderSchema>;

export const ScoreViewPlateGoalSchema = z.enum([
  'clear',
  'jiang',
  'ji',
  'shen',
  'wuwu',
]);
export type ScoreViewPlateGoal = z.infer<typeof ScoreViewPlateGoalSchema>;

export const ScoreViewPlateSchema = z.object({
  name: z.string().trim().min(1).max(16),
  remaining: z.boolean().optional(),
  confirmOnly: z.boolean().optional(),
  versions: z.array(z.string().min(1).max(32)).min(1).max(20),
  chartTypes: z.array(ScoreViewChartTypeSchema).min(1).max(2).optional(),
  difficulties: z.array(ScoreViewDifficultySchema).min(1).max(6),
  excludeMusicIds: z.array(z.string().min(1).max(16)).max(20).optional(),
  goal: ScoreViewPlateGoalSchema,
});
export type ScoreViewPlate = z.infer<typeof ScoreViewPlateSchema>;

export const SCORE_VIEW_VIEW_TITLE_MAX_LEN = 20;
export const SCORE_VIEW_TEXT_QUERY_MAX_LEN = 32;
export const SCORE_VIEW_TEXT_QUERY_MAX_ITEMS = 5;
export const SCORE_VIEW_NATURAL_QUERY_MAX_LEN = 80;
export const SCORE_VIEW_SAVED_LIMIT_PER_USER = 30;

export const ScoreViewFilterSchema = z.object({
  viewTitle: z.string().trim().min(1).max(SCORE_VIEW_VIEW_TITLE_MAX_LEN).optional(),
  unsupported: z.boolean().optional(),
  songQueries: z
    .array(z.string().trim().min(1).max(SCORE_VIEW_TEXT_QUERY_MAX_LEN))
    .max(SCORE_VIEW_TEXT_QUERY_MAX_ITEMS)
    .optional(),
  collections: z.array(z.string().trim().min(1).max(32)).max(12).optional(),
  played: z.boolean().optional(),
  includeUnplayed: z.boolean().optional(),
  plate: ScoreViewPlateSchema.optional(),
  levels: z.array(z.string().trim().min(1).max(6)).max(24).optional(),
  levelMin: z.string().trim().min(1).max(6).optional(),
  levelMax: z.string().trim().min(1).max(6).optional(),
  detailLevelMin: z.number().min(0).max(20).optional(),
  detailLevelMax: z.number().min(0).max(20).optional(),
  difficulties: z.array(ScoreViewDifficultySchema).max(6).optional(),
  excludeDifficulties: z.array(ScoreViewDifficultySchema).max(6).optional(),
  chartTypes: z.array(ScoreViewChartTypeSchema).max(2).optional(),
  categories: z.array(z.string().trim().min(1).max(40)).max(10).optional(),
  excludeCategories: z.array(z.string().trim().min(1).max(40)).max(10).optional(),
  musicVersions: z.array(z.string().trim().min(1).max(32)).max(24).optional(),
  excludeMusicVersions: z.array(z.string().trim().min(1).max(32)).max(24).optional(),
  scoreMin: z.number().min(0).max(101.5).optional(),
  scoreMax: z.number().min(0).max(101.5).optional(),
  scoreMaxExclusive: z.number().min(0).max(101.5).optional(),
  dxStarsMin: z.number().int().min(0).max(5).optional(),
  dxStarsMax: z.number().int().min(0).max(5).optional(),
  dxPercentMin: z.number().min(0).max(100).optional(),
  dxPercentMax: z.number().min(0).max(100).optional(),
  fcIn: z.array(ScoreViewFcStatusSchema).max(5).optional(),
  fcNotIn: z.array(ScoreViewFcStatusSchema).max(5).optional(),
  fsIn: z.array(ScoreViewFsStatusSchema).max(5).optional(),
  fsNotIn: z.array(ScoreViewFsStatusSchema).max(5).optional(),
  isNew: z.boolean().optional(),
  bpmMin: z.number().min(0).max(1000).optional(),
  bpmMax: z.number().min(0).max(1000).optional(),
  playCountMin: z.number().int().min(0).max(100000).optional(),
  playCountMax: z.number().int().min(0).max(100000).optional(),
  ratingMin: z.number().min(0).max(1000).optional(),
  ratingMax: z.number().min(0).max(1000).optional(),
  totalNotesMin: z.number().int().min(0).max(10000).optional(),
  totalNotesMax: z.number().int().min(0).max(10000).optional(),
  tapCountMin: z.number().int().min(0).max(10000).optional(),
  tapCountMax: z.number().int().min(0).max(10000).optional(),
  holdCountMin: z.number().int().min(0).max(10000).optional(),
  holdCountMax: z.number().int().min(0).max(10000).optional(),
  slideCountMin: z.number().int().min(0).max(10000).optional(),
  slideCountMax: z.number().int().min(0).max(10000).optional(),
  touchCountMin: z.number().int().min(0).max(10000).optional(),
  touchCountMax: z.number().int().min(0).max(10000).optional(),
  breakCountMin: z.number().int().min(0).max(10000).optional(),
  breakCountMax: z.number().int().min(0).max(10000).optional(),
  charterQueries: z
    .array(z.string().trim().min(1).max(SCORE_VIEW_TEXT_QUERY_MAX_LEN))
    .max(SCORE_VIEW_TEXT_QUERY_MAX_ITEMS)
    .optional(),
  excludeCharterQueries: z
    .array(z.string().trim().min(1).max(SCORE_VIEW_TEXT_QUERY_MAX_LEN))
    .max(SCORE_VIEW_TEXT_QUERY_MAX_ITEMS)
    .optional(),
  charterCollab: z.boolean().optional(),
  charterMatchMode: z.enum(['any', 'all']).optional(),
  artistQuery: z.string().trim().min(1).max(SCORE_VIEW_TEXT_QUERY_MAX_LEN).optional(),
  sortBy: ScoreViewSortBySchema.optional(),
  sortOrder: ScoreViewSortOrderSchema.optional(),
  limit: z.number().int().min(1).max(500).optional(),
});
export type ScoreViewFilter = z.infer<typeof ScoreViewFilterSchema>;

export const ParseScoreViewRequestSchema = z
  .object({
    query: z
      .string()
      .trim()
      .min(1, '请输入筛选描述')
      .max(SCORE_VIEW_NATURAL_QUERY_MAX_LEN, '输入内容不能超过 80 字'),
  })
  .strict();
export type ParseScoreViewRequest = z.infer<typeof ParseScoreViewRequestSchema>;

export const ScoreViewParseSourceSchema = z.enum([
  'cache',
  'local_ollama',
  'nats_worker',
  'bailian_fallback',
]);
export type ScoreViewParseSource = z.infer<typeof ScoreViewParseSourceSchema>;

export const ParseScoreViewResponseSchema = z.object({
  filter: ScoreViewFilterSchema,
  source: ScoreViewParseSourceSchema,
  elapsedMs: z.number().int().nonnegative(),
});
export type ParseScoreViewResponse = z.infer<typeof ParseScoreViewResponseSchema>;

export const SavedScoreViewSchema = z.object({
  id: z.string().min(1),
  name: z.string().trim().min(1).max(40),
  queryText: z.string().trim().max(SCORE_VIEW_NATURAL_QUERY_MAX_LEN).nullable(),
  filter: ScoreViewFilterSchema,
  pinned: z.boolean(),
  sortOrder: z.number().int(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type SavedScoreView = z.infer<typeof SavedScoreViewSchema>;

export const CreateSavedScoreViewSchema = z
  .object({
    name: z.string().trim().min(1).max(40),
    queryText: z.string().trim().max(SCORE_VIEW_NATURAL_QUERY_MAX_LEN).nullable().optional(),
    filter: ScoreViewFilterSchema,
    pinned: z.boolean().optional(),
  })
  .strict();
export type CreateSavedScoreViewRequest = z.infer<typeof CreateSavedScoreViewSchema>;

export const UpdateSavedScoreViewSchema = z
  .object({
    name: z.string().trim().min(1).max(40).optional(),
    queryText: z.string().trim().max(SCORE_VIEW_NATURAL_QUERY_MAX_LEN).nullable().optional(),
    filter: ScoreViewFilterSchema.optional(),
    pinned: z.boolean().optional(),
    sortOrder: z.number().int().min(0).max(10000).optional(),
  })
  .strict();
export type UpdateSavedScoreViewRequest = z.infer<typeof UpdateSavedScoreViewSchema>;

export const SharedScoreViewPayloadSchema = z.object({
  v: z.literal(1),
  title: z.string().trim().min(1).max(40),
  query: z.string().trim().max(SCORE_VIEW_NATURAL_QUERY_MAX_LEN).optional(),
  filter: ScoreViewFilterSchema,
});
export type SharedScoreViewPayload = z.infer<typeof SharedScoreViewPayloadSchema>;
