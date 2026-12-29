import {
  BadRequestException,
  ConflictException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';

import type { PgService } from '../../../common/pg/pg.service';
import type { QqBotIdentityRow } from '../../../common/pg/schema';
import type { RedisService } from '../../../common/redis/redis.service';
import type { UsersService } from '../../users/services/users.service';
import type { AuthSessionService } from './auth-session.service';
import type { AuthService } from './auth.service';
import {
  QqBotAuthService,
  maskExternalId,
  qqBotSid,
} from './qq-bot-auth.service';

type FakeUser = {
  id: string;
  friendCode: string;
  username: string | null;
  profile: { username?: string | null } | null;
  cabinetUserId: number | null;
  autoUpdate: boolean;
  divingFishImportToken: string | null;
  lxnsImportToken: string | null;
};

const userA: FakeUser = {
  id: '507f1f77bcf86cd799439011',
  friendCode: '111111111111111',
  username: 'playerA',
  profile: { username: 'A' },
  cabinetUserId: 12345,
  autoUpdate: true,
  divingFishImportToken: 'df-tok',
  lxnsImportToken: null,
};

const userB: FakeUser = {
  id: '507f1f77bcf86cd799439022',
  friendCode: '222222222222222',
  username: null,
  profile: { username: 'PlayerB' },
  cabinetUserId: null,
  autoUpdate: false,
  divingFishImportToken: null,
  lxnsImportToken: null,
};

function extractFilters(expr: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!expr || typeof expr !== 'object') {
    return out;
  }
  const e = expr as { queryChunks?: unknown[] };
  if (!Array.isArray(e.queryChunks)) {
    return out;
  }
  let pendingCol: string | null = null;
  for (const chunk of e.queryChunks) {
    if (chunk && typeof chunk === 'object') {
      const c = chunk as {
        name?: string;
        encoder?: unknown;
        value?: unknown;
        queryChunks?: unknown[];
      };
      if (Array.isArray(c.queryChunks)) {
        Object.assign(out, extractFilters(c));
      } else if (typeof c.name === 'string' && 'table' in c) {
        pendingCol = c.name;
      } else if ('encoder' in c && pendingCol) {
        out[pendingCol] = c.value;
        pendingCol = null;
      }
    }
  }
  return out;
}

function createFakePg() {
  const rows: QqBotIdentityRow[] = [];
  const colToKey: Record<string, keyof QqBotIdentityRow> = {
    id: 'id',
    user_id: 'userId',
    bot_app_id: 'botAppId',
    id_type: 'idType',
    external_id: 'externalId',
    notify_enabled: 'notifyEnabled',
  };

  function matchRows(whereExpr: unknown): QqBotIdentityRow[] {
    const filters = extractFilters(whereExpr);
    return rows.filter((row) =>
      Object.entries(filters).every(([col, val]) => {
        const key = colToKey[col];
        return key ? row[key] === val : true;
      }),
    );
  }

  const db = {
    select: () => ({
      from: () => ({
        where: (whereExpr: unknown) => {
          const matched = matchRows(whereExpr);
          return Object.assign(Promise.resolve(matched), {
            limit: (n: number) => Promise.resolve(matched.slice(0, n)),
          });
        },
      }),
    }),
    insert: () => ({
      values: (val: QqBotIdentityRow) => {
        rows.push({ ...val });
        return {
          returning: () => Promise.resolve([{ ...val }]),
        };
      },
    }),
    update: () => ({
      set: (patch: Partial<QqBotIdentityRow>) => ({
        where: (whereExpr: unknown) => {
          const matched = matchRows(whereExpr);
          for (const row of matched) {
            Object.assign(row, patch);
          }
          return {
            returning: () => Promise.resolve(matched.map((r) => ({ ...r }))),
          };
        },
      }),
    }),
    delete: () => ({
      where: (whereExpr: unknown) => {
        const matched = matchRows(whereExpr);
        const ids = new Set(matched.map((r) => r.id));
        for (let i = rows.length - 1; i >= 0; i--) {
          if (ids.has(rows[i].id)) {
            rows.splice(i, 1);
          }
        }
        return {
          returning: () => Promise.resolve(matched.map((r) => ({ id: r.id }))),
        };
      },
    }),
  };

  return { pg: { db } as unknown as PgService, rows };
}

