import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type {
  MiniProgramBindBody,
  MiniProgramBindingsResponse,
  MiniProgramProvider,
} from '@maimai-score-hub/shared';
import { and, eq } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';

import { isEntityId, newEntityId } from '../../../common/pg/ids';
import { PgService } from '../../../common/pg/pg.service';
import { miniProgramIdentities } from '../../../common/pg/schema';
import { RedisService } from '../../../common/redis/redis.service';
import { UsersService } from '../../users/services/users.service';
import type { UserRecord } from '../../users/user.types';
import { AuthSessionService, type SessionMeta } from './auth-session.service';

const BIND_TICKET_TTL_SECONDS = 15 * 60;
const UPSTREAM_TIMEOUT_MS = 10_000;

type BindTicketPayload = {
  provider: MiniProgramProvider;
  openid: string;
};

type Code2SessionResponse = {
  openid?: string;
  errcode?: number;
  errmsg?: string;
};

@Injectable()
export class MiniProgramAuthService {
  private readonly logger = new Logger(MiniProgramAuthService.name);

  constructor(
    private readonly pg: PgService,
    private readonly redis: RedisService,
    private readonly users: UsersService,
    private readonly sessions: AuthSessionService,
    private readonly config: ConfigService,
  ) {}

  private getProviderConfig(provider: MiniProgramProvider): {
    appId: string;
    appSecret: string;
    endpoint: string;
  } {
    if (provider === 'wechat') {
      const appId = this.config.get<string>('WECHAT_MINIPROGRAM_APPID')?.trim();
      const appSecret = this.config
        .get<string>('WECHAT_MINIPROGRAM_SECRET')
        ?.trim();
      if (!appId || !appSecret) {
        throw new ServiceUnavailableException({
          code: 'MINIPROGRAM_PROVIDER_NOT_CONFIGURED',
          message: '微信小程序登录暂未配置',
        });
      }
      return {
        appId,
        appSecret,
        endpoint: 'https://api.weixin.qq.com/sns/jscode2session',
      };
    }

    const appId = this.config.get<string>('QQ_MINIPROGRAM_APPID')?.trim();
    const appSecret = this.config.get<string>('QQ_MINIPROGRAM_SECRET')?.trim();
    if (!appId || !appSecret) {
      throw new ServiceUnavailableException({
        code: 'MINIPROGRAM_PROVIDER_NOT_CONFIGURED',
        message: 'QQ 小程序登录暂未配置',
      });
    }
    return {
      appId,
      appSecret,
      endpoint: 'https://api.q.qq.com/sns/jscode2session',
    };
  }

  private bindTicketKey(ticket: string): string {
    return this.redis.key(`mp:bind:${ticket}`);
  }

  protected async exchangeCodeForOpenId(
    provider: MiniProgramProvider,
    code: string,
  ): Promise<string> {
    const { appId, appSecret, endpoint } = this.getProviderConfig(provider);
    const url = new URL(endpoint);
    url.searchParams.set('appid', appId);
    url.searchParams.set('secret', appSecret);
    url.searchParams.set('js_code', code);
    url.searchParams.set('grant_type', 'authorization_code');

    let res: Response;
    try {
      res = await fetch(url.toString(), {
        method: 'GET',
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });
    } catch (err) {
      this.logger.warn(
        `code2session request failed for ${provider}: ${err instanceof Error ? err.message : String(err)}`,
      );
      throw new ServiceUnavailableException({
        code: 'MINIPROGRAM_UPSTREAM_ERROR',
        message: '登录服务暂时不可用，请稍后重试',
      });
    }

    if (!res.ok) {
      this.logger.warn(
        `code2session returned HTTP ${res.status} for ${provider}`,
      );
      throw new ServiceUnavailableException({
        code: 'MINIPROGRAM_UPSTREAM_ERROR',
        message: '登录服务暂时不可用，请稍后重试',
      });
    }

    let data: Code2SessionResponse;
    try {
      data = (await res.json()) as Code2SessionResponse;
    } catch {
      throw new ServiceUnavailableException({
        code: 'MINIPROGRAM_UPSTREAM_ERROR',
        message: '登录服务响应异常，请稍后重试',
      });
    }

    if (
      !data.openid ||
      (typeof data.errcode === 'number' && data.errcode !== 0)
    ) {
      this.logger.warn(
        `code2session rejected for ${provider}: errcode=${data.errcode ?? 'none'}`,
      );
      throw new BadRequestException({
        code: 'MINIPROGRAM_CODE_INVALID',
        message: '登录凭证无效或已过期，请重试',
      });
    }

    return data.openid;
  }

