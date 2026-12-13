import { Module, forwardRef } from '@nestjs/common';

import { AuthModule } from '../auth/auth.module';
import { SdgbWorkerModule } from '../sdgb-worker/sdgb-worker.module';
import { StatsCardModule } from '../stats-card/stats-card.module';
import { SyncModule } from '../sync/sync.module';
import { AccountDeletionService } from './services/account-deletion.service';
import { CabinetService } from './services/cabinet.service';
import { UsersService } from './services/users.service';

@Module({
  imports: [
    StatsCardModule,
    forwardRef(() => AuthModule),
    SdgbWorkerModule,
    SyncModule,
  ],
  providers: [UsersService, CabinetService, AccountDeletionService],
  exports: [UsersService, CabinetService, AccountDeletionService],
})
export class UsersModule {}