function createFakeRedis() {
  const store = new Map<string, unknown>();
  const redis = {
    key: (suffix: string) => `test:${suffix}`,
    getJson: jest.fn((key: string) => Promise.resolve(store.get(key) ?? null)),
    setJson: jest.fn((key: string, value: unknown) => {
      store.set(key, value);
      return Promise.resolve();
    }),
    del: jest.fn((key: string) => {
      store.delete(key);
      return Promise.resolve();
    }),
  } as unknown as RedisService;
  return { redis, store };
}

function setup() {
  const { pg, rows } = createFakePg();
  const { redis, store } = createFakeRedis();
  const userMap = new Map<string, FakeUser>([
    [userA.id, userA],
    [userB.id, userB],
  ]);
  const users = {
    getById: jest.fn((id: string) => {
      const u = userMap.get(id);
      if (!u) {
        return Promise.reject(new NotFoundException('User not found'));
      }
      return Promise.resolve(u);
    }),
  } as unknown as UsersService;

  const auth = {
    verifyToken: jest.fn((token: string) => {
      if (token === 'token-a') {
        return {
          sub: userA.id,
          friendCode: userA.friendCode,
          sid: '507f1f77bcf86cd7994390aa',
          actor: 'user',
        };
      }
      if (token === 'token-b') {
        return {
          sub: userB.id,
          friendCode: userB.friendCode,
          sid: '507f1f77bcf86cd7994390bb',
          actor: 'user',
        };
      }
      if (token === 'token-bot') {
        return {
          sub: userA.id,
          friendCode: userA.friendCode,
          sid: 'qqbot:some-id',
          actor: 'qq_bot',
        };
      }
      return null;
    }),
    issueQqBotToken: jest.fn(
      (userId: string, friendCode: string, bindingId: string) =>
        Promise.resolve({
          token: `jwt:${userId}:${friendCode}:${bindingId}`,
          expiresInSeconds: 300,
        }),
    ),
  } as unknown as AuthService;

  const revokeSession = jest.fn(() => Promise.resolve({ ok: true as const }));
  const markSessionsRevoked = jest.fn(() => Promise.resolve(undefined));
  const sessions = {
    isSessionRevoked: jest.fn(() => Promise.resolve(false)),
    revokeSession,
    markSessionsRevoked,
  } as unknown as AuthSessionService;

  const service = new QqBotAuthService(pg, redis, users, auth, sessions);
  return {
    service,
    rows,
    store,
    auth,
    sessions,
    revokeSession,
    markSessionsRevoked,
  };
}

