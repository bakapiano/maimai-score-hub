import { Module, forwardRef } from '@nestjs/common';
import { MusicEntity, MusicSchema } from '../music/schemas/music.schema';
import { SyncEntity, SyncSchema } from '../sync/schemas/sync.schema';
import {
  ScoreChangeEntity,
  ScoreChangeSchema,
} from '../sync/schemas/score-change.schema';

import { AuthModule } from '../auth/auth.module';
import { CoverModule } from '../cover/cover.module';
import { MusicModule } from '../music/music.module';
import { UsersModule } from '../users/users.module';
import { MongooseModule } from '@nestjs/mongoose';
import { ScoreExportService } from './services/score-export.service';

@Module({
  imports: [
    forwardRef(() => AuthModule),
    CoverModule,
    MusicModule,
    forwardRef(() => UsersModule),
    MongooseModule.forFeature([
      { name: SyncEntity.name, schema: SyncSchema },
      { name: MusicEntity.name, schema: MusicSchema },
      { name: ScoreChangeEntity.name, schema: ScoreChangeSchema },
    ]),
  ],
  providers: [ScoreExportService],
  exports: [ScoreExportService],
})
export class ScoreExportModule {}
