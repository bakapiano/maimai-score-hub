import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import {
  CabinetScoreJobCreateBodySchema,
  JobCreateBodySchema,
  LoginByQrBodySchema,
  LoginRequestBodySchema,
  ScoreHistoryExportQuerySchema,
  UpdateProfileBodySchema,
} from '@maimai-score-hub/shared';

import { AppController } from '../app.controller';
import {
  EXTERNAL_API_COMPAT_KEY,
  type ExternalApiCompatMetadata,
  type ExternalApiStability,
} from '../common/decorators/external-api-compat.decorator';
import { AuthController } from './auth/auth.controller';
import { CoverCatalogController } from './catalog/cover-catalog.controller';
import { MusicCatalogController } from './catalog/music-catalog.controller';
import { MeCabinetScoreJobsController } from './me/me-cabinet-score-jobs.controller';
import { MeDxnetJobsController } from './me/me-dxnet-jobs.controller';
import { MeOcrController } from './me/me-ocr.controller';
import { MeScoreChangesController } from './me/me-score-changes.controller';
import { MeScoreExportController } from './me/me-score-export.controller';
import { MeScoreHistoryController } from './me/me-score-history.controller';
import { MeSyncController } from './me/me-sync.controller';
import { MeController } from './me/me.controller';
import { PublicStatisticsController } from './public/public-statistics.controller';
import { PublicStatsCardController } from './public/public-stats-card.controller';

type ControllerClass = new (...args: any[]) => object;

interface GuardedRouteSpec {
  method: RequestMethod;
  path: string;
  stability?: ExternalApiStability;
}

const EXTERNAL_CONTROLLERS: readonly ControllerClass[] = [
  AppController,
  AuthController,
  MeController,
  MeDxnetJobsController,
  MeCabinetScoreJobsController,
  MeSyncController,
  MeScoreHistoryController,
  MeScoreChangesController,
  MeScoreExportController,
  MeOcrController,
  MusicCatalogController,
  CoverCatalogController,
  PublicStatisticsController,
  PublicStatsCardController,
];

const EXPECTED_EXTERNAL_ROUTES: readonly GuardedRouteSpec[] = [
  // Auth & sessions
  { method: RequestMethod.POST, path: '/auth/login-requests' },
  { method: RequestMethod.GET, path: '/auth/login-requests/:jobId' },
  { method: RequestMethod.POST, path: '/auth/login-requests/:jobId/verify' },
  { method: RequestMethod.POST, path: '/auth/qr-login' },
  { method: RequestMethod.GET, path: '/auth/qr-login/:attemptId' },
  { method: RequestMethod.POST, path: '/auth/refresh' },
  { method: RequestMethod.POST, path: '/auth/upgrade', stability: 'legacy' },
  // Account & cabinet binding
  { method: RequestMethod.GET, path: '/me' },
  { method: RequestMethod.PATCH, path: '/me' },
  { method: RequestMethod.PUT, path: '/me/cabinet' },
  // DXNet jobs
  { method: RequestMethod.POST, path: '/me/dxnet-jobs' },
  { method: RequestMethod.GET, path: '/me/dxnet-jobs/:jobId' },
  { method: RequestMethod.GET, path: '/me/dxnet-jobs/active' },
  { method: RequestMethod.GET, path: '/me/dxnet-jobs/friendship' },
  // Cabinet QR score jobs
  { method: RequestMethod.POST, path: '/me/cabinet-score-jobs' },
  { method: RequestMethod.GET, path: '/me/cabinet-score-jobs/:jobId' },
  { method: RequestMethod.GET, path: '/me/cabinet-score-jobs/active' },
  // Sync, prober exports, history, score image exports
  { method: RequestMethod.GET, path: '/me/sync/latest' },
  {
    method: RequestMethod.POST,
    path: '/me/sync/latest/exports/diving-fish',
  },
  { method: RequestMethod.POST, path: '/me/sync/latest/exports/lxns' },
  {
    method: RequestMethod.GET,
    path: '/me/sync/prober-export-jobs/:exportJobId',
  },
  { method: RequestMethod.GET, path: '/me/sync/prober-export-jobs' },
  { method: RequestMethod.GET, path: '/me/score-history' },
  { method: RequestMethod.GET, path: '/me/score-changes' },
  { method: RequestMethod.GET, path: '/me/score-exports/best50' },
  // OCR
  {
    method: RequestMethod.POST,
    path: '/me/ocr/recognize',
    stability: 'legacy',
  },
  { method: RequestMethod.POST, path: '/me/ocr/jobs' },
  { method: RequestMethod.GET, path: '/me/ocr/jobs/:jobId' },
  // Public catalog, covers, statistics, badge, health
  { method: RequestMethod.GET, path: '/catalog/music' },
  { method: RequestMethod.GET, path: '/catalog/music/aliases' },
  { method: RequestMethod.GET, path: '/catalog/covers/:id' },
  { method: RequestMethod.GET, path: '/statistics' },
  { method: RequestMethod.GET, path: '/stats/:code/card.svg' },
  { method: RequestMethod.GET, path: '/health' },
];