describe('QqBotAuthService binding', () => {
  it('masks external IDs safely', () => {
    expect(maskExternalId('B7C65AB5DCA2B0E1CF928F4AF3A31682')).toBe(
      'B7C6****1682',
    );
    expect(maskExternalId('123456')).toBe('1****6');
  });

  it('binds via user token and revokes the temporary login session', async () => {
    const { service, rows, revokeSession } = setup();
    const res = await service.bindByToken({
      botAppId: '1906852436',
      idType: 'openid',
      externalId: 'B7C65AB5DCA2B0E1CF928F4AF3A31682',
      userToken: 'token-a',
    });

    expect(rows).toHaveLength(1);
    expect(res.binding.externalIdMasked).toBe('B7C6****1682');
    expect(res.user.displayName).toBe('playerA');
    expect(revokeSession).toHaveBeenCalledWith(
      userA.id,
      '507f1f77bcf86cd7994390aa',
    );
  });

  it('rejects invalid or qq_bot token in bindByToken', async () => {
    const { service } = setup();
    await expect(
      service.bindByToken({
        botAppId: '1906852436',
        idType: 'openid',
        externalId: 'AAA111BBB222',
        userToken: 'bad',
      }),
    ).rejects.toThrow(UnauthorizedException);

    await expect(
      service.bindByToken({
        botAppId: '1906852436',
        idType: 'openid',
        externalId: 'AAA111BBB222',
        userToken: 'token-bot',
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('enforces conflict rules and supports forceRebind with immediate revocation', async () => {
    const { service, rows, markSessionsRevoked } = setup();
    const first = await service.bindByToken({
      botAppId: '1906852436',
      idType: 'openid',
      externalId: 'OPENID_ONE_123456',
      userToken: 'token-a',
    });

    await expect(
      service.bindByToken({
        botAppId: '1906852436',
        idType: 'openid',
        externalId: 'OPENID_TWO_654321',
        userToken: 'token-a',
      }),
    ).rejects.toThrow(ConflictException);

    await expect(
      service.bindByToken({
        botAppId: '1906852436',
        idType: 'openid',
        externalId: 'OPENID_ONE_123456',
        userToken: 'token-b',
      }),
    ).rejects.toThrow(ConflictException);

    const rebound = await service.bindByToken({
      botAppId: '1906852436',
      idType: 'openid',
      externalId: 'OPENID_ONE_123456',
      userToken: 'token-b',
      forceRebind: true,
    });

    expect(rows).toHaveLength(1);
    expect(rows[0].userId).toBe(userB.id);
    expect(rebound.binding.id).not.toBe(first.binding.id);
    expect(markSessionsRevoked).toHaveBeenCalledWith([
      qqBotSid(first.binding.id),
    ]);
  });
});

describe('QqBotAuthService tickets and sessions', () => {
  it('creates, inspects, keeps ticket on 409, and consumes bind ticket once', async () => {
    const { service, store } = setup();
    await service.bindByToken({
      botAppId: '1906852436',
      idType: 'openid',
      externalId: 'OPENID_TICKET_9999',
      userToken: 'token-a',
    });

    const { ticket, expiresInSeconds } = await service.createBindTicket({
      botAppId: '1906852436',
      idType: 'openid',
      externalId: 'OPENID_TICKET_9999',
    });
    expect(expiresInSeconds).toBe(900);

    const inspectB = await service.inspectBindTicket(userB.id, ticket);
    expect(inspectB.valid).toBe(true);
    expect(inspectB.existingBoundToAnotherUser).toBe(true);
    expect(inspectB.existingFriendCode).toBe(userA.friendCode);

    await expect(
      service.consumeBindTicket(userB.id, { ticket }),
    ).rejects.toThrow(ConflictException);
    expect(store.size).toBe(1);

    const consumed = await service.consumeBindTicket(userB.id, {
      ticket,
      forceRebind: true,
    });
    expect(consumed.binding.botAppId).toBe('1906852436');
    expect(store.size).toBe(0);

    await expect(
      service.consumeBindTicket(userB.id, { ticket }),
    ).rejects.toThrow(BadRequestException);
  });

  it('exchanges short-lived session and revokes on unbind', async () => {
    const { service, markSessionsRevoked } = setup();
    await expect(
      service.exchangeSession({
        botAppId: '1906852436',
        idType: 'openid',
        externalId: 'MISSING_OPENID',
      }),
    ).rejects.toThrow(NotFoundException);

    const bound = await service.bindByToken({
      botAppId: '1906852436',
      idType: 'openid',
      externalId: 'OPENID_SESSION_1234',
      userToken: 'token-a',
    });

    const session = await service.exchangeSession({
      botAppId: '1906852436',
      idType: 'openid',
      externalId: 'OPENID_SESSION_1234',
    });
    expect(session.expiresInSeconds).toBe(300);
    expect(session.token).toContain(bound.binding.id);
    expect(session.user.hasCabinetUserId).toBe(true);
    expect(session.user.hasDivingFishImportToken).toBe(true);

    const unbindRes = await service.unbindByUser(userA.id, '1906852436');
    expect(unbindRes).toEqual({ ok: true, unboundCount: 1 });
    expect(markSessionsRevoked).toHaveBeenCalledWith([
      qqBotSid(bound.binding.id),
    ]);
  });
});
