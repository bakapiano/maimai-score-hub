import { ManualScoreUpdateBodySchema } from '@maimai-score-hub/shared';
import type { ExecutionContext, INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Response } from 'express';
import type { Server } from 'node:http';
import request from 'supertest';

import { AuthGuard } from '../../modules/auth/guards/auth.guard';
import {
  ProberExportService,
  type ProberExportStateView,
} from '../../modules/prober-export/services/prober-export.service';
import { SyncService } from '../../modules/sync/services/sync.service';
import { UsersService } from '../../modules/users/services/users.service';
import { MeSyncController } from './me-sync.controller';

function makeLatestSubject() {
  const updatedAt = new Date('2026-12-02T03:00:00.000Z');
  const meta = {
    id: 'sync-1',
    createdAt: new Date('2026-12-01T03:00:00.000Z'),
    updatedAt,
    lastMergedAt: updatedAt,
    scoreUpdatedAt: updatedAt,
    scoreVersion: 3,
  };
  const sync = {
    ...meta,
    scores: [
      {
        musicId: '17',
        cid: '17_3',
        chartIndex: 3,
        type: 'standard',
        score: '100.5000%',
        dxScore: '1234',
        fc: 'ap',
        fs: 'fdx',
        rating: 300,
        isNew: false,
      },
    ],
  };
  const exportState: ProberExportStateView = {
    providers: {
      divingFish: {
        enabled: true,
        lastSuccessVersion: 3,
        status: 'idle',
        error: null,
        updatedAt: updatedAt.toISOString(),
      },
      lxns: {
        enabled: true,
        lastSuccessVersion: 2,
        status: 'idle',
        error: null,
        updatedAt: updatedAt.toISOString(),
      },
    },
  };
  const syncs = {
    getLatestMeta: jest.fn().mockResolvedValue(meta),
    getLatestWithScores: jest.fn().mockResolvedValue(sync),
  };
  const proberExports = {
    getStateForUser: jest.fn().mockResolvedValue(exportState),
  };
  const controller = new MeSyncController(
    syncs as never,
    {} as never,
    proberExports as never,
  );
  return { controller, syncs, proberExports, meta, sync, exportState };
}

function latestRequest(ifNoneMatch?: string | string[]) {
  return {
    user: { friendCode: '123456789012345' },
    headers: { 'if-none-match': ifNoneMatch },
  } as Parameters<MeSyncController['latest']>[0];
}

function makeLatestResponse() {
  const headers = new Map<string, string>();
  const response = {
    setHeader: jest.fn((name: string, value: string) => {
      headers.set(name, value);
    }),
    vary: jest.fn((value: string) => {
      const previous = headers.get('Vary');
      headers.set('Vary', previous ? previous + ', ' + value : value);
    }),
    status: jest.fn().mockReturnThis(),
  };
  return {
    headers,
    response: response as unknown as Response,
    status: response.status,
  };
}

describe('MeSyncController.latest response', () => {
  it('returns a weak ETag, private revalidation headers and the full scores payload', async () => {
    const subject = makeLatestSubject();
    const { response, headers, status } = makeLatestResponse();

    const result = await subject.controller.latest(latestRequest(), response);

    expect(result).toEqual({
      ...subject.sync,
      proberExportState: subject.exportState,
      autoExportResult: {
        divingFish: { status: 'success' },
        lxns: { status: 'pending' },
      },
    });
    expect(headers.get('ETag')).toMatch(/^W\/"sync-sync-1-v3-[a-f0-9]{12}"$/);
    expect(headers.get('Cache-Control')).toBe('private, no-cache');
    expect(headers.get('Vary')).toBe('Authorization');
    expect(status).not.toHaveBeenCalled();
    expect(subject.syncs.getLatestMeta).toHaveBeenCalledWith('123456789012345');
    expect(subject.syncs.getLatestWithScores).toHaveBeenCalledWith(
      '123456789012345',
    );
    expect(subject.proberExports.getStateForUser).toHaveBeenCalledWith(
      '123456789012345',
    );
  });

  it('preserves an existing CORS Vary header', async () => {
    const subject = makeLatestSubject();
    const { response, headers } = makeLatestResponse();
    headers.set('Vary', 'Origin');

    await subject.controller.latest(latestRequest(), response);

    expect(headers.get('Vary')).toBe('Origin, Authorization');
  });

  it('returns null export mirrors when export state is absent', async () => {
    const subject = makeLatestSubject();
    subject.proberExports.getStateForUser.mockResolvedValue(null);
    const { response } = makeLatestResponse();

    await expect(
      subject.controller.latest(latestRequest(), response),
    ).resolves.toEqual({
      ...subject.sync,
      proberExportState: null,
      autoExportResult: null,
    });
  });

  it('returns a full response for a stale validator', async () => {
    const subject = makeLatestSubject();
    const { response, status } = makeLatestResponse();

    await expect(
      subject.controller.latest(latestRequest('W/"stale"'), response),
    ).resolves.toMatchObject({ scores: subject.sync.scores });
    expect(subject.syncs.getLatestWithScores).toHaveBeenCalledTimes(1);
    expect(status).not.toHaveBeenCalled();
  });
});

