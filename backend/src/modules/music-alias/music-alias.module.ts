import { Module } from '@nestjs/common';

import { MusicAliasSyncService } from './services/music-alias-sync.service';
import { MusicAliasService } from './services/music-alias.service';

@Module({
  providers: [MusicAliasService, MusicAliasSyncService],
  exports: [MusicAliasService, MusicAliasSyncService],
})
export class MusicAliasModule {}
