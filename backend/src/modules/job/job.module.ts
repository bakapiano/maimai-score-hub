import { Module, forwardRef } from '@nestjs/common';

import { AuthModule } from '../auth/auth.module';
import { AutoUpdateModule } from '../auto-update/auto-update.module';
import { BotsModule } from '../bots/bots.module';
import { MusicModule } from '../music/music.module';
import { ProberExportModule } from '../prober-export/prober-export.module';
import { SdgbWorkerModule } from '../sdgb-worker/sdgb-worker.module';
import { SyncModule } from '../sync/sync.module';
import { UsersModule } from '../users/users.module';
import { JobTempCacheService } from './cache/temp-cache.service';
import { DxnetAssignmentMutexService } from './services/dxnet-assignment-mutex.service';
import { DxnetCabinetPreparationService } from './services/dxnet-cabinet-preparation.service';
import { DxnetRoutingControlService } from './services/dxnet-routing-control.service';
import { JobFriendshipService } from './services/job-friendship.service';
import { JobQueueService } from './services/job-queue.service';
import { JobService } from './services/job.service';

@Module({
  imports: [
    SdgbWorkerModule,
    ProberExportModule,
    forwardRef(() => BotsModule),
    forwardRef(() => SyncModule),
    forwardRef(() => AuthModule),
    forwardRef(() => UsersModule),
    forwardRef(() => AutoUpdateModule),
    MusicModule,
  ],
  providers: [
    JobService,
    JobFriendshipService,
    JobQueueService,
    JobTempCacheService,
    DxnetRoutingControlService,
    DxnetAssignmentMutexService,
    DxnetCabinetPreparationService,
  ],
  exports: [
    JobService,
    JobFriendshipService,
    JobQueueService,
    JobTempCacheService,
    DxnetRoutingControlService,
    DxnetAssignmentMutexService,
    DxnetCabinetPreparationService,
  ],
})
export class JobModule {}
