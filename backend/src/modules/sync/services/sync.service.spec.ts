/* eslint-disable max-lines */
import { GetMusicScoreResultSchema } from '@maimai-score-hub/shared';

import { newEntityId } from '../../../common/pg';
import {
  catalogMeta,
  musics,
  scoreChanges,
  syncSourceReceipts,
  syncStates,
  users,
  userScores,
  type MusicRow,
  type NewScoreChangeRow,
  type NewUserScoreRow,
  type SyncStateRow,
  type UserScoreRow,
} from '../../../common/pg/schema';
import { ProberExportSupersededError } from '../../../common/prober/prober-export.errors';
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
    playCount: score.playCount ?? null,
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
// eslint-disable-next-line max-lines-per-function, complexity
function createHarness(input?: {
  state?: Partial<StoredState> | null;
  scores?: SyncScore[];
  musicRows?: MusicRow[];
  withRedis?: boolean;
  profileRatingScoreVersion?: number | null;
  userExists?: boolean;
  ownerUserId?: string;
  initialProfileRating?: number | null;
}) {
  const friendCode = input?.state?.friendCode ?? '634142510810999';
  const ownerUserId = input?.ownerUserId ?? newEntityId();
  let userExists = input?.userExists ?? true;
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
  let userProfileRating: number | null =
    input?.initialProfileRating !== undefined
      ? input.initialProfileRating
      : null;

  let scoreMap = new Map<string, UserScoreRow>();
  for (const score of input?.scores ?? []) {
    scoreMap.set(
      `${score.musicId}::${score.chartIndex}`,
      toUserScoreRow(friendCode, score),
    );
  }
  let receipts = new Set<string>();
  let catalogRows: MusicRow[] = input?.musicRows ?? defaultMusicRows();
  let catalogRevision = 0;
  let catalogRevisionError: Error | null = null;

  const userScoreUpsertBatches: NewUserScoreRow[][] = [];
  const scoreChangeBatches: NewScoreChangeRow[][] = [];
  const insertedReceipts: Array<Record<string, unknown>> = [];
  const ratingUpdates: Array<{ rating: number | null; scoreVersion: number }> =
    [];
  const lockOrder: string[] = [];
  const txIsolationLevels: Array<string | undefined> = [];
  let userScoresSelectCount = 0;
  let musicsSelectCount = 0;
  let musicCacheSelectCount = 0;

  // Serialize transactions holding FOR UPDATE (mirrors PG row locks).
  let txLockChain: Promise<void> = Promise.resolve();

  // eslint-disable-next-line max-lines-per-function
  const makeExecutor = (
    txStateRef: {
      state: StoredState | null;
      scoreMap: Map<string, UserScoreRow>;
      receipts: Set<string>;
      userExists: boolean;
      userRatingVersion: number | null;
      userProfileRating: number | null;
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
            return cloneScoreRows(txStateRef.scoreMap).sort((a, b) =>
              a.musicId !== b.musicId
                ? a.musicId < b.musicId
                  ? -1
                  : 1
                : a.chartIndex - b.chartIndex,
            );
          }
          if (table === catalogMeta) {
            if (catalogRevisionError) {
              throw catalogRevisionError;
            }
            return [{ key: 'music', revision: catalogRevision }];
          }
          if (table === musics) {
            musicsSelectCount += 1;
            if (!isTx) {
              musicCacheSelectCount += 1;
            }
            return catalogRows.map((m) => ({ ...m }));
          }
          if (table === users) {
            if (!txStateRef.userExists) {
              return [];
            }
            return [
              {
                id: ownerUserId,
                friendCode,
                profile:
                  txStateRef.userProfileRating !== null
                    ? { rating: txStateRef.userProfileRating }
                    : null,
                profileRatingScoreVersion: txStateRef.userRatingVersion,
              },
            ];
          }
          return [];
        };

        const chain: {
          where: jest.Mock;
          orderBy: jest.Mock;
          limit: jest.Mock;
          for: jest.Mock;
          then: (
            onFulfilled?: (value: unknown[]) => unknown,
            onRejected?: (reason: unknown) => unknown,
          ) => Promise<unknown>;
        } = {
          where: jest.fn(),
          orderBy: jest.fn(),
          limit: jest.fn(),
          for: jest.fn(() => {
            if (table === users) {
              lockOrder.push('users');
            } else if (table === syncStates) {
              lockOrder.push('sync_states');
            }
            return Promise.resolve(resolveRows());
          }),
          then: (onFulfilled, onRejected) =>
            Promise.resolve()
              .then(() => resolveRows())
              .then(onFulfilled, onRejected),
        };
        chain.where.mockReturnValue(chain);
        chain.orderBy.mockReturnValue(chain);
        chain.limit.mockReturnValue(chain);
        return chain;
      }),
    }));

    const insert = jest.fn((table: unknown) => ({
      values: jest.fn((rows: unknown) => {
        const list: unknown[] = Array.isArray(rows) ? rows : [rows];
        const executeDirect = () => {
          if (table === scoreChanges) {
            scoreChangeBatches.push(list as NewScoreChangeRow[]);
          }
          return list;
        };
        return {
          returning: jest.fn(() => {
            if (table === syncStates) {
              if (txStateRef.state) {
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
                const key = `${row.musicId}::${row.chartIndex}`;
                const existing = txStateRef.scoreMap.get(key);
                txStateRef.scoreMap.set(key, {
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
                  playCount: row.playCount ?? existing?.playCount ?? null,
                  observedAt: row.observedAt ?? null,
                  updatedAt: row.updatedAt ?? new Date(),
                });
              }
            }
            return Promise.resolve();
          }),
          onConflictDoNothing: jest.fn(() => {
            if (table === syncSourceReceipts) {
              const row = list[0] as Record<string, unknown> & {
                sourceType: string;
                sourceId: string;
              };
              const receiptKey = `${row.sourceType}::${row.sourceId}`;
              const claimed = !txStateRef.receipts.has(receiptKey);
              if (claimed) {
                txStateRef.receipts.add(receiptKey);
                insertedReceipts.push({ ...row });
              }
              return {
                returning: jest.fn(() =>
                  Promise.resolve(claimed ? [{ sourceId: row.sourceId }] : []),
                ),
              };
            }
            if (table === scoreChanges) {
              scoreChangeBatches.push(list as NewScoreChangeRow[]);
            }
            return Promise.resolve();
          }),
          then: (
            onFulfilled?: (value: unknown) => unknown,
            onRejected?: (reason: unknown) => unknown,
          ) => Promise.resolve(executeDirect()).then(onFulfilled, onRejected),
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
              const nextRating = extractSqlRating(patch.profile);
              txStateRef.userRatingVersion = nextVersion;
              txStateRef.userProfileRating = nextRating;
              ratingUpdates.push({
                rating: nextRating,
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
    get receipts() {
      return receipts;
    },
    set receipts(v: Set<string>) {
      receipts = v;
    },
    get userExists() {
      return userExists;
    },
    set userExists(v: boolean) {
      userExists = v;
    },
    get userRatingVersion() {
      return userRatingVersion;
    },
    set userRatingVersion(v: number | null) {
      userRatingVersion = v;
    },
    get userProfileRating() {
      return userProfileRating;
    },
    set userProfileRating(v: number | null) {
      userProfileRating = v;
    },
  };

  const db = makeExecutor(liveRef, false);

  const pg = {
    db,
    withTransaction: jest.fn(
      async <T>(
        fn: (tx: unknown) => Promise<T>,
        options?: { isolationLevel?: string },
      ) => {
        txIsolationLevels.push(options?.isolationLevel);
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
            receipts: new Set(receipts),
            userExists,
            userRatingVersion,
            userProfileRating,
          };
          const tx = makeExecutor(snapshotRef, true);
          const result = await fn(tx);
          state = snapshotRef.state;
          scoreMap = snapshotRef.scoreMap;
          receipts = snapshotRef.receipts;
          userExists = snapshotRef.userExists;
          userRatingVersion = snapshotRef.userRatingVersion;
          userProfileRating = snapshotRef.userProfileRating;
          return result;
        } finally {
          release();
        }
      },
    ),
  };

  const redis = input?.withRedis ? createFakeRedis() : undefined;
  const service = new SyncService(pg as never, {} as never, redis as never);

  return {
    service,
    pg,
    redis,
    ownerUserId,
    userScoreUpsertBatches,
    scoreChangeBatches,
    insertedReceipts,
    ratingUpdates,
    lockOrder,
    txIsolationLevels,
    getUserScoresSelectCount: () => userScoresSelectCount,
    getMusicsSelectCount: () => musicsSelectCount,
    getMusicCacheSelectCount: () => musicCacheSelectCount,
    setCatalogRows: (rows: MusicRow[]) => {
      catalogRows = rows;
    },
    setCatalogRevision: (revision: number) => {
      catalogRevision = revision;
    },
    setCatalogRevisionError: (err: Error | null) => {
      catalogRevisionError = err;
    },
    setUserExists: (exists: boolean) => {
      userExists = exists;
    },
    setUserRatingVersion: (version: number | null) => {
      userRatingVersion = version;
    },
    currentState: () => cloneState(state),
    currentScores: (): SyncScore[] =>
      cloneScoreRows(scoreMap)
        .sort((a, b) =>
          a.musicId !== b.musicId
            ? a.musicId < b.musicId
              ? -1
              : 1
            : a.chartIndex - b.chartIndex,
        )
        .map((row) => ({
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
          ...(row.playCount !== null && row.playCount !== undefined
            ? { playCount: row.playCount }
            : {}),
          ...(row.observedAt ? { observedAt: row.observedAt } : {}),
        })),
  };
}

function cabinetDetail(input: {
  musicId: number;
  level?: number;
  playCount?: number;
  achievement: number;
  dxScore: number;
  comboStatus?: number;
  syncStatus?: number;
}) {
  return {
    musicId: input.musicId,
    level: input.level ?? 3,
    playCount: input.playCount ?? 1,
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
    rating: getRating(13.5, 100.5, 'app'),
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
      { rating: getRating(13.5, 100.5, 'app'), scoreVersion: 0 },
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
      ownerUserId: harness.ownerUserId,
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
    const ownerUserId = newEntityId();
    const harness = createHarness({ state: null, ownerUserId });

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
          rating: getRating(13.5, 100.5, 'app'),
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
      ownerUserId: harness.ownerUserId,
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
      rating: getRating(13.5, 100.5, 'app'),
    });
  });

  it('validates every catalog target before starting a transaction', async () => {
    const harness = createHarness();
    const before = harness.currentState();

    await expect(
      harness.service.createFromManualScores({
        friendCode: '634142510810999',
        ownerUserId: harness.ownerUserId,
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
          rating: getRating(13.5, 100.5, 'app'),
          isNew: false,
          observedAt: new Date('2026-08-21T00:00:00.000Z'),
        },
      ],
    });

    const result = await harness.service.createFromManualScores({
      friendCode: '634142510810999',
      ownerUserId: harness.ownerUserId,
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
      changedFields: ['fc', 'fs', 'rating'],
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
      rating: getRating(13.5, 100.7833, 'ap'),
      fc: 'ap',
      fs: 'fdx',
    });
  });
});

