/* eslint-disable max-lines-per-function, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment */
import { MusicService } from './music.service';

function extractParams(expr: unknown): unknown[] {
  if (Array.isArray(expr)) {
    return expr.flatMap((item) => extractParams(item));
  }
  if (!expr || typeof expr !== 'object') {
    return [];
  }
  const obj = expr as {
    encoder?: unknown;
    value?: unknown;
    queryChunks?: unknown[];
  };
  if ('encoder' in obj && 'value' in obj) {
    return [obj.value];
  }
  if (Array.isArray(obj.queryChunks)) {
    return obj.queryChunks.flatMap((chunk) => extractParams(chunk));
  }
  return [];
}

describe('MusicService.resolveScoreFetchTargets', () => {
  it('resolves chart-specific cids into genre and level page metadata', async () => {
    const where = jest.fn().mockResolvedValue([
      {
        id: '100',
        title: 'Tell Your World',
        type: 'standard',
        category: 'niconico＆VOCALOID™',
        charts: [
          { cid: '100_0', level: '1' },
          {},
          {},
          { cid: '100_3', level: '13' },
        ],
      },
      {
        id: '100018',
        title: '[協]Love You',
        type: 'utage',
        category: '宴会場',
        charts: [{ cid: '100018_0', level: '12?' }],
      },
    ]);
    const pg = {
      db: {
        select: jest.fn().mockReturnValue({
          from: jest.fn().mockReturnValue({ where }),
        }),
      },
    };
    const service = new MusicService(pg as any, {} as any, {} as any);

    await expect(
      service.resolveScoreFetchTargets(['100_3', '100018_0', 'missing_0']),
    ).resolves.toEqual({
      targets: [
        {
          musicId: '100_3',
          title: 'Tell Your World',
          type: 'standard',
          category: 'niconico＆VOCALOID™',
          diff: 3,
          genre: 102,
          level: 19,
        },
        {
          musicId: '100018_0',
          title: '[協]Love You',
          type: 'utage',
          category: '宴会場',
          diff: 10,
          genre: 99,
          level: null,
        },
      ],
      missing: ['missing_0'],
    });
  });
});

