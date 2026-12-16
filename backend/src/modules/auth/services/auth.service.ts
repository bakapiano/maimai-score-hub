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

    const { user } = await this.users.findOrCreateByFriendCode({
      friendCode: normalized,
    });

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
      );
      const botFriendCode = result.job.botUserFriendCode;
      if (!botFriendCode) {
        this.metrics?.recordAuthLogin('dxnet_qr', 'failed', 'no_bot');
        throw new BadRequestException('当前没有可用的 Bot');
      }

      return {
        ...result,
        userId: user._id,
        botFriendCode,
        createdAt: result.job.createdAt,
      };
    }

    const result = await this.createLoginJob(normalized, 'send_friend_request');

    return { ...result, userId: user._id };
  }

  private async createLoginJob(
    friendCode: string,
    jobType: 'accept_friend_request' | 'send_friend_request',
  ) {
    try {
      return await this.jobs.create({ friendCode, jobType });
    } catch (err) {
      this.metrics?.recordAuthLogin(
        'dxnet_qr',
        'failed',
        extractLoginJobErrorCode(err),
      );
      throw err;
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

      const signed = await this.issueTokenForUser(user as never, meta);
      this.metrics?.recordAuthLogin('dxnet_qr', 'success');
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
