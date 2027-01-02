import { Module } from '@nestjs/common';
import { StatsCardModule } from '../modules/stats-card/stats-card.module';
import { MeStatsCardController } from './me/me-stats-card.controller';
import { PublicStatsCardController } from './public/public-stats-card.controller';

import { AdminBotsController } from './admin/admin-bots.controller';
import { AdminAndroidAppReleaseController } from './admin/admin-android-app-release.controller';
import { AdminCatalogController } from './admin/admin-catalog.controller';
import { AdminDashboardController } from './admin/admin-dashboard.controller';
import { AdminDxnetJobsController } from './admin/admin-dxnet-jobs.controller';
import { AdminDxnetRoutingControlController } from './admin/admin-dxnet-routing-control.controller';
import { AdminObservabilityController } from './admin/admin-observability.controller';
import { AdminSdgbNatsController } from './admin/admin-sdgb-nats.controller';
import { SharedSecretGuard } from '../common/guards/shared-secret.guard';
import { AdminModule } from '../modules/admin/admin.module';
import { AdminUsersController } from './admin/admin-users.controller';
import { AndroidWorkflowController } from './public/android-workflow.controller';
import { AndroidWorkflowModule } from '../modules/android-workflow/android-workflow.module';
import { AndroidAppReleaseController } from './public/android-app-release.controller';
import { AndroidAppReleaseModule } from '../modules/android-app-release/android-app-release.module';
import { AuthController } from './auth/auth.controller';
import { MiniProgramAuthController } from './auth/mini-program-auth.controller';
import { PasskeyAuthController } from './auth/passkey-auth.controller';
import { AuthModule } from '../modules/auth/auth.module';
import { AutoUpdateModule } from '../modules/auto-update/auto-update.module';
import { AutoUpdateV2Module } from '../modules/auto-update-v2/auto-update-v2.module';
import { BotsModule } from '../modules/bots/bots.module';
import { CabinetScoreSyncModule } from '../modules/cabinet-score-sync/cabinet-score-sync.module';
import { CatalogModule } from '../modules/catalog/catalog.module';
import { CoverCatalogController } from './catalog/cover-catalog.controller';
import { CoverModule } from '../modules/cover/cover.module';
import { JobModule } from '../modules/job/job.module';
import { MeController } from './me/me.controller';
import { MeAutoUpdateController } from './me/me-auto-update.controller';
import { MeMiniProgramController } from './me/me-mini-program.controller';
import { MeQqBotController } from './me/me-qq-bot.controller';
import { MePasskeysController } from './me/me-passkeys.controller';
import { MeSessionsController } from './me/me-sessions.controller';
import { MeCabinetScoreJobsController } from './me/me-cabinet-score-jobs.controller';
import { MeDxnetJobsController } from './me/me-dxnet-jobs.controller';
import { MeScoreExportController } from './me/me-score-export.controller';
import { MeScoreViewsController } from './me/me-score-views.controller';
import { MeScoreChangesController } from './me/me-score-changes.controller';
import { MeScoreHistoryController } from './me/me-score-history.controller';
import { MeSyncController } from './me/me-sync.controller';
import { MusicCatalogController } from './catalog/music-catalog.controller';
import { MusicAliasModule } from '../modules/music-alias/music-alias.module';
import { MusicModule } from '../modules/music/music.module';
import { InternalQqBotController } from './internal/internal-qq-bot.controller';
import {
  InternalMetricsController,
  MetricsScrapeGuard,
} from './observability/internal-metrics.controller';
import { ObservabilityController } from './observability/observability.controller';
import { ObservabilityModule } from '../modules/observability/observability.module';
import { OAuthController } from './oauth/oauth.controller';
import { OAuthModule } from '../modules/oauth/oauth.module';
import { OcrModule } from '../modules/ocr/ocr.module';
import { PublicStatisticsController } from './public/public-statistics.controller';
import { UpstreamStatusController } from './public/upstream-status.controller';
import { ProberExportModule } from '../modules/prober-export/prober-export.module';
import { ScoreExportModule } from '../modules/score-export/score-export.module';
import { ScoreViewsModule } from '../modules/score-views/score-views.module';
import { SdgbWorkerModule } from '../modules/sdgb-worker/sdgb-worker.module';
import { SyncModule } from '../modules/sync/sync.module';
import { UsersModule } from '../modules/users/users.module';
import { WorkerBotStatusController } from './workers/worker-bots.controller';
import { WorkerDxnetApiCallsController } from './workers/worker-dxnet-api-calls.controller';
import { WorkerDxnetJobsController } from './workers/worker-dxnet-jobs.controller';
import { WorkerDxnetTempCacheController } from './workers/worker-dxnet-temp-cache.controller';
import { WorkerExternalApiCallsController } from './workers/worker-external-api-calls.controller';
import { WorkerLogIngestController } from './workers/worker-logs.controller';
import { APP_FILTER } from '@nestjs/core';
import { DxnetBotAssignmentBusyFilter } from '../modules/job/dxnet-job.exceptions';

@Module({
  imports: [
    StatsCardModule,
    AdminModule,
    AndroidAppReleaseModule,
    AndroidWorkflowModule,
    AuthModule,
    AutoUpdateModule,
    AutoUpdateV2Module,
    BotsModule,
    CabinetScoreSyncModule,
    CatalogModule,
    CoverModule,
    JobModule,
    MusicAliasModule,
    MusicModule,
    ObservabilityModule,
    OAuthModule,
    OcrModule,
    ProberExportModule,
    ScoreExportModule,
    ScoreViewsModule,
    SdgbWorkerModule,
    SyncModule,
    UsersModule,
  ],
  controllers: [
    MeStatsCardController,
    PublicStatsCardController,
    UpstreamStatusController,
    AuthController,
    MiniProgramAuthController,
    OAuthController,
    AndroidAppReleaseController,
    AndroidWorkflowController,
    PasskeyAuthController,
    MeController,
    MeAutoUpdateController,
    MeMiniProgramController,
    MeQqBotController,
    InternalQqBotController,
    MePasskeysController,
    MeSessionsController,
    MeCabinetScoreJobsController,
    MeDxnetJobsController,
    MeScoreExportController,
    MeScoreViewsController,
    MeScoreChangesController,
    MeScoreHistoryController,
    MeSyncController,
    MusicCatalogController,
    CoverCatalogController,
    InternalMetricsController,
    ObservabilityController,
    PublicStatisticsController,
    AdminBotsController,
    AdminAndroidAppReleaseController,
    AdminCatalogController,
    AdminDashboardController,
    AdminDxnetJobsController,
    AdminDxnetRoutingControlController,
    AdminObservabilityController,
    AdminSdgbNatsController,
    AdminUsersController,
    WorkerBotStatusController,
    WorkerDxnetApiCallsController,
    WorkerDxnetJobsController,
    WorkerDxnetTempCacheController,
    WorkerExternalApiCallsController,
    WorkerLogIngestController,
  ],
  providers: [
    SharedSecretGuard,
    MetricsScrapeGuard,
    { provide: APP_FILTER, useClass: DxnetBotAssignmentBusyFilter },
  ],
})
export class BackendApiModule {}
