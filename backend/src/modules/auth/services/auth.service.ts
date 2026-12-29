import {
  BadRequestException,
  HttpException,
  Injectable,
  NotFoundException,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';

import { ConfigService } from '@nestjs/config';
import { JobService } from '../../job/services/job.service';
import { JwtService } from '@nestjs/jwt';
import { DauService } from '../../observability/services/dau.service';
import { MetricsService } from '../../observability/services/metrics.service';
import { UsersService } from '../../users/services/users.service';
import { AuthSessionService, type SessionMeta } from './auth-session.service';

export type AuthTokenPayload = {
  sub?: string;
  friendCode?: string;
  sid?: string;
  typ?: string;
  actor?: 'user' | 'qq_bot';
  iat?: number;
  exp?: number;
};

@Injectable()
export class AuthService {
  private readonly skipAuth: boolean;

  constructor(
    private readonly jwt: JwtService,
    private readonly users: UsersService,
    private readonly jobs: JobService,
    private readonly sessions: AuthSessionService,
    config: ConfigService,
    @Optional() private readonly metrics?: MetricsService,
    @Optional() private readonly dau?: DauService,
  ) {
    this.skipAuth = config.get<string>('SKIP_AUTH', 'false') === 'true';
  }

  async requestLogin(
    friendCode: string,
    method: 'bot_sends_request' | 'user_sends_request',
    meta?: SessionMeta,
  ) {
    const normalized = friendCode.trim();
    if (!normalized) {
      throw new BadRequestException('friendCode is required');
    }

    const { user, created } = await this.users.findOrCreateByFriendCode({
      friendCode: normalized,
    });
    const authFlow = created ? 'register' : 'login';

    console.log(this.skipAuth);

    // Skip auth: directly return token without creating job, for testing purposes
    if (this.skipAuth) {
      return {
        skipAuth: true,
        ...(await this.issueTokenForUser(user as never, meta)),
      };
    }

    if (method === 'user_sends_request') {
      const result = await this.createLoginJob(
        normalized,
        'accept_friend_request',
        authFlow,
      );
      const botFriendCode = result.job.botUserFriendCode;
      if (!botFriendCode) {
        this.recordFriendAuthOutcome(authFlow, 'failed', 'no_bot');
        throw new BadRequestException('当前没有可用的 Bot');
      }

      return {
        ...result,
        userId: user._id,
        botFriendCode,
        createdAt: result.job.createdAt,
      };
    }

    const result = await this.createLoginJob(
      normalized,
      'send_friend_request',
      authFlow,
    );

    return { ...result, userId: user._id };
  }

  private async createLoginJob(
    friendCode: string,
    jobType: 'accept_friend_request' | 'send_friend_request',
    authFlow: 'register' | 'login',
  ) {
    try {
      return await this.jobs.create({
        friendCode,
        jobType,
        context: { authFlow },
      });
    } catch (err) {
      this.recordFriendAuthOutcome(
        authFlow,
        'failed',
        extractLoginJobErrorCode(err),
      );
      throw err;
    }
  }

  private recordFriendAuthOutcome(
    authFlow: 'register' | 'login',
    outcome: 'success' | 'failed',
    errorCode?: string,
  ): void {
    if (authFlow === 'register') {
      this.metrics?.recordAuthRegister('dxnet_qr', outcome, errorCode);
    } else {
      this.metrics?.recordAuthLogin('dxnet_qr', outcome, errorCode);
    }
  }

  async checkStatus(jobId: string, meta?: SessionMeta) {
    const job = await this.jobs.get(jobId);
    const status = job.status;
    if (
      job.jobType !== 'accept_friend_request' &&
      job.jobType !== 'send_friend_request'
    ) {
      throw new BadRequestException('Not a login request job');
    }

    const verified =
      status === 'completed' ||
      (job.jobType === 'accept_friend_request' &&
        job.stage === 'accept_request');

    if (verified) {
      const user = await this.users.findByFriendCode(job.friendCode);
      if (!user) {
        throw new NotFoundException('User not found for job');
      }

      const userId = String(user._id);
      if (job.profile) {
        await this.users.update(userId, { profile: job.profile });
      }
      this.updateLastActiveAt(userId);

      const signed = await this.issueTokenForUser(user as never, meta);
      const authFlow =
        job.context?.authFlow === 'register' ? 'register' : 'login';
      if (status === 'completed' && authFlow === 'register') {
        await this.jobs
          .ensureInitialRegisterSyncJob?.({
            id: job.id,
            friendCode: job.friendCode,
            botUserFriendCode: job.botUserFriendCode ?? null,
            jobType: job.jobType,
            status: job.status,
            context: job.context ?? null,
          })
          .catch(() => undefined);
      }
      this.recordFriendAuthOutcome(authFlow, 'success');
      this.dau?.recordActiveUser('login', user.friendCode);
      this.dau?.recordActiveUser('site', user.friendCode);
      return {
        status,
        token: signed.token,
        refreshToken: signed.refreshToken,
        user: signed.user,
      };
    }

    return { status, job };
  }

  async loginWithPassword(
    login: { friendCode?: string; username?: string },
    password: string,
    meta?: SessionMeta,
  ) {
    const user = await this.users.verifyPasswordCredentials(login, password);
    if (!user) {
      this.metrics?.recordAuthLogin(
        'password',
        'failed',
        'invalid_credentials',
      );
      throw new UnauthorizedException('账号或密码不正确');
    }
    this.updateLastActiveAt(String(user._id));
    const issued = await this.issueTokenForUser(user as never, meta);
    this.metrics?.recordAuthLogin('password', 'success');
    this.dau?.recordActiveUser('login', issued.user.friendCode);
    this.dau?.recordActiveUser('site', issued.user.friendCode);
    return issued;
  }

  async verifyLoginRequest(jobId: string) {
    const job = await this.jobs.get(jobId);
    if (
      job.jobType !== 'accept_friend_request' &&
      job.jobType !== 'send_friend_request'
    ) {
      throw new BadRequestException(
        'verify is only valid for login friend-request jobs',
      );
    }
    return { job: await this.jobs.wake(jobId) };
  }

  verifyToken(token: string): AuthTokenPayload | null {
    try {
      return this.jwt.verify<AuthTokenPayload>(token);
    } catch {
      return null;
    }
  }

  /**
   * Issue a short-lived (5 min) restricted JWT for the official QQ Bot bridge.
   * Does not create an `auth_sessions` row, so it never pollutes the user's
   * login-device list. Revocation uses Redis marker `sid = qqbot:<bindingId>`.
   */
  async issueQqBotToken(
    userId: string,
    friendCode: string,
    bindingId: string,
  ): Promise<{ token: string; expiresInSeconds: number }> {
    const expiresInSeconds = 300;
    const now = Math.floor(Date.now() / 1000);
    const token = await this.jwt.signAsync(
      {
        sub: userId,
        friendCode,
        sid: `qqbot:${bindingId}`,
        typ: 'access',
        actor: 'qq_bot',
        iat: now,
      },
      { expiresIn: expiresInSeconds },
    );
    return { token, expiresInSeconds };
  }

  /**
   * 更新用户最后活跃时间（fire-and-forget）
   */
  updateLastActiveAt(userId: string): void {
    this.users.updateLastActiveAt(userId).catch(() => {});
  }

  async issueTokenForUser(
    user: {
      _id: unknown;
      friendCode: string;
      [key: string]: unknown;
    },
    meta?: SessionMeta,
  ): Promise<{
    token: string;
    refreshToken: string;
    user: { id: string; friendCode: string; [key: string]: unknown };
  }> {
    const safeUser = { ...user };
    delete safeUser.passwordHash;
    delete safeUser.divingFishImportToken;
    delete safeUser.lxnsImportToken;
    delete safeUser.cabinetUserId;
    const userId = String(user._id);
    const issued = await this.sessions.createSession(
      userId,
      user.friendCode,
      meta,
    );
    return {
      token: issued.token,
      refreshToken: issued.refreshToken,
      user: { ...safeUser, id: userId, friendCode: user.friendCode },
    };
  }
}

function extractLoginJobErrorCode(err: unknown): string {
  if (err instanceof HttpException) {
    const response = err.getResponse();
    if (
      response &&
      typeof response === 'object' &&
      'code' in response &&
      typeof (response as { code?: unknown }).code === 'string' &&
      (response as { code: string }).code.trim()
    ) {
      return (response as { code: string }).code.trim();
    }
  }
  return 'request_failed';
}
