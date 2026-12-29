import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import type {
  QqBotBindByTokenRequest,
  QqBotBindingItem,
  QqBotBindingsResponse,
  QqBotConsumeBindTicketBody,
  QqBotCreateBindTicketRequest,
  QqBotCreateBindTicketResponse,
  QqBotIdType,
  QqBotInspectBindTicketResponse,
  QqBotInternalUpdatePreferencesBody,
  QqBotSessionRequest,
  QqBotSessionResponse,
  QqBotUnbindRequest,
} from '@maimai-score-hub/shared';
import { and, eq } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';

import { isEntityId, newEntityId } from '../../../common/pg/ids';
import { PgService } from '../../../common/pg/pg.service';
import {
  qqBotIdentities,
  type QqBotIdentityRow,
} from '../../../common/pg/schema';
import { RedisService } from '../../../common/redis/redis.service';
import { UsersService } from '../../users/services/users.service';
import type { UserRecord } from '../../users/user.types';
import { AuthSessionService } from './auth-session.service';
import { AuthService } from './auth.service';

const BIND_TICKET_TTL_SECONDS = 15 * 60;

type BindTicketPayload = {
  botAppId: string;
  idType: QqBotIdType;
  externalId: string;
};

export function maskExternalId(externalId: string): string {
  const trimmed = externalId.trim();
  if (trimmed.length <= 8) {
    return trimmed.length <= 2
      ? '*'.repeat(trimmed.length)
      : `${trimmed[0]}****${trimmed[trimmed.length - 1]}`;
  }
  return `${trimmed.slice(0, 4)}****${trimmed.slice(-4)}`;
}

export function qqBotSid(bindingId: string): string {
  return `qqbot:${bindingId}`;
}

@Injectable()
export class QqBotAuthService {
  private readonly logger = new Logger(QqBotAuthService.name);

  constructor(
    private readonly pg: PgService,
    private readonly redis: RedisService,
    private readonly users: UsersService,
    private readonly auth: AuthService,
    private readonly sessions: AuthSessionService,
  ) {}

  private bindTicketKey(ticket: string): string {
    return this.redis.key(`qqbot:ticket:${ticket}`);
  }

  private toBindingItem(row: QqBotIdentityRow): QqBotBindingItem {
    return {
      id: row.id,
      botAppId: row.botAppId,
      idType: row.idType,
      externalIdMasked: maskExternalId(row.externalId),
      notifyEnabled: Boolean(row.notifyEnabled),
      createdAt:
        row.createdAt instanceof Date
          ? row.createdAt.toISOString()
          : String(row.createdAt),
      updatedAt:
        row.updatedAt instanceof Date
          ? row.updatedAt.toISOString()
          : String(row.updatedAt),
    };
  }

  private toSessionUser(user: UserRecord) {
    const profileName =
      (user.profile as { username?: string | null } | null)?.username?.trim() ||
      null;
    const displayName = user.username?.trim() || profileName || user.friendCode;
    return {
      id: user.id,
      friendCode: user.friendCode,
      displayName,
      hasCabinetUserId:
        user.cabinetUserId !== null && user.cabinetUserId !== undefined,
      autoUpdate: Boolean(user.autoUpdate),
      hasDivingFishImportToken: Boolean(user.divingFishImportToken),
      hasLxnsImportToken: Boolean(user.lxnsImportToken),
    };
  }

  private async findByExternalId(
    botAppId: string,
    idType: QqBotIdType,
    externalId: string,
  ): Promise<QqBotIdentityRow | null> {
    const [row] = await this.pg.db
      .select()
      .from(qqBotIdentities)
      .where(
        and(
          eq(qqBotIdentities.botAppId, botAppId),
          eq(qqBotIdentities.idType, idType),
          eq(qqBotIdentities.externalId, externalId),
        ),
      )
      .limit(1);
    return row ?? null;
  }

