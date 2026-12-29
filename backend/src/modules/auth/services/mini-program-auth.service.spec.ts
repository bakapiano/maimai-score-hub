import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';

import { MiniProgramAuthService } from './mini-program-auth.service';

const USER_A = '507f1f77bcf86cd799439011';
const USER_B = '507f1f77bcf86cd799439022';

function makeSelectChain(rows: unknown[]) {
  const chain = {
    from: jest.fn(() => chain),
    where: jest.fn(() => chain),
    limit: jest.fn(() => Promise.resolve(rows)),
    then: (resolve: (v: unknown) => void, reject: (e: unknown) => void) =>
      Promise.resolve(rows).then(resolve, reject),
  };
  return chain;
}

function makeHarness(options?: {
  env?: Record<string, string>;
  selectQueue?: unknown[][];
  listRows?: Array<{ provider: 'wechat' | 'qq'; createdAt: Date }>;
  user?: { id: string; friendCode: string; username?: string | null } | null;
}) {
  const env = options?.env ?? {
    WECHAT_MINIPROGRAM_APPID: 'wx-test-appid',
    WECHAT_MINIPROGRAM_SECRET: 'wx-test-secret',
    QQ_MINIPROGRAM_APPID: 'qq-test-appid',
    QQ_MINIPROGRAM_SECRET: 'qq-test-secret',
  };
  const selectQueue = [...(options?.selectQueue ?? [])];
  const redisStore = new Map<string, unknown>();
  const inserted: unknown[] = [];
  const deletedCount = { value: 0 };
  const updatedCount = { value: 0 };

  const db = {
    select: jest.fn(() => {
      const rows = selectQueue.shift() ?? options?.listRows ?? [];
      return makeSelectChain(rows);
    }),
    insert: jest.fn(() => ({
      values: jest.fn((val: unknown) => {
        inserted.push(val);
        return Promise.resolve();
      }),
    })),
    update: jest.fn(() => ({
      set: jest.fn(() => ({
        where: jest.fn(() => {
          updatedCount.value += 1;
          return Promise.resolve();
        }),
      })),
    })),
    delete: jest.fn(() => ({
      where: jest.fn(() => {
        deletedCount.value += 1;
        return Promise.resolve({ rowCount: 1 });
      }),
    })),
  };

  const pg = {
    db,
    withTransaction: jest.fn(async (fn: (tx: typeof db) => Promise<unknown>) =>
      fn(db),
    ),
  };

  const redisCounts = new Map<string, number>();
  const redis = {
    key: jest.fn((name: string) => `maimai:${name}`),
    getJson: jest.fn(async (k: string) => redisStore.get(k) ?? null),
    setJson: jest.fn(async (k: string, v: unknown) => {
      redisStore.set(k, v);
    }),
    getDelJson: jest.fn(async (k: string) => {
      const val = redisStore.get(k) ?? null;
      redisStore.delete(k);
      return val;
    }),
    incrementWithExpiry: jest.fn(async (k: string) => {
      const next = (redisCounts.get(k) ?? 0) + 1;
      redisCounts.set(k, next);
      return next;
    }),
    del: jest.fn(async (k: string) => {
      redisStore.delete(k);
      return 1;
    }),
  };

  const users = {
    getById: jest.fn(async (id: string) => {
      if (options?.user === null) {
        throw new NotFoundException('User not found');
      }
      return (
        options?.user ?? {
          id,
          friendCode: '123456789012345',
          username: 'bakapiano',
        }
      );
    }),
  };

  const sessions = {
    createSession: jest.fn(async () => ({
      token: 'jwt-token',
      refreshToken: 'refresh-token',
      sessionId: 'sess-1',
    })),
  };

  const config = {
    get: jest.fn((k: string) => env[k]),
  };

  const service = new MiniProgramAuthService(
    pg as never,
    redis as never,
    users as never,
    sessions as never,
    config as never,
  );

  return {
    service,
    pg,
    redis,
    redisStore,
    redisCounts,
    users,
    sessions,
    inserted,
    deletedCount,
    updatedCount,
  };
}

