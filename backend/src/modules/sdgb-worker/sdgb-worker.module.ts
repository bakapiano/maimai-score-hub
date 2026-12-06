import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';

import { SdgbJobDispatcher } from './services/sdgb-job.dispatcher';
import { SdgbJobEntity, SdgbJobSchema } from './schemas/sdgb-job.schema';
import {
  SdgbMaintenanceRunEntity,
  SdgbMaintenanceRunSchema,
} from './schemas/sdgb-maintenance-run.schema';
import { SdgbJobService } from './services/sdgb-job.service';
import { SdgbJobResultStore } from './services/sdgb-job-result-store.service';
import { SdgbQueueRepairService } from './services/sdgb-queue-repair.service';
import { SdgbWorkerRegistryService } from './services/sdgb-worker-registry.service';
import { SdgbWorkerIncidentService } from './services/sdgb-worker-incident.service';
import { SdgbMaintenanceService } from './services/sdgb-maintenance.service';
import { SdgbJobAdminQueryService } from './services/sdgb-job-admin-query.service';
import { SdgbProbeBacklogMonitorService } from './services/sdgb-probe-backlog-monitor.service';
import { SdgbNatsClientService } from './services/sdgb-nats-client.service';
import { SdgbNatsRpcService } from './services/sdgb-nats-rpc.service';
import { SdgbNatsMusicScoreRunnerService } from './services/sdgb-nats-music-score-runner.service';
import { SdgbProbeQueueService } from './services/sdgb-probe-queue.service';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: SdgbJobEntity.name, schema: SdgbJobSchema },
      {
        name: SdgbMaintenanceRunEntity.name,
        schema: SdgbMaintenanceRunSchema,
      },
    ]),
  ],
  providers: [
    SdgbNatsClientService,
    SdgbNatsRpcService,
    SdgbNatsMusicScoreRunnerService,
    SdgbProbeQueueService,
    SdgbJobService,
    SdgbJobResultStore,
    SdgbJobDispatcher,
    SdgbQueueRepairService,
    SdgbWorkerRegistryService,
    SdgbWorkerIncidentService,
    SdgbMaintenanceService,
    SdgbJobAdminQueryService,
    SdgbProbeBacklogMonitorService,
  ],
  exports: [
    SdgbNatsClientService,
    SdgbNatsRpcService,
    SdgbNatsMusicScoreRunnerService,
    SdgbProbeQueueService,
    SdgbJobService,
    SdgbJobDispatcher,
    SdgbWorkerRegistryService,
    SdgbWorkerIncidentService,
    SdgbMaintenanceService,
  ],
})
export class SdgbWorkerModule {}
