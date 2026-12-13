/* eslint-disable max-lines */
import { GetMusicScoreResultSchema } from '@maimai-score-hub/shared';

import { newEntityId } from '../../../common/pg';
import {
  musics,
  scoreChanges,
  syncStates,
  users,
  userScores,
  type MusicRow,
  type NewScoreChangeRow,
  type NewUserScoreRow,
  type SyncStateRow,
  type UserScoreRow,
} from '../../../common/pg/schema';
import { getRating } from '../../../common/rating';
import type { SyncScore } from '../sync.types';
import { SyncService } from './sync.service';

type StoredState = SyncStateRow;

function cloneState(state: StoredState | null): StoredState | null {
  return state ? { ...state } : null;
}

function cloneScoreRows(
  rows: ReadonlyMap<string, UserScoreRow>,
): UserScoreRow[] {
  return [...rows.values()].map((row) => ({
    ...row,
    observedAt: row.observedAt ? new Date(row.observedAt) : null,
    updatedAt: new Date(row.updatedAt),
  }));
}

function toUserScoreRow(friendCode: string, score: SyncScore): UserScoreRow {
  const numeric =
    score.score !== null
      ? Number.parseFloat(score.score.replace('%', ''))
      : NaN;
  return {
    friendCode,
    musicId: score.musicId,
    chartIndex: score.chartIndex,
    type: score.type,
    cid: score.cid,
    score: score.score,
    achievement: Number.isFinite(numeric) ? Math.round(numeric * 10000) : null,
    dxScore: score.dxScore,
    fc: score.fc,
    fs: score.fs,
    rating: score.rating,
    isNew: score.isNew,
    observedAt: score.observedAt ?? null,
    updatedAt: new Date('2026-07-18T00:00:00Z'),
  };
}

function extractSqlRating(expr: unknown): number | null {
  const chunks = (expr as { queryChunks?: unknown[] } | null)?.queryChunks;
  if (!Array.isArray(chunks)) {
    return null;
  }
  for (const chunk of chunks) {
    if (typeof chunk === 'number' && Number.isFinite(chunk)) {
      return chunk;
    }
    const nested = extractSqlRating(chunk);
    if (nested !== null) {
      return nested;
    }
  }
  return null;
}

function createFakeRedis() {
  const store = new Map<string, string>();
  return {
    store,
    key: jest.fn((name: string) => `maimai:${name}`),
    getJson: jest.fn(<T>(key: string): Promise<T | null> => {
      const raw = store.get(key);
      return Promise.resolve(raw ? (JSON.parse(raw) as T) : null);
    }),
    setJson: jest.fn((key: string, value: unknown) => {
      store.set(key, JSON.stringify(value));
      return Promise.resolve();
    }),
    del: jest.fn((key: string) => Promise.resolve(store.delete(key) ? 1 : 0)),
  };
}

function defaultMusicRows(): MusicRow[] {
  const now = new Date('2026-07-01T00:00:00Z');
  return [
    {
      id: '17',
      title: 'test-17',
      type: 'standard',
      artist: null,
      category: '舞萌',
      bpm: null,
      version: null,
      isNew: false,
      charts: [
        {},
        {},
        {},
        { cid: '17_3', detailLevel: 13.5 },
        { cid: '17_4', detailLevel: 14 },
      ],
      sync: null,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: '18',
      title: 'test-18',
      type: 'standard',
      artist: null,
      category: '舞萌',
      bpm: null,
      version: null,
      isNew: true,
      charts: [{}, {}, {}, { cid: '18_3', detailLevel: 14 }],
      sync: null,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: '30',
      title: 'duplicate-title',
      type: 'standard',
      artist: null,
      category: '舞萌',
      bpm: null,
      version: null,
      isNew: false,
      charts: [{}, {}, {}, { cid: '30_3', detailLevel: 12 }],
      sync: null,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: '10030',
      title: 'duplicate-title',
      type: 'dx',
      artist: null,
      category: '舞萌',
      bpm: null,
      version: null,
      isNew: false,
      charts: [{}, {}, {}, { cid: '10030_3', detailLevel: 12 }],
      sync: null,
      createdAt: now,
      updatedAt: now,
    },
  ];
}

