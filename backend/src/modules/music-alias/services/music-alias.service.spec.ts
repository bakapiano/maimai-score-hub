/* eslint-disable max-lines-per-function, @typescript-eslint/no-unsafe-return */
import { musicAliases, musics } from '../../../common/pg/schema';
import { MusicAliasService } from './music-alias.service';

const lxnsSongPayload = {
  songs: [
    {
      id: 30,
      title: 'ジングルベル',
      artist: 'SEGA',
      genre: 'POPS＆アニメ',
      bpm: 120,
      version: 10000,
      difficulties: {
        standard: [
          {
            type: 'standard',
            difficulty: 0,
            level: '4',
            level_value: 4,
            note_designer: '-',
            version: 10000,
          },
        ],
        dx: [
          {
            type: 'dx',
            difficulty: 0,
            level: '4',
            level_value: 4,
            note_designer: '-',
            version: 10000,
          },
        ],
      },
    },
  ],
  genres: [{ id: 1, title: '流行&动漫', genre: 'POPS＆アニメ' }],
  versions: [{ id: 1, title: 'maimai', version: 10000 }],
};

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function requestUrl(input: string | URL | Request): string {
  if (typeof input === 'string') {
    return input;
  }
  return input instanceof URL ? input.href : input.url;
}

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

function createHarness(existingBySource?: {
  yuzuchan?: unknown[];
  lxns?: unknown[];
}) {
  const insertedRows: Array<{
    source: string;
    sourceMusicId: string;
    musicIds: string[];
    alias: string;
    normalizedAlias: string;
  }> = [];
  const deleteCalls: Array<{ source: string; ids: number[] }> = [];
  const publicAliasRows = jest.fn().mockResolvedValue([]);

  const musicDocs = [
    {
      id: '30',
      title: 'ジングルベル',
      type: 'standard',
      category: '流行&动漫',
    },
    {
      id: '10030',
      title: 'ジングルベル',
      type: 'dx',
      category: '流行&动漫',
    },
  ];

  const onConflictDoUpdate = jest.fn().mockResolvedValue(undefined);
  const txInsert = jest.fn(() => ({
    values: jest.fn((rows: typeof insertedRows) => {
      insertedRows.push(...rows);
      return { onConflictDoUpdate };
    }),
  }));
  const txDelete = jest.fn(() => ({
    where: jest.fn((cond: unknown) => {
      const params = extractParams(cond);
      const source =
        params.find((p): p is string => p === 'yuzuchan' || p === 'lxns') ?? '';
      const ids = params.filter((p): p is number => typeof p === 'number');
      deleteCalls.push({ source, ids });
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
      select: jest.fn(() => ({
        from: jest.fn((table: unknown) => {
          if (table === musics) {
            return Promise.resolve(musicDocs);
          }
          if (table === musicAliases) {
            return {
              where: jest.fn((cond: unknown) => {
                const params = extractParams(cond);
                const source = params.find(
                  (p): p is 'yuzuchan' | 'lxns' =>
                    p === 'yuzuchan' || p === 'lxns',
                );
                if (source) {
                  return Promise.resolve(existingBySource?.[source] ?? []);
                }
                return publicAliasRows();
              }),
            };
          }
          return Promise.resolve([]);
        }),
      })),
    },
    withTransaction,
  };

  const config = {
    get: jest.fn((_key: string, fallback: unknown) => fallback),
  };
  const redis = {
    key: jest.fn((key: string) => `test:${key}`),
    getJson: jest.fn().mockResolvedValue(null),
    setJson: jest.fn().mockResolvedValue(undefined),
    del: jest.fn().mockResolvedValue(1),
  };
  const service = new MusicAliasService(
    pg as never,
    config as never,
    redis as never,
  );
  return {
    service,
    pg,
    withTransaction,
    txInsert,
    txDelete,
    onConflictDoUpdate,
    insertedRows,
    deleteCalls,
    publicAliasRows,
    redis,
  };
}

describe('MusicAliasService', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('syncs both providers and expands one LXNS song to standard and DX ids', async () => {
    const { service, insertedRows, txDelete, redis } = createHarness();
    jest.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = requestUrl(input);
      if (url.includes('yuzuchan')) {
        return Promise.resolve(
          response([
            {
              song_id: 10030,
              name: 'ジングルベル',
              alias: ['DX圣诞歌'],
            },
          ]),
        );
      }
      if (url.includes('/alias/list')) {
        return Promise.resolve(
          response({
            aliases: [{ song_id: 30, aliases: ['圣诞歌'] }],
          }),
        );
      }
      return Promise.resolve(response(lxnsSongPayload));
    });

    const result = await service.syncAll();

    expect(result.sources.yuzuchan.status).toBe('completed');
    expect(result.sources.lxns.status).toBe('completed');
    const lxnsRow = insertedRows.find((row) => row.source === 'lxns');
    expect(lxnsRow?.musicIds).toEqual(['30', '10030']);
    expect(txDelete).not.toHaveBeenCalled();
    expect(redis.del).toHaveBeenCalledWith('test:catalog:music-aliases:v1');
  });

  it('performs zero writes, zero deletes, and skips cache invalidation when snapshot is unchanged while preserving summary.stored', async () => {
    const { service, withTransaction, txInsert, txDelete, redis } =
      createHarness({
        yuzuchan: [
          {
            id: 1,
            sourceMusicId: '10030',
            normalizedAlias: 'dx圣诞歌',
            alias: 'DX圣诞歌',
            musicIds: ['10030'],
          },
        ],
        lxns: [
          {
            id: 2,
            sourceMusicId: '30',
            normalizedAlias: '圣诞歌',
            alias: '圣诞歌',
            musicIds: ['30', '10030'],
          },
        ],
      });
    jest.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = requestUrl(input);
      if (url.includes('yuzuchan')) {
        return Promise.resolve(
          response([
            {
              song_id: 10030,
              name: 'ジングルベル',
              alias: ['DX圣诞歌'],
            },
          ]),
        );
      }
      if (url.includes('/alias/list')) {
        return Promise.resolve(
          response({
            aliases: [{ song_id: 30, aliases: ['圣诞歌'] }],
          }),
        );
      }
      return Promise.resolve(response(lxnsSongPayload));
    });

    const result = await service.syncAll();

    expect(result.sources.yuzuchan).toEqual({
      status: 'completed',
      summary: {
        source: 'yuzuchan',
        fetched: 1,
        stored: 1,
        unmapped: 0,
        removed: 0,
      },
    });
    expect(result.sources.lxns).toEqual({
      status: 'completed',
      summary: {
        source: 'lxns',
        fetched: 1,
        stored: 1,
        unmapped: 0,
        removed: 0,
      },
    });
    expect(withTransaction).not.toHaveBeenCalled();
    expect(txInsert).not.toHaveBeenCalled();
    expect(txDelete).not.toHaveBeenCalled();
    expect(redis.del).not.toHaveBeenCalled();
  });

  it('updates changed alias casing or musicIds and deletes only stale rows by id', async () => {
    const { service, insertedRows, deleteCalls, txDelete, redis } =
      createHarness({
        yuzuchan: [
          {
            id: 10,
            sourceMusicId: '10030',
            normalizedAlias: 'dx圣诞歌',
            alias: 'dx圣诞歌', // casing changed -> must update
            musicIds: ['10030'],
          },
          {
            id: 11,
            sourceMusicId: '10030',
            normalizedAlias: '旧别名',
            alias: '旧别名',
            musicIds: ['10030'],
          },
        ],
        lxns: [
          {
            id: 20,
            sourceMusicId: '30',
            normalizedAlias: '圣诞歌',
            alias: '圣诞歌',
            musicIds: ['30'], // musicIds expanded to ['30', '10030'] -> must update
          },
        ],
      });
    jest.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = requestUrl(input);
      if (url.includes('yuzuchan')) {
        return Promise.resolve(
          response([
            {
              song_id: 10030,
              name: 'ジングルベル',
              alias: ['DX圣诞歌'],
            },
          ]),
        );
      }
      if (url.includes('/alias/list')) {
        return Promise.resolve(
          response({
            aliases: [{ song_id: 30, aliases: ['圣诞歌'] }],
          }),
        );
      }
      return Promise.resolve(response(lxnsSongPayload));
    });

    const result = await service.syncAll();

    expect(result.sources.yuzuchan).toEqual({
      status: 'completed',
      summary: {
        source: 'yuzuchan',
        fetched: 1,
        stored: 1,
        unmapped: 0,
        removed: 1,
      },
    });
    expect(result.sources.lxns).toEqual({
      status: 'completed',
      summary: {
        source: 'lxns',
        fetched: 1,
        stored: 1,
        unmapped: 0,
        removed: 0,
      },
    });
    expect(insertedRows).toHaveLength(2);
    expect(txDelete).toHaveBeenCalledTimes(1);
    expect(deleteCalls).toEqual([{ source: 'yuzuchan', ids: [11] }]);
    expect(redis.del).toHaveBeenCalledWith('test:catalog:music-aliases:v1');
  });

  it('keeps the previous snapshot for a failed provider', async () => {
    const { service, deleteCalls, txDelete } = createHarness({
      yuzuchan: [
        {
          id: 10,
          sourceMusicId: '10030',
          normalizedAlias: 'dx圣诞歌',
          alias: 'DX圣诞歌',
          musicIds: ['10030'],
        },
      ],
      lxns: [
        {
          id: 21,
          sourceMusicId: '30',
          normalizedAlias: '已删除',
          alias: '已删除',
          musicIds: ['30'],
        },
      ],
    });
    jest.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = requestUrl(input);
      if (url.includes('yuzuchan')) {
        return Promise.resolve(response({ error: 'temporary' }, 503));
      }
      if (url.includes('/alias/list')) {
        return Promise.resolve(
          response({
            aliases: [{ song_id: 30, aliases: ['圣诞歌'] }],
          }),
        );
      }
      return Promise.resolve(response(lxnsSongPayload));
    });

    const result = await service.syncAll();

    expect(result.sources.yuzuchan.status).toBe('failed');
    expect(result.sources.lxns.status).toBe('completed');
    expect(txDelete).toHaveBeenCalledTimes(1);
    expect(deleteCalls).toEqual([{ source: 'lxns', ids: [21] }]);
  });

  it('groups providers by music id and prefers the Yuzuchan display form', async () => {
    const { service, publicAliasRows, redis } = createHarness();
    publicAliasRows.mockResolvedValue([
      {
        source: 'lxns',
        musicIds: ['30', '10030'],
        alias: 'DX圣诞歌',
        normalizedAlias: 'dx圣诞歌',
        syncedAt: new Date('2026-08-30T01:00:00.000Z'),
      },
      {
        source: 'yuzuchan',
        musicIds: ['10030'],
        alias: 'dx圣诞歌',
        normalizedAlias: 'dx圣诞歌',
        syncedAt: new Date('2026-08-30T02:00:00.000Z'),
      },
      {
        source: 'lxns',
        musicIds: ['30'],
        alias: '圣诞歌',
        normalizedAlias: '圣诞歌',
        syncedAt: new Date('2026-08-30T01:00:00.000Z'),
      },
    ]);

    await expect(service.findAll()).resolves.toEqual({
      revision: '2026-08-30T02:00:00.000Z',
      aliases: [
        { musicId: '30', aliases: ['圣诞歌', 'DX圣诞歌'] },
        { musicId: '10030', aliases: ['dx圣诞歌'] },
      ],
    });
    expect(redis.setJson).toHaveBeenCalledWith(
      'test:catalog:music-aliases:v1',
      expect.any(Object),
      { ttlSeconds: 21_600 },
    );

    // Repeat findAll() serves from in-process memory cache without touching Redis or PG
    publicAliasRows.mockClear();
    redis.getJson.mockClear();
    await expect(service.findAll()).resolves.toEqual({
      revision: '2026-08-30T02:00:00.000Z',
      aliases: [
        { musicId: '30', aliases: ['圣诞歌', 'DX圣诞歌'] },
        { musicId: '10030', aliases: ['dx圣诞歌'] },
      ],
    });
    expect(redis.getJson).not.toHaveBeenCalled();
    expect(publicAliasRows).not.toHaveBeenCalled();
  });
});
