import {
  type CanActivate,
  type ExecutionContext,
  type INestApplication,
  UnauthorizedException,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { AppController } from '../app.controller';
import {
  markProcessDraining,
  resetProcessDrainingForTests,
} from '../common/lifecycle/shutdown-state';
import { AuthGuard } from '../modules/auth/guards/auth.guard';
import { AuthSessionService } from '../modules/auth/services/auth-session.service';
import { AuthService } from '../modules/auth/services/auth.service';
import { QrLoginService } from '../modules/auth/services/qr-login.service';
import { CabinetScoreSyncService } from '../modules/cabinet-score-sync/cabinet-score-sync.service';
import { JobFriendshipService } from '../modules/job/services/job-friendship.service';
import { JobService } from '../modules/job/services/job.service';
import { OcrService } from '../modules/ocr/services/ocr.service';
import { ProberExportService } from '../modules/prober-export/services/prober-export.service';
import { ScoreExportService } from '../modules/score-export/services/score-export.service';
import { AccountDeletionService } from '../modules/users/services/account-deletion.service';
import { CabinetService } from '../modules/users/services/cabinet.service';
import { UsersService } from '../modules/users/services/users.service';
import { AuthController } from './auth/auth.controller';
import { MeCabinetScoreJobsController } from './me/me-cabinet-score-jobs.controller';
import { MeDxnetJobsController } from './me/me-dxnet-jobs.controller';
import { MeOcrController } from './me/me-ocr.controller';
import { MeScoreExportController } from './me/me-score-export.controller';
import { MeController } from './me/me.controller';

class StubAuthGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<{
      headers: Record<string, string | undefined>;
      user?: { sub: string; friendCode: string };
    }>();
    if (!req.headers.authorization?.startsWith('Bearer ')) {
      throw new UnauthorizedException('Missing bearer token');
    }
    req.user = { sub: 'user-1', friendCode: '123456789012345' };
    return true;
  }
}

const VALID_HISTORY_QUERY =
  'date=2026-12-22&start=1797890400000&end=1797976800000&timeZone=Asia%2FShanghai&dayStartHour=6&keyChangesOnly=false';

type SupertestApp = Parameters<typeof request>[0];

async function createPipelineTestApp(): Promise<INestApplication> {
  const scoreExporter = {
    deliverBest50Image: jest.fn().mockResolvedValue({
      mode: 'url',
      url: 'https://export-cdn.example/exports/best50.jpg',
      filename: 'best50.jpg',
    }),
    deliverLevelScoresImage: jest.fn().mockResolvedValue({
      mode: 'url',
      url: 'https://export-cdn.example/exports/level-14.jpg',
      filename: 'level-14.jpg',
    }),
    deliverVersionScoresImage: jest.fn().mockResolvedValue({
      mode: 'url',
      url: 'https://export-cdn.example/exports/version-prism.jpg',
      filename: 'version-prism.jpg',
    }),
    deliverScoreHistoryImage: jest.fn().mockResolvedValue({
      mode: 'url',
      url: 'https://export-cdn.example/exports/history-2026-12-22.jpg',
      filename: 'score-history-2026-12-22.jpg',
    }),
  };

  const usersService = {
    getByIdWithPasswordHash: jest.fn().mockResolvedValue({
      id: 'user-1',
      friendCode: '123456789012345',
      username: 'tester',
      divingFishImportToken: 'secret-df',
      lxnsImportToken: null,
      cabinetUserId: 12345,
      passwordHash: 'hashed',
      autoUpdate: true,
    }),
  };

  const jobService = {
    create: jest.fn().mockResolvedValue({ id: 'job-1', status: 'queued' }),
  };

  const cabinetScores = {
    withCreateLock: jest.fn(
      (_fc: string, _kind: string, fn: () => Promise<unknown>) => fn(),
    ),
    create: jest.fn().mockResolvedValue({ id: 'cab-job-1', status: 'queued' }),
  };

  const qrLoginService = {
    loginByQr: jest.fn().mockResolvedValue({
      kind: 'async',
      attemptId: 'attempt-1',
    }),
  };

  const moduleRef = await Test.createTestingModule({
    controllers: [
      AppController,
      AuthController,
      MeController,
      MeDxnetJobsController,
      MeCabinetScoreJobsController,
      MeScoreExportController,
      MeOcrController,
    ],
    providers: [
      { provide: ScoreExportService, useValue: scoreExporter },
      { provide: UsersService, useValue: usersService },
      { provide: CabinetService, useValue: {} },
      { provide: AccountDeletionService, useValue: {} },
      { provide: ProberExportService, useValue: {} },
      { provide: AuthService, useValue: { verifyToken: jest.fn() } },
      { provide: AuthSessionService, useValue: {} },
      { provide: QrLoginService, useValue: qrLoginService },
      { provide: JobService, useValue: jobService },
      { provide: JobFriendshipService, useValue: {} },
      { provide: CabinetScoreSyncService, useValue: cabinetScores },
      { provide: OcrService, useValue: {} },
    ],
  })
    .overrideGuard(AuthGuard)
    .useClass(StubAuthGuard)
    .compile();

  const app = moduleRef.createNestApplication();
  app.setGlobalPrefix('api/v1');
  await app.init();
  return app;
}