// eslint-disable-next-line max-lines-per-function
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

  it('locks users FOR UPDATE before sync_states and aborts if account is deleted or ownerUserId mismatches (B1)', async () => {
    const deletedHarness = createHarness({ state: null, userExists: false });
    await expect(
      deletedHarness.service.createFromUserMusic({
        friendCode: '634142510810999',
        sourceId: 'after-deletion',
        musicDetails: [
          cabinetDetail({ musicId: 17, achievement: 1000000, dxScore: 1200 }),
        ],
      }),
    ).rejects.toMatchObject({ status: 404, message: 'User not found' });
    expect(deletedHarness.currentState()).toBeNull();
    expect(deletedHarness.currentScores()).toHaveLength(0);
    expect(deletedHarness.lockOrder).toEqual(['users']);

    const mismatchHarness = createHarness({ state: null });
    await expect(
      mismatchHarness.service.createFromUserMusic({
        friendCode: '634142510810999',
        ownerUserId: newEntityId(),
        sourceId: 'stale-owner',
        musicDetails: [
          cabinetDetail({ musicId: 17, achievement: 1000000, dxScore: 1200 }),
        ],
      }),
    ).rejects.toMatchObject({ status: 404, message: 'User not found' });
    expect(mismatchHarness.currentState()).toBeNull();

    const validHarness = createHarness({ state: null });
    await validHarness.service.createFromUserMusic({
      friendCode: '634142510810999',
      ownerUserId: validHarness.ownerUserId,
      sourceId: 'lock-order-check',
      musicDetails: [
        cabinetDetail({ musicId: 17, achievement: 1000000, dxScore: 1200 }),
      ],
    });
    expect(validHarness.lockOrder).toEqual(['users', 'sync_states']);
  });

  it('ignores replayed (sourceType, sourceId) without regressing newer scores via sync_source_receipts (B2)', async () => {
    const harness = createHarness({ state: null, withRedis: true });

    await harness.service.createFromJob({
      id: 'dxnet-job-A',
      friendCode: '634142510810999',
      jobType: 'update_score',
      result: {
        舞萌: {
          standard: {
            'test-17': { 3: { score: '98.0000%', dxScore: '900' } },
          },
        },
      },
    });
    await harness.service.createFromUserMusic({
      friendCode: '634142510810999',
      sourceId: 'cabinet-upgrade-B',
      musicDetails: [
        cabinetDetail({ musicId: 17, achievement: 1000000, dxScore: 1200 }),
      ],
    });
    const versionAfterUpgrade = harness.currentState()!.scoreVersion;
    const upsertsBeforeReplay = harness.userScoreUpsertBatches.length;
    const changesBeforeReplay = harness.scoreChangeBatches.length;

    // Replay dxnet-job-A with its older 98% payload -> must be an idempotent no_change!
    const replayed = await harness.service.createFromJob({
      id: 'dxnet-job-A',
      friendCode: '634142510810999',
      jobType: 'update_score',
      result: {
        舞萌: {
          standard: {
            'test-17': { 3: { score: '98.0000%', dxScore: '900' } },
          },
        },
      },
    });

    expect(replayed?.commitOutcome).toBe('no_change');
    expect(replayed?.changedChartCount).toBe(0);
    expect(harness.currentState()!.scoreVersion).toBe(versionAfterUpgrade);
    expect(harness.currentScores()[0].score).toBe('100.0000%');
    expect(harness.userScoreUpsertBatches).toHaveLength(upsertsBeforeReplay);
    expect(harness.scoreChangeBatches).toHaveLength(changesBeforeReplay);
  });

  it('uses a repeatable-read transaction on cache miss so sync_states and user_scores match (B3) and orders scores deterministically (B7)', async () => {
    const harness = createHarness({
      state: {
        friendCode: '634142510810999',
        id: 'sync-rr',
        scoreVersion: 2,
        etag: '"sync-rr-v2"',
      },
      scores: [
        { ...storedScore(), musicId: '18', cid: '18_3', chartIndex: 3 },
        { ...storedScore(), musicId: '17', cid: '17_4', chartIndex: 4 },
        { ...storedScore(), musicId: '17', cid: '17_3', chartIndex: 3 },
      ],
      withRedis: true,
    });

    const snapshot =
      await harness.service.getCurrentExportSnapshot('634142510810999');
    expect(harness.txIsolationLevels).toContain('repeatable read');
    expect(snapshot.scoreVersion).toBe(2);
    expect(snapshot.scores.map((s) => `${s.musicId}:${s.chartIndex}`)).toEqual([
      '17:3',
      '17:4',
      '18:3',
    ]);
  });

  it('reloads stale musicCache on Redis catalog revision bump or unresolved chart IDs (B4)', async () => {
    const now = new Date('2026-07-01T00:00:00Z');
    const initialCatalog = [defaultMusicRows()[0]];
    const harness = createHarness({
      state: null,
      musicRows: initialCatalog,
      withRedis: true,
    });

    // Warm local musicCache with only song 17
    await harness.service.createFromUserMusic({
      friendCode: '634142510810999',
      sourceId: 'warm-cache',
      musicDetails: [
        cabinetDetail({ musicId: 17, achievement: 990000, dxScore: 1000 }),
      ],
    });
    const selectsAfterWarm = harness.getMusicsSelectCount();

    // Permanently deleted/unlisted SEGA song IDs MUST NOT trigger redundant musics scans while catalog_meta revision is unchanged
    await harness.service.createFromUserMusic({
      friendCode: '634142510810999',
      sourceId: 'unresolved-deleted-song-1',
      musicDetails: [
        cabinetDetail({ musicId: 17, achievement: 991000, dxScore: 1005 }),
        cabinetDetail({ musicId: 999999, achievement: 1000000, dxScore: 1000 }),
      ],
    });
    await harness.service.createFromUserMusic({
      friendCode: '634142510810999',
      sourceId: 'unresolved-deleted-song-2',
      musicDetails: [
        cabinetDetail({ musicId: 17, achievement: 992000, dxScore: 1010 }),
        cabinetDetail({ musicId: 999999, achievement: 1000000, dxScore: 1000 }),
      ],
    });
    expect(harness.getMusicCacheSelectCount()).toBe(1);

    // Adding song 18 to PG catalog + bumping authoritative catalog_meta revision immediately reloads and resolves it
    harness.setCatalogRows([
      ...initialCatalog,
      {
        ...defaultMusicRows()[1],
        createdAt: now,
        updatedAt: now,
      },
    ]);
    harness.setCatalogRevision(2);
    const withNewSong = await harness.service.createFromUserMusic({
      friendCode: '634142510810999',
      sourceId: 'new-song-after-catalog-sync',
      musicDetails: [
        cabinetDetail({ musicId: 18, achievement: 1005000, dxScore: 1500 }),
      ],
    });
    expect(withNewSong?.changedChartCount).toBe(1);
    expect(harness.currentScores().map((s) => s.musicId)).toEqual(['17', '18']);
    expect(harness.getMusicCacheSelectCount()).toBe(2);
    expect(harness.getMusicsSelectCount()).toBeGreaterThan(selectsAfterWarm);

    // Subsequent PG catalog_meta revision bump invalidates local cache even for known songs
    const selectsBeforeBump = harness.getMusicsSelectCount();
    harness.setCatalogRevision(3);
    await harness.service.createFromUserMusic({
      friendCode: '634142510810999',
      sourceId: 'after-pg-rev-bump',
      musicDetails: [
        cabinetDetail({ musicId: 17, achievement: 995000, dxScore: 1100 }),
      ],
    });
    expect(harness.getMusicsSelectCount()).toBeGreaterThan(selectsBeforeBump);
  });

  it('refreshes user profile rating on no_change when a B50 song is removed from catalog while keeping 0 user_scores upserts (B5)', async () => {
    const harness = createHarness({ state: null, withRedis: true });
    await harness.service.createFromUserMusic({
      friendCode: '634142510810999',
      sourceId: 'b5-initial',
      musicDetails: [
        cabinetDetail({ musicId: 17, achievement: 990000, dxScore: 100 }),
        cabinetDetail({ musicId: 18, achievement: 1005000, dxScore: 200 }),
      ],
    });
    expect(harness.ratingUpdates).toHaveLength(1);
    const upsertsBefore = harness.userScoreUpsertBatches.length;

    // Remove song 18 from catalog and run a 0-change re-sync of song 17
    harness.setCatalogRows([defaultMusicRows()[0]]);
    const res = await harness.service.createFromUserMusic({
      friendCode: '634142510810999',
      sourceId: 'b5-noop-after-removal',
      musicDetails: [
        cabinetDetail({ musicId: 17, achievement: 990000, dxScore: 100 }),
      ],
    });
    expect(res?.commitOutcome).toBe('no_change');
    expect(harness.userScoreUpsertBatches).toHaveLength(upsertsBefore);
    expect(harness.ratingUpdates).toHaveLength(2);
    expect(harness.ratingUpdates.at(-1)).toEqual({
      rating: getRating(13.5, 99),
      scoreVersion: 0,
    });

    // Subsequent 0-change re-sync with same catalog performs 0 users rating writes
    await harness.service.createFromUserMusic({
      friendCode: '634142510810999',
      sourceId: 'b5-noop-steady',
      musicDetails: [
        cabinetDetail({ musicId: 17, achievement: 990000, dxScore: 100 }),
      ],
    });
    expect(harness.ratingUpdates).toHaveLength(2);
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

  it('updates derived rating on catalog ds recalculation without emitting score_changes or advancing observedAt', async () => {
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

    expect(result?.commitOutcome).toBe('no_change');
    expect(result?.changedChartCount).toBe(0);
    expect(harness.scoreChangeBatches).toHaveLength(0);
    expect(harness.currentScores()[0].rating).not.toBe(-1);
    expect(harness.currentScores()[0].observedAt!.getTime()).toBe(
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
      ownerUserId: harness.ownerUserId,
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
      ownerUserId: harness.ownerUserId,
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
      ownerUserId: harness.ownerUserId,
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
        changedFields: ['fc', 'fs', 'rating'],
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
        ownerUserId: harness.ownerUserId,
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

// eslint-disable-next-line max-lines-per-function
describe('SyncService Red-Team Round 2 regressions (B-R2-01, B-R2-03, C-R2-02)', () => {
  it('enforces ownerUserId on createFromJob via opts and job.context (B-R2-01)', async () => {
    const harness = createHarness({ state: null, withRedis: true });
    const staleOwnerId = newEntityId();
    const baseJob = {
      id: 'job-owner-guard',
      friendCode: '634142510810999',
      jobType: 'update_score',
      result: {
        targetedScores: [{ musicId: '17_3', score: '100.0000%' }],
      },
    };

    await expect(
      harness.service.createFromJob(baseJob, { ownerUserId: staleOwnerId }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      harness.service.createFromJob({
        ...baseJob,
        context: { ownerUserId: staleOwnerId },
      }),
    ).rejects.toMatchObject({ status: 404 });
    expect(harness.currentState()).toBeNull();
    expect(harness.currentScores()).toHaveLength(0);

    const committed = await harness.service.createFromJob(
      { ...baseJob, context: { ownerUserId: harness.ownerUserId } },
      undefined,
    );
    expect(committed?.commitOutcome).toBe('created');
    expect(harness.currentScores()).toHaveLength(1);
  });

  it('enforces ownerUserId on createFromRivalMusic via input and opts (B-R2-01)', async () => {
    const harness = createHarness({ state: null });
    const staleOwnerId = newEntityId();
    const rivalInput = {
      friendCode: '634142510810999',
      sourceId: 'rival-owner-guard',
      ownerUserId: harness.ownerUserId,
      music: [
        {
          musicId: 17,
          userRivalMusicDetailList: [
            { level: 3, achievement: 1000000, deluxscoreMax: 1200 },
          ],
        },
      ],
    };

    await expect(
      harness.service.createFromRivalMusic({
        ...rivalInput,
        ownerUserId: staleOwnerId,
      }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      harness.service.createFromRivalMusic(rivalInput, {
        ownerUserId: staleOwnerId,
      }),
    ).rejects.toMatchObject({ status: 404 });
    expect(harness.currentState()).toBeNull();

    const committed = await harness.service.createFromRivalMusic({
      ...rivalInput,
      ownerUserId: harness.ownerUserId,
    });
    expect(committed?.commitOutcome).toBe('created');
    expect(harness.currentScores()).toHaveLength(1);
  });

  it('reports hasUnresolvedCharts across DXNet, Rival, and Cabinet paths (B-R2-03)', async () => {
    const harness = createHarness({ state: null });

    const jobRes = await harness.service.createFromJob({
      id: 'job-unresolved',
      friendCode: '634142510810999',
      jobType: 'update_score',
      result: {
        targetedScores: [
          { musicId: '17_3', score: '100.0000%' },
          { musicId: '99999_3', score: '99.0000%' },
        ],
      },
    });
    expect(jobRes?.hasUnresolvedCharts).toBe(true);
    expect(harness.currentScores()).toHaveLength(1);

    const rivalRes = await harness.service.createFromRivalMusic({
      friendCode: '634142510810999',
      sourceId: 'rival-unresolved',
      ownerUserId: harness.ownerUserId,
      music: [
        {
          musicId: 17,
          userRivalMusicDetailList: [
            { level: 3, achievement: 1001000, deluxscoreMax: 1300 },
          ],
        },
        {
          musicId: 99999,
          userRivalMusicDetailList: [
            { level: 3, achievement: 980000, deluxscoreMax: 1000 },
          ],
        },
      ],
    });
    expect(rivalRes?.hasUnresolvedCharts).toBe(true);

    const cabinetUnresolved = await harness.service.createFromUserMusic({
      friendCode: '634142510810999',
      sourceId: 'cab-unresolved',
      musicDetails: [
        cabinetDetail({ musicId: 17, achievement: 1002000, dxScore: 1400 }),
        cabinetDetail({ musicId: 99999, achievement: 980000, dxScore: 900 }),
      ],
    });
    expect(cabinetUnresolved?.hasUnresolvedCharts).toBe(true);

    const cabinetClean = await harness.service.createFromUserMusic({
      friendCode: '634142510810999',
      sourceId: 'cab-clean',
      musicDetails: [
        cabinetDetail({ musicId: 17, achievement: 1003000, dxScore: 1450 }),
      ],
    });
    expect(cabinetClean?.hasUnresolvedCharts).toBe(false);
  });

  it('runs txHooks inside the score commit transaction and rolls back when either hook throws (C-R2-02)', async () => {
    const harness = createHarness({ state: null, withRedis: true });
    const events: string[] = [];

    // beforeCommit failure aborts before any state mutation
    await expect(
      harness.service.createFromUserMusic({
        friendCode: '634142510810999',
        sourceId: 'cab-hook-before-fail',
        ownerUserId: harness.ownerUserId,
        musicDetails: [
          cabinetDetail({ musicId: 17, achievement: 1001000, dxScore: 1400 }),
        ],
        txHooks: {
          beforeCommit: () => {
            events.push('before-fail');
            return Promise.reject(new Error('token lost before commit'));
          },
          afterCommitInTx: () => {
            events.push('after-should-not-run');
            return Promise.resolve();
          },
        },
      }),
    ).rejects.toThrow('token lost before commit');
    expect(harness.currentState()).toBeNull();
    expect(harness.currentScores()).toHaveLength(0);
    expect(harness.redis!.setJson).not.toHaveBeenCalled();

    // afterCommitInTx failure rolls back the score write + skips Redis write
    await expect(
      harness.service.createFromUserMusic({
        friendCode: '634142510810999',
        sourceId: 'cab-hook-after-fail',
        ownerUserId: harness.ownerUserId,
        musicDetails: [
          cabinetDetail({ musicId: 17, achievement: 1001000, dxScore: 1400 }),
        ],
        txHooks: {
          beforeCommit: () => {
            events.push('before-ok');
            return Promise.resolve();
          },
          afterCommitInTx: (_tx, committed) => {
            events.push(`after-fail:${committed.commitOutcome}`);
            return Promise.reject(
              new Error('sdgb markCompleted returned false'),
            );
          },
        },
      }),
    ).rejects.toThrow('sdgb markCompleted returned false');
    expect(harness.currentState()).toBeNull();
    expect(harness.currentScores()).toHaveLength(0);
    expect(harness.redis!.setJson).not.toHaveBeenCalled();

    // Happy path runs beforeCommit -> users/sync_states -> afterCommitInTx -> Redis refresh
    const committed = await harness.service.createFromUserMusic({
      friendCode: '634142510810999',
      sourceId: 'cab-hook-ok',
      ownerUserId: harness.ownerUserId,
      musicDetails: [
        cabinetDetail({ musicId: 17, achievement: 1001000, dxScore: 1400 }),
        cabinetDetail({ musicId: 99999, achievement: 980000, dxScore: 800 }),
      ],
      txHooks: {
        beforeCommit: () => {
          events.push('before-commit');
          return Promise.resolve();
        },
        afterCommitInTx: (_tx, res) => {
          events.push(
            `after-commit:${res.commitOutcome}:${res.changedChartCount}:${String(res.hasUnresolvedCharts)}`,
          );
          return Promise.resolve();
        },
      },
    });
    expect(committed?.commitOutcome).toBe('created');
    expect(events).toEqual([
      'before-fail',
      'before-ok',
      'after-fail:created',
      'before-commit',
      'after-commit:created:1:true',
    ]);
    expect(harness.currentScores()).toHaveLength(1);
    expect(harness.redis!.setJson).toHaveBeenCalledTimes(1);
  });
});

describe('SyncService Red-Team Round 3 regressions (B-R3-03, C-R3-02)', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('rejects missing or null ownerUserId on createFromRivalMusic (B-R3-03)', async () => {
    const harness = createHarness({ state: null });
    const baseInput = {
      friendCode: '634142510810999',
      sourceId: 'rival-missing-owner',
      ownerUserId: '',
      music: [
        {
          musicId: 17,
          userRivalMusicDetailList: [
            { level: 3, achievement: 1000000, deluxscoreMax: 1200 },
          ],
        },
      ],
    };

    await expect(
      harness.service.createFromRivalMusic(baseInput),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      harness.service.createFromRivalMusic(
        { ...baseInput, ownerUserId: harness.ownerUserId },
        { ownerUserId: null },
      ),
    ).rejects.toMatchObject({ status: 400 });
    expect(harness.currentState()).toBeNull();
    expect(harness.currentScores()).toHaveLength(0);
  });

  it('propagates ProberExportSupersededError and beforeRequest errors verbatim from Diving-Fish and LXNS exports (C-R3-02)', async () => {
    const fetchMock = jest.fn();
    global.fetch = fetchMock as unknown as typeof fetch;

    const proberExportMap = {
      getMap: jest.fn().mockResolvedValue({
        toDivingFishId: new Map([['17', 17]]),
        divingFishTitleByDbId: new Map([['17', 'test-17']]),
        toLxnsId: new Map([['17', 17]]),
      }),
    };
    const service = new SyncService({} as never, proberExportMap as never);
    const snapshot = {
      syncId: 'sync-1',
      friendCode: '634142510810999',
      scoreVersion: 1,
      scores: [storedScore()],
    };

    await expect(
      service.exportSnapshotToDivingFish(snapshot, 'df-token', undefined, {
        beforeRequest: () =>
          Promise.reject(new ProberExportSupersededError('df superseded')),
      }),
    ).rejects.toBeInstanceOf(ProberExportSupersededError);

    await expect(
      service.exportSnapshotToDivingFish(snapshot, 'df-token', undefined, {
        beforeRequest: () => Promise.reject(new Error('export claim lost')),
      }),
    ).rejects.toThrow('export claim lost');

    await expect(
      service.exportSnapshotToLxns(snapshot, 'lxns-token', undefined, {
        beforeRequest: () =>
          Promise.reject(new ProberExportSupersededError('lxns superseded')),
      }),
    ).rejects.toBeInstanceOf(ProberExportSupersededError);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('persists hasUnresolvedCharts and changedChartCount on sync_source_receipts (B-R3-02)', async () => {
    const harness = createHarness({ state: null });

    await harness.service.createFromJob({
      id: 'job-receipt-unresolved',
      friendCode: '634142510810999',
      jobType: 'update_score',
      result: {
        targetedScores: [
          { musicId: '17_3', score: '100.0000%' },
          { musicId: '99999_3', score: '99.0000%' },
        ],
      },
    });

    await harness.service.createFromJob({
      id: 'job-receipt-clean-noop',
      friendCode: '634142510810999',
      jobType: 'update_score',
      result: {
        targetedScores: [{ musicId: '17_3', score: '100.0000%' }],
      },
    });

    expect(harness.insertedReceipts).toEqual([
      expect.objectContaining({
        sourceType: 'dxnet_update_score',
        sourceId: 'job-receipt-unresolved',
        friendCode: '634142510810999',
        hasUnresolvedCharts: true,
        changedChartCount: 1,
      }),
      expect.objectContaining({
        sourceType: 'dxnet_update_score',
        sourceId: 'job-receipt-clean-noop',
        friendCode: '634142510810999',
        hasUnresolvedCharts: false,
        changedChartCount: 0,
      }),
    ]);
  });
});

describe('SyncService Red-Team Round 4 regressions (B-R4-04)', () => {
  it('invalidates SyncService music cache on PG catalog_meta revision bump and bypasses cache on revision lookup error (B-R4-04)', async () => {
    const harness = createHarness({ state: null, withRedis: true });
    harness.setCatalogRevision(3);

    // Warm music cache at revision 3 (chart 17_3 has detailLevel=13.5, isNew=false)
    await harness.service.createFromUserMusic({
      friendCode: '634142510810999',
      sourceId: 'rev3-initial',
      musicDetails: [
        cabinetDetail({ musicId: 17, achievement: 1000000, dxScore: 1200 }),
      ],
    });
    expect(harness.currentScores()[0]).toMatchObject({
      rating: getRating(13.5, 100),
      isNew: false,
    });
    expect(harness.getMusicCacheSelectCount()).toBe(1);

    // Same revision reuses local cache (zero getMusicCache musics scans)
    await harness.service.createFromUserMusic({
      friendCode: '634142510810999',
      sourceId: 'rev3-cached',
      musicDetails: [
        cabinetDetail({ musicId: 17, achievement: 1001000, dxScore: 1250 }),
      ],
    });
    expect(harness.getMusicCacheSelectCount()).toBe(1);

    // Another replica commits revision 4 in PG without updating Redis:
    // chart 17_3 difficulty changes 13.5 -> 14.5 and isNew flips false -> true
    harness.setCatalogRows(
      defaultMusicRows().map((row) =>
        row.id === '17'
          ? {
              ...row,
              isNew: true,
              charts: [
                {},
                {},
                {},
                { cid: '17_3', detailLevel: 14.5 },
                { cid: '17_4', detailLevel: 14 },
              ],
            }
          : row,
      ),
    );
    harness.setCatalogRevision(4);

    await harness.service.createFromUserMusic({
      friendCode: '634142510810999',
      sourceId: 'rev4-updated-chart',
      musicDetails: [
        cabinetDetail({ musicId: 17, achievement: 1002000, dxScore: 1300 }),
      ],
    });
    expect(harness.getMusicCacheSelectCount()).toBe(2);
    expect(harness.currentScores()[0]).toMatchObject({
      rating: getRating(14.5, 100.2),
      isNew: true,
    });

    // If catalog_meta lookup fails transiently, bypass local cache and reload from PG
    harness.setCatalogRevisionError(new Error('pg catalog_meta timeout'));
    await harness.service.createFromUserMusic({
      friendCode: '634142510810999',
      sourceId: 'rev-err-bypass',
      musicDetails: [
        cabinetDetail({ musicId: 17, achievement: 1003000, dxScore: 1350 }),
      ],
    });
    expect(harness.getMusicCacheSelectCount()).toBe(3);
    harness.setCatalogRevisionError(null);
  });

  it('coalesces concurrent getMusicCache reloads for the same catalog revision into one musics scan', async () => {
    const harness = createHarness({ state: null, withRedis: true });
    harness.setCatalogRevision(5);

    await Promise.all([
      harness.service.createFromUserMusic({
        friendCode: '634142510810999',
        sourceId: 'concurrent-1',
        musicDetails: [
          cabinetDetail({ musicId: 17, achievement: 1000000, dxScore: 1200 }),
        ],
      }),
      harness.service.createFromUserMusic({
        friendCode: '634142510810999',
        sourceId: 'concurrent-2',
        musicDetails: [
          cabinetDetail({ musicId: 17, achievement: 1000000, dxScore: 1200 }),
        ],
      }),
      harness.service.createFromUserMusic({
        friendCode: '634142510810999',
        sourceId: 'concurrent-3',
        musicDetails: [
          cabinetDetail({ musicId: 17, achievement: 1000000, dxScore: 1200 }),
        ],
      }),
    ]);

    expect(harness.getMusicCacheSelectCount()).toBe(1);
  });
});

function lxnsJsonResponse(status: number, body: Record<string, unknown>) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: () => Promise.resolve(JSON.stringify(body)),
  } as Response;
}

function parseLxnsRequestScores(
  fetchMock: jest.Mock<
    Promise<Response>,
    [string | URL | Request, RequestInit?]
  >,
  callIndex: number,
): Array<{ id: number; type: string; level_index: number }> {
  const init = fetchMock.mock.calls[callIndex]?.[1];
  const rawBody = typeof init?.body === 'string' ? init.body : '{}';
  const parsed = JSON.parse(rawBody) as {
    scores: Array<{ id: number; type: string; level_index: number }>;
  };
  return parsed.scores;
}

function utageScore(musicId: string): SyncScore {
  return {
    ...storedScore(),
    musicId,
    cid: `${musicId}_0`,
    chartIndex: 0,
    type: 'utage',
  };
}

function makeLxnsExportMap(entries: Array<[string, string]>, charts: string[]) {
  return {
    toDivingFishId: new Map(entries.map(([dfId]) => [dfId, dfId])),
    divingFishTitleByDbId: new Map<string, string>(),
    toLxnsId: new Map(entries),
    lxnsValidCharts: new Set(charts),
  };
}

describe('SyncService LXNS export chart-level filter', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('filters out charts missing from lxnsValidCharts even when song id is mapped', async () => {
    const fetchMock = jest
      .fn<Promise<Response>, [string | URL | Request, RequestInit?]>()
      .mockResolvedValue(lxnsJsonResponse(200, { success: true }));
    global.fetch = fetchMock as unknown as typeof fetch;

    const proberExportMap = {
      getMap: jest.fn().mockResolvedValue(
        makeLxnsExportMap(
          [
            ['17', '17'],
            ['100017', '100017'],
          ],
          ['17:standard:3', '100017:utage:0'],
        ),
      ),
      refreshIfStale: jest.fn(),
    };
    const service = new SyncService({} as never, proberExportMap as never);
    const result = await service.exportSnapshotToLxns(
      {
        syncId: 'sync-chart-filter',
        friendCode: '634142510810999',
        scoreVersion: 1,
        scores: [
          storedScore(),
          { ...storedScore(), cid: '17_4', chartIndex: 4 },
          {
            ...storedScore(),
            musicId: '100017',
            cid: '100017_10',
            chartIndex: 10,
            type: 'utage',
          },
        ],
      },
      'lxns-token',
    );

    expect(result).toMatchObject({
      status: 200,
      scores: 3,
      exported: 2,
      skipped: 1,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(parseLxnsRequestScores(fetchMock, 0)).toEqual([
      expect.objectContaining({ id: 17, type: 'standard', level_index: 3 }),
      expect.objectContaining({ id: 100017, type: 'utage', level_index: 0 }),
    ]);
  });
});

describe('SyncService LXNS export stale-catalog refresh', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('refreshes proberExportMap and retries once on LXNS 400 song not found when stale scores are removed', async () => {
    const fetchMock = jest
      .fn<Promise<Response>, [string | URL | Request, RequestInit?]>()
      .mockResolvedValueOnce(
        lxnsJsonResponse(400, {
          success: false,
          code: 400,
          message:
            'invalid score (id: 110631, type: utage, level_index: 0): song not found',
        }),
      )
      .mockResolvedValueOnce(lxnsJsonResponse(200, { success: true }));
    global.fetch = fetchMock as unknown as typeof fetch;

    const staleMap = makeLxnsExportMap(
      [
        ['17', '17'],
        ['110631', '110631'],
      ],
      ['17:standard:3', '110631:utage:0'],
    );
    const freshMap = makeLxnsExportMap([['17', '17']], ['17:standard:3']);
    const proberExportMap = {
      getMap: jest.fn().mockResolvedValue(staleMap),
      refreshIfStale: jest.fn().mockResolvedValue(freshMap),
    };

    const service = new SyncService({} as never, proberExportMap as never);
    const result = await service.exportSnapshotToLxns(
      {
        syncId: 'sync-stale-retry',
        friendCode: '634142510810999',
        scoreVersion: 2,
        scores: [
          storedScore(),
          {
            ...storedScore(),
            musicId: '110631',
            cid: '110631_0',
            chartIndex: 0,
            type: 'utage',
          },
        ],
      },
      'lxns-token',
    );

    expect(proberExportMap.refreshIfStale).toHaveBeenCalledTimes(1);
    expect(proberExportMap.refreshIfStale).toHaveBeenCalledWith({
      knownMap: staleMap,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({
      status: 200,
      scores: 2,
      exported: 1,
      skipped: 1,
    });
    expect(parseLxnsRequestScores(fetchMock, 1)).toEqual([
      expect.objectContaining({ id: 17, type: 'standard', level_index: 3 }),
    ]);
  });

  it('does not retry on LXNS 400 song not found when refreshed map removes nothing', async () => {
    const fetchMock = jest
      .fn<Promise<Response>, [string | URL | Request, RequestInit?]>()
      .mockResolvedValue(
        lxnsJsonResponse(400, {
          success: false,
          code: 400,
          message:
            'invalid score (id: 1639, type: dx, level_index: 2): song not found',
        }),
      );
    global.fetch = fetchMock as unknown as typeof fetch;

    const map = makeLxnsExportMap([['11639', '1639']], ['1639:dx:2']);
    const proberExportMap = {
      getMap: jest.fn().mockResolvedValue(map),
      refreshIfStale: jest.fn().mockResolvedValue(map),
    };

    const service = new SyncService({} as never, proberExportMap as never);
    await expect(
      service.exportSnapshotToLxns(
        {
          syncId: 'sync-no-change',
          friendCode: '634142510810999',
          scoreVersion: 3,
          scores: [
            {
              ...storedScore(),
              musicId: '11639',
              cid: '11639_2',
              chartIndex: 2,
              type: 'dx',
            },
          ],
        },
        'lxns-token',
      ),
    ).rejects.toThrow(/song not found/);

    expect(proberExportMap.refreshIfStale).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('SyncService LXNS export stale-catalog edge cases', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('returns skipped without retrying upload when refresh filters out all scores', async () => {
    const fetchMock = jest
      .fn<Promise<Response>, [string | URL | Request, RequestInit?]>()
      .mockResolvedValueOnce(
        lxnsJsonResponse(400, {
          success: false,
          code: 400,
          message:
            'invalid score (id: 110631, type: utage, level_index: 0): song not found',
        }),
      );
    global.fetch = fetchMock as unknown as typeof fetch;

    const staleMap = makeLxnsExportMap(
      [['110631', '110631']],
      ['110631:utage:0'],
    );
    const freshMap = makeLxnsExportMap([], []);
    const proberExportMap = {
      getMap: jest.fn().mockResolvedValue(staleMap),
      refreshIfStale: jest.fn().mockResolvedValue(freshMap),
    };

    const service = new SyncService({} as never, proberExportMap as never);
    const result = await service.exportSnapshotToLxns(
      {
        syncId: 'sync-all-filtered',
        friendCode: '634142510810999',
        scoreVersion: 4,
        scores: [utageScore('110631')],
      },
      'lxns-token',
    );

    expect(result).toEqual({
      status: 'skipped',
      reason: 'no scores supported by lxns',
      scores: 1,
      exported: 0,
      skipped: 1,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not refresh proberExportMap on non-song-not-found 4xx errors', async () => {
    const fetchMock = jest
      .fn<Promise<Response>, [string | URL | Request, RequestInit?]>()
      .mockResolvedValue(
        lxnsJsonResponse(400, {
          success: false,
          code: 400,
          message:
            'invalid score (id: 1229, type: dx, level_index: 2): achievements out of range',
        }),
      );
    global.fetch = fetchMock as unknown as typeof fetch;

    const proberExportMap = {
      getMap: jest
        .fn()
        .mockResolvedValue(
          makeLxnsExportMap([['17', '17']], ['17:standard:3']),
        ),
      refreshIfStale: jest.fn(),
    };

    const service = new SyncService({} as never, proberExportMap as never);
    await expect(
      service.exportSnapshotToLxns(
        {
          syncId: 'sync-other-400',
          friendCode: '634142510810999',
          scoreVersion: 5,
          scores: [storedScore()],
        },
        'lxns-token',
      ),
    ).rejects.toThrow(/achievements out of range/);

    expect(proberExportMap.refreshIfStale).not.toHaveBeenCalled();
  });

  it('rethrows the original LXNS 400 error if refreshIfStale throws', async () => {
    const fetchMock = jest
      .fn<Promise<Response>, [string | URL | Request, RequestInit?]>()
      .mockResolvedValue(
        lxnsJsonResponse(400, {
          success: false,
          code: 400,
          message:
            'invalid score (id: 110631, type: utage, level_index: 0): song not found',
        }),
      );
    global.fetch = fetchMock as unknown as typeof fetch;

    const proberExportMap = {
      getMap: jest
        .fn()
        .mockResolvedValue(
          makeLxnsExportMap([['110631', '110631']], ['110631:utage:0']),
        ),
      refreshIfStale: jest
        .fn()
        .mockRejectedValue(new Error('diving-fish responded 502')),
    };

    const service = new SyncService({} as never, proberExportMap as never);
    await expect(
      service.exportSnapshotToLxns(
        {
          syncId: 'sync-refresh-fail',
          friendCode: '634142510810999',
          scoreVersion: 6,
          scores: [utageScore('110631')],
        },
        'lxns-token',
      ),
    ).rejects.toThrow(/song not found/);
  });
});

describe('SyncService rival 101% AP+ inference & change drafts', () => {
  it('infers fc=app immediately for 101.0000% rival scores and returns change drafts', async () => {
    const harness = createHarness({
      scores: [
        {
          ...storedScore(),
          score: '100.5000%',
          fc: 'fc',
          fs: 'fs',
          rating: 303,
        },
      ],
    });

    const committed = await harness.service.createFromRivalMusic({
      friendCode: '634142510810999',
      sourceId: 'rival-ap-plus',
      ownerUserId: harness.ownerUserId,
      music: [
        {
          musicId: 17,
          userRivalMusicDetailList: [
            { level: 3, achievement: 1010000, deluxscoreMax: 1500 },
          ],
        },
      ],
    });

    expect(committed?.commitOutcome).toBe('updated');
    expect(committed?.changedChartCount).toBe(1);
    const updated = harness.currentScores().find((s) => s.musicId === '17');
    expect(updated?.score).toBe('101.0000%');
    expect(updated?.fc).toBe('app');
    expect(updated?.fs).toBe('fs');
    // 2027 AP +1 rating bonus applies immediately (13.5 * 100.5 * 0.224 -> 303 + 1 = 304)
    expect(updated?.rating).toBe(304);
    expect(committed?.changes).toHaveLength(1);
    expect(committed?.changes[0]).toMatchObject({
      musicId: '17',
      chartIndex: 3,
      before: { score: '100.5000%', fc: 'fc' },
      after: { score: '101.0000%', fc: 'app' },
    });
  });

  it('preserves existing fc when rival achievement is below 101.0000%', async () => {
    const harness = createHarness({
      scores: [
        {
          ...storedScore(),
          score: '100.5000%',
          fc: 'fcp',
          fs: 'fs',
          rating: 306,
        },
      ],
    });

    const committed = await harness.service.createFromRivalMusic({
      friendCode: '634142510810999',
      sourceId: 'rival-sub-101',
      ownerUserId: harness.ownerUserId,
      music: [
        {
          musicId: 17,
          userRivalMusicDetailList: [
            { level: 3, achievement: 1009999, deluxscoreMax: 1490 },
          ],
        },
      ],
    });

    expect(committed?.commitOutcome).toBe('updated');
    const updated = harness.currentScores().find((s) => s.musicId === '17');
    expect(updated?.score).toBe('100.9999%');
    expect(updated?.fc).toBe('fcp');
    expect(committed?.changes).toHaveLength(1);
  });
});

describe('SyncService per-chart playCount persistence', () => {
  it('persists playCount from cabinet QR sync, refreshes cache on playCount-only update without changing observedAt, and preserves it across rival/manual/dxnet syncs', async () => {
    const harness = createHarness({ state: null, withRedis: true });

    const initial = await harness.service.createFromUserMusic({
      friendCode: '634142510810999',
      sourceId: 'cabinet-playcount-1',
      musicDetails: [
        cabinetDetail({
          musicId: 17,
          playCount: 12,
          achievement: 1005000,
          dxScore: 1500,
          comboStatus: 1,
          syncStatus: 0,
        }),
      ],
    });

    expect(initial?.scores[0].playCount).toBe(12);
    expect(harness.userScoreUpsertBatches[0][0].playCount).toBe(12);
    const initialObservedAt = initial?.scores[0].observedAt;
    expect(initialObservedAt).toBeInstanceOf(Date);

    // Play again without beating score/dxScore/fc/fs -> playCount updates in DB & cache,
    // observedAt stays intact, and no noisy score_changes row is emitted.
    const playCountOnly = await harness.service.createFromUserMusic({
      friendCode: '634142510810999',
      sourceId: 'cabinet-playcount-2',
      musicDetails: [
        cabinetDetail({
          musicId: 17,
          playCount: 15,
          achievement: 1005000,
          dxScore: 1500,
          comboStatus: 1,
          syncStatus: 0,
        }),
      ],
    });

    expect(playCountOnly?.commitOutcome).toBe('no_change');
    expect(playCountOnly?.changedChartCount).toBe(0);
    expect(playCountOnly?.scoreVersion).toBe(1);
    expect(playCountOnly?.scores[0].playCount).toBe(15);
    expect(playCountOnly?.scores[0].observedAt).toEqual(initialObservedAt);
    expect(harness.scoreChangeBatches).toHaveLength(1);

    const latestCached =
      await harness.service.getLatestWithScores('634142510810999');
    expect(latestCached.scores[0].playCount).toBe(15);

    // Subsequent rival sync (no playCount) improves achievement -> must preserve playCount=15.
    const afterRival = await harness.service.createFromRivalMusic({
      friendCode: '634142510810999',
      sourceId: 'rival-keep-playcount',
      ownerUserId: harness.ownerUserId,
      music: [
        {
          musicId: 17,
          userRivalMusicDetailList: [
            { level: 3, achievement: 1007500, deluxscoreMax: 1520 },
          ],
        },
      ],
    });
    expect(afterRival?.scores[0]).toMatchObject({
      score: '100.7500%',
      dxScore: '1520',
      playCount: 15,
    });

    // Subsequent manual edit (no playCount) -> still preserves playCount=15.
    await harness.service.createFromManualScores({
      friendCode: '634142510810999',
      ownerUserId: harness.ownerUserId,
      scores: [{ musicId: '17', chartIndex: 3, fc: 'ap' }],
    });
    expect(harness.currentScores()[0]).toMatchObject({
      fc: 'ap',
      playCount: 15,
    });
  });
});