describe('MeSyncController.latest conditional requests', () => {
  it.each([
    'weak',
    'strong',
    'list',
    'strong list',
    'header array',
    'wildcard',
  ])('returns a bodyless 304 for a matching %s validator', async (kind) => {
    const subject = makeLatestSubject();
    const initial = makeLatestResponse();
    await subject.controller.latest(latestRequest(), initial.response);
    const etag = initial.headers.get('ETag')!;
    const strong = etag.slice(2);
    const validators: Record<string, string | string[]> = {
      weak: etag,
      strong,
      list: ' "stale", ' + etag + ', W/"other" ',
      'strong list': 'W/"stale", ' + strong,
      'header array': ['W/"stale"', etag],
      wildcard: '*',
    };
    subject.syncs.getLatestWithScores.mockClear();
    const { response, headers, status } = makeLatestResponse();

    await expect(
      subject.controller.latest(latestRequest(validators[kind]), response),
    ).resolves.toBeUndefined();
    expect(status).toHaveBeenCalledWith(304);
    expect(headers.get('ETag')).toBe(etag);
    expect(headers.get('Cache-Control')).toBe('private, no-cache');
    expect(headers.get('Vary')).toBe('Authorization');
    expect(subject.syncs.getLatestWithScores).not.toHaveBeenCalled();
  });

  it('keeps the ETag stable for unchanged metadata and export state', async () => {
    const subject = makeLatestSubject();
    const first = makeLatestResponse();
    const second = makeLatestResponse();

    await subject.controller.latest(latestRequest(), first.response);
    await subject.controller.latest(latestRequest(), second.response);

    expect(second.headers.get('ETag')).toBe(first.headers.get('ETag'));
  });
});

describe('MeSyncController.latest invalidation', () => {
  it.each(['scoreVersion', 'updatedAt', 'lastMergedAt', 'scoreUpdatedAt'])(
    'returns a new ETag and scores when %s changes',
    async (field) => {
      const subject = makeLatestSubject();
      const initial = makeLatestResponse();
      await subject.controller.latest(latestRequest(), initial.response);
      const etag = initial.headers.get('ETag')!;
      const change = {
        [field]:
          field === 'scoreVersion' ? 4 : new Date('2026-12-02T04:00:00Z'),
      };
      subject.syncs.getLatestMeta.mockResolvedValue({
        ...subject.meta,
        ...change,
      });
      subject.syncs.getLatestWithScores.mockResolvedValue({
        ...subject.sync,
        ...change,
      });
      subject.syncs.getLatestWithScores.mockClear();
      const { response, headers, status } = makeLatestResponse();

      await expect(
        subject.controller.latest(latestRequest(etag), response),
      ).resolves.toMatchObject({ scores: subject.sync.scores });
      expect(headers.get('ETag')).not.toBe(etag);
      expect(status).not.toHaveBeenCalled();
      expect(subject.syncs.getLatestWithScores).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['processing', 'failed', 'success', 'absent'])(
    'invalidates the ETag when prober export state becomes %s',
    async (state) => {
      const subject = makeLatestSubject();
      const initial = makeLatestResponse();
      await subject.controller.latest(latestRequest(), initial.response);
      const etag = initial.headers.get('ETag')!;
      const provider = subject.exportState.providers.lxns;
      if (state === 'success') {
        provider.lastSuccessVersion = 3;
      } else if (state === 'processing' || state === 'failed') {
        provider.status = state;
        provider.error = state === 'failed' ? 'upload failed' : null;
      } else {
        subject.proberExports.getStateForUser.mockResolvedValue(null);
      }
      subject.syncs.getLatestWithScores.mockClear();
      const { response, headers, status } = makeLatestResponse();

      await expect(
        subject.controller.latest(latestRequest(etag), response),
      ).resolves.toMatchObject({ scores: subject.sync.scores });
      expect(headers.get('ETag')).not.toBe(etag);
      expect(status).not.toHaveBeenCalled();
      expect(subject.syncs.getLatestWithScores).toHaveBeenCalledTimes(1);
    },
  );

  it('uses the full response version when scores change after the metadata read', async () => {
    const subject = makeLatestSubject();
    subject.syncs.getLatestWithScores.mockResolvedValue({
      ...subject.sync,
      scoreVersion: 4,
    });
    const { response, headers } = makeLatestResponse();

    await expect(
      subject.controller.latest(latestRequest(), response),
    ).resolves.toMatchObject({ scoreVersion: 4 });
    expect(headers.get('ETag')).toMatch(/^W\/"sync-sync-1-v4-/);
  });
});

describe('MeSyncController.latest HTTP passthrough', () => {
  let app: INestApplication<Server>;
  let server: Server;
  const subject = makeLatestSubject();

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [MeSyncController],
      providers: [
        { provide: SyncService, useValue: subject.syncs },
        { provide: UsersService, useValue: {} },
        { provide: ProberExportService, useValue: subject.proberExports },
      ],
    })
      .overrideGuard(AuthGuard)
      .useValue({
        canActivate(context: ExecutionContext) {
          const req = context
            .switchToHttp()
            .getRequest<ReturnType<typeof latestRequest>>();
          req.user = { friendCode: '123456789012345' };
          return true;
        },
      })
      .compile();
    app = moduleRef.createNestApplication<INestApplication<Server>>();
    app.setGlobalPrefix('api/v1');
    app.enableCors({ origin: true });
    await app.init();
    server = app.getHttpServer();
  });

  afterAll(async () => {
    await app.close();
  });

  it('sends a 200 response with scores and preserves the CORS Vary token', async () => {
    const result = await request(server)
      .get('/api/v1/me/sync/latest')
      .set('Origin', 'https://example.com')
      .expect(200)
      .expect('Cache-Control', 'private, no-cache')
      .expect('Vary', 'Origin, Authorization');

    expect(result.headers.etag).toMatch(/^W\/"sync-sync-1-v3-/);
    expect(result.body).toMatchObject({ scores: subject.sync.scores });
  });

  it('sends exactly zero body bytes for a conditional 304 through NestJS', async () => {
    const initial = await request(server)
      .get('/api/v1/me/sync/latest')
      .expect(200);
    subject.syncs.getLatestWithScores.mockClear();

    const result = await request(server)
      .get('/api/v1/me/sync/latest')
      .set('If-None-Match', String(initial.headers.etag))
      .expect(304)
      .expect('ETag', String(initial.headers.etag))
      .expect('Cache-Control', 'private, no-cache')
      .expect('Vary', 'Origin, Authorization');

    expect(result.text).toBe('');
    expect(result.headers['content-type']).toBeUndefined();
    expect(subject.syncs.getLatestWithScores).not.toHaveBeenCalled();
  });
});