describe('MusicService.syncMusicData', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  function createSyncHarness(existingDocs: unknown[]) {
    const insertedBatches: any[][] = [];
    const deletedIdBatches: string[][] = [];
    const onConflictDoUpdate = jest.fn().mockResolvedValue(undefined);
    const txInsert = jest.fn(() => ({
      values: jest.fn((rows: any[]) => {
        insertedBatches.push(rows);
        return { onConflictDoUpdate };
      }),
    }));
    const txDelete = jest.fn(() => ({
      where: jest.fn((cond: unknown) => {
        const ids = extractParams(cond).filter(
          (value): value is string => typeof value === 'string',
        );
        deletedIdBatches.push(ids);
        return {
          returning: jest.fn().mockResolvedValue(ids.map((id) => ({ id }))),
        };
      }),
    }));
    const tx = {
      insert: txInsert,
      delete: txDelete,
    };
    const withTransaction = jest.fn((fn: (t: typeof tx) => Promise<unknown>) =>
      fn(tx),
    );
    const pg = {
      db: {
        select: jest.fn().mockReturnValue({
          from: jest.fn().mockResolvedValue(existingDocs),
        }),
      },
      withTransaction,
    };
    const config = {
      get: jest.fn((_key: string, fallback?: unknown) => fallback),
    };
    const cache = {
      get: jest.fn(),
      set: jest.fn(),
      del: jest.fn().mockResolvedValue(undefined),
    };
    const service = new MusicService(pg as any, config as any, cache as any);
    return {
      service,
      pg,
      withTransaction,
      txInsert,
      txDelete,
      onConflictDoUpdate,
      insertedBatches,
      deletedIdBatches,
      cache,
    };
  }

  function jsonResponse(body: unknown): Response {
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }

  it('performs zero writes and skips cache invalidation on unchanged snapshot even with undefined charter and reordered notes keys', async () => {
    const { service, withTransaction, txInsert, txDelete, cache } =
      createSyncHarness([
        {
          id: '100',
          title: 'Tell Your World',
          type: 'standard',
          artist: 'livetune',
          category: 'niconico＆VOCALOID™',
          bpm: 150,
          version: 'maimai',
          isNew: false,
          charts: [
            {
              cid: '100_0',
              level: '7',
              detailLevel: 7.5,
              charter: '-',
              notes: { charter: '-', notes: [1, 2, 3, 4] },
            },
          ],
        },
      ]);
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse([
        {
          id: '100',
          title: 'Tell Your World',
          type: 'SD',
          level: ['7'],
          ds: [7.5],
          charts: [{ notes: [1, 2, 3, 4], charter: '-' }],
          basic_info: {
            artist: 'livetune',
            genre: 'niconico & VOCALOID',
            bpm: 150,
            from: 'maimai',
            is_new: false,
          },
        },
      ]),
    );

    const summary = await service.syncMusicData();

    expect(summary).toEqual({
      matchedCount: 0,
      modifiedCount: 0,
      upsertedCount: 0,
      removedCount: 0,
      total: 1,
    });
    expect(withTransaction).not.toHaveBeenCalled();
    expect(txInsert).not.toHaveBeenCalled();
    expect(txDelete).not.toHaveBeenCalled();
    expect(cache.del).not.toHaveBeenCalled();
  });

  it('treats charter: undefined in incoming chart as equal to charter: null in stored chart', async () => {
    const { service, withTransaction, txInsert, txDelete, cache } =
      createSyncHarness([
        {
          id: '101',
          title: 'No Designer Song',
          type: 'dx',
          artist: 'Artist',
          category: '舞萌',
          bpm: 180,
          version: '舞萌DX',
          isNew: true,
          charts: [
            {
              cid: '101_0',
              level: '13',
              detailLevel: 13.4,
              charter: null,
              notes: { notes: [10, 20, 30, 40, 50] },
            },
          ],
        },
      ]);
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse([
        {
          id: '101',
          title: 'No Designer Song',
          type: 'DX',
          level: ['13'],
          ds: [13.4],
          charts: [{ notes: [10, 20, 30, 40, 50] }],
          basic_info: {
            artist: 'Artist',
            genre: '舞萌',
            bpm: 180,
            from: 'maimai でらっくす',
            is_new: true,
          },
        },
      ]),
    );

    await service.syncMusicData();

    expect(withTransaction).not.toHaveBeenCalled();
    expect(txInsert).not.toHaveBeenCalled();
    expect(txDelete).not.toHaveBeenCalled();
    expect(cache.del).not.toHaveBeenCalled();
  });

  it('upserts only changed songs, preserves sync.createdAt (and handles sync: null), deletes removed songs, and invalidates cache', async () => {
    const existingCreatedAt = new Date('2026-01-01T00:00:00.000Z');
    const {
      service,
      withTransaction,
      txInsert,
      onConflictDoUpdate,
      txDelete,
      insertedBatches,
      deletedIdBatches,
      cache,
    } = createSyncHarness([
      {
        id: '100',
        title: 'Unchanged',
        type: 'standard',
        artist: 'A',
        category: '舞萌',
        bpm: 120,
        version: 'maimai',
        isNew: false,
        charts: [
          {
            cid: '100_0',
            level: '7',
            detailLevel: 7.0,
            charter: null,
            notes: { notes: [1, 2, 3, 4] },
          },
        ],
      },
      {
        id: '200',
        title: 'Old Title',
        type: 'standard',
        artist: 'B',
        category: '舞萌',
        bpm: 130,
        version: 'maimai',
        isNew: false,
        sync: { createdAt: existingCreatedAt },
        charts: [
          {
            cid: '200_0',
            level: '8',
            detailLevel: 8.0,
            charter: null,
            notes: { notes: [1, 2, 3, 4] },
          },
        ],
      },
      {
        id: '250',
        title: 'Legacy Null Sync Old Title',
        type: 'standard',
        artist: 'B2',
        category: '舞萌',
        bpm: 135,
        version: 'maimai',
        isNew: false,
        sync: null,
        charts: [
          {
            cid: '250_0',
            level: '9',
            detailLevel: 9.0,
            charter: null,
            notes: { notes: [1, 2, 3, 4] },
          },
        ],
      },
      {
        id: '300',
        title: 'Removed Song',
        type: 'standard',
        artist: 'C',
        category: '舞萌',
        bpm: 140,
        version: 'maimai',
        isNew: false,
        charts: [],
      },
    ]);

    jest.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse([
        {
          id: '100',
          title: 'Unchanged',
          type: 'SD',
          level: ['7'],
          ds: [7.0],
          charts: [{ notes: [1, 2, 3, 4] }],
          basic_info: {
            artist: 'A',
            genre: '舞萌',
            bpm: 120,
            from: 'maimai',
            is_new: false,
          },
        },
        {
          id: '200',
          title: 'New Title',
          type: 'SD',
          level: ['8'],
          ds: [8.0],
          charts: [{ notes: [1, 2, 3, 4] }],
          basic_info: {
            artist: 'B',
            genre: '舞萌',
            bpm: 130,
            from: 'maimai',
            is_new: false,
          },
        },
        {
          id: '250',
          title: 'Legacy Null Sync New Title',
          type: 'SD',
          level: ['9'],
          ds: [9.0],
          charts: [{ notes: [1, 2, 3, 4] }],
          basic_info: {
            artist: 'B2',
            genre: '舞萌',
            bpm: 135,
            from: 'maimai',
            is_new: false,
          },
        },
      ]),
    );

    const summary = await service.syncMusicData();

    expect(summary).toEqual({
      matchedCount: 2,
      modifiedCount: 2,
      upsertedCount: 0,
      removedCount: 1,
      total: 3,
    });
    expect(withTransaction).toHaveBeenCalledTimes(1);
    expect(txInsert).toHaveBeenCalledTimes(1);
    expect(onConflictDoUpdate).toHaveBeenCalledTimes(1);
    const [batch] = insertedBatches;
    expect(batch).toHaveLength(2);
    expect(batch[0]).toMatchObject({
      id: '200',
      title: 'New Title',
      sync: {
        createdAt: existingCreatedAt,
        updatedAt: expect.any(Date),
        lastSyncedAt: expect.any(Date),
      },
    });
    expect(batch[1]).toMatchObject({
      id: '250',
      title: 'Legacy Null Sync New Title',
      sync: {
        createdAt: expect.any(Date),
        updatedAt: expect.any(Date),
        lastSyncedAt: expect.any(Date),
      },
    });
    expect(txDelete).toHaveBeenCalledTimes(1);
    expect(deletedIdBatches).toEqual([['300']]);
    expect(cache.del).toHaveBeenCalledWith('music:all');
  });

  it('skips writes and deletes on empty remote payload', async () => {
    const { service, withTransaction, txInsert, txDelete, cache } =
      createSyncHarness([
        { id: '100', title: 'Keep Me', type: 'standard', charts: [] },
      ]);
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse([]));

    const summary = await service.syncMusicData();

    expect(summary).toEqual({
      matchedCount: 0,
      upsertedCount: 0,
      modifiedCount: 0,
      total: 0,
    });
    expect(withTransaction).not.toHaveBeenCalled();
    expect(txInsert).not.toHaveBeenCalled();
    expect(txDelete).not.toHaveBeenCalled();
    expect(cache.del).not.toHaveBeenCalled();
  });
});
