import { ConfigModule, ConfigService } from '@nestjs/config';
import { Module, forwardRef } from '@nestjs/common';

import { AuthGuard } from './guards/auth.guard';
import { AuthService } from './services/auth.service';
import { AuthSessionService } from './services/auth-session.service';
import { BotsModule } from '../bots/bots.module';
import { JobModule } from '../job/job.module';
import { JwtModule } from '@nestjs/jwt';
import { QrLoginService } from './services/qr-login.service';
import { PasskeyService } from './services/passkey.service';
import { MiniProgramAuthService } from './services/mini-program-auth.service';
import { CabinetIdentityMatcherService } from './services/cabinet-identity-matcher.service';
import { SdgbWorkerModule } from '../sdgb-worker/sdgb-worker.module';
import { SyncModule } from '../sync/sync.module';
import { UsersModule } from '../users/users.module';
import { randomBytes } from 'node:crypto';

@Module({
  imports: [
    ConfigModule,
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        secret:
          config.get<string>('AUTH_JWT_SECRET') ||
          randomBytes(32).toString('hex'),
        signOptions: { expiresIn: '7d' },
      }),
    }),
    UsersModule,
    SdgbWorkerModule,
    SyncModule,
    BotsModule,
    forwardRef(() => JobModule),
  ],
  providers: [
    AuthService,
    AuthSessionService,
    AuthGuard,
    CabinetIdentityMatcherService,
    QrLoginService,
    PasskeyService,
    MiniProgramAuthService,
  ],
  exports: [
    AuthService,
    AuthSessionService,
    AuthGuard,
    CabinetIdentityMatcherService,
    QrLoginService,
    PasskeyService,
    MiniProgramAuthService,
  ],
})
export class AuthModule {}
