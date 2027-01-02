import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';

import { BackendApiModule } from './api/backend-api.module';
import { AppController } from './app.controller';
import { OssMediaModule } from './common/oss/oss-media.module';
import { PgModule } from './common/pg/pg.module';
import { RedisModule } from './common/redis/redis.module';
import { UpstreamCircuitModule } from './common/upstream-circuit';
import { ObservabilityModule } from './modules/observability/observability.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    ScheduleModule.forRoot(),
    OssMediaModule,
    PgModule,
    RedisModule,
    ObservabilityModule,
    UpstreamCircuitModule,
    BackendApiModule,
  ],
  controllers: [AppController],
})
export class AppModule {}
