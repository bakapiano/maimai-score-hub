import { Module } from '@nestjs/common';

import { StatsCardAssets } from './stats-card.assets';
import { StatsCardRateLimit } from './stats-card.http';
import { StatsCardRenderer } from './stats-card.renderer';
import { StatsCardService } from './stats-card.service';

@Module({
  providers: [
    StatsCardService,
    StatsCardRenderer,
    StatsCardAssets,
    StatsCardRateLimit,
  ],
  exports: [StatsCardService, StatsCardRateLimit],
})
export class StatsCardModule {}
