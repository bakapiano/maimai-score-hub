import { Module, forwardRef } from '@nestjs/common';

import { AuthModule } from '../auth/auth.module';
import { CoverModule } from '../cover/cover.module';
import { MusicModule } from '../music/music.module';
import { SdgbWorkerModule } from '../sdgb-worker/sdgb-worker.module';
import { SyncModule } from '../sync/sync.module';
import { UsersModule } from '../users/users.module';
import { ScoreExportService } from './services/score-export.service';

@Module({
  imports: [
    forwardRef(() => AuthModule),
    CoverModule,
    MusicModule,
    SdgbWorkerModule,
    SyncModule,
    forwardRef(() => UsersModule),
  ],
  providers: [ScoreExportService],
  exports: [ScoreExportService],
})
export class ScoreExportModule {}
