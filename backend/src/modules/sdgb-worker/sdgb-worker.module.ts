import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';

import { SdgbJobEntity, SdgbJobSchema } from './schemas/sdgb-job.schema';
import { SdgbJobDispatcher } from './services/sdgb-job.dispatcher';
import { SdgbJobService } from './services/sdgb-job.service';
import { SdgbNatsClientService } from './services/sdgb-nats-client.service';
import { SdgbNatsMusicScoreRunnerService } from './services/sdgb-nats-music-score-runner.service';
import { SdgbNatsRpcService } from './services/sdgb-nats-rpc.service';
import { SdgbProbeQueueService } from './services/sdgb-probe-queue.service';
import { SdgbWorkerHealthMonitorService } from './services/sdgb-worker-health-monitor.service';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: SdgbJobEntity.name, schema: SdgbJobSchema },
    ]),
  ],
  providers: [
    SdgbNatsClientService,
    SdgbNatsRpcService,
    SdgbWorkerHealthMonitorService,
    SdgbNatsMusicScoreRunnerService,
    SdgbProbeQueueService,
    SdgbJobService,
    SdgbJobDispatcher,
  ],
  exports: [
    SdgbNatsClientService,
    SdgbNatsRpcService,
    SdgbWorkerHealthMonitorService,
    SdgbNatsMusicScoreRunnerService,
    SdgbProbeQueueService,
    SdgbJobService,
    SdgbJobDispatcher,
  ],
})
export class SdgbWorkerModule {}
