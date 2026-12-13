/* eslint-disable max-lines-per-function */
import { NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { DEFAULT_STATS_CARD_DISPLAY } from '@maimai-score-hub/shared';

import { newEntityId } from '../../common/pg/ids';
import {
  statsCardArtifacts,
  statsCardShares,
  users,
  type NewStatsCardArtifactRow,
  type StatsCardArtifactRow,
} from '../../common/pg/schema';
import { StatsCardRateLimit } from './stats-card.http';
import type { PublicStatsProfile } from './stats-card.profile';
import { StatsCardService } from './stats-card.service';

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

function fixture() {
  const now = new Date();
  const share = {
    id: newEntityId(),
    userId: newEntityId(),
    enabled: true,
    generation: 1,
    code: 'a'.repeat(32),
    createdAt: now,
    updatedAt: now,
    display: { ...DEFAULT_STATS_CARD_DISPLAY },
  };
  let artifact: StatsCardArtifactRow | null = null;
  let profile = { username: '测试玩家', rating: 15000 };
  let databaseFailed = false;

  const artifactInsertValues = jest.fn((value: NewStatsCardArtifactRow) => {
    const ts = new Date();
    artifact = {
      ...value,
      createdAt: ts,
      updatedAt: ts,
    };
    return Promise.resolve([artifact]);
  });

  const artifactUpdateWhere = jest.fn(
    (data: Partial<StatsCardArtifactRow>, cond: unknown) => {
      const params = extractParams(cond);
      if (
        !artifact ||
        !params.includes(artifact.id) ||
        !params.includes(artifact.revision)
      ) {
        return { returning: jest.fn().mockResolvedValue([]) };
      }
      artifact = { ...artifact, ...data, updatedAt: new Date() };
      return { returning: jest.fn().mockResolvedValue([{ id: artifact.id }]) };
    },
  );

  const artifactDeleteWhere = jest.fn((cond: unknown) => {
    const params = extractParams(cond);
    if (artifact && params.includes(artifact.revision)) {
      artifact = null;
    }
    return Promise.resolve();
  });

  const pg = {
    db: {
      select: jest.fn((projection?: Record<string, unknown>) => ({
        from: jest.fn((table: unknown) => ({
          where: jest.fn((cond: unknown) => ({
            limit: jest.fn(() => {
              const params = extractParams(cond);
              if (table === users) {
                if (databaseFailed) {
                  return Promise.reject(new Error('database unavailable'));
                }
                return Promise.resolve([{ profile }]);
              }
              if (table === statsCardShares) {
                // assertCurrent selects { id } with [id, code, generation, true]
                if (projection && 'id' in projection) {
                  const matches =
                    share.enabled &&
                    params.includes(share.id) &&
                    params.includes(share.generation);
                  return Promise.resolve(matches ? [{ id: share.id }] : []);
                }
                // publicImage / preview
                const matchesEnabled = params.includes(true);
                if (matchesEnabled && !share.enabled) {
                  return Promise.resolve([]);
                }
                return Promise.resolve(
                  share.enabled
                    ? [{ ...share, display: { ...share.display } }]
                    : [],
                );
              }
              if (table === statsCardArtifacts) {
                return Promise.resolve(artifact ? [{ ...artifact }] : []);
              }
              return Promise.resolve([]);
            }),
          })),
        })),
      })),
      insert: jest.fn((table: unknown) => {
        if (table === statsCardArtifacts) {
          return { values: artifactInsertValues };
        }
        throw new Error('Unexpected insert table');
      }),
      update: jest.fn((table: unknown) => {
        if (table === statsCardArtifacts) {
          return {
            set: jest.fn((data: Partial<StatsCardArtifactRow>) => ({
              where: (cond: unknown) => artifactUpdateWhere(data, cond),
            })),
          };
        }
        throw new Error('Unexpected update table');
      }),
      delete: jest.fn((table: unknown) => {
        if (table === statsCardArtifacts) {
          return { where: artifactDeleteWhere };
        }
        throw new Error('Unexpected delete table');
      }),
    },
  };

  const assets = {
    prepare: jest.fn((_profile: PublicStatsProfile) => {
      void _profile;
      return Promise.resolve({
        avatar: null,
        course: null,
        rank: null,
        signature: 'fixture',
      });
    }),
  };
  const renderer = {
    version: 'fixture',
    render: jest.fn(() =>
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'),
    ),
  };
  const newService = () =>
    new StatsCardService(pg as never, assets as never, renderer as never);
  return {
    share,
    pg,
    artifactInsertValues,
    artifactUpdateWhere,
    artifactDeleteWhere,
    assets,
    renderer,
    newService,
    getArtifact: () => artifact,
    setArtifact: (value: StatsCardArtifactRow) => {
      artifact = value;
    },
    changeProfile: () => {
      profile = { ...profile, rating: profile.rating + 1 };
    },
    failDatabase: () => {
      databaseFailed = true;
    },
  };
}

describe('stats card owner visibility fences', () => {
  it('excludes owner-hidden fields before both private preview and public rendering', async () => {
    const f = fixture();
    f.share.display.rating = false;
    const service = f.newService();
    await service.publicImage(f.share.code, 'light');
    await service.preview(f.share.userId, 'light');
    expect(f.assets.prepare).toHaveBeenCalledWith(
      expect.objectContaining({ rating: null }),
    );
    expect(
      f.assets.prepare.mock.calls.every(([profile]) => profile.rating === null),
    ).toBe(true);
  });
  it('rejects a render when visibility was restricted on another replica', async () => {
    const f = fixture();
    f.assets.prepare.mockImplementation(() => {
      f.share.display.rating = false;
      f.share.generation++;
      return Promise.resolve({
        avatar: null,
        course: null,
        rank: null,
        signature: 'fixture',
      });
    });
    await expect(
      f.newService().publicImage(f.share.code, 'light'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(f.artifactInsertValues).not.toHaveBeenCalled();
  });
  it('refuses a private preview if saved visibility changes while it is rendering', async () => {
    const f = fixture();
    f.assets.prepare.mockImplementation(() => {
      f.share.display.rating = false;
      f.share.generation++;
      return Promise.resolve({
        avatar: null,
        course: null,
        rank: null,
        signature: 'fixture',
      });
    });
    await expect(
      f.newService().preview(f.share.userId, 'light'),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});

describe('stats card service permission/cache fences', () => {
  it('shares persisted gzip across replicas without rendering again', async () => {
    const f = fixture();
    const a = await f.newService().publicImage(f.share.code, 'light');
    const b = await f.newService().publicImage(f.share.code, 'light');
    expect(a.etag).toBe(b.etag);
    expect(a.gzip.equals(b.gzip)).toBe(true);
    expect(f.renderer.render).toHaveBeenCalledTimes(1);
    expect(f.artifactInsertValues).toHaveBeenCalledTimes(1);
  });
  it('never returns a warmed cache entry after revocation', async () => {
    const f = fixture();
    const service = f.newService();
    await service.publicImage(f.share.code, 'light');
    f.share.enabled = false;
    await expect(
      service.publicImage(f.share.code, 'light'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(f.renderer.render).toHaveBeenCalledTimes(1);
  });
  it('fails closed when authoritative storage fails, even with a warm image', async () => {
    const f = fixture();
    const service = f.newService();
    await service.publicImage(f.share.code, 'light');
    f.failDatabase();
    await expect(service.publicImage(f.share.code, 'light')).rejects.toThrow(
      'database unavailable',
    );
  });
  it('refuses an in-flight render revoked during asset preparation', async () => {
    const f = fixture();
    f.assets.prepare.mockImplementation(() => {
      f.share.enabled = false;
      return Promise.resolve({
        avatar: null,
        course: null,
        rank: null,
        signature: 'fixture',
      });
    });
    await expect(
      f.newService().publicImage(f.share.code, 'light'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(f.artifactInsertValues).not.toHaveBeenCalled();
  });
  it('does not persist a profile that changed while rendering', async () => {
    const f = fixture();
    f.assets.prepare.mockImplementation(() => {
      f.changeProfile();
      return Promise.resolve({
        avatar: null,
        course: null,
        rank: null,
        signature: 'fixture',
      });
    });
    await expect(
      f.newService().publicImage(f.share.code, 'light'),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(f.artifactInsertValues).not.toHaveBeenCalled();
  });
  it('preserves a newer concurrent artifact using the observed CAS revision', async () => {
    const f = fixture();
    await f.newService().publicImage(f.share.code, 'light');
    const old = f.getArtifact()!;
    f.setArtifact({ ...old, contentHash: 'outdated', revision: 'old' });
    f.renderer.render.mockImplementation(() => {
      f.setArtifact({ ...old, revision: 'newer-writer' });
      return Buffer.from('<svg/>');
    });
    await f.newService().publicImage(f.share.code, 'light');
    expect(f.artifactUpdateWhere).toHaveBeenCalledTimes(1);
    expect(extractParams(f.artifactUpdateWhere.mock.calls[0][1])).toContain(
      'old',
    );
    expect(f.getArtifact()?.revision).toBe('newer-writer');
  });
  it('cleans its own late insert after revocation without retaining a readable artifact', async () => {
    const f = fixture();
    const create = f.artifactInsertValues.getMockImplementation()!;
    f.artifactInsertValues.mockImplementation(async (data) => {
      const inserted = await create(data);
      f.share.enabled = false;
      return inserted;
    });
    await expect(
      f.newService().publicImage(f.share.code, 'light'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(f.artifactDeleteWhere).toHaveBeenCalledTimes(1);
    expect(f.getArtifact()).toBeNull();
  });
  it('coalesces concurrent cold requests in one process', async () => {
    const f = fixture();
    const service = f.newService();
    const images = await Promise.all(
      Array.from({ length: 10 }, () =>
        service.publicImage(f.share.code, 'light'),
      ),
    );
    expect(new Set(images.map((image) => image.etag)).size).toBe(1);
    expect(f.renderer.render).toHaveBeenCalledTimes(1);
  });
  it('bounds request rates independently for each account/IP bucket', () => {
    const rates = new StatsCardRateLimit();
    rates.take('user:1', 2);
    rates.take('user:1', 2);
    expect(() => rates.take('user:1', 2)).toThrow();
    expect(() => rates.take('user:2', 2)).not.toThrow();
  });
});