describe('MiniProgramAuthService', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  function mockFetchJson(payload: unknown, ok = true, status = 200) {
    global.fetch = jest.fn().mockResolvedValue({
      ok,
      status,
      json: async () => payload,
    }) as unknown as typeof fetch;
  }

  it('logs in immediately when openid is already bound', async () => {
    mockFetchJson({ openid: 'wx-openid-1' });
    const { service, sessions } = makeHarness({
      selectQueue: [[{ id: 'id-1', userId: USER_A }]],
    });

    const res = await service.loginWithCode('wechat', 'js-code-1', {
      userAgent: 'iPhone MicroMessenger',
    });

    expect(res).toEqual({
      bound: true,
      provider: 'wechat',
      token: 'jwt-token',
      refreshToken: 'refresh-token',
      user: {
        id: USER_A,
        friendCode: '123456789012345',
        username: 'bakapiano',
        displayName: 'bakapiano',
      },
    });
    expect(sessions.createSession).toHaveBeenCalledWith(
      USER_A,
      '123456789012345',
      { userAgent: 'iPhone MicroMessenger' },
    );
  });

  it('returns a 15-minute bindTicket in Redis without creating a user when unbound', async () => {
    mockFetchJson({ openid: 'wx-openid-new' });
    const { service, redis, redisStore, sessions } = makeHarness({
      selectQueue: [[]],
    });

    const res = await service.loginWithCode('wechat', 'js-code-2');

    expect(res.bound).toBe(false);
    if (!res.bound) {
      expect(res.provider).toBe('wechat');
      expect(res.bindTicket.length).toBeGreaterThanOrEqual(20);
      expect(redis.setJson).toHaveBeenCalledWith(
        `maimai:mp:bind:${res.bindTicket}`,
        { provider: 'wechat', openid: 'wx-openid-new' },
        { ttlSeconds: 900 },
      );
      expect(redisStore.has(`maimai:mp:bind:${res.bindTicket}`)).toBe(true);
    }
    expect(sessions.createSession).not.toHaveBeenCalled();
  });

  it('throws BadRequestException on invalid upstream code', async () => {
    mockFetchJson({ errcode: 40029, errmsg: 'invalid code' });
    const { service } = makeHarness();

    await expect(service.loginWithCode('wechat', 'bad-code')).rejects.toThrow(
      BadRequestException,
    );
  });

  it('throws ServiceUnavailableException when provider secrets are missing', async () => {
    const { service } = makeHarness({ env: {} });

    await expect(service.loginWithCode('qq', 'any-code')).rejects.toThrow(
      ServiceUnavailableException,
    );
  });

  it('binds via bindTicket and deletes ticket after commit', async () => {
    const boundAt = new Date('2026-12-29T02:00:00.000Z');
    const { service, redisStore, inserted } = makeHarness({
      selectQueue: [[], [{ provider: 'wechat', createdAt: boundAt }]],
    });
    redisStore.set('maimai:mp:bind:ticket-1234567890123456', {
      provider: 'wechat',
      openid: 'wx-openid-9',
    });

    const res = await service.bindIdentity(USER_A, {
      bindTicket: 'ticket-1234567890123456',
    });

    expect(res).toEqual({
      ok: true,
      provider: 'wechat',
      bindings: {
        wechat: { bound: true, boundAt: boundAt.toISOString() },
        qq: { bound: false, boundAt: null },
      },
    });
    expect(inserted).toHaveLength(1);
    expect(redisStore.has('maimai:mp:bind:ticket-1234567890123456')).toBe(false);
  });

  it('throws ConflictException and keeps bindTicket when openid belongs to another user without replace', async () => {
    const { service, redisStore } = makeHarness({
      selectQueue: [[{ id: 'existing-1', userId: USER_B }]],
    });
    redisStore.set('maimai:mp:bind:ticket-conflict-123456', {
      provider: 'wechat',
      openid: 'wx-openid-taken',
    });

    await expect(
      service.bindIdentity(USER_A, {
        bindTicket: 'ticket-conflict-123456',
      }),
    ).rejects.toThrow(ConflictException);
    expect(redisStore.has('maimai:mp:bind:ticket-conflict-123456')).toBe(true);
  });

  it('replaces binding and deletes bindTicket when replace=true', async () => {
    const { service, redisStore, inserted, deletedCount } = makeHarness({
      selectQueue: [
        [{ id: 'existing-1', userId: USER_B }],
        [{ provider: 'wechat', createdAt: new Date() }],
      ],
    });
    redisStore.set('maimai:mp:bind:ticket-replace-1234567', {
      provider: 'wechat',
      openid: 'wx-openid-taken',
    });

    const res = await service.bindIdentity(USER_A, {
      bindTicket: 'ticket-replace-1234567',
      replace: true,
    });

    expect(res.ok).toBe(true);
    expect(deletedCount.value).toBe(2);
    expect(inserted).toHaveLength(1);
    expect(redisStore.has('maimai:mp:bind:ticket-replace-1234567')).toBe(false);
  });

  it('is idempotent when rebinding the same openid to the same user', async () => {
    const { service, redisStore, updatedCount, inserted } = makeHarness({
      selectQueue: [
        [{ id: 'existing-same', userId: USER_A }],
        [{ provider: 'wechat', createdAt: new Date() }],
      ],
    });
    redisStore.set('maimai:mp:bind:ticket-same-1234567890', {
      provider: 'wechat',
      openid: 'wx-openid-same',
    });

    const res = await service.bindIdentity(USER_A, {
      bindTicket: 'ticket-same-1234567890',
    });

    expect(res.ok).toBe(true);
    expect(updatedCount.value).toBe(1);
    expect(inserted).toHaveLength(0);
    expect(redisStore.has('maimai:mp:bind:ticket-same-1234567890')).toBe(false);
  });

  it('unbinds identity and returns updated binding state', async () => {
    const { service, deletedCount } = makeHarness({
      selectQueue: [[]],
    });

    const res = await service.unbindIdentity(USER_A, 'wechat');

    expect(deletedCount.value).toBe(1);
    expect(res).toEqual({
      ok: true,
      provider: 'wechat',
      bindings: {
        wechat: { bound: false, boundAt: null },
        qq: { bound: false, boundAt: null },
      },
    });
  });

  it('returns loginTicket without creating a session when checkOnly=true and bound', async () => {
    mockFetchJson({ openid: 'wx-openid-check' });
    const { service, redis, redisStore, sessions } = makeHarness({
      selectQueue: [[{ id: 'id-1', userId: USER_A }]],
    });

    const res = await service.loginWithCode(
      'wechat',
      'js-code-check-1',
      { userAgent: 'WeChat' },
      { checkOnly: true, clientIp: '127.0.0.1' },
    );

    expect(res.bound).toBe(true);
    if (res.bound && 'loginTicket' in res && res.loginTicket) {
      expect(res.loginTicket.length).toBeGreaterThanOrEqual(20);
      expect(res.user.displayName).toBe('bakapiano');
      expect(redis.setJson).toHaveBeenCalledWith(
        `maimai:mp:login:${res.loginTicket}`,
        { provider: 'wechat', userId: USER_A },
        { ttlSeconds: 300 },
      );
      expect(redisStore.has(`maimai:mp:login:${res.loginTicket}`)).toBe(true);
    } else {
      throw new Error('Expected bound checkOnly response with loginTicket');
    }
    expect(sessions.createSession).not.toHaveBeenCalled();
  });

  it('consumes loginTicket once and rejects reuse', async () => {
    const { service, redisStore, sessions } = makeHarness();
    redisStore.set('maimai:mp:login:login-ticket-1234567890', {
      provider: 'wechat',
      userId: USER_A,
    });

    const first = await service.loginWithTicket(
      'login-ticket-1234567890',
      { userAgent: 'WeChat' },
      '127.0.0.1',
    );
    expect(first.bound).toBe(true);
    expect(first.token).toBe('jwt-token');
    expect(sessions.createSession).toHaveBeenCalledTimes(1);

    await expect(
      service.loginWithTicket('login-ticket-1234567890'),
    ).rejects.toThrow(BadRequestException);
  });

  it('returns bindTicket when checkOnly=true and unbound', async () => {
    mockFetchJson({ openid: 'wx-openid-check-unbound' });
    const { service, sessions } = makeHarness({ selectQueue: [[]] });

    const res = await service.loginWithCode(
      'wechat',
      'js-code-unbound-1',
      {},
      { checkOnly: true },
    );

    expect(res.bound).toBe(false);
    if (!res.bound) {
      expect(res.bindTicket.length).toBeGreaterThanOrEqual(20);
    }
    expect(sessions.createSession).not.toHaveBeenCalled();
  });

  it('rejects malformed code locally without calling upstream fetch', async () => {
    const fetchSpy = jest.fn();
    global.fetch = fetchSpy as unknown as typeof fetch;
    const { service } = makeHarness();

    await expect(service.loginWithCode('wechat', 'bad code!')).rejects.toThrow(
      BadRequestException,
    );
    await expect(service.loginWithCode('wechat', 'ab')).rejects.toThrow(
      BadRequestException,
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('rate-limits public login requests per IP with HTTP 429 before calling fetch', async () => {
    const fetchSpy = jest.fn();
    global.fetch = fetchSpy as unknown as typeof fetch;
    const { service, redis } = makeHarness();
    redis.incrementWithExpiry.mockResolvedValueOnce(21);

    await expect(
      service.loginWithCode(
        'wechat',
        'valid-code-12345',
        {},
        { clientIp: '203.0.113.10' },
      ),
    ).rejects.toMatchObject({
      status: HttpStatus.TOO_MANY_REQUESTS,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(HttpException).toBeDefined();
  });
});
