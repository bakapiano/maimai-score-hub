import { Module } from '@nestjs/common';

import { ProberExportMapService } from './services/prober-export-map.service';
import { ScoreChangeHistoryService } from './services/score-change-history.service';
import { SyncService } from './services/sync.service';

@Module({
  providers: [SyncService, ProberExportMapService, ScoreChangeHistoryService],
  exports: [SyncService, ScoreChangeHistoryService],
})
export class SyncModule {}