// In-memory PostgreSQL + Drizzle harness that enforces per-friendCode FOR UPDATE
// serialization, atomic rollback on error, and captures exact upsert / score_change
// / rating batches.
// eslint-disable-next-line max-lines-per-function
function createHarness(input?: {
  state?: Partial<StoredState> | null;
  scores?: SyncScore[];
  musicRows?: MusicRow[];
  withRedis?: boolean;
  profileRatingScoreVersion?: number | null;
}) {
  const friendCode = input?.state?.friendCode ?? '634142510810999';
  let state: StoredState | null =
    input?.state === null
      ? null
      : {
          friendCode,
          id: 'stable-sync',
          ownerUserId: null,
          jobId: null,
          scoreVersion: 0,
          etag: '"sync-stable-sync-v0"',
          lastSourceType: null,
          lastSourceId: null,
          lastMergedAt: null,
          scoreUpdatedAt: null,
          autoExportResult: null,
          createdAt: new Date('2026-07-18T00:00:00Z'),
          updatedAt: new Date('2026-07-18T00:00:00Z'),
          ...(input?.state ?? {}),
        };
  let userRatingVersion: number | null =
    input?.profileRatingScoreVersion !== undefined
      ? input.profileRatingScoreVersion
      : state
        ? state.scoreVersion
        : null;

  let scoreMap = new Map<string, UserScoreRow>();
  for (const score of input?.scores ?? []) {
    scoreMap.set(
      `${score.musicId}::${score.chartIndex}`,
      toUserScoreRow(friendCode, score),
    );
  }
  let catalogRows: MusicRow[] = input?.musicRows ?? defaultMusicRows();

  const userScoreUpsertBatches: NewUserScoreRow[][] = [];
  const scoreChangeBatches: NewScoreChangeRow[][] = [];
  const ratingUpdates: Array<{ rating: number | null; scoreVersion: number }> =
    [];
  let userScoresSelectCount = 0;

  // Serialize transactions holding FOR UPDATE on sync_states (mirrors PG row lock).
  let txLockChain: Promise<void> = Promise.resolve();
  let forceNextCreateDuplicate = false;

  // eslint-disable-next-line max-lines-per-function
  const makeExecutor = (
    txStateRef: {
      state: StoredState | null;
      scoreMap: Map<string, UserScoreRow>;
      userRatingVersion: number | null;
    },
    isTx: boolean,
  ) => {
    const select = jest.fn(() => ({
      from: jest.fn((table: unknown) => {
        const resolveRows = () => {
          if (table === syncStates) {
            return txStateRef.state ? [cloneState(txStateRef.state)!] : [];
          }
          if (table === userScores) {
            userScoresSelectCount += 1;
            return cloneScoreRows(txStateRef.scoreMap);
          }
          if (table === musics) {
            return catalogRows.map((m) => ({ ...m }));
          }
          if (table === users) {
            return [
              {
                friendCode,
                profileRatingScoreVersion: txStateRef.userRatingVersion,
              },
            ];
          }
          return [];
        };

        const chain: {
          where: jest.Mock;
          limit: jest.Mock;
          for: jest.Mock;
          then: (
            onFulfilled?: (value: unknown[]) => unknown,
            onRejected?: (reason: unknown) => unknown,
          ) => Promise<unknown>;
        } = {
          where: jest.fn(),
          limit: jest.fn(),
          for: jest.fn(() => Promise.resolve(resolveRows())),
          then: (onFulfilled, onRejected) =>
            Promise.resolve(resolveRows()).then(onFulfilled, onRejected),
        };
        chain.where.mockReturnValue(chain);
        chain.limit.mockReturnValue(chain);
        return chain;
      }),
    }));

    const insert = jest.fn((table: unknown) => ({
      values: jest.fn((rows: unknown) => {
        const list: unknown[] = Array.isArray(rows) ? rows : [rows];
        return {
          returning: jest.fn(() => {
            if (table === syncStates) {
              if (forceNextCreateDuplicate || txStateRef.state) {
                forceNextCreateDuplicate = false;
                const err = new Error('duplicate key') as Error & {
                  code: string;
                };
                err.code = '23505';
                return Promise.reject(err);
              }
              const row = list[0] as Partial<StoredState>;
              txStateRef.state = {
                autoExportResult: null,
                ...row,
              } as StoredState;
              return Promise.resolve([cloneState(txStateRef.state)!]);
            }
            return Promise.resolve(list);
          }),
          onConflictDoUpdate: jest.fn(() => {
            if (table === userScores) {
              const batch = list as NewUserScoreRow[];
              userScoreUpsertBatches.push(batch);
              for (const row of batch) {
                txStateRef.scoreMap.set(`${row.musicId}::${row.chartIndex}`, {
                  friendCode: row.friendCode,
                  musicId: row.musicId,
                  chartIndex: row.chartIndex,
                  type: row.type,
                  cid: row.cid,
                  score: row.score ?? null,
                  achievement: row.achievement ?? null,
                  dxScore: row.dxScore ?? null,
                  fc: row.fc ?? null,
                  fs: row.fs ?? null,
                  rating: row.rating ?? null,
                  isNew: row.isNew ?? null,
                  observedAt: row.observedAt ?? null,
                  updatedAt: row.updatedAt ?? new Date(),
                });
              }
            }
            return Promise.resolve();
          }),
          onConflictDoNothing: jest.fn(() => {
            if (table === scoreChanges) {
              scoreChangeBatches.push(list as NewScoreChangeRow[]);
            }
            return Promise.resolve();
          }),
        };
      }),
    }));

    const update = jest.fn((table: unknown) => ({
      set: jest.fn((patch: Record<string, unknown>) => ({
        where: jest.fn(() => {
          const apply = () => {
            if (table === syncStates && txStateRef.state) {
              txStateRef.state = {
                ...txStateRef.state,
                ...(patch as Partial<StoredState>),
              };
              return [cloneState(txStateRef.state)!];
            }
            if (table === users) {
              const nextVersion = patch.profileRatingScoreVersion as number;
              txStateRef.userRatingVersion = nextVersion;
              ratingUpdates.push({
                rating: extractSqlRating(patch.profile),
                scoreVersion: nextVersion,
              });
              return [];
            }
            return [];
          };
          return {
            returning: jest.fn(() => Promise.resolve(apply())),
            then: (
              onFulfilled?: (value: unknown) => unknown,
              onRejected?: (reason: unknown) => unknown,
            ) => Promise.resolve(apply()).then(onFulfilled, onRejected),
          };
        }),
      })),
    }));

    return { select, insert, update, isTx };
  };

  const liveRef = {
    get state() {
      return state;
    },
    set state(v: StoredState | null) {
      state = v;
    },
    get scoreMap() {
      return scoreMap;
    },
    set scoreMap(v: Map<string, UserScoreRow>) {
      scoreMap = v;
    },
    get userRatingVersion() {
      return userRatingVersion;
    },
    set userRatingVersion(v: number | null) {
      userRatingVersion = v;
    },
  };

  const db = makeExecutor(liveRef, false);

  const pg = {
    db,
    withTransaction: jest.fn(async <T>(fn: (tx: unknown) => Promise<T>) => {
      let release!: () => void;
      const previous = txLockChain;
      txLockChain = new Promise<void>((resolve) => {
        release = resolve;
      });
      await previous;
      try {
        const snapshotRef = {
          state: cloneState(state),
          scoreMap: new Map(
            [...scoreMap.entries()].map(([k, v]) => [k, { ...v }]),
          ),
          userRatingVersion,
        };
        const tx = makeExecutor(snapshotRef, true);
        const result = await fn(tx);
        state = snapshotRef.state;
        scoreMap = snapshotRef.scoreMap;
        userRatingVersion = snapshotRef.userRatingVersion;
        return result;
      } finally {
        release();
      }
    }),
  };

  const redis = input?.withRedis ? createFakeRedis() : undefined;
  const service = new SyncService(pg as never, {} as never, redis as never);

  return {
    service,
    pg,
    redis,
    userScoreUpsertBatches,
    scoreChangeBatches,
    ratingUpdates,
    getUserScoresSelectCount: () => userScoresSelectCount,
    setCatalogRows: (rows: MusicRow[]) => {
      catalogRows = rows;
    },
    setUserRatingVersion: (version: number | null) => {
      userRatingVersion = version;
    },
    triggerNextCreateDuplicate: () => {
      forceNextCreateDuplicate = true;
    },
    currentState: () => cloneState(state),
    currentScores: (): SyncScore[] =>
      cloneScoreRows(scoreMap).map((row) => ({
        musicId: row.musicId,
        cid: row.cid,
        chartIndex: row.chartIndex,
        type: row.type,
        dxScore: row.dxScore,
        score: row.score,
        fs: row.fs,
        fc: row.fc,
        rating: row.rating,
        isNew: row.isNew,
        ...(row.observedAt ? { observedAt: row.observedAt } : {}),
      })),
  };
}

