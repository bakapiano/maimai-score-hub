import { Module, forwardRef } from '@nestjs/common';

import { BotsModule } from '../bots/bots.module';
import { JobModule } from '../job/job.module';
import { MusicModule } from '../music/music.module';
import { ProberExportModule } from '../prober-export/prober-export.module';
import { SdgbWorkerModule } from '../sdgb-worker/sdgb-worker.module';
import { SyncModule } from '../sync/sync.module';
import { UsersModule } from '../users/users.module';
import { AutoUpdateActivityService } from './services/auto-update-activity.service';
import { AutoUpdateDailyFullUpdateService } from './services/auto-update-daily-full-update.service';
import { AutoUpdateFcfsWindowService } from './services/auto-update-fcfs-window.service';
import { AutoUpdateMetricsService } from './services/auto-update-metrics.service';
import { AutoUpdateSchedulerTimingService } from './services/auto-update-scheduler-timing.service';
import { AutoUpdateSchedulerService } from './services/auto-update-scheduler.service';

@Module({
  imports: [
    UsersModule,
    forwardRef(() => JobModule),
    MusicModule,
    ProberExportModule,
    BotsModule,
    SdgbWorkerModule,
    SyncModule,
  ],
  providers: [
    AutoUpdateActivityService,
    AutoUpdateDailyFullUpdateService,
    AutoUpdateFcfsWindowService,
    AutoUpdateMetricsService,
    AutoUpdateSchedulerService,
    AutoUpdateSchedulerTimingService,
  ],
  exports: [AutoUpdateActivityService, AutoUpdateSchedulerService],
})
export class AutoUpdateModule {}