function joinRoutePath(prefix: string, subpath: string): string {
  const parts = [prefix, subpath]
    .map((part) => part.replace(/^\/+|\/+$/g, ''))
    .filter(Boolean);
  return `/${parts.join('/')}`;
}

function collectCompatRoutes(
  controllers: readonly ControllerClass[],
): Map<string, ExternalApiCompatMetadata> {
  const discovered = new Map<string, ExternalApiCompatMetadata>();

  for (const ctrl of controllers) {
    const prefix = String(Reflect.getMetadata(PATH_METADATA, ctrl) ?? '');
    const proto = ctrl.prototype as Record<string, unknown>;
    for (const propName of Object.getOwnPropertyNames(proto)) {
      if (propName === 'constructor') {
        continue;
      }
      const handler = proto[propName];
      if (typeof handler !== 'function') {
        continue;
      }
      const method = Reflect.getMetadata(METHOD_METADATA, handler) as
        | RequestMethod
        | undefined;
      const subpath = Reflect.getMetadata(PATH_METADATA, handler) as
        | string
        | undefined;
      if (method === undefined || subpath === undefined) {
        continue;
      }
      const compat = Reflect.getMetadata(EXTERNAL_API_COMPAT_KEY, handler) as
        | ExternalApiCompatMetadata
        | undefined;
      if (!compat) {
        continue;
      }
      const fullPath = joinRoutePath(prefix, subpath);
      discovered.set(`${RequestMethod[method]} ${fullPath}`, compat);
    }
  }

  return discovered;
}

describe('External developer API compatibility guard', () => {
  const discovered = collectCompatRoutes(EXTERNAL_CONTROLLERS);

  it('keeps every documented external developer route registered and annotated', () => {
    for (const expected of EXPECTED_EXTERNAL_ROUTES) {
      const key = `${RequestMethod[expected.method]} ${expected.path}`;
      const meta = discovered.get(key);
      expect(meta).toBeDefined();
      expect(meta?.consumers.length).toBeGreaterThan(0);
      if (expected.stability) {
        expect(meta?.stability).toBe(expected.stability);
      }
    }
    expect(discovered.size).toBe(EXPECTED_EXTERNAL_ROUTES.length);
  });

  it('preserves minimal backward-compatible request schemas for external clients', () => {
    expect(
      LoginRequestBodySchema.safeParse({
        friendCode: '123456789012345',
        method: 'bot_sends_request',
      }).success,
    ).toBe(true);
    expect(
      LoginRequestBodySchema.safeParse({
        friendCode: '123456789012345',
        method: 'user_sends_request',
      }).success,
    ).toBe(true);
    expect(
      LoginByQrBodySchema.safeParse({ qrCode: 'SGWCMAID-TEST' }).success,
    ).toBe(true);
    expect(
      UpdateProfileBodySchema.safeParse({
        divingFishImportToken: 'tok-123',
      }).success,
    ).toBe(true);
    expect(JobCreateBodySchema.safeParse({}).success).toBe(true);
    expect(
      CabinetScoreJobCreateBodySchema.safeParse({ qrCode: 'SGWCMAID-TEST' })
        .success,
    ).toBe(true);
  });

  it('accepts ScoreHistoryExportQuerySchema with and without delivery=url', () => {
    const baseQuery = {
      date: '2026-12-22',
      start: '1797890400000',
      end: '1797976800000',
      timeZone: 'Asia/Shanghai',
      dayStartHour: '6',
      keyChangesOnly: 'false',
    };
    const withoutDelivery = ScoreHistoryExportQuerySchema.parse(baseQuery);
    expect(withoutDelivery.delivery).toBeUndefined();

    const withUrlDelivery = ScoreHistoryExportQuerySchema.parse({
      ...baseQuery,
      delivery: 'url',
    });
    expect(withUrlDelivery.delivery).toBe('url');
  });
});