function cabinetDetail(input: {
  musicId: number;
  level?: number;
  achievement: number;
  dxScore: number;
  comboStatus?: number;
  syncStatus?: number;
}) {
  return {
    musicId: input.musicId,
    level: input.level ?? 3,
    playCount: 1,
    achievement: input.achievement,
    comboStatus: input.comboStatus ?? 0,
    syncStatus: input.syncStatus ?? 0,
    deluxscoreMax: input.dxScore,
    scoreRank: 1,
  };
}

function storedScore(): SyncScore {
  return {
    musicId: '17',
    cid: '17_3',
    chartIndex: 3,
    type: 'standard',
    score: '100.5000%',
    dxScore: '1500',
    fc: 'app',
    fs: 'fdxp',
    rating: getRating(13.5, 100.5),
    isNew: false,
    observedAt: new Date('2026-09-01T00:00:00Z'),
  };
}

describe('SyncService.getLatestMeta and Redis read cache', () => {
  const createdAt = new Date('2026-12-01T03:00:00.000Z');
  const updatedAt = new Date('2026-12-02T03:00:00.000Z');
  const lastMergedAt = new Date('2026-12-02T02:00:00.000Z');
  const scoreUpdatedAt = new Date('2026-12-02T01:00:00.000Z');

  it('projects only ETag metadata and matches getLatestWithScores', async () => {
    const harness = createHarness({
      state: {
        friendCode: '123456789012345',
        id: 'sync-meta',
        createdAt,
        updatedAt,
        lastMergedAt,
        scoreUpdatedAt,
        scoreVersion: 7,
      },
      scores: [],
    });

    const meta = await harness.service.getLatestMeta('123456789012345');
    const { scores, ...fullMeta } =
      await harness.service.getLatestWithScores('123456789012345');

    expect(meta).toEqual({
      id: 'sync-meta',
      createdAt,
      updatedAt,
      lastMergedAt,
      scoreUpdatedAt,
      scoreVersion: 7,
    });
    expect(meta).toEqual(fullMeta);
    expect(scores).toEqual([]);
    expect(meta).not.toHaveProperty('scores');
  });

  it('uses timestamp fallbacks when lastMergedAt/scoreUpdatedAt are null', async () => {
    const harness = createHarness({
      state: {
        friendCode: '123456789012345',
        id: 'sync-meta',
        createdAt,
        updatedAt,
        lastMergedAt: null,
        scoreUpdatedAt: null,
        scoreVersion: 0,
      },
    });

    await expect(
      harness.service.getLatestMeta('123456789012345'),
    ).resolves.toEqual({
      id: 'sync-meta',
      createdAt,
      updatedAt,
      lastMergedAt: updatedAt,
      scoreUpdatedAt: updatedAt,
      scoreVersion: 0,
    });
  });

  it('returns 404 when the user has no sync', async () => {
    const harness = createHarness({ state: null });

    await expect(
      harness.service.getLatestMeta('123456789012345'),
    ).rejects.toMatchObject({
      status: 404,
      message: 'No sync found',
    });
  });

  it('serves getLatestWithScores from Redis cache on version+etag match without scanning user_scores', async () => {
    const harness = createHarness({
      state: {
        friendCode: '634142510810999',
        id: 'sync-cached',
        scoreVersion: 3,
        etag: '"sync-cached-v3"',
      },
      scores: [storedScore()],
      withRedis: true,
    });

    // First read: cache miss -> reads user_scores once & populates Redis
    const first = await harness.service.getLatestWithScores('634142510810999');
    expect(harness.getUserScoresSelectCount()).toBe(1);
    expect(harness.redis!.setJson).toHaveBeenCalledTimes(1);
    expect(first.scores).toHaveLength(1);
    expect(first.scores[0].observedAt).toBeInstanceOf(Date);

    // Second read: cache HIT -> zero user_scores queries
    const second = await harness.service.getLatestWithScores('634142510810999');
    expect(harness.getUserScoresSelectCount()).toBe(1);
    expect(second.scores).toEqual(first.scores);
  });
});

describe('SyncService Redis gzip cache compression & resilience', () => {
  const createdAt = new Date('2026-12-01T03:00:00.000Z');
  const updatedAt = new Date('2026-12-02T03:00:00.000Z');
  const lastMergedAt = new Date('2026-12-02T02:00:00.000Z');
  const scoreUpdatedAt = new Date('2026-12-02T01:00:00.000Z');

  it('gzip-compresses realistic score payloads by >75% in Redis and round-trips cleanly', async () => {
    const realisticScores: SyncScore[] = Array.from(
      { length: 1200 },
      (_, index) => {
        const musicId = String(100 + Math.floor(index / 4));
        const chartIndex = index % 4;
        return {
          musicId,
          cid: `${musicId}_${chartIndex}`,
          chartIndex,
          type: index % 2 === 0 ? 'dx' : 'standard',
          score: `${(98 + (index % 300) / 100).toFixed(4)}%`,
          dxScore: String(1200 + (index % 900)),
          fc: index % 5 === 0 ? 'ap' : index % 3 === 0 ? 'fc' : null,
          fs: index % 7 === 0 ? 'fdx' : null,
          rating: 250 + (index % 75),
          isNew: index % 10 === 0,
          observedAt: new Date('2026-12-01T12:00:00.000Z'),
        };
      },
    );
    const harness = createHarness({
      state: {
        friendCode: '634142510810999',
        id: 'sync-gzip',
        scoreVersion: 12,
        etag: '"sync-gzip-v12"',
      },
      scores: realisticScores,
      withRedis: true,
    });

    const first = await harness.service.getLatestWithScores('634142510810999');
    expect(harness.getUserScoresSelectCount()).toBe(1);

    const cacheKey = 'maimai:sync:latest:634142510810999';
    const storedRaw = harness.redis!.store.get(cacheKey);
    expect(storedRaw).toBeTruthy();
    const storedEnvelope = JSON.parse(storedRaw!) as {
      v: number;
      enc: string;
      data: string;
    };
    expect(storedEnvelope).toMatchObject({ v: 1, enc: 'gzip+b64' });

    const uncompressedBytes = Buffer.byteLength(
      JSON.stringify({
        id: first.id,
        createdAt: first.createdAt.toISOString(),
        updatedAt: first.updatedAt.toISOString(),
        lastMergedAt: first.lastMergedAt.toISOString(),
        scoreUpdatedAt: first.scoreUpdatedAt.toISOString(),
        scoreVersion: first.scoreVersion,
        etag: '"sync-gzip-v12"',
        scores: realisticScores,
      }),
      'utf8',
    );
    const compressedBytes = Buffer.byteLength(storedRaw!, 'utf8');
    const reduction = 1 - compressedBytes / uncompressedBytes;
    expect(reduction).toBeGreaterThan(0.75);

    const second = await harness.service.getLatestWithScores('634142510810999');
    expect(harness.getUserScoresSelectCount()).toBe(1);
    expect(second.scores).toEqual(first.scores);
  });

  it('reads legacy plain-JSON cache entries and degrades gracefully on corrupt gzip payloads', async () => {
    const score = storedScore();
    const harness = createHarness({
      state: {
        friendCode: '634142510810999',
        id: 'sync-compat',
        scoreVersion: 4,
        etag: '"sync-compat-v4"',
      },
      scores: [score],
      withRedis: true,
    });
    const cacheKey = 'maimai:sync:latest:634142510810999';

    // 1. Legacy plain JSON entry is transparently accepted
    harness.redis!.store.set(
      cacheKey,
      JSON.stringify({
        id: 'sync-compat',
        createdAt: createdAt.toISOString(),
        updatedAt: updatedAt.toISOString(),
        lastMergedAt: lastMergedAt.toISOString(),
        scoreUpdatedAt: scoreUpdatedAt.toISOString(),
        scoreVersion: 4,
        etag: '"sync-compat-v4"',
        scores: [{ ...score, observedAt: score.observedAt!.toISOString() }],
      }),
    );
    const fromLegacy =
      await harness.service.getLatestWithScores('634142510810999');
    expect(harness.getUserScoresSelectCount()).toBe(0);
    expect(fromLegacy.scores).toEqual([score]);

    // 2. Corrupt gzip envelope evicts key, falls back to PG, and repopulates valid gzip cache
    harness.redis!.store.set(
      cacheKey,
      JSON.stringify({ v: 1, enc: 'gzip+b64', data: 'not-valid-gzip!!!' }),
    );
    const recovered =
      await harness.service.getLatestWithScores('634142510810999');
    expect(harness.redis!.del).toHaveBeenCalledWith(cacheKey);
    expect(harness.getUserScoresSelectCount()).toBe(1);
    expect(recovered.scores).toEqual([score]);

    // Next read hits the freshly repopulated gzip cache
    const afterRecovery =
      await harness.service.getLatestWithScores('634142510810999');
    expect(harness.getUserScoresSelectCount()).toBe(1);
    expect(afterRecovery.scores).toEqual([score]);
  });
});

