import { Global, Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';

import { HttpObservabilityInterceptor } from './interceptors/http-observability.interceptor';
import { BackendLoggerService } from './services/backend-logger.service';
import { DauService } from './services/dau.service';
import { MetricsService } from './services/metrics.service';
import { ObservabilityIngestService } from './services/observability-ingest.service';
import { ObservabilityQueryService } from './services/observability-query.service';
import { VictoriaLogsService } from './services/victorialogs.service';

@Global()
@Module({
  providers: [
    BackendLoggerService,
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
    MetricsService,
    VictoriaLogsService,
    DauService,
    ObservabilityIngestService,
    ObservabilityQueryService,
  ],
})
export class ObservabilityModule {}
