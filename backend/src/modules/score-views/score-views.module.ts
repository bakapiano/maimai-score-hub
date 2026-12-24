import { Module, forwardRef } from '@nestjs/common';

import { AuthModule } from '../auth/auth.module';
import { MusicAliasModule } from '../music-alias/music-alias.module';
import { SdgbWorkerModule } from '../sdgb-worker/sdgb-worker.module';
import { ScoreViewsService } from './services/score-views.service';

@Module({
  imports: [forwardRef(() => AuthModule), MusicAliasModule, SdgbWorkerModule],
  providers: [ScoreViewsService],
  exports: [ScoreViewsService],
})
export class ScoreViewsModule {}
