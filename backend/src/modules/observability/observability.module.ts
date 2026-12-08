import { Global, Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { MongooseModule } from '@nestjs/mongoose';

import {
  BotStatusEntity,
  BotStatusSchema,
} from '../bots/schemas/bot-status.schema';
import {
  AutoUpdateProbeStateEntity,
  AutoUpdateProbeStateSchema,
} from '../auto-update/schemas/auto-update-probe-state.schema';
import { HttpObservabilityInterceptor } from './interceptors/http-observability.interceptor';
import { JobEntity, JobSchema } from '../job/schemas/job.schema';
import {
  ProberExportJobEntity,
  ProberExportJobSchema,
} from '../prober-export/schemas/prober-export-job.schema';
import {
  SdgbJobEntity,
  SdgbJobSchema,
} from '../sdgb-worker/schemas/sdgb-job.schema';
import { UserEntity, UserSchema } from '../users/schemas/user.schema';
import {
  DailyProductMetricsEntity,
  DailyProductMetricsSchema,
} from './schemas/daily-product-metrics.schema';
import { BackendLoggerService } from './services/backend-logger.service';
import { ClickHouseService } from './services/clickhouse.service';
import { DauService } from './services/dau.service';
import { MetricsService } from './services/metrics.service';
import { ObservabilityIngestService } from './services/observability-ingest.service';
import { ObservabilityQueryService } from './services/observability-query.service';
import { VictoriaLogsService } from './services/victorialogs.service';

@Global()
@Module({
  imports: [
    MongooseModule.forFeature([
      { name: JobEntity.name, schema: JobSchema },
      { name: SdgbJobEntity.name, schema: SdgbJobSchema },
      { name: BotStatusEntity.name, schema: BotStatusSchema },
      {
        name: AutoUpdateProbeStateEntity.name,
        schema: AutoUpdateProbeStateSchema,
      },
      { name: ProberExportJobEntity.name, schema: ProberExportJobSchema },
      { name: UserEntity.name, schema: UserSchema },
      {
        name: DailyProductMetricsEntity.name,
        schema: DailyProductMetricsSchema,
      },
    ]),
  ],
  providers: [
    BackendLoggerService,
    ClickHouseService,
    MetricsService,
    VictoriaLogsService,
    DauService,
    ObservabilityIngestService,
    ObservabilityQueryService,
    {
      provide: APP_INTERCEPTOR,
      useClass: HttpObservabilityInterceptor,
    },
  ],
  exports: [
    BackendLoggerService,
    ClickHouseService,
    MetricsService,
    VictoriaLogsService,
    DauService,
    ObservabilityIngestService,
    ObservabilityQueryService,
  ],
})
export class ObservabilityModule {}
