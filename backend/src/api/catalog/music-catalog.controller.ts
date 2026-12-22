import { Controller, Get, Header } from '@nestjs/common';

import { ExternalApiCompat } from '../../common/decorators/external-api-compat.decorator';
import { MusicAliasService } from '../../modules/music-alias/services/music-alias.service';
import { MusicService } from '../../modules/music/services/music.service';

@Controller('catalog/music')
export class MusicCatalogController {
  constructor(
    private readonly musicService: MusicService,
    private readonly musicAliasService: MusicAliasService,
  ) {}

  @ExternalApiCompat({
    consumers: [
      'Dart/Flutter App',
      'MaiScore-QQBot/1.0',
      'ChiffonMai-PublicData',
      'python-httpx Bot',
      'Python-urllib',
    ],
    notes: 'Public music catalog JSON; keep item fields backward-compatible',
  })
  @Get()
  @Header(
    'Cache-Control',
    'public, max-age=600, s-maxage=1800, stale-while-revalidate=3600',
  )
  async listAll() {
    return this.musicService.findAll();
  }

  @ExternalApiCompat({
    consumers: [
      'Dart/Flutter App',
      'MaiScore-QQBot/1.0',
      'ChiffonMai-PublicData',
      'Python-urllib',
    ],
    notes: 'Public music aliases JSON; keep item fields backward-compatible',
  })
  @Get('aliases')
  @Header(
    'Cache-Control',
    'public, max-age=600, s-maxage=1800, stale-while-revalidate=3600',
  )
  async listAliases() {
    return this.musicAliasService.findAll();
  }
}
