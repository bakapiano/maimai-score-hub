/* eslint-disable max-lines-per-function, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access */
import { MusicService } from './music.service';

describe('MusicService.resolveScoreFetchTargets', () => {
  it('resolves chart-specific cids into genre and level page metadata', async () => {
    const lean = jest.fn().mockResolvedValue([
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
    const model = {
      find: jest.fn().mockReturnValue({
        select: jest.fn().mockReturnValue({ lean }),
      }),
    };
    const service = new MusicService(model as any, {} as any, {} as any);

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
    const lean = jest.fn().mockResolvedValue(existingDocs);
    const bulkWrite = jest.fn().mockResolvedValue({
      matchedCount: 0,
      modifiedCount: 0,
      upsertedCount: 0,
    });
    const deleteMany = jest.fn().mockResolvedValue({ deletedCount: 0 });
    const model = {
      find: jest.fn().mockReturnValue({
        select: jest.fn().mockReturnValue({ lean }),
      }),
      bulkWrite,
      deleteMany,
    };
    const config = {
      get: jest.fn((_key: string, fallback?: unknown) => fallback),
    };
    const cache = {
      get: jest.fn(),
      set: jest.fn(),
      del: jest.fn().mockResolvedValue(undefined),
    };
    const service = new MusicService(model as any, config as any, cache as any);
    return { service, model, bulkWrite, deleteMany, cache };
  }

  function jsonResponse(body: unknown): Response {
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }

  it('performs zero writes and skips cache invalidation on unchanged snapshot even with undefined charter and reordered notes keys', async () => {
    const { service, bulkWrite, deleteMany, cache } = createSyncHarness([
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
    expect(bulkWrite).not.toHaveBeenCalled();
    expect(deleteMany).not.toHaveBeenCalled();
    expect(cache.del).not.toHaveBeenCalled();
  });

  it('treats charter: undefined in incoming chart as equal to charter: null in stored chart', async () => {
    const { service, bulkWrite, deleteMany, cache } = createSyncHarness([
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

    expect(bulkWrite).not.toHaveBeenCalled();
    expect(deleteMany).not.toHaveBeenCalled();
    expect(cache.del).not.toHaveBeenCalled();
  });

  it('upserts only changed songs, preserves sync.createdAt (and handles sync: null), deletes removed songs, and invalidates cache', async () => {
    const existingCreatedAt = new Date('2026-01-01T00:00:00.000Z');
    const { service, bulkWrite, deleteMany, cache } = createSyncHarness([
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
    bulkWrite.mockResolvedValue({
      matchedCount: 2,
      modifiedCount: 2,
      upsertedCount: 0,
    });
    deleteMany.mockResolvedValue({ deletedCount: 1 });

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
    expect(bulkWrite).toHaveBeenCalledTimes(1);
    const [ops] = bulkWrite.mock.calls[0];
    expect(ops).toHaveLength(2);
    expect(ops[0].updateOne.filter).toEqual({ id: '200' });
    expect(ops[0].updateOne.update.$set).toMatchObject({
      title: 'New Title',
      sync: {
        createdAt: existingCreatedAt,
        updatedAt: expect.any(Date),
        lastSyncedAt: expect.any(Date),
      },
    });
    expect(ops[0].updateOne.update.$setOnInsert).toBeUndefined();
    expect(ops[1].updateOne.filter).toEqual({ id: '250' });
    expect(ops[1].updateOne.update.$set).toMatchObject({
      title: 'Legacy Null Sync New Title',
      sync: {
        createdAt: expect.any(Date),
        updatedAt: expect.any(Date),
        lastSyncedAt: expect.any(Date),
      },
    });
    expect(deleteMany).toHaveBeenCalledWith({ id: { $in: ['300'] } });
    expect(cache.del).toHaveBeenCalledWith('music:all');
  });

  it('skips writes and deletes on empty remote payload', async () => {
    const { service, bulkWrite, deleteMany, cache } = createSyncHarness([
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
    expect(bulkWrite).not.toHaveBeenCalled();
    expect(deleteMany).not.toHaveBeenCalled();
    expect(cache.del).not.toHaveBeenCalled();
  });
});
