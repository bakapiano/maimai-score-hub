import { Module, forwardRef } from '@nestjs/common';

import { BotsModule } from '../bots/bots.module';
import { JobModule } from '../job/job.module';
import { MusicModule } from '../music/music.module';
import { ProberExportModule } from '../prober-export/prober-export.module';
import { SdgbWorkerModule } from '../sdgb-worker/sdgb-worker.module';
import { SyncModule } from '../sync/sync.module';
import { AutoUpdateCohortRouter } from './services/auto-update-cohort.router';
import { AutoUpdateV2EnrichService } from './services/auto-update-v2-enrich.service';
import { AutoUpdateV2EventsBus } from './services/auto-update-v2-events.bus';
import { AutoUpdateV2MetricsService } from './services/auto-update-v2-metrics.service';
import { AutoUpdateV2ProbeService } from './services/auto-update-v2-probe.service';

@Module({
  imports: [
    BotsModule,
    forwardRef(() => JobModule),
    MusicModule,
    ProberExportModule,
    SdgbWorkerModule,
    SyncModule,
  ],
  providers: [
    AutoUpdateCohortRouter,
    AutoUpdateV2EventsBus,
    AutoUpdateV2MetricsService,
    AutoUpdateV2EnrichService,
    AutoUpdateV2ProbeService,
  ],
  exports: [
    AutoUpdateCohortRouter,
    AutoUpdateV2EventsBus,
    AutoUpdateV2MetricsService,
    AutoUpdateV2EnrichService,
    AutoUpdateV2ProbeService,
  ],
})
export class AutoUpdateV2Module {}
