import { Module } from '@nestjs/common';

import { AuthModule } from '../auth/auth.module';
import { MusicModule } from '../music/music.module';
import { SyncModule } from '../sync/sync.module';
import { UsersModule } from '../users/users.module';
import { OAuthBearerGuard } from './guards/oauth-bearer.guard';
import { OAuthService } from './oauth.service';

@Module({
  imports: [AuthModule, UsersModule, SyncModule, MusicModule],
  providers: [OAuthService, OAuthBearerGuard],
  exports: [OAuthService, OAuthBearerGuard],
})
export class OAuthModule {}