describe('SyncService current-catalog rating', () => {
  it('preserves deleted scores and refreshes user profile rating in tx from current IDs on score change', async () => {
    const harness = createHarness({ state: null, withRedis: true });
    await harness.service.createFromUserMusic({
      friendCode: '634142510810999',
      sourceId: 'before-catalog-removal',
      musicDetails: [
        cabinetDetail({ musicId: 17, achievement: 990000, dxScore: 100 }),
        cabinetDetail({ musicId: 18, achievement: 1005000, dxScore: 200 }),
      ],
    });
    const deleted = harness.currentScores().find((s) => s.musicId === '18');

    // Remove song 18 from live catalog while import metadata cache still has it.
    harness.setCatalogRows([defaultMusicRows()[0]]);
    const result = await harness.service.createFromUserMusic({
      friendCode: '634142510810999',
      sourceId: 'after-catalog-removal',
      musicDetails: [
        cabinetDetail({
          musicId: 17,
          achievement: 1000000,
          dxScore: 100,
        }),
      ],
    });

    expect(result?.commitOutcome).toBe('updated');
    expect(harness.ratingUpdates.at(-1)).toEqual({
      rating: getRating(13.5, 100),
      scoreVersion: 1,
    });
    const latest = await harness.service.getLatestWithScores('634142510810999');
    expect(latest.scores).toHaveLength(2);
    expect(latest.scores.find((s) => s.musicId === '18')).toEqual(deleted);
  });

  it('backfills user profile rating on no_change only when profileRatingScoreVersion is null or lagging', async () => {
    const harness = createHarness({ state: null, withRedis: true });
    await harness.service.createFromUserMusic({
      friendCode: '634142510810999',
      sourceId: 'initial',
      musicDetails: [
        cabinetDetail({ musicId: 17, achievement: 990000, dxScore: 100 }),
      ],
    });
    expect(harness.ratingUpdates).toHaveLength(1);

    // Up-to-date profileRatingScoreVersion -> 0 users rating writes on no_change
    const upToDate = await harness.service.createFromUserMusic({
      friendCode: '634142510810999',
      sourceId: 'no-change-up-to-date',
      musicDetails: [
        cabinetDetail({ musicId: 17, achievement: 990000, dxScore: 100 }),
      ],
    });
    expect(upToDate?.commitOutcome).toBe('no_change');
    expect(harness.ratingUpdates).toHaveLength(1);

    // Missing profileRatingScoreVersion -> backfills rating even on no_change
    harness.setUserRatingVersion(null);
    const backfilled = await harness.service.createFromUserMusic({
      friendCode: '634142510810999',
      sourceId: 'no-change-missing-rating',
      musicDetails: [
        cabinetDetail({ musicId: 17, achievement: 990000, dxScore: 100 }),
      ],
    });
    expect(backfilled?.commitOutcome).toBe('no_change');
    expect(harness.ratingUpdates).toHaveLength(2);
    expect(harness.ratingUpdates.at(-1)).toEqual({
      rating: getRating(13.5, 99),
      scoreVersion: 0,
    });
  });
});

