import { Module, forwardRef } from '@nestjs/common';

import { SdgbWorkerModule } from '../sdgb-worker/sdgb-worker.module';
import { UsersModule } from '../users/users.module';
import { BotFriendSnapshotService } from './services/bot-friend-snapshot.service';
import { BotFriendshipPoolService } from './services/bot-friendship-pool.service';
import { BotPlayerQrControlService } from './services/bot-player-qr-control.service';
import { BotStatusService } from './services/bot-status.service';

@Module({
  imports: [SdgbWorkerModule, forwardRef(() => UsersModule)],
  providers: [
    BotStatusService,
    BotFriendSnapshotService,
    BotFriendshipPoolService,
    BotPlayerQrControlService,
  ],
  exports: [
    BotStatusService,
    BotFriendSnapshotService,
    BotFriendshipPoolService,
    BotPlayerQrControlService,
  ],
})
export class BotsModule {}
