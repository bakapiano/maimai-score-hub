import { PgDialect } from 'drizzle-orm/pg-core';

import type { ScoreChangeRow } from '../../../common/pg/schema';
import { ScoreChangeHistoryService } from './score-change-history.service';

function makeSelectChain<T>(rows: T[]) {
  const chain = {
    from: jest.fn(),
    where: jest.fn(),
    orderBy: jest.fn(),
    limit: jest.fn(),
    then: (
      onFulfilled?: (value: T[]) => unknown,
      onRejected?: (reason: unknown) => unknown,
    ) => Promise.resolve(rows).then(onFulfilled, onRejected),
  };
  chain.from.mockReturnValue(chain);
  chain.where.mockReturnValue(chain);
  chain.orderBy.mockReturnValue(chain);
  chain.limit.mockReturnValue(chain);
  return chain;
}

function makeChangeRow(
  overrides: Partial<ScoreChangeRow> = {},
): ScoreChangeRow {
  return {
    id: 'chg-1',
    changeSetId: 'set-1',
    friendCode: '123456789012345',
    ownerUserId: null,
    observedAt: new Date('2026-08-18T02:00:00.000Z'),
    sourceType: 'cabinet_qr_update',
    sourceId: 'src-1',
    syncId: 'sync-1',
    beforeScoreVersion: 0,
    afterScoreVersion: 1,
    musicId: '17',
    chartIndex: 3,
    type: 'standard',
    before: { score: '99.0000%', dxScore: '900', rating: 100 },
    after: { score: '100.0000%', dxScore: '1000', rating: 200 },
    changedFields: ['score', 'dxScore', 'rating'],
    achievementDelta: 1,
    dxScoreDelta: 100,
    ratingDelta: 100,
    fcRankDelta: null,
    fsRankDelta: null,
    legacyObjectId: null,
    createdAt: new Date('2026-08-18T02:00:00.000Z'),
    ...overrides,
  };
}