  async loginWithCode(
    provider: MiniProgramProvider,
    code: string,
    meta: SessionMeta = {},
  ) {
    const openid = await this.exchangeCodeForOpenId(provider, code);
    const [identity] = await this.pg.db
      .select({
        id: miniProgramIdentities.id,
        userId: miniProgramIdentities.userId,
      })
      .from(miniProgramIdentities)
      .where(
        and(
          eq(miniProgramIdentities.provider, provider),
          eq(miniProgramIdentities.openid, openid),
        ),
      )
      .limit(1);

    if (identity) {
      let user: UserRecord | null = null;
      try {
        user = await this.users.getById(identity.userId);
      } catch (err) {
        if (!(err instanceof NotFoundException)) {
          throw err;
        }
      }
      if (user) {
        const session = await this.sessions.createSession(
          user.id,
          user.friendCode,
          meta,
        );
        return {
          bound: true as const,
          provider,
          token: session.token,
          refreshToken: session.refreshToken,
          user: {
            id: user.id,
            friendCode: user.friendCode,
            username: user.username ?? null,
          },
        };
      }
    }

    const bindTicket = randomBytes(24).toString('base64url');
    await this.redis.setJson(
      this.bindTicketKey(bindTicket),
      { provider, openid } satisfies BindTicketPayload,
      { ttlSeconds: BIND_TICKET_TTL_SECONDS },
    );
    return {
      bound: false as const,
      provider,
      bindTicket,
    };
  }

  async listBindings(userId: string): Promise<MiniProgramBindingsResponse> {
    if (!isEntityId(userId)) {
      throw new NotFoundException('User not found');
    }
    const rows = await this.pg.db
      .select({
        provider: miniProgramIdentities.provider,
        createdAt: miniProgramIdentities.createdAt,
      })
      .from(miniProgramIdentities)
      .where(eq(miniProgramIdentities.userId, userId));

    const result: MiniProgramBindingsResponse = {
      wechat: { bound: false, boundAt: null },
      qq: { bound: false, boundAt: null },
    };
    for (const row of rows) {
      result[row.provider] = {
        bound: true,
        boundAt: row.createdAt ? row.createdAt.toISOString() : null,
      };
    }
    return result;
  }

  async bindIdentity(userId: string, body: MiniProgramBindBody) {
    if (!isEntityId(userId)) {
      throw new NotFoundException('User not found');
    }

    let provider: MiniProgramProvider;
    let openid: string;
    let ticketKey: string | null = null;

    if (body.bindTicket) {
      ticketKey = this.bindTicketKey(body.bindTicket);
      const cached = await this.redis.getJson<BindTicketPayload>(ticketKey);
      if (!cached?.provider || !cached?.openid) {
        throw new BadRequestException({
          code: 'BIND_TICKET_EXPIRED',
          message: '绑定凭证已过期，请重试',
        });
      }
      provider = cached.provider;
      openid = cached.openid;
    } else if (body.provider && body.code) {
      provider = body.provider;
      openid = await this.exchangeCodeForOpenId(provider, body.code);
    } else {
      throw new BadRequestException('Provide either bindTicket or provider + code');
    }

    await this.pg.withTransaction(async (tx) => {
      const [existing] = await tx
        .select({
          id: miniProgramIdentities.id,
          userId: miniProgramIdentities.userId,
        })
        .from(miniProgramIdentities)
        .where(
          and(
            eq(miniProgramIdentities.provider, provider),
            eq(miniProgramIdentities.openid, openid),
          ),
        )
        .limit(1);

      if (existing) {
        if (existing.userId === userId) {
          await tx
            .update(miniProgramIdentities)
            .set({ updatedAt: new Date() })
            .where(eq(miniProgramIdentities.id, existing.id));
          return;
        }
        if (!body.replace) {
          throw new ConflictException({
            code: 'MINIPROGRAM_ALREADY_BOUND_OTHER',
            message:
              provider === 'qq'
                ? '该 QQ 已绑定其他主站账号'
                : '该微信已绑定其他主站账号',
          });
        }
        await tx
          .delete(miniProgramIdentities)
          .where(eq(miniProgramIdentities.id, existing.id));
      }

      await tx
        .delete(miniProgramIdentities)
        .where(
          and(
            eq(miniProgramIdentities.userId, userId),
            eq(miniProgramIdentities.provider, provider),
          ),
        );

      const now = new Date();
      await tx.insert(miniProgramIdentities).values({
        id: newEntityId(now),
        userId,
        provider,
        openid,
        createdAt: now,
        updatedAt: now,
      });
    });

    if (ticketKey) {
      await this.redis.del(ticketKey);
    }

    return {
      ok: true as const,
      provider,
      bindings: await this.listBindings(userId),
    };
  }

  async unbindIdentity(userId: string, provider: MiniProgramProvider) {
    if (!isEntityId(userId)) {
      throw new NotFoundException('User not found');
    }
    await this.pg.db
      .delete(miniProgramIdentities)
      .where(
        and(
          eq(miniProgramIdentities.userId, userId),
          eq(miniProgramIdentities.provider, provider),
        ),
      );
    return {
      ok: true as const,
      provider,
      bindings: await this.listBindings(userId),
    };
  }
}
