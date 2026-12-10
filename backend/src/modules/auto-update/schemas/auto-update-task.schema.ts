import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import type { HydratedDocument } from 'mongoose';
import { Schema as MongooseSchema } from 'mongoose';

export type AutoUpdateTaskType =
  | 'rival_score_probe'
  | 'map_auxiliary_probe'
  | 'fcfs_enrichment'
  | 'settled_full_update'
  | 'daily_full_update';

export type AutoUpdateTaskStatus =
  | 'queued'
  | 'processing'
  | 'completed'
  | 'failed'
  | 'canceled';

@Schema({ collection: 'auto_update_tasks', timestamps: true })
export class AutoUpdateTaskEntity {
  @Prop({ required: true, unique: true, index: true })
  id!: string;

  @Prop({ required: true, type: String })
  type!: AutoUpdateTaskType;

  @Prop({ required: true })
  friendCode!: string;

  @Prop({ required: true })
  cabinetUserId!: number;

  @Prop({ required: true, type: String })
  status!: AutoUpdateTaskStatus;

  @Prop({ type: Number, default: 0 })
  priority!: number;

  @Prop({ type: Date, default: null })
  runAt!: Date | null;

  @Prop({ type: Number, default: 0 })
  attempts!: number;

  @Prop({ type: String, default: null })
  lastError!: string | null;

  @Prop({ type: MongooseSchema.Types.Mixed, default: null })
  metrics!: Record<string, unknown> | null;

  createdAt!: Date;
  updatedAt!: Date;
}

export type AutoUpdateTaskDocument = HydratedDocument<AutoUpdateTaskEntity>;
export const AutoUpdateTaskSchema =
  SchemaFactory.createForClass(AutoUpdateTaskEntity);

AutoUpdateTaskSchema.index(
  { type: 1, status: 1, runAt: 1 },
  { name: 'type_status_due' },
);
AutoUpdateTaskSchema.index(
  { createdAt: 1 },
  { expireAfterSeconds: 3 * 24 * 60 * 60 },
);

// Active-queue partial index keeps due-task & stale-processing scans tiny
// instead of traversing ~950k completed probe rows.
AutoUpdateTaskSchema.index(
  { type: 1, status: 1, runAt: 1, updatedAt: 1 },
  {
    name: 'active_type_status_due',
    partialFilterExpression: { status: { $in: ['queued', 'processing'] } },
  },
);

// Targeted partial index for AutoUpdateMetricsService's per-minute recent
// completed/failed aggregation, excluding high-volume rival/map probe rows.
AutoUpdateTaskSchema.index(
  { type: 1, status: 1, updatedAt: -1 },
  {
    name: 'enrichment_type_status_updatedAt',
    partialFilterExpression: {
      type: {
        $in: ['fcfs_enrichment', 'settled_full_update', 'daily_full_update'],
      },
    },
  },
);