describe('SyncService initial score commit & changed-only UPSERT', () => {
  it('creates sync_states, upserts user_scores with achievement int, inserts score_changes, updates rating, and refreshes Redis', async () => {
    const harness = createHarness({ state: null, withRedis: true });
    const result = await harness.service.createFromUserMusic({
      friendCode: '634142510810999',
      sourceId: 'cabinet-job',
      musicDetails: [
        cabinetDetail({
          musicId: 17,
          achievement: 1005000,
          dxScore: 1234,
          comboStatus: 4,
          syncStatus: 4,
        }),
      ],
    });

    expect(result).toMatchObject({
      commitOutcome: 'created',
      changedChartCount: 1,
      scoreVersion: 0,
    });
    expect(typeof result?.id).toBe('string');
    expect(result?.etag).toMatch(/^"sync-/);
    expect(result?.scores[0]).toMatchObject({
      score: '100.5000%',
      dxScore: '1234',
      fc: 'app',
      fs: 'fdxp',
    });
    expect(result?.scores[0].observedAt).toBeInstanceOf(Date);
    expect(harness.userScoreUpsertBatches[0][0].achievement).toBe(1005000);
    expect(harness.scoreChangeBatches).toHaveLength(1);
    expect(harness.ratingUpdates).toEqual([
      { rating: getRating(13.5, 100.5), scoreVersion: 0 },
    ]);
    expect(harness.redis!.setJson).toHaveBeenCalledTimes(1);

    const inserted = harness.scoreChangeBatches[0][0];
    expect(inserted).toMatchObject({
      sourceType: 'cabinet_qr_update',
      sourceId: 'cabinet-job',
      beforeScoreVersion: null,
      afterScoreVersion: 0,
      before: {},
      after: {
        score: '100.5000%',
        dxScore: '1234',
        fc: 'app',
        fs: 'fdxp',
      },
      achievementDelta: 100.5,
      dxScoreDelta: 1234,
      fcRankDelta: 4,
      fsRankDelta: 4,
      changedFields: ['newChart', 'score', 'dxScore', 'fc', 'fs', 'rating'],
    });
  });

  it('upserts ONLY changed/observed charts without rewriting untouched user_scores rows', async () => {
    const untouched = { ...storedScore(), musicId: '18', cid: '18_3' };
    const harness = createHarness({
      scores: [storedScore(), untouched],
    });

    await harness.service.createFromManualScores({
      friendCode: '634142510810999',
      ownerUserId: newEntityId(),
      scores: [{ musicId: '17', chartIndex: 3, achievement: 100.75 }],
    });

    expect(harness.userScoreUpsertBatches).toHaveLength(1);
    expect(harness.userScoreUpsertBatches[0]).toHaveLength(1);
    expect(harness.userScoreUpsertBatches[0][0]).toMatchObject({
      musicId: '17',
      chartIndex: 3,
      score: '100.7500%',
      achievement: 1007500,
    });
    expect(harness.currentScores()).toHaveLength(2);
    expect(harness.currentScores().find((s) => s.musicId === '18')).toEqual(
      untouched,
    );
  });

  it.each([-1, 6, 12])(
    'imports scores while ignoring unknown syncStatus=%i',
    async (syncStatus) => {
      const musicDetails = [
        cabinetDetail({
          musicId: 17,
          achievement: 1005000,
          dxScore: 1234,
          syncStatus,
        }),
      ];
      const parsed = GetMusicScoreResultSchema.parse({
        cabinetUserId: 12345678,
        musicDetails,
      });
      const harness = createHarness({ state: null });

      const result = await harness.service.createFromUserMusic({
        friendCode: '634142510810999',
        sourceId: `cabinet-unknown-sync-${syncStatus}`,
        musicDetails: parsed.musicDetails,
      });

      expect(result).toMatchObject({
        commitOutcome: 'created',
        changedChartCount: 1,
      });
      expect(result?.scores[0]).toMatchObject({
        score: '100.5000%',
        dxScore: '1234',
        fs: null,
      });
    },
  );
});

// eslint-disable-next-line max-lines-per-function
describe('SyncService manual score updates', () => {
  it('creates multiple catalog-backed charts in one commit', async () => {
    const harness = createHarness({ state: null });
    const ownerUserId = newEntityId();

    const result = await harness.service.createFromManualScores({
      friendCode: '634142510810999',
      ownerUserId,
      scores: [
        {
          musicId: '17',
          chartIndex: 3,
          achievement: 100.5,
          dxScore: 1234,
          fc: 'app',
        },
        {
          musicId: '18',
          chartIndex: 3,
          achievement: 99,
          fs: 'fdx',
        },
      ],
    });

    expect(result).toMatchObject({
      outcome: 'created',
      submittedChartCount: 2,
      changedChartCount: 2,
      scoreCount: 2,
      scoreVersion: 0,
    });
    expect(result.sourceId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
    expect(harness.currentState()).toMatchObject({ ownerUserId });
    expect(harness.currentScores()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          musicId: '17',
          cid: '17_3',
          score: '100.5000%',
          dxScore: '1234',
          fc: 'app',
          rating: getRating(13.5, 100.5),
        }),
        expect.objectContaining({
          musicId: '18',
          cid: '18_3',
          score: '99.0000%',
          fs: 'fdx',
          rating: getRating(14, 99),
        }),
      ]),
    );
    expect(harness.scoreChangeBatches[0][0]).toMatchObject({
      sourceType: 'manual_score_update',
      sourceId: result.sourceId,
    });
  });

  it('uses the last provided value for each field across duplicate charts', async () => {
    const harness = createHarness({
      scores: [
        {
          musicId: '17',
          cid: '17_3',
          chartIndex: 3,
          type: 'standard',
          dxScore: '1000',
          score: '100.0000%',
          fc: 'fcp',
          fs: 'fdx',
          rating: getRating(13.5, 100),
          isNew: false,
        },
      ],
    });

    const result = await harness.service.createFromManualScores({
      friendCode: '634142510810999',
      ownerUserId: newEntityId(),
      scores: [
        {
          musicId: '17',
          chartIndex: 3,
          achievement: 99,
          dxScore: 1200,
          fc: 'app',
          fs: 'fsp',
        },
        {
          musicId: '17',
          chartIndex: 3,
          achievement: 100.5,
          dxScore: 1100,
          fs: 'fdxp',
        },
      ],
    });

    expect(result).toMatchObject({
      outcome: 'updated',
      submittedChartCount: 2,
      changedChartCount: 1,
      scoreVersion: 1,
    });
    expect(harness.currentScores()[0]).toMatchObject({
      score: '100.5000%',
      dxScore: '1100',
      fc: 'app',
      fs: 'fdxp',
      rating: getRating(13.5, 100.5),
    });
  });

  it('validates every catalog target before starting a transaction', async () => {
    const harness = createHarness();
    const before = harness.currentState();

    await expect(
      harness.service.createFromManualScores({
        friendCode: '634142510810999',
        ownerUserId: newEntityId(),
        scores: [
          { musicId: '17', chartIndex: 3, achievement: 99 },
          { musicId: 'missing', chartIndex: 3, dxScore: 1000 },
          { musicId: '18', chartIndex: 4, fc: 'fc' },
          { musicId: '17', chartIndex: 10, fs: 'fs' },
        ],
      }),
    ).rejects.toMatchObject({
      response: {
        code: 'INVALID_SCORE_TARGETS',
        issues: [
          expect.objectContaining({ index: 1, code: 'MUSIC_NOT_FOUND' }),
          expect.objectContaining({ index: 2, code: 'CHART_NOT_FOUND' }),
          expect.objectContaining({ index: 3, code: 'CHART_NOT_FOUND' }),
        ],
      },
    });
    expect(harness.currentState()).toEqual(before);
    expect(harness.pg.withTransaction).not.toHaveBeenCalled();
  });

  it('accepts lower submitted values and records signed changes', async () => {
    const harness = createHarness({
      scores: [
        {
          musicId: '17',
          cid: '17_3',
          chartIndex: 3,
          type: 'standard',
          dxScore: '1200',
          score: '100.5000%',
          fc: 'app',
          fs: 'fdxp',
          rating: getRating(13.5, 100.5),
          isNew: false,
          observedAt: new Date('2026-08-21T00:00:00.000Z'),
        },
      ],
    });

    const result = await harness.service.createFromManualScores({
      friendCode: '634142510810999',
      ownerUserId: newEntityId(),
      scores: [
        {
          musicId: '17',
          chartIndex: 3,
          achievement: 99,
          dxScore: 1000,
          fc: 'fcp',
          fs: 'fdx',
        },
      ],
    });

    expect(result).toMatchObject({
      outcome: 'updated',
      changedChartCount: 1,
      scoreVersion: 1,
    });
    expect(harness.currentScores()[0]).toMatchObject({
      score: '99.0000%',
      dxScore: '1000',
      fc: 'fcp',
      fs: 'fdx',
    });
    expect(harness.scoreChangeBatches[0][0]).toMatchObject({
      achievementDelta: -1.5,
      dxScoreDelta: -200,
      fcRankDelta: -2,
      fsRankDelta: -1,
    });
    expect(harness.ratingUpdates.at(-1)).toEqual({
      rating: getRating(13.5, 99),
      scoreVersion: 1,
    });
  });
});

