import { Module } from '@nestjs/common';

import { CatalogModule } from '../catalog/catalog.module';
import { CoverModule } from '../cover/cover.module';
import { JobModule } from '../job/job.module';
import { MusicAliasModule } from '../music-alias/music-alias.module';
import { UsersModule } from '../users/users.module';
import { AdminCatalogService } from './services/admin-catalog.service';
import { AdminJobMetricsService } from './services/admin-job-metrics.service';
import { AdminJobQueryService } from './services/admin-job-query.service';
import { AdminSummaryService } from './services/admin-summary.service';
import { AdminUsersService } from './services/admin-users.service';

@Module({
  imports: [
    CatalogModule,
    CoverModule,
    JobModule,
    MusicAliasModule,
    UsersModule,
  ],
  providers: [
    AdminCatalogService,
    AdminJobMetricsService,
    AdminJobQueryService,
    AdminSummaryService,
    AdminUsersService,
  ],
  exports: [
    AdminCatalogService,
    AdminJobMetricsService,
    AdminJobQueryService,
    AdminSummaryService,
    AdminUsersService,
  ],
})
export class AdminModule {}
