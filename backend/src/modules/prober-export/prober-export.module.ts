import { Module, forwardRef } from '@nestjs/common';

import { SdgbWorkerModule } from '../sdgb-worker/sdgb-worker.module';
import { SyncModule } from '../sync/sync.module';
import { UsersModule } from '../users/users.module';
import { ProberExportWorkerService } from './services/prober-export-worker.service';
import { ProberExportService } from './services/prober-export.service';

@Module({
  imports: [
    forwardRef(() => SdgbWorkerModule),
    forwardRef(() => SyncModule),
    forwardRef(() => UsersModule),
  ],
  providers: [ProberExportService, ProberExportWorkerService],
  exports: [ProberExportService],
})
export class ProberExportModule {}