describe('SyncService targeted FC/FS update_score results', () => {
  it('maps chart ids directly and preserves achievement and DX score', async () => {
    const harness = createHarness({
      scores: [
        {
          musicId: '17',
          cid: '17_3',
          chartIndex: 3,
          type: 'standard',
          dxScore: '1019',
          score: '100.7833%',
          fs: null,
          fc: null,
          rating: getRating(13.5, 100.7833),
          isNew: false,
        },
      ],
    });

    const result = await harness.service.createFromJob({
      id: 'targeted-fcfs-job',
      friendCode: '634142510810999',
      jobType: 'update_score',
      context: { autoUpdateFcfs: true },
      result: {
        targetedScores: [{ musicId: '17_3', fc: 'ap', fs: 'fdx' }],
      },
    });

    expect(result?.changedChartCount).toBe(1);
    expect(harness.currentScores()[0]).toMatchObject({
      cid: '17_3',
      dxScore: '1019',
      score: '100.7833%',
      fc: 'ap',
      fs: 'fdx',
    });
    expect(harness.scoreChangeBatches[0][0]).toMatchObject({
      sourceType: 'auto_update_fcfs',
      changedFields: ['fc', 'fs'],
    });
  });

  it('accepts a full fcfsOnly aggregate without score fields', async () => {
    const harness = createHarness({
      scores: [
        {
          musicId: '17',
          cid: '17_3',
          chartIndex: 3,
          type: 'standard',
          dxScore: '1019',
          score: '100.7833%',
          fs: null,
          fc: null,
          rating: getRating(13.5, 100.7833),
          isNew: false,
        },
      ],
    });

    await harness.service.createFromJob({
      id: 'full-fcfs-only-job',
      friendCode: '634142510810999',
      jobType: 'update_score',
      result: {
        舞萌: {
          standard: {
            'test-17': { 3: { level: '13', fc: 'ap', fs: 'fdx' } },
          },
        },
      },
    });

    expect(harness.currentScores()[0]).toMatchObject({
      dxScore: '1019',
      score: '100.7833%',
      rating: getRating(13.5, 100.7833),
      fc: 'ap',
      fs: 'fdx',
    });
  });
});

describe('SyncService transactional concurrency handling', () => {
  it('serializes concurrent deltas with FOR UPDATE and preserves both commits', async () => {
    const harness = createHarness({
      scores: [
        {
          musicId: '17',
          cid: '17_3',
          chartIndex: 3,
          type: 'standard',
          dxScore: '100',
          score: '90.0000%',
          fs: null,
          fc: null,
          rating: 1,
          isNew: false,
        },
      ],
    });

    await Promise.all([
      harness.service.createFromUserMusic({
        friendCode: '634142510810999',
        sourceId: 'qr-a',
        musicDetails: [
          cabinetDetail({
            musicId: 17,
            achievement: 1000000,
            dxScore: 1200,
            comboStatus: 3,
          }),
        ],
      }),
      harness.service.createFromUserMusic({
        friendCode: '634142510810999',
        sourceId: 'qr-b',
        musicDetails: [
          cabinetDetail({
            musicId: 18,
            achievement: 990000,
            dxScore: 1300,
            syncStatus: 4,
          }),
        ],
      }),
    ]);

    expect(harness.currentState()?.scoreVersion).toBe(2);
    expect(harness.currentScores()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ musicId: '17', fc: 'ap' }),
        expect.objectContaining({ musicId: '18', fs: 'fdxp' }),
      ]),
    );
    expect(harness.scoreChangeBatches).toHaveLength(2);
  });

  it('retries cleanly on concurrent first-sync unique violation (23505)', async () => {
    const harness = createHarness({ state: null });
    harness.triggerNextCreateDuplicate();

    const result = await harness.service.createFromUserMusic({
      friendCode: '634142510810999',
      sourceId: 'first-sync-race',
      musicDetails: [
        cabinetDetail({ musicId: 17, achievement: 1000000, dxScore: 1200 }),
      ],
    });

    expect(result?.commitOutcome).toBe('created');
    expect(harness.pg.withTransaction).toHaveBeenCalledTimes(2);
  });
});

