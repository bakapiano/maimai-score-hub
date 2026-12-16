import { UnauthorizedException } from '@nestjs/common';
import { isEntityId } from '../../../common/pg/ids';
import { AuthSessionService } from './auth-session.service';

const USER_ID = '507f1f77bcf86cd799439011';
const SESSION_ID = '507f1f77bcf86cd799439012';
const OTHER_SESSION_ID = '507f1f77bcf86cd799439013';

function makeHarness(overrides?: {
  updateReturning?: unknown[][];
  selectRows?: unknown[][];
  deleteReturning?: unknown[][];
}) {
  let updateIdx = 0;
  let selectIdx = 0;
  let deleteIdx = 0;

  const insertValues = jest.fn().mockResolvedValue(undefined);
  const updateSet = jest.fn(() => {
    const rows = overrides?.updateReturning?.[updateIdx++] ?? [];
    const whereResult = Object.assign(Promise.resolve(undefined), {
      returning: jest.fn(() => Promise.resolve(rows)),
    });
    return {
      where: jest.fn(() => whereResult),
    };
  });
  const select = jest.fn(() => {
    const rows = overrides?.selectRows?.[selectIdx++] ?? [];
    const chain = {
      from: jest.fn(),
      where: jest.fn(),
      orderBy: jest.fn(() => Promise.resolve(rows)),
      limit: jest.fn(() => Promise.resolve(rows)),
    };
    chain.from.mockReturnValue(chain);
    chain.where.mockReturnValue(chain);
    return chain;
  });
  const del = jest.fn(() => {
    const rows = overrides?.deleteReturning?.[deleteIdx++] ?? [];
    return {
      where: jest.fn(() => ({
        returning: jest.fn(() => Promise.resolve(rows)),
      })),
    };
  });

  const pg = {
    db: {
      insert: jest.fn(() => ({ values: insertValues })),
      update: jest.fn(() => ({ set: updateSet })),
      select,
      delete: del,
    },
  };
  const jwt = {
    signAsync: jest.fn().mockResolvedValue('signed-jwt'),
  };
  const users = {
    getById: jest.fn().mockResolvedValue({
      id: USER_ID,
      _id: USER_ID,
      friendCode: '123456789012345',
    }),
    updateLastActiveAt: jest.fn().mockResolvedValue(undefined),
  };
  const redis = {
    key: jest.fn((k: string) => `test:${k}`),
    getJson: jest.fn().mockResolvedValue(null),
    setJson: jest.fn().mockResolvedValue(undefined),
    setNx: jest.fn().mockResolvedValue(true),
  };
  const config = {
    get: jest.fn().mockReturnValue(undefined),
  };

  const service = new AuthSessionService(
    pg as never,
    jwt as never,
    users as never,
    redis as never,
    config as never,
  );
  return { service, pg, insertValues, updateSet, jwt, users, redis };
}

describe('AuthSessionService (PG)', () => {
  it('creates a session with a 24-hex entity id', async () => {
    const { service, insertValues } = makeHarness();
    const issued = await service.createSession(USER_ID, '123456789012345', {
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) Safari/604.1',
    });

    expect(isEntityId(issued.sessionId)).toBe(true);
    expect(issued.token).toBe('signed-jwt');
    expect(issued.refreshToken.length).toBeGreaterThan(10);
    expect(insertValues).toHaveBeenCalledWith(
      expect.objectContaining({
        id: issued.sessionId,
        userId: USER_ID,
        deviceLabel: 'iPhone · Safari',
        revokedAt: null,
      }),
    );
  });

  it('rotates an active refresh token via UPDATE ... RETURNING and caches grace', async () => {
    const now = new Date();
    const { service, redis } = makeHarness({
      updateReturning: [
        [
          {
            id: SESSION_ID,
            userId: USER_ID,
            tokenHash: 'next-hash',
            previousTokenHash: 'prev-hash',
            rotatedAt: now,
            deviceLabel: 'Windows · Chrome',
            userAgent: null,
            lastUsedAt: now,
            expiresAt: new Date(now.getTime() + 86_400_000),
            revokedAt: null,
            createdAt: now,
            updatedAt: now,
          },
        ],
      ],
    });

    const res = await service.refreshSession('raw-token-1');
    expect(res.token).toBe('signed-jwt');
    expect(res.refreshToken).not.toBe('raw-token-1');
    expect(redis.setJson).toHaveBeenCalledWith(
      expect.stringContaining('auth:rt:grace:'),
      expect.objectContaining({ sid: SESSION_ID, token: 'signed-jwt' }),
      expect.objectContaining({ ttlSeconds: 30 }),
    );
  });

  it('waits briefly for Redis grace entry when a concurrent refresh just rotated within grace window', async () => {
    const justRotatedAt = new Date(Date.now() - 15);
    const { service, updateSet, redis } = makeHarness({
      updateReturning: [[]],
      selectRows: [[{ id: SESSION_ID, rotatedAt: justRotatedAt }]],
    });
    // Miss before UPDATE, miss immediately after UPDATE, hit on first grace poll.
    redis.getJson
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        sid: SESSION_ID,
        token: 'raced-jwt',
        refreshToken: 'raced-rt',
      })
      .mockResolvedValueOnce(null); // isSessionRevoked check

    const res = await service.refreshSession('concurrent-token');
    expect(res).toEqual({ token: 'raced-jwt', refreshToken: 'raced-rt' });
    // Session must NOT be revoked when rotated within grace window.
    expect(updateSet).toHaveBeenCalledTimes(1);
    expect(redis.setJson).not.toHaveBeenCalled();
  });

  it('revokes session when a rotated refresh token is reused past grace window', async () => {
    const oldRotatedAt = new Date(Date.now() - 120_000);
    const { service, updateSet, redis } = makeHarness({
      updateReturning: [[], []],
      selectRows: [[{ id: SESSION_ID, rotatedAt: oldRotatedAt }]],
    });

    await expect(service.refreshSession('reused-token')).rejects.toThrow(
      UnauthorizedException,
    );
    expect(updateSet).toHaveBeenCalledTimes(2);
    expect(redis.setJson).toHaveBeenCalledWith(
      `test:auth:revoked-sid:${SESSION_ID}`,
      1,
      expect.any(Object),
    );
  });

  it('revokes all other sessions atomically and marks each revoked in Redis', async () => {
    const { service, redis } = makeHarness({
      updateReturning: [[{ id: OTHER_SESSION_ID }]],
    });

    const result = await service.revokeOtherSessions(USER_ID, SESSION_ID);
    expect(result).toEqual({ ok: true, revokedCount: 1 });
    expect(redis.setJson).toHaveBeenCalledWith(
      `test:auth:revoked-sid:${OTHER_SESSION_ID}`,
      1,
      expect.any(Object),
    );
  });

  it('deletes all sessions for a user and marks only previously active ones revoked', async () => {
    const { service, redis } = makeHarness({
      deleteReturning: [
        [
          { id: SESSION_ID, revokedAt: null },
          { id: OTHER_SESSION_ID, revokedAt: new Date() },
        ],
      ],
    });

    const count = await service.deleteAllForUser(USER_ID);
    expect(count).toBe(2);
    expect(redis.setJson).toHaveBeenCalledTimes(1);
    expect(redis.setJson).toHaveBeenCalledWith(
      `test:auth:revoked-sid:${SESSION_ID}`,
      1,
      expect.any(Object),
    );
  });
});
