import { CacheModule } from '@nestjs/cache-manager';
import { Module } from '@nestjs/common';

import { MusicService } from './services/music.service';

@Module({
  imports: [CacheModule.register()],
  providers: [MusicService],
  exports: [MusicService],
})
export class MusicModule {}