  private async findByUserAndApp(
    userId: string,
    botAppId: string,
    idType: QqBotIdType,
  ): Promise<QqBotIdentityRow | null> {
    const [row] = await this.pg.db
      .select()
      .from(qqBotIdentities)
      .where(
        and(
          eq(qqBotIdentities.userId, userId),
          eq(qqBotIdentities.botAppId, botAppId),
          eq(qqBotIdentities.idType, idType),
        ),
      )
      .limit(1);
    return row ?? null;
  }

  private async bindIdentityForUser(
    userId: string,
    input: {
      botAppId: string;
      idType: QqBotIdType;
      externalId: string;
      forceRebind?: boolean;
      notifyEnabled?: boolean;
    },
  ): Promise<QqBotBindingItem> {
    const existingForUser = await this.findByUserAndApp(
      userId,
      input.botAppId,
      input.idType,
    );
    if (existingForUser && existingForUser.externalId !== input.externalId) {
      throw new ConflictException({
        code: 'USER_ALREADY_BOUND_OTHER_QQ',
        message:
          '当前 Score Hub 账号已绑定其他 QQ，请先在设置页解绑原 QQ 后再绑定',
      });
    }

    const existingForExt = await this.findByExternalId(
      input.botAppId,
      input.idType,
      input.externalId,
    );
    const now = new Date();

    if (existingForExt) {
      if (existingForExt.userId === userId) {
        const [updated] = await this.pg.db
          .update(qqBotIdentities)
          .set({
            updatedAt: now,
            ...(input.notifyEnabled !== undefined
              ? { notifyEnabled: input.notifyEnabled }
              : {}),
          })
          .where(eq(qqBotIdentities.id, existingForExt.id))
          .returning();
        return this.toBindingItem(updated ?? existingForExt);
      }

      let existingFriendCode: string | null = null;
      try {
        const prevUser = await this.users.getById(existingForExt.userId);
        existingFriendCode = prevUser.friendCode;
      } catch (err) {
        if (!(err instanceof NotFoundException)) {
          throw err;
        }
      }

      if (!input.forceRebind) {
        throw new ConflictException({
          code: 'QQ_ALREADY_BOUND',
          message: '当前 QQ 已绑定其他 Score Hub 账号，确认换绑后将解除原绑定',
          existingFriendCode,
        });
      }

      await this.pg.db
        .delete(qqBotIdentities)
        .where(eq(qqBotIdentities.id, existingForExt.id));
      await this.sessions.markSessionsRevoked([qqBotSid(existingForExt.id)]);
    }

    const id = newEntityId();
    const [inserted] = await this.pg.db
      .insert(qqBotIdentities)
      .values({
        id,
        userId,
        botAppId: input.botAppId,
        idType: input.idType,
        externalId: input.externalId,
        notifyEnabled: input.notifyEnabled ?? false,
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    return this.toBindingItem(
      inserted ?? {
        id,
        userId,
        botAppId: input.botAppId,
        idType: input.idType,
        externalId: input.externalId,
        notifyEnabled: input.notifyEnabled ?? false,
        createdAt: now,
        updatedAt: now,
      },
    );
  }

  async exchangeSession(
    input: QqBotSessionRequest,
  ): Promise<QqBotSessionResponse> {
    const row = await this.findByExternalId(
      input.botAppId,
      input.idType,
      input.externalId,
    );
    if (!row) {
      throw new NotFoundException({
        code: 'QQ_BOT_NOT_BOUND',
        message: '尚未绑定 Score Hub 账号',
      });
    }

    let user: UserRecord;
    try {
      user = await this.users.getById(row.userId);
    } catch (err) {
      if (err instanceof NotFoundException) {
        throw new NotFoundException({
          code: 'QQ_BOT_NOT_BOUND',
          message: '绑定账号不存在或已注销',
        });
      }
      throw err;
    }

    const issued = await this.auth.issueQqBotToken(
      user.id,
      user.friendCode,
      row.id,
    );
    return {
      token: issued.token,
      expiresInSeconds: issued.expiresInSeconds,
      binding: this.toBindingItem(row),
      user: this.toSessionUser(user),
    };
  }

  async bindByToken(input: QqBotBindByTokenRequest): Promise<{
    binding: QqBotBindingItem;
    user: ReturnType<QqBotAuthService['toSessionUser']>;
  }> {
    const payload = this.auth.verifyToken(input.userToken);
    if (!payload?.sub) {
      throw new UnauthorizedException({
        code: 'USER_TOKEN_INVALID',
        message: '临时登录凭证无效或已过期',
      });
    }
    if (payload.actor === 'qq_bot') {
      throw new BadRequestException({
        code: 'QQ_BOT_TOKEN_NOT_ALLOWED',
        message: '不能使用 Bot 凭证执行绑定',
      });
    }
    if (payload.sid && (await this.sessions.isSessionRevoked(payload.sid))) {
      throw new UnauthorizedException({
        code: 'USER_TOKEN_INVALID',
        message: '临时登录凭证已失效',
      });
    }

    const user = await this.users.getById(payload.sub);
    const binding = await this.bindIdentityForUser(user.id, {
      botAppId: input.botAppId,
      idType: input.idType,
      externalId: input.externalId,
      forceRebind: input.forceRebind,
    });

    // Revoke the temporary login session created solely for QQ Bot binding so
    // it never pollutes the user's active device list.
    if (payload.sid && isEntityId(payload.sid)) {
      await this.sessions
        .revokeSession(user.id, payload.sid)
        .catch((err: unknown) => {
          this.logger.warn(
            `Failed to revoke temp binding session sid=${payload.sid}: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
    }

    return {
      binding,
      user: this.toSessionUser(user),
    };
  }

  async createBindTicket(
    input: QqBotCreateBindTicketRequest,
  ): Promise<QqBotCreateBindTicketResponse> {
    const ticket = randomBytes(24).toString('base64url');
    const payload: BindTicketPayload = {
      botAppId: input.botAppId,
      idType: input.idType,
      externalId: input.externalId,
    };
    await this.redis.setJson(this.bindTicketKey(ticket), payload, {
      ttlSeconds: BIND_TICKET_TTL_SECONDS,
    });
    return { ticket, expiresInSeconds: BIND_TICKET_TTL_SECONDS };
  }

  async inspectBindTicket(
    userId: string,
    ticket: string,
  ): Promise<QqBotInspectBindTicketResponse> {
    const trimmed = ticket.trim();
    const payload = trimmed
      ? await this.redis.getJson<BindTicketPayload>(this.bindTicketKey(trimmed))
      : null;
    if (!payload?.botAppId || !payload?.externalId || !payload?.idType) {
      return {
        valid: false,
        botAppId: '',
        idType: 'openid',
        externalIdMasked: '',
        alreadyBoundToCurrentUser: false,
        existingBoundToAnotherUser: false,
        existingFriendCode: null,
        currentUserAlreadyBoundOtherExternalId: false,
      };
    }

    const existingForExt = await this.findByExternalId(
      payload.botAppId,
      payload.idType,
      payload.externalId,
    );
    const existingForUser = await this.findByUserAndApp(
      userId,
      payload.botAppId,
      payload.idType,
    );

    const alreadyBoundToCurrentUser = existingForExt?.userId === userId;
    const existingBoundToAnotherUser = Boolean(
      existingForExt && existingForExt.userId !== userId,
    );
    let existingFriendCode: string | null = null;
    if (existingBoundToAnotherUser && existingForExt) {
      try {
        const prevUser = await this.users.getById(existingForExt.userId);
        existingFriendCode = prevUser.friendCode;
      } catch (err) {
        if (!(err instanceof NotFoundException)) {
          throw err;
        }
      }
    }

    const currentUserAlreadyBoundOtherExternalId = Boolean(
      existingForUser && existingForUser.externalId !== payload.externalId,
    );

    return {
      valid: true,
      botAppId: payload.botAppId,
      idType: payload.idType,
      externalIdMasked: maskExternalId(payload.externalId),
      alreadyBoundToCurrentUser,
      existingBoundToAnotherUser,
      existingFriendCode,
      currentUserAlreadyBoundOtherExternalId,
    };
  }

  async consumeBindTicket(
    userId: string,
    body: QqBotConsumeBindTicketBody,
  ): Promise<{ binding: QqBotBindingItem }> {
    const key = this.bindTicketKey(body.ticket);
    const payload = await this.redis.getJson<BindTicketPayload>(key);
    if (!payload?.botAppId || !payload?.externalId || !payload?.idType) {
      throw new BadRequestException({
        code: 'QQ_BIND_TICKET_EXPIRED',
        message: '绑定链接已过期，请在 QQ 中重新发送 /bind 获取新链接',
      });
    }

    // Keep the ticket on 409 QQ_ALREADY_BOUND so the user can confirm rebind
    // using the same ticket without bouncing back to QQ.
    const binding = await this.bindIdentityForUser(userId, {
      botAppId: payload.botAppId,
      idType: payload.idType,
      externalId: payload.externalId,
      forceRebind: body.forceRebind,
      notifyEnabled: body.notifyEnabled,
    });

    await this.redis.del(key);
    return { binding };
  }

  async unbindByExternalId(
    input: QqBotUnbindRequest,
  ): Promise<{ ok: true; unbound: boolean }> {
    const deleted = await this.pg.db
      .delete(qqBotIdentities)
      .where(
        and(
          eq(qqBotIdentities.botAppId, input.botAppId),
          eq(qqBotIdentities.idType, input.idType),
          eq(qqBotIdentities.externalId, input.externalId),
        ),
      )
      .returning({ id: qqBotIdentities.id });

    if (deleted.length > 0) {
      await this.sessions.markSessionsRevoked(
        deleted.map((row) => qqBotSid(row.id)),
      );
    }
    return { ok: true as const, unbound: deleted.length > 0 };
  }

  async unbindByUser(
    userId: string,
    botAppId: string,
  ): Promise<{ ok: true; unboundCount: number }> {
    const deleted = await this.pg.db
      .delete(qqBotIdentities)
      .where(
        and(
          eq(qqBotIdentities.userId, userId),
          eq(qqBotIdentities.botAppId, botAppId),
        ),
      )
      .returning({ id: qqBotIdentities.id });

    if (deleted.length > 0) {
      await this.sessions.markSessionsRevoked(
        deleted.map((row) => qqBotSid(row.id)),
      );
    }
    return { ok: true as const, unboundCount: deleted.length };
  }

  async listBindingsForUser(userId: string): Promise<QqBotBindingsResponse> {
    const rows = await this.pg.db
      .select()
      .from(qqBotIdentities)
      .where(eq(qqBotIdentities.userId, userId));
    return {
      bindings: rows.map((row) => this.toBindingItem(row)),
    };
  }

  async updatePreferencesForUser(
    userId: string,
    botAppId: string,
    input: { notifyEnabled: boolean },
  ): Promise<{ binding: QqBotBindingItem }> {
    const [updated] = await this.pg.db
      .update(qqBotIdentities)
      .set({
        notifyEnabled: input.notifyEnabled,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(qqBotIdentities.userId, userId),
          eq(qqBotIdentities.botAppId, botAppId),
        ),
      )
      .returning();
    if (!updated) {
      throw new NotFoundException({
        code: 'QQ_BOT_NOT_BOUND',
        message: '未找到对应的 QQ 机器人绑定记录',
      });
    }
    return { binding: this.toBindingItem(updated) };
  }

  async updatePreferencesByExternalId(
    input: QqBotInternalUpdatePreferencesBody,
  ): Promise<{ binding: QqBotBindingItem }> {
    const [updated] = await this.pg.db
      .update(qqBotIdentities)
      .set({
        notifyEnabled: input.notifyEnabled,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(qqBotIdentities.botAppId, input.botAppId),
          eq(qqBotIdentities.idType, input.idType),
          eq(qqBotIdentities.externalId, input.externalId),
        ),
      )
      .returning();
    if (!updated) {
      throw new NotFoundException({
        code: 'QQ_BOT_NOT_BOUND',
        message: '尚未绑定 Score Hub 账号',
      });
    }
    return { binding: this.toBindingItem(updated) };
  }
}