// eslint-disable-next-line max-lines-per-function
describe('SyncService score change details', () => {
  it('skips user_scores upserts, score_changes, and users rating writes on repeated unchanged observations while advancing sync_states.lastMergedAt', async () => {
    jest.useFakeTimers();
    const firstTime = new Date('2026-07-20T06:00:00.000Z');
    jest.setSystemTime(firstTime);
    try {
      const harness = createHarness({ state: null, withRedis: true });
      const payload = {
        friendCode: '634142510810999',
        sourceId: 'same-source',
        musicDetails: [
          cabinetDetail({ musicId: 17, achievement: 990000, dxScore: 800 }),
        ],
      };
      await harness.service.createFromUserMusic(payload);
      const version = harness.currentState()!.scoreVersion;
      const observedAt = harness.currentScores()[0].observedAt!;
      const upsertWrites = harness.userScoreUpsertBatches.length;
      const diffWrites = harness.scoreChangeBatches.length;
      const ratingWriteCount = harness.ratingUpdates.length;
      const redisWriteCount = harness.redis!.setJson.mock.calls.length;

      const secondTime = new Date('2026-07-20T07:00:00.000Z');
      jest.setSystemTime(secondTime);
      const repeated = await harness.service.createFromUserMusic({
        ...payload,
        sourceId: 'same-source-repeat',
      });

      expect(repeated?.commitOutcome).toBe('no_change');
      expect(harness.currentState()!.scoreVersion).toBe(version);
      expect(harness.currentState()!.lastMergedAt).toEqual(secondTime);
      expect(harness.currentScores()[0].observedAt).toEqual(observedAt);
      expect(harness.userScoreUpsertBatches).toHaveLength(upsertWrites);
      expect(harness.scoreChangeBatches).toHaveLength(diffWrites);
      expect(harness.ratingUpdates).toHaveLength(ratingWriteCount);
      expect(harness.redis!.setJson).toHaveBeenCalledTimes(redisWriteCount);
    } finally {
      jest.useRealTimers();
    }
  });

  it('records before/after values and numeric/rank deltas for one chart', async () => {
    const harness = createHarness({
      scores: [
        {
          musicId: '17',
          cid: '17_3',
          chartIndex: 3,
          type: 'standard',
          dxScore: '900',
          score: '99.0000%',
          fc: 'fc',
          fs: 'fs',
          rating: 100,
          isNew: false,
        },
      ],
    });
    await harness.service.createFromUserMusic({
      friendCode: '634142510810999',
      sourceId: 'single-chart-improvement',
      musicDetails: [
        cabinetDetail({
          musicId: 17,
          achievement: 1000000,
          dxScore: 1200,
          comboStatus: 2,
          syncStatus: 2,
        }),
      ],
    });

    const inserted = harness.scoreChangeBatches[0][0];
    expect(inserted).toMatchObject({
      beforeScoreVersion: 0,
      afterScoreVersion: 1,
      before: {
        score: '99.0000%',
        dxScore: '900',
        fc: 'fc',
        fs: 'fs',
        rating: 100,
      },
      after: {
        score: '100.0000%',
        dxScore: '1200',
        fc: 'fcp',
        fs: 'fsp',
      },
      achievementDelta: 1,
      dxScoreDelta: 300,
      fcRankDelta: 1,
      fsRankDelta: 1,
      changedFields: ['score', 'dxScore', 'fc', 'fs', 'rating'],
    });
  });

  it('refreshes observedAt when an observation also corrects derived rating', async () => {
    const observedAt = new Date('2026-07-19T00:00:00.000Z');
    const harness = createHarness({
      scores: [
        {
          musicId: '17',
          cid: '17_3',
          chartIndex: 3,
          type: 'standard',
          dxScore: '800',
          score: '99.0000%',
          fc: null,
          fs: null,
          rating: -1,
          isNew: false,
          observedAt,
        },
      ],
    });

    const result = await harness.service.createFromUserMusic({
      friendCode: '634142510810999',
      sourceId: 'rating-only-refresh',
      musicDetails: [
        cabinetDetail({ musicId: 17, achievement: 990000, dxScore: 800 }),
      ],
    });

    expect(result?.commitOutcome).toBe('updated');
    expect(harness.currentScores()[0].rating).not.toBe(-1);
    expect(harness.currentScores()[0].observedAt!.getTime()).toBeGreaterThan(
      observedAt.getTime(),
    );
  });

  it('performs 0 user_scores upserts and 0 users rating writes on a 1,000-chart full re-sync with 0 score changes', async () => {
    const now = new Date('2026-07-01T00:00:00Z');
    const musicRows: MusicRow[] = Array.from({ length: 1000 }, (_, index) => {
      const id = 2000 + index;
      return {
        id: String(id),
        title: `full-resync-${id}`,
        type: 'standard',
        artist: null,
        category: '舞萌',
        bpm: null,
        version: null,
        isNew: false,
        charts: [{}, {}, {}, { cid: `${id}_3`, detailLevel: 12 }],
        sync: null,
        createdAt: now,
        updatedAt: now,
      };
    });
    const details = musicRows.map((row) =>
      cabinetDetail({
        musicId: Number(row.id),
        achievement: 990000,
        dxScore: 1000,
      }),
    );

    const harness = createHarness({
      state: null,
      musicRows,
      withRedis: true,
    });
    const initial = await harness.service.createFromUserMusic({
      friendCode: '634142510810999',
      sourceId: 'full-1000-initial',
      musicDetails: details,
    });
    expect(initial?.commitOutcome).toBe('created');
    expect(harness.userScoreUpsertBatches.map((b) => b.length)).toEqual([
      500, 500,
    ]);
    expect(harness.ratingUpdates).toHaveLength(1);
    const redisWritesAfterInitial = harness.redis!.setJson.mock.calls.length;

    // Reset write counters and re-submit all 1,000 charts unchanged
    harness.userScoreUpsertBatches.length = 0;
    harness.scoreChangeBatches.length = 0;
    harness.ratingUpdates.length = 0;

    const resync = await harness.service.createFromUserMusic({
      friendCode: '634142510810999',
      sourceId: 'full-1000-noop-resync',
      musicDetails: details,
    });

    expect(resync?.commitOutcome).toBe('no_change');
    expect(resync?.changedChartCount).toBe(0);
    expect(harness.userScoreUpsertBatches).toHaveLength(0);
    expect(harness.scoreChangeBatches).toHaveLength(0);
    expect(harness.ratingUpdates).toHaveLength(0);
    expect(harness.redis!.setJson).toHaveBeenCalledTimes(
      redisWritesAfterInitial,
    );
  });

  it('chunks large initial score diffs and user_scores upserts into batches of 500', async () => {
    const now = new Date('2026-07-01T00:00:00Z');
    const musicRows: MusicRow[] = Array.from({ length: 501 }, (_, index) => {
      const id = 1000 + index;
      return {
        id: String(id),
        title: `batch-${id}`,
        type: 'standard',
        artist: null,
        category: '舞萌',
        bpm: null,
        version: null,
        isNew: false,
        charts: [{}, {}, {}, { cid: `${id}_3`, detailLevel: 12 }],
        sync: null,
        createdAt: now,
        updatedAt: now,
      };
    });
    const harness = createHarness({ state: null, musicRows });
    await harness.service.createFromUserMusic({
      friendCode: '634142510810999',
      sourceId: 'large-initial-sync',
      musicDetails: musicRows.map((row) =>
        cabinetDetail({
          musicId: Number(row.id),
          achievement: 990000,
          dxScore: 1000,
        }),
      ),
    });

    expect(harness.userScoreUpsertBatches.map((b) => b.length)).toEqual([
      500, 1,
    ]);
    expect(harness.scoreChangeBatches.map((b) => b.length)).toEqual([500, 1]);
  });
});