// eslint-disable-next-line max-lines-per-function
describe('ScoreChangeHistoryService', () => {
  it('lists distinct friend codes observed in a window', async () => {
    const chain = makeSelectChain([
      { friendCode: '111111111111111' },
      { friendCode: '222222222222222' },
    ]);
    const pg = {
      db: { selectDistinct: jest.fn().mockReturnValue(chain) },
    };
    const service = new ScoreChangeHistoryService(pg as never);

    await expect(
      service.distinctFriendCodesObservedBetween(
        new Date('2026-08-18T00:00:00.000Z'),
        new Date('2026-08-19T00:00:00.000Z'),
      ),
    ).resolves.toEqual(['111111111111111', '222222222222222']);
  });

  it('paginates chart history with base64url (observedAt, id) cursor and rejects malformed cursors', async () => {
    const row1 = makeChangeRow({
      id: 'chg-2',
      observedAt: new Date('2026-08-18T03:00:00.000Z'),
    });
    const row2 = makeChangeRow({
      id: 'chg-1',
      observedAt: new Date('2026-08-18T02:00:00.000Z'),
    });
    const page1Chain = makeSelectChain([row1, row2]);
    const page2Chain = makeSelectChain([row2]);
    const select = jest
      .fn()
      .mockReturnValueOnce(page1Chain)
      .mockReturnValueOnce(page2Chain);
    const service = new ScoreChangeHistoryService({
      db: { select },
    } as never);

    const first = await service.listForUser('123456789012345', {
      musicId: '17',
      chartIndex: 3,
      type: 'standard',
      limit: 1,
    });
    expect(first.items).toHaveLength(1);
    expect(first.items[0].id).toBe('chg-2');
    expect(first.nextCursor).toBeTruthy();

    const second = await service.listForUser('123456789012345', {
      musicId: '17',
      chartIndex: 3,
      type: 'standard',
      limit: 1,
      cursor: first.nextCursor!,
    });
    expect(second.items).toHaveLength(1);
    expect(second.items[0].id).toBe('chg-1');
    expect(second.nextCursor).toBeNull();

    await expect(
      service.listForUser('123456789012345', {
        musicId: '17',
        chartIndex: 3,
        type: 'standard',
        limit: 10,
        cursor: 'not-valid-json',
      }),
    ).rejects.toMatchObject({
      status: 400,
      response: { code: 'INVALID_SCORE_CHANGE_CURSOR' },
    });
  });

  it('accepts legacy Mongo { observedAt, objectId } cursors across cutover and rejects invalid objectIds (B6)', async () => {
    const legacyCursor = Buffer.from(
      JSON.stringify({
        observedAt: '2026-08-18T03:00:00.000Z',
        objectId: '68a293401122334455667788',
      }),
      'utf8',
    ).toString('base64url');
    const row1 = makeChangeRow({
      id: 'chg-next',
      legacyObjectId: '68a293401122334455667787',
      observedAt: new Date('2026-08-18T02:59:00.000Z'),
    });
    const row2 = makeChangeRow({
      id: 'chg-older',
      legacyObjectId: '68a293401122334455667786',
      observedAt: new Date('2026-08-18T02:58:00.000Z'),
    });
    const chain = makeSelectChain([row1, row2]);
    const service = new ScoreChangeHistoryService({
      db: { select: jest.fn().mockReturnValue(chain) },
    } as never);

    const res = await service.listForUser('123456789012345', {
      musicId: '17',
      chartIndex: 3,
      type: 'standard',
      limit: 1,
      cursor: legacyCursor,
    });
    expect(res.items).toHaveLength(1);
    expect(res.items[0].id).toBe('chg-next');
    expect(res.nextCursor).toBeTruthy();
    // Transitions to new { observedAt, id } cursor once past the same-ms boundary.
    const decodedNext = JSON.parse(
      Buffer.from(res.nextCursor!, 'base64url').toString('utf8'),
    ) as Record<string, unknown>;
    expect(decodedNext).toEqual({
      observedAt: '2026-08-18T02:59:00.000Z',
      id: 'chg-next',
    });

    // Preserves legacy cursor when next row shares the exact same millisecond.
    const tieRow1 = makeChangeRow({
      id: 'chg-tie-1',
      legacyObjectId: '68a293401122334455667787',
      observedAt: new Date('2026-08-18T03:00:00.000Z'),
    });
    const tieRow2 = makeChangeRow({
      id: 'chg-tie-2',
      legacyObjectId: '68a293401122334455667786',
      observedAt: new Date('2026-08-18T03:00:00.000Z'),
    });
    const tieService = new ScoreChangeHistoryService({
      db: {
        select: jest.fn().mockReturnValue(makeSelectChain([tieRow1, tieRow2])),
      },
    } as never);
    const tieRes = await tieService.listForUser('123456789012345', {
      musicId: '17',
      chartIndex: 3,
      type: 'standard',
      limit: 1,
      cursor: legacyCursor,
    });
    expect(
      JSON.parse(Buffer.from(tieRes.nextCursor!, 'base64url').toString('utf8')),
    ).toEqual({
      observedAt: '2026-08-18T03:00:00.000Z',
      objectId: '68a293401122334455667787',
    });

    const badLegacyCursor = Buffer.from(
      JSON.stringify({
        observedAt: '2026-08-18T03:00:00.000Z',
        objectId: 'not-an-object-id',
      }),
      'utf8',
    ).toString('base64url');
    await expect(
      service.listForUser('123456789012345', {
        musicId: '17',
        chartIndex: 3,
        type: 'standard',
        limit: 10,
        cursor: badLegacyCursor,
      }),
    ).rejects.toMatchObject({
      status: 400,
      response: { code: 'INVALID_SCORE_CHANGE_CURSOR' },
    });
  });

  it('returns calendar day buckets using timezone-aware SQL and detects earlier history', async () => {
    const query = jest.fn().mockResolvedValue([
      { day: '2026-08-18', count: 5 },
      { day: '2026-08-17', count: 2 },
    ]);
    const earlierChain = makeSelectChain([{ id: 'older-1' }]);
    const service = new ScoreChangeHistoryService({
      query,
      db: { select: jest.fn().mockReturnValue(earlierChain) },
    } as never);

    const from = Date.parse('2026-08-01T00:00:00.000Z');
    const to = Date.parse('2026-08-31T00:00:00.000Z');
    const result = await service.getCalendarForUser('123456789012345', {
      from,
      to,
      timeZone: 'Asia/Shanghai',
      dayStartHour: 6,
    });

    expect(result).toEqual({
      days: [
        { day: '2026-08-18', count: 5 },
        { day: '2026-08-17', count: 2 },
      ],
      hasEarlier: true,
    });
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('AT TIME ZONE'),
      ['123456789012345', new Date(from), new Date(to), 'Asia/Shanghai', 6],
    );

    await expect(
      service.getCalendarForUser('123456789012345', {
        from,
        to,
        timeZone: 'Mars/Olympus',
        dayStartHour: 6,
      }),
    ).rejects.toMatchObject({
      status: 400,
      response: { code: 'INVALID_TIME_ZONE' },
    });
  });

  it('caches immutable historical calendar segment + hasEarlier in one per-user Redis key and queries only live today tail on hit', async () => {
    jest.useFakeTimers();
    try {
      // 2026-12-24 16:30:00 Asia/Shanghai => logical day 2026-12-24 started at 2026-12-23T22:00:00.000Z
      jest.setSystemTime(new Date('2026-12-24T08:30:00.000Z'));

      const store = new Map<string, unknown>();
      const redis = {
        key: jest.fn((k: string) => `maimai:${k}`),
        getJson: jest.fn((k: string) => Promise.resolve(store.get(k) ?? null)),
        setJson: jest.fn((k: string, v: unknown) => {
          store.set(k, v);
          return Promise.resolve();
        }),
        del: jest.fn((k: string) => {
          store.delete(k);
          return Promise.resolve(1);
        }),
      };

      let todayCount = 2;
      const query = jest.fn(
        (_sql: string, params: [string, Date, Date, string, number]) => {
          const [, start, end] = params;
          if (
            start.toISOString() === '2026-12-23T22:00:00.000Z' &&
            end.toISOString() === '2026-12-25T22:00:00.000Z'
          ) {
            return Promise.resolve([{ day: '2026-12-24', count: todayCount }]);
          }
          return Promise.resolve([
            { day: '2026-12-23', count: 10 },
            { day: '2026-12-20', count: 4 },
          ]);
        },
      );
      const select = jest
        .fn()
        .mockReturnValue(makeSelectChain([{ id: 'older-1' }]));

      const service = new ScoreChangeHistoryService(
        { query, db: { select } } as never,
        redis as never,
      );

      const calQuery = {
        from: Date.parse('2025-12-24T22:00:00.000Z'),
        to: Date.parse('2026-12-25T22:00:00.000Z'),
        timeZone: 'Asia/Shanghai',
        dayStartHour: 6,
      };

      // 1. Cold miss: queries historical + live + hasEarlier, writes single user key with 24h TTL
      const cold = await service.getCalendarForUser(
        '634142510810999',
        calQuery,
      );
      expect(cold).toEqual({
        days: [
          { day: '2026-12-24', count: 2 },
          { day: '2026-12-23', count: 10 },
          { day: '2026-12-20', count: 4 },
        ],
        hasEarlier: true,
      });
      expect(query).toHaveBeenCalledTimes(2);
      expect(select).toHaveBeenCalledTimes(1);
      expect(redis.setJson).toHaveBeenCalledWith(
        'maimai:score-history:cal:634142510810999',
        expect.objectContaining({
          hasEarlier: true,
          days: [
            { day: '2026-12-23', count: 10 },
            { day: '2026-12-20', count: 4 },
          ],
        }),
        { ttlSeconds: 86_400 },
      );

      // 2. Warm hit after a new score today: skips historical + hasEarlier, sees fresh todayCount=3
      query.mockClear();
      select.mockClear();
      todayCount = 3;

      const warm = await service.getCalendarForUser(
        '634142510810999',
        calQuery,
      );
      expect(warm).toEqual({
        days: [
          { day: '2026-12-24', count: 3 },
          { day: '2026-12-23', count: 10 },
          { day: '2026-12-20', count: 4 },
        ],
        hasEarlier: true,
      });
      expect(query).toHaveBeenCalledTimes(1);
      expect(query).toHaveBeenCalledWith(
        expect.stringContaining('AT TIME ZONE'),
        [
          '634142510810999',
          new Date('2026-12-23T22:00:00.000Z'),
          new Date('2026-12-25T22:00:00.000Z'),
          'Asia/Shanghai',
          6,
        ],
      );
      expect(select).not.toHaveBeenCalled();

      // 3. Invalidate removes the single user key
      await service.invalidateCalendarCache('634142510810999');
      expect(redis.del).toHaveBeenCalledWith(
        'maimai:score-history:cal:634142510810999',
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it('serves purely historical calendar ranges with zero PG queries on cache hit and degrades gracefully on Redis failure', async () => {
    jest.useFakeTimers();
    try {
      jest.setSystemTime(new Date('2026-12-24T08:30:00.000Z'));

      const store = new Map<string, unknown>();
      const redis = {
        key: jest.fn((k: string) => `maimai:${k}`),
        getJson: jest.fn((k: string) => Promise.resolve(store.get(k) ?? null)),
        setJson: jest.fn((k: string, v: unknown) => {
          store.set(k, v);
          return Promise.resolve();
        }),
        del: jest.fn().mockResolvedValue(1),
      };
      const query = jest
        .fn()
        .mockResolvedValue([{ day: '2025-11-11', count: 7 }]);
      const select = jest.fn().mockReturnValue(makeSelectChain([]));
      const service = new ScoreChangeHistoryService(
        { query, db: { select } } as never,
        redis as never,
      );

      const pastQuery = {
        from: Date.parse('2025-01-01T00:00:00.000Z'),
        to: Date.parse('2026-01-01T00:00:00.000Z'),
        timeZone: 'Asia/Shanghai',
        dayStartHour: 6,
      };
      await service.getCalendarForUser('123456789012345', pastQuery);
      expect(query).toHaveBeenCalledTimes(1);
      expect(select).toHaveBeenCalledTimes(1);

      query.mockClear();
      select.mockClear();
      const cached = await service.getCalendarForUser(
        '123456789012345',
        pastQuery,
      );
      expect(cached).toEqual({
        days: [{ day: '2025-11-11', count: 7 }],
        hasEarlier: false,
      });
      expect(query).not.toHaveBeenCalled();
      expect(select).not.toHaveBeenCalled();

      // Redis failure falls back cleanly to PG without throwing
      redis.getJson.mockRejectedValueOnce(new Error('OOM'));
      redis.setJson.mockRejectedValueOnce(new Error('OOM'));
      const degraded = await service.getCalendarForUser(
        '123456789012345',
        pastQuery,
      );
      expect(degraded).toEqual({
        days: [{ day: '2025-11-11', count: 7 }],
        hasEarlier: false,
      });
      expect(query).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('scopes legacy_object_id ordering strictly to cursor.observedAt and transitions to PG cursor on older tied timestamps (B-R2-04)', async () => {
    const legacyCursor = Buffer.from(
      JSON.stringify({
        observedAt: '2026-08-18T03:00:00.000Z',
        objectId: '68a293401122334455667788',
      }),
      'utf8',
    ).toString('base64url');
    // Both rows belong to an older millisecond (< cursor.observedAt) and tie on observedAt:
    // one native PG row (legacyObjectId = null) and one migrated row (legacyObjectId set).
    const olderTieNative = makeChangeRow({
      id: '019c0000-0000-7000-8000-000000000009',
      legacyObjectId: null,
      observedAt: new Date('2026-08-18T02:59:00.000Z'),
    });
    const olderTieMigrated = makeChangeRow({
      id: '019c0000-0000-7000-8000-000000000001',
      legacyObjectId: '68a293401122334455667787',
      observedAt: new Date('2026-08-18T02:59:00.000Z'),
    });
    const chain = makeSelectChain([olderTieNative, olderTieMigrated]);
    const service = new ScoreChangeHistoryService({
      db: { select: jest.fn().mockReturnValue(chain) },
    } as never);

    const res = await service.listForUser('123456789012345', {
      musicId: '17',
      chartIndex: 3,
      type: 'standard',
      limit: 1,
      cursor: legacyCursor,
    });

    // Must transition immediately to PG { observedAt, id } cursor because we have left cursor.observedAt.
    expect(
      JSON.parse(Buffer.from(res.nextCursor!, 'base64url').toString('utf8')),
    ).toEqual({
      observedAt: '2026-08-18T02:59:00.000Z',
      id: '019c0000-0000-7000-8000-000000000009',
    });

    // Verify the SQL ORDER BY scopes legacy_object_id to cursor.observedAt only.
    const dialect = new PgDialect();
    const orderByArgs = chain.orderBy.mock.calls[0] as unknown[];
    expect(orderByArgs).toHaveLength(3);
    const secondClauseSql = dialect.sqlToQuery(orderByArgs[1] as never).sql;
    expect(secondClauseSql).toMatch(
      /CASE WHEN "score_changes"\."observed_at" = \$1 THEN "score_changes"\."legacy_object_id" END DESC NULLS LAST/,
    );
  });
});

// eslint-disable-next-line max-lines-per-function
describe('ScoreChangeHistoryService mixed legacy/native same-ms pagination (B-R3-04)', () => {
  const dialect = new PgDialect();

  /**
   * Simulates PostgreSQL execution of the Drizzle-generated WHERE + ORDER BY + LIMIT
   * clauses against an in-memory fixture so multi-page pagination is verified end-to-end.
   */
  function makeFixtureService(allRows: ScoreChangeRow[]) {
    const executedSql: Array<{ where: string; orderBy: string }> = [];
    const select = jest.fn(() => {
      let whereSql = '';
      let whereParams: unknown[] = [];
      let orderByClauses: unknown[] = [];
      let limitVal = 100;
      type FixtureChain = {
        from: jest.Mock<FixtureChain>;
        where: jest.Mock<FixtureChain, [unknown]>;
        orderBy: jest.Mock<FixtureChain, unknown[]>;
        limit: jest.Mock<FixtureChain, [number]>;
        then: (
          onFulfilled?: (value: ScoreChangeRow[]) => unknown,
          onRejected?: (reason: unknown) => unknown,
        ) => Promise<unknown>;
      };
      const chain: FixtureChain = {
        from: jest.fn(() => chain),
        where: jest.fn((expr: unknown) => {
          const compiled = dialect.sqlToQuery(expr as never);
          whereSql = compiled.sql;
          whereParams = compiled.params;
          return chain;
        }),
        orderBy: jest.fn((...clauses: unknown[]) => {
          orderByClauses = clauses;
          return chain;
        }),
        limit: jest.fn((n: number) => {
          limitVal = n;
          return chain;
        }),
        then: (
          onFulfilled?: (value: ScoreChangeRow[]) => unknown,
          onRejected?: (reason: unknown) => unknown,
        ) => {
          const orderBySql = orderByClauses
            .map((c) => dialect.sqlToQuery(c as never).sql)
            .join(', ');
          executedSql.push({ where: whereSql, orderBy: orderBySql });

          const toMs = (v: unknown) =>
            v instanceof Date ? v.getTime() : Date.parse(String(v));

          let filtered = [...allRows];
          if (whereSql.includes('"legacy_object_id" <')) {
            // legacy cursor: params [fc, mid, ci, type, ts, ts, ts, objectId]
            const ts = toMs(whereParams[4]);
            const objId = String(whereParams[7]);
            filtered = filtered.filter((r) => {
              const rMs = r.observedAt.getTime();
              if (rMs < ts) {
                return true;
              }
              if (rMs === ts) {
                return r.legacyObjectId === null || r.legacyObjectId < objId;
              }
              return false;
            });
          } else if (whereSql.includes('"legacy_object_id" is null')) {
            // legacy_native_tail cursor: params [fc, mid, ci, type, ts, ts, ts, id]
            const ts = toMs(whereParams[4]);
            const id = String(whereParams[7]);
            filtered = filtered.filter((r) => {
              const rMs = r.observedAt.getTime();
              if (rMs < ts) {
                return true;
              }
              if (rMs === ts) {
                return r.legacyObjectId === null && r.id < id;
              }
              return false;
            });
          } else if (whereSql.includes('"id" <')) {
            // ordinary pg cursor: params [fc, mid, ci, type, ts, ts, ts, id]
            const ts = toMs(whereParams[4]);
            const id = String(whereParams[7]);
            filtered = filtered.filter((r) => {
              const rMs = r.observedAt.getTime();
              return rMs < ts || (rMs === ts && r.id < id);
            });
          }

          const hasLegacyCase = orderBySql.includes('CASE WHEN');
          const legacyTargetMs = hasLegacyCase
            ? toMs(dialect.sqlToQuery(orderByClauses[1] as never).params[0])
            : null;
          filtered.sort((a, b) => {
            const diffMs = b.observedAt.getTime() - a.observedAt.getTime();
            if (diffMs !== 0) {
              return diffMs;
            }
            if (hasLegacyCase && a.observedAt.getTime() === legacyTargetMs) {
              if (a.legacyObjectId !== b.legacyObjectId) {
                if (a.legacyObjectId === null) {
                  return 1;
                }
                if (b.legacyObjectId === null) {
                  return -1;
                }
                return b.legacyObjectId.localeCompare(a.legacyObjectId);
              }
            }
            return b.id.localeCompare(a.id);
          });

          return Promise.resolve(filtered.slice(0, limitVal)).then(
            onFulfilled,
            onRejected,
          );
        },
      };
      return chain;
    });

    return {
      service: new ScoreChangeHistoryService({ db: { select } } as never),
      executedSql,
    };
  }

  it('paginates mixed migrated + native rows at the exact same millisecond without duplicating or skipping rows', async () => {
    const sameMs = new Date('2026-08-18T03:00:00.000Z');
    const olderMs = new Date('2026-08-18T02:59:00.000Z');
    const rows: ScoreChangeRow[] = [
      // Already consumed by legacy cursor 03:
      makeChangeRow({
        id: '00000000-0000-7000-8000-000000000002',
        legacyObjectId: '68a293401122334455667703',
        observedAt: sameMs,
      }),
      // Remaining migrated row at sameMs:
      makeChangeRow({
        id: '00000000-0000-7000-8000-000000000001',
        legacyObjectId: '68a293401122334455667702',
        observedAt: sameMs,
      }),
      // Native rows at sameMs (UUIDs larger than migrated rows):
      makeChangeRow({
        id: '00000000-0000-7000-8000-000000000009',
        legacyObjectId: null,
        observedAt: sameMs,
      }),
      makeChangeRow({
        id: '00000000-0000-7000-8000-000000000007',
        legacyObjectId: null,
        observedAt: sameMs,
      }),
      // Older millisecond rows (mixed native + migrated):
      makeChangeRow({
        id: '00000000-0000-7000-8000-000000000008',
        legacyObjectId: null,
        observedAt: olderMs,
      }),
      makeChangeRow({
        id: '00000000-0000-7000-8000-000000000004',
        legacyObjectId: '68a293401122334455667701',
        observedAt: olderMs,
      }),
    ];

    const { service } = makeFixtureService(rows);
    const initialLegacyCursor = Buffer.from(
      JSON.stringify({
        observedAt: sameMs.toISOString(),
        objectId: '68a293401122334455667703',
      }),
      'utf8',
    ).toString('base64url');

    const page1 = await service.listForUser('123456789012345', {
      musicId: '17',
      chartIndex: 3,
      type: 'standard',
      limit: 2,
      cursor: initialLegacyCursor,
    });
    expect(page1.items.map((i) => i.id.slice(-1))).toEqual(['1', '9']);
    expect(
      JSON.parse(Buffer.from(page1.nextCursor!, 'base64url').toString('utf8')),
    ).toEqual({
      observedAt: sameMs.toISOString(),
      id: '00000000-0000-7000-8000-000000000009',
      phase: 'legacy_native_tail',
    });

    const page2 = await service.listForUser('123456789012345', {
      musicId: '17',
      chartIndex: 3,
      type: 'standard',
      limit: 2,
      cursor: page1.nextCursor!,
    });
    expect(page2.items.map((i) => i.id.slice(-1))).toEqual(['7', '8']);
    expect(
      JSON.parse(Buffer.from(page2.nextCursor!, 'base64url').toString('utf8')),
    ).toEqual({
      observedAt: olderMs.toISOString(),
      id: '00000000-0000-7000-8000-000000000008',
    });

    const page3 = await service.listForUser('123456789012345', {
      musicId: '17',
      chartIndex: 3,
      type: 'standard',
      limit: 2,
      cursor: page2.nextCursor!,
    });
    expect(page3.items.map((i) => i.id.slice(-1))).toEqual(['4']);
    expect(page3.nextCursor).toBeNull();
  });

  it('prevents re-emitting migrated rows when the page ends on the final native row at cursor.observedAt', async () => {
    const sameMs = new Date('2026-08-18T03:00:00.000Z');
    const olderMs = new Date('2026-08-18T02:59:00.000Z');
    const rows: ScoreChangeRow[] = [
      makeChangeRow({
        id: '00000000-0000-7000-8000-000000000002',
        legacyObjectId: '68a293401122334455667703',
        observedAt: sameMs,
      }),
      makeChangeRow({
        id: '00000000-0000-7000-8000-000000000001',
        legacyObjectId: '68a293401122334455667702',
        observedAt: sameMs,
      }),
      makeChangeRow({
        id: '00000000-0000-7000-8000-000000000009',
        legacyObjectId: null,
        observedAt: sameMs,
      }),
      makeChangeRow({
        id: '00000000-0000-7000-8000-000000000005',
        legacyObjectId: null,
        observedAt: olderMs,
      }),
    ];

    const { service } = makeFixtureService(rows);
    const initialLegacyCursor = Buffer.from(
      JSON.stringify({
        observedAt: sameMs.toISOString(),
        objectId: '68a293401122334455667703',
      }),
      'utf8',
    ).toString('base64url');

    const page1 = await service.listForUser('123456789012345', {
      musicId: '17',
      chartIndex: 3,
      type: 'standard',
      limit: 2,
      cursor: initialLegacyCursor,
    });
    expect(page1.items.map((i) => i.id.slice(-1))).toEqual(['1', '9']);
    expect(page1.nextCursor).toBeTruthy();

    const page2 = await service.listForUser('123456789012345', {
      musicId: '17',
      chartIndex: 3,
      type: 'standard',
      limit: 2,
      cursor: page1.nextCursor!,
    });
    expect(page2.items.map((i) => i.id.slice(-1))).toEqual(['5']);
    expect(page2.nextCursor).toBeNull();
  });

  it('rejects cursors with unknown phase values', async () => {
    const { service } = makeFixtureService([]);
    const badPhaseCursor = Buffer.from(
      JSON.stringify({
        observedAt: '2026-08-18T03:00:00.000Z',
        id: '00000000-0000-7000-8000-000000000009',
        phase: 'unknown_phase',
      }),
      'utf8',
    ).toString('base64url');

    await expect(
      service.listForUser('123456789012345', {
        musicId: '17',
        chartIndex: 3,
        type: 'standard',
        limit: 10,
        cursor: badPhaseCursor,
      }),
    ).rejects.toMatchObject({
      status: 400,
      response: { code: 'INVALID_SCORE_CHANGE_CURSOR' },
    });
  });
});
