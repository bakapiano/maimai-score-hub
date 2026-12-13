import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import type { HydratedDocument } from 'mongoose';
import { Schema as MongooseSchema } from 'mongoose';

@Schema({ collection: 'daily_product_metrics', timestamps: true })
export class DailyProductMetricsEntity {
  /** Calendar date in Asia/Shanghai (UTC+8), format YYYY-MM-DD. */
  @Prop({ required: true, unique: true, index: true })
  date!: string;

  @Prop({ type: Number, default: 0 })
  dauSite!: number;

  @Prop({ type: Number, default: 0 })
  dauSync!: number;

  @Prop({ type: Number, default: 0 })
  dauScore!: number;

  @Prop({ type: Number, default: 0 })
  dauLogin!: number;

  @Prop({ type: Number, default: 0 })
  dauAutoUpdate!: number;

  @Prop({ type: Number, default: 0 })
  wauSite!: number;

  @Prop({ type: Number, default: 0 })
  wauSync!: number;

  @Prop({ type: Number, default: 0 })
  wauScore!: number;

  @Prop({ type: Number, default: 0 })
  wauLogin!: number;

  @Prop({ type: Number, default: 0 })
  wauAutoUpdate!: number;

  @Prop({ type: Number, default: 0 })
  mauSite!: number;

  @Prop({ type: Number, default: 0 })
  mauSync!: number;

  @Prop({ type: Number, default: 0 })
  mauScore!: number;

  @Prop({ type: Number, default: 0 })
  mauLogin!: number;

  @Prop({ type: Number, default: 0 })
  mauAutoUpdate!: number;

  @Prop({ type: MongooseSchema.Types.Mixed, default: {} })
  pageDau!: Record<string, number>;

  @Prop({ type: MongooseSchema.Types.Mixed, default: {} })
  featureDau!: Record<string, number>;

  @Prop({ type: MongooseSchema.Types.Mixed, default: {} })
  pageViews!: Record<string, number>;

  @Prop({ type: MongooseSchema.Types.Mixed, default: {} })
  productEvents!: Record<string, number>;

  @Prop({ type: Number, default: 0 })
  usersTotal!: number;

  @Prop({ type: Number, default: 0 })
  usersCabinetBound!: number;

  @Prop({ type: Number, default: 0 })
  usersAutoUpdateEnabled!: number;

  @Prop({ type: Number, default: 0 })
  usersProberConfigured!: number;

  @Prop({ type: Boolean, default: false })
  finalized!: boolean;

  @Prop({ type: String, enum: ['live', 'backfill'], default: 'live' })
  source!: 'live' | 'backfill';

  createdAt!: Date;
  updatedAt!: Date;
}

export type DailyProductMetricsDocument =
  HydratedDocument<DailyProductMetricsEntity>;
export const DailyProductMetricsSchema = SchemaFactory.createForClass(
  DailyProductMetricsEntity,
);
