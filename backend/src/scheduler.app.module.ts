import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';

import {
  InternalMetricsController,
  MetricsScrapeGuard,
} from './api/observability/internal-metrics.controller';
import { AppController } from './app.controller';
import { OssMediaModule } from './common/oss/oss-media.module';
import { PgModule } from './common/pg/pg.module';
import { RedisModule } from './common/redis/redis.module';
import { UpstreamCircuitModule } from './common/upstream-circuit';
import { AutoUpdateV2Module } from './modules/auto-update-v2/auto-update-v2.module';
import { ObservabilityModule } from './modules/observability/observability.module';

/**
 * Single-replica internal scheduler application module (`dist/scheduler.main.js`).
 * Deliberately excludes `ScheduleModule.forRoot()` and `BackendApiModule` so no
 * V1 crons, external HTTP APIs, or interactive QR/SDGB login flows run here.
 */
@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    OssMediaModule,
    PgModule,
    RedisModule,
    ObservabilityModule,
    UpstreamCircuitModule,
    AutoUpdateV2Module,
  ],
  controllers: [AppController, InternalMetricsController],
  providers: [MetricsScrapeGuard],
})
export class SchedulerAppModule {}