// eslint-disable-next-line max-lines-per-function
describe('SyncService last-submitted partial observations', () => {
  it('preserves every omitted manual field, including across duplicate rows', async () => {
    const harness = createHarness({ scores: [storedScore()] });
    await harness.service.createFromManualScores({
      friendCode: '634142510810999',
      ownerUserId: newEntityId(),
      scores: [
        { musicId: '17', chartIndex: 3, achievement: 98 },
        { musicId: '17', chartIndex: 3, dxScore: 0 },
      ],
    });
    expect(harness.currentScores()[0]).toMatchObject({
      score: '98.0000%',
      dxScore: '0',
      fc: 'app',
      fs: 'fdxp',
      rating: getRating(13.5, 98),
    });
    await harness.service.createFromManualScores({
      friendCode: '634142510810999',
      ownerUserId: newEntityId(),
      scores: [{ musicId: '17', chartIndex: 3, fc: 'fc' }],
    });
    expect(harness.currentScores()[0]).toMatchObject({
      score: '98.0000%',
      dxScore: '0',
      fc: 'fc',
      fs: 'fdxp',
    });
  });

  it('replaces lower Rival scores while preserving flags and untouched charts', async () => {
    const untouched = { ...storedScore(), musicId: '18', cid: '18_3' };
    const harness = createHarness({
      scores: [storedScore(), untouched],
    });
    await harness.service.createFromRivalMusic({
      friendCode: '634142510810999',
      sourceId: 'lower-rival',
      music: [
        {
          musicId: 17,
          userRivalMusicDetailList: [
            {
              level: 3,
              achievement: 970000,
              deluxscoreMax: 100,
            },
          ],
        },
      ],
    });
    expect(
      harness.currentScores().find((s) => s.musicId === '17'),
    ).toMatchObject({
      score: '97.0000%',
      dxScore: '100',
      fc: 'app',
      fs: 'fdxp',
      rating: getRating(13.5, 97),
    });
    expect(harness.currentScores().find((s) => s.musicId === '18')).toEqual(
      untouched,
    );
  });

  it.each(['targeted', 'full'])(
    'accepts explicit empty FC/FS from %s sweeps',
    async (mode) => {
      const harness = createHarness({ scores: [storedScore()] });
      await harness.service.createFromJob({
        id: `clear-${mode}`,
        friendCode: '634142510810999',
        jobType: 'update_score',
        result:
          mode === 'targeted'
            ? { targetedScores: [{ musicId: '17_3', fc: null, fs: null }] }
            : {
                舞萌: {
                  standard: { 'test-17': { 3: { fc: null, fs: null } } },
                },
              },
      });
      expect(harness.currentScores()[0]).toMatchObject({
        score: '100.5000%',
        dxScore: '1500',
        fc: null,
        fs: null,
        rating: getRating(13.5, 100.5),
      });
      expect(harness.scoreChangeBatches[0][0]).toMatchObject({
        changedFields: ['fc', 'fs'],
        fcRankDelta: -4,
        fsRankDelta: -4,
      });
    },
  );

  it('accepts full DXNet score decreases and preserves missing or unknown flags', async () => {
    const harness = createHarness({ scores: [storedScore()] });
    await harness.service.createFromJob({
      id: 'dxnet-lower',
      friendCode: '634142510810999',
      jobType: 'update_score',
      result: {
        舞萌: {
          standard: {
            'test-17': {
              3: { score: '96.0000%', dxScore: '0', fs: 'future-status' },
            },
          },
        },
      },
    });
    expect(harness.currentScores()[0]).toMatchObject({
      score: '96.0000%',
      dxScore: '0',
      fc: 'app',
      fs: 'fdxp',
      rating: getRating(13.5, 96),
    });
  });

  it('imports cabinet resets while keeping brand-new unplayed placeholders out', async () => {
    const harness = createHarness({ scores: [storedScore()] });
    await harness.service.createFromUserMusic({
      friendCode: '634142510810999',
      sourceId: 'cabinet-reset',
      musicDetails: [17, 18].map((musicId) => ({
        ...cabinetDetail({ musicId, achievement: 0, dxScore: 0 }),
        playCount: 0,
      })),
    });
    expect(harness.currentScores()).toHaveLength(1);
    expect(harness.currentScores()[0]).toMatchObject({
      score: '0.0000%',
      dxScore: '0',
      fc: null,
      fs: null,
      rating: 0,
    });
  });

  it.each([-1, 6, 12])(
    'preserves an existing FS for unknown cabinet syncStatus=%i',
    async (syncStatus) => {
      const harness = createHarness({ scores: [storedScore()] });
      await harness.service.createFromUserMusic({
        friendCode: '634142510810999',
        sourceId: `unknown-${syncStatus}`,
        musicDetails: [
          cabinetDetail({
            musicId: 17,
            achievement: 950000,
            dxScore: 700,
            syncStatus,
          }),
        ],
      });
      expect(harness.currentScores()[0]).toMatchObject({
        score: '95.0000%',
        dxScore: '700',
        fc: null,
        fs: 'fdxp',
      });
    },
  );

  it('preserves disjoint same-chart concurrent observations under FOR UPDATE', async () => {
    const harness = createHarness({ scores: [storedScore()] });
    await Promise.all([
      harness.service.createFromRivalMusic({
        friendCode: '634142510810999',
        sourceId: 'concurrent-rival',
        music: [
          {
            musicId: 17,
            userRivalMusicDetailList: [
              { level: 3, achievement: 940000, deluxscoreMax: 500 },
            ],
          },
        ],
      }),
      harness.service.createFromJob({
        id: 'concurrent-fcfs',
        friendCode: '634142510810999',
        jobType: 'update_score',
        result: { targetedScores: [{ musicId: '17_3', fc: 'fc', fs: null }] },
      }),
    ]);
    expect(harness.currentState()?.scoreVersion).toBe(2);
    expect(harness.currentScores()[0]).toMatchObject({
      score: '94.0000%',
      dxScore: '500',
      fc: 'fc',
      fs: null,
      rating: getRating(13.5, 94),
    });
  });
});
