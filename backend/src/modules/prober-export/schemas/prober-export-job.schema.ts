import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import type { HydratedDocument, Types } from 'mongoose';
import { Schema as MongooseSchema } from 'mongoose';

export type ProberExportProvider = 'divingFish' | 'lxns';
export type ProberExportTrigger =
  | 'dxnet_update_score'
  | 'auto_update_rival'
  | 'auto_update_fcfs'
  | 'cabinet_qr_update'
  | 'auto_latest'
  | 'manual';
export type ProberExportStatus =
  | 'queued'
  | 'processing'
  | 'completed'
  | 'partial_failed'
  | 'failed'
  | 'skipped';
export type ProberExportProviderStatus = 'success' | 'failed' | 'skipped';

export type ProberExportProviderResult = {
  status: ProberExportProviderStatus;
  exported?: number;
  skipped?: number;
  scores?: number;
  message?: string;
  response?: unknown;
};

export type ProberExportResult = {
  divingFish?: ProberExportProviderResult | null;
  lxns?: ProberExportProviderResult | null;
};

@Schema({ collection: 'prober_export_jobs', timestamps: true })
export class ProberExportJobEntity {
  @Prop({ required: true, unique: true, index: true })
  id!: string;

  @Prop({ required: true, type: String })
  trigger!: ProberExportTrigger;

  @Prop({ required: true, type: String, default: 'manual' })
  kind!: 'auto' | 'manual';

  @Prop({ required: true, type: String, index: true })
  friendCode!: string;

  @Prop({ type: MongooseSchema.Types.ObjectId, default: null })
  ownerUserId!: Types.ObjectId | null;

  @Prop({ required: true, type: String })
  syncId!: string;

  @Prop({ type: Number, default: null })
  requestedScoreVersion!: number | null;

  @Prop({ type: Number, default: null })
  exportedScoreVersion!: number | null;

  @Prop({ type: String, default: null })
  sourceJobId!: string | null;

  @Prop({ type: String, default: null })
  sourceTaskId!: string | null;

  @Prop({ type: [String], default: [] })
  targets!: ProberExportProvider[];

  @Prop({ required: true, type: String, index: true })
  status!: ProberExportStatus;

  @Prop({ type: Number, default: 0 })
  attempts!: number;

  @Prop({ type: MongooseSchema.Types.Mixed, default: null })
  result!: ProberExportResult | null;

  @Prop({ type: String, default: null })
  error!: string | null;

  @Prop({ type: Date, default: null })
  claimedAt!: Date | null;

  @Prop({ type: String, default: null })
  claimToken!: string | null;

  @Prop({ type: Date, default: null })
  completedAt!: Date | null;

  createdAt!: Date;
  updatedAt!: Date;
}

export type ProberExportJobDocument = HydratedDocument<ProberExportJobEntity>;
export const ProberExportJobSchema = SchemaFactory.createForClass(
  ProberExportJobEntity,
);

ProberExportJobSchema.index(
  { friendCode: 1, createdAt: -1 },
  { name: 'friend_recent' },
);
ProberExportJobSchema.index(
  { status: 1, createdAt: 1 },
  { name: 'status_createdAt' },
);
ProberExportJobSchema.index(
  { status: 1, claimedAt: 1 },
  { name: 'status_claimedAt' },
);
ProberExportJobSchema.index(
  { status: 1, trigger: 1 },
  { name: 'status_trigger' },
);
ProberExportJobSchema.index(
  { status: 1, updatedAt: -1 },
  { name: 'status_updatedAt' },
);
ProberExportJobSchema.index(
  { createdAt: 1 },
  { expireAfterSeconds: 7 * 24 * 60 * 60 },
);

// Active-queue partial indexes serve orphan-claim sweeps and manual-queue
// repairs without traversing ~50k terminal rows in the 7-day collection.
const ACTIVE_PROBER_EXPORT_PARTIAL_FILTER = {
  status: { $in: ['queued', 'processing'] },
};
ProberExportJobSchema.index(
  { status: 1, claimedAt: 1, createdAt: 1 },
  {
    name: 'active_status_claimedAt_createdAt',
    partialFilterExpression: ACTIVE_PROBER_EXPORT_PARTIAL_FILTER,
  },
);
ProberExportJobSchema.index(
  { status: 1, kind: 1, createdAt: 1 },
  {
    name: 'active_status_kind_createdAt',
    partialFilterExpression: ACTIVE_PROBER_EXPORT_PARTIAL_FILTER,
  },
);