describe('MeSyncController.updateScores', () => {
  function makeSubject(changedChartCount = 1) {
    const response = {
      sourceId: '0264d7c8-95d6-4c3b-b953-707434ea3154',
      syncId: 'sync-1',
      outcome:
        changedChartCount > 0 ? ('updated' as const) : ('no_change' as const),
      submittedChartCount: 2,
      changedChartCount,
      scoreCount: 20,
      scoreVersion: changedChartCount > 0 ? 4 : 3,
    };
    const syncs = {
      createFromManualScores: jest.fn().mockResolvedValue(response),
    };
    const proberExports = {
      ensureAutoExportWake: jest.fn().mockResolvedValue(undefined),
    };
    const users = {
      getById: jest.fn().mockResolvedValue({
        friendCode: '123456789012345',
      }),
    };
    const controller = new MeSyncController(
      syncs as never,
      users as never,
      proberExports as never,
    );
    return { controller, syncs, users, proberExports, response };
  }

  const body = {
    scores: [
      { musicId: '17', chartIndex: 3, achievement: 100.5 },
      { musicId: '18', chartIndex: 4, dxScore: 1234, fc: 'ap' as const },
    ],
  };

  it('uses the JWT owner and wakes automatic exports after an improvement', async () => {
    const subject = makeSubject();

    await expect(
      subject.controller.updateScores(
        {
          user: {
            sub: '68a7e801e9abbd760017a62e',
            friendCode: '123456789012345',
          },
        } as never,
        body,
      ),
    ).resolves.toEqual(subject.response);
    expect(subject.syncs.createFromManualScores).toHaveBeenCalledWith({
      friendCode: '123456789012345',
      ownerUserId: '68a7e801e9abbd760017a62e',
      scores: body.scores,
    });
    expect(subject.proberExports.ensureAutoExportWake).toHaveBeenCalledWith(
      '123456789012345',
    );
  });

  it('keeps the export cursor settled for a no_change result', async () => {
    const subject = makeSubject(0);

    await subject.controller.updateScores(
      {
        user: {
          sub: '68a7e801e9abbd760017a62e',
          friendCode: '123456789012345',
        },
      } as never,
      body,
    );

    expect(subject.proberExports.ensureAutoExportWake).not.toHaveBeenCalled();
  });

  it('rejects a token whose subject and friend code resolve to different users', async () => {
    const subject = makeSubject();
    subject.users.getById.mockResolvedValue({
      friendCode: '999999999999999',
    });

    await expect(
      subject.controller.updateScores(
        {
          user: {
            sub: '68a7e801e9abbd760017a62e',
            friendCode: '123456789012345',
          },
        } as never,
        body,
      ),
    ).rejects.toMatchObject({ status: 401 });
    expect(subject.syncs.createFromManualScores).not.toHaveBeenCalled();
  });

  it('validates batch size, fields and score ranges in the shared schema', () => {
    expect(() => ManualScoreUpdateBodySchema.parse({ scores: [] })).toThrow();
    expect(() =>
      ManualScoreUpdateBodySchema.parse({
        scores: [{ musicId: '17', chartIndex: 3 }],
      }),
    ).toThrow('at least one score field is required');
    expect(() =>
      ManualScoreUpdateBodySchema.parse({
        scores: [{ musicId: '17', chartIndex: 3, achievement: 101.1 }],
      }),
    ).toThrow();
  });
});