describe('Backend HTTP pipeline integration', () => {
  let app: INestApplication;
  const server = (): SupertestApp => app.getHttpServer() as SupertestApp;

  beforeAll(async () => {
    app = await createPipelineTestApp();
  });

  afterEach(() => {
    resetProcessDrainingForTests();
  });

  afterAll(async () => {
    await app.close();
  });

  it('validates history export through ZodValidationPipe with and without delivery=url', async () => {
    const jsonRes = await request(server())
      .get(
        `/api/v1/me/score-exports/history?${VALID_HISTORY_QUERY}&delivery=url`,
      )
      .set('Authorization', 'Bearer test-jwt')
      .expect(200);
    expect(jsonRes.body).toEqual({
      url: 'https://export-cdn.example/exports/history-2026-12-22.jpg',
      filename: 'score-history-2026-12-22.jpg',
    });

    const redirectRes = await request(server())
      .get(`/api/v1/me/score-exports/history?${VALID_HISTORY_QUERY}`)
      .set('Authorization', 'Bearer test-jwt')
      .expect(302);
    expect(redirectRes.headers.location).toBe(
      'https://export-cdn.example/exports/history-2026-12-22.jpg',
    );

    await request(server())
      .get(
        `/api/v1/me/score-exports/history?${VALID_HISTORY_QUERY}&bogusParam=1`,
      )
      .set('Authorization', 'Bearer test-jwt')
      .expect(400);
  });

  it('supports delivery=url JSON response across best50, level, and version exports', async () => {
    for (const path of [
      '/api/v1/me/score-exports/best50?delivery=url',
      '/api/v1/me/score-exports/level?level=14&delivery=url',
      '/api/v1/me/score-exports/version?version=prism&delivery=url',
    ]) {
      const res = await request(server())
        .get(path)
        .set('Authorization', 'Bearer test-jwt')
        .expect(200);
      expect(typeof (res.body as { url?: unknown }).url).toBe('string');
      expect(typeof (res.body as { filename?: unknown }).filename).toBe(
        'string',
      );
    }
  });

  it('preserves Airmai trailing-slash compatibility and safe /me profile fields', async () => {
    await request(server()).get('/api/v1/me/').expect(401);

    const meRes = await request(server())
      .get('/api/v1/me/')
      .set('Authorization', 'Bearer test-jwt')
      .expect(200);
    expect(meRes.body).toMatchObject({
      id: 'user-1',
      friendCode: '123456789012345',
      hasDivingFishImportToken: true,
      hasLxnsImportToken: false,
      hasCabinetUserId: true,
      hasPassword: true,
      autoUpdate: true,
    });
    expect((meRes.body as Record<string, unknown>).divingFishImportToken).toBe(
      undefined,
    );

    await request(server())
      .post('/api/v1/me/dxnet-jobs/')
      .set('Authorization', 'Bearer test-jwt')
      .send({})
      .expect(201);

    await request(server())
      .post('/api/v1/auth/qr-login/')
      .send({ qrCode: 'SGWCMAID-TEST' })
      .expect(201);

    await request(server())
      .post('/api/v1/me/cabinet-score-jobs/')
      .set('Authorization', 'Bearer test-jwt')
      .send({ qrCode: 'SGWCMAID-TEST' })
      .expect(202);
  });

  it('keeps legacy /me/ocr/recognize mounted and returns 503 on /health while draining', async () => {
    await request(server())
      .post('/api/v1/me/ocr/recognize')
      .set('Authorization', 'Bearer test-jwt')
      .expect(400);

    await request(server())
      .get('/api/v1/health')
      .expect(200)
      .expect({ status: 'ok' });

    markProcessDraining();
    await request(server()).get('/api/v1/health').expect(503);
  });
});
