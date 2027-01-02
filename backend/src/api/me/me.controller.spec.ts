import type { ExecutionContext, INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Server } from 'node:http';
import request from 'supertest';

import { AuthGuard } from '../../modules/auth/guards/auth.guard';
import { AuthSessionService } from '../../modules/auth/services/auth-session.service';
import { QrLoginService } from '../../modules/auth/services/qr-login.service';
import { ProberExportService } from '../../modules/prober-export/services/prober-export.service';
import { AccountDeletionService } from '../../modules/users/services/account-deletion.service';
import { CabinetService } from '../../modules/users/services/cabinet.service';
import { UsersService } from '../../modules/users/services/users.service';
import { MeController } from './me.controller';

describe('MeController profile update routes', () => {
  let app: INestApplication;
  let userState: {
    id: string;
    friendCode: string;
    cabinetUserId: number | null;
    autoUpdate: boolean;
    divingFishImportToken: string | null;
    lxnsImportToken: string | null;
    passwordHash: string | null;
  };
  let updateMock: jest.Mock;
  let updateProviderConfigurationMock: jest.Mock;

  beforeEach(async () => {
    userState = {
      id: 'user-1',
      friendCode: '123456789012345',
      cabinetUserId: 10001,
      autoUpdate: false,
      divingFishImportToken: null,
      lxnsImportToken: null,
      passwordHash: null,
    };

    updateMock = jest.fn((_userId: string, patch: Record<string, unknown>) => {
      Object.assign(userState, patch);
      return Promise.resolve();
    });
    updateProviderConfigurationMock = jest.fn().mockResolvedValue(undefined);

    const moduleRef = await Test.createTestingModule({
      controllers: [MeController],
      providers: [
        {
          provide: UsersService,
          useValue: {
            getById: jest.fn(() => Promise.resolve({ ...userState })),
            getByIdWithPasswordHash: jest.fn(() =>
              Promise.resolve({ ...userState }),
            ),
            update: updateMock,
          },
        },
        { provide: CabinetService, useValue: {} },
        { provide: AccountDeletionService, useValue: {} },
        {
          provide: ProberExportService,
          useValue: {
            updateProviderConfiguration: updateProviderConfigurationMock,
          },
        },
        { provide: QrLoginService, useValue: {} },
        { provide: AuthSessionService, useValue: {} },
      ],
    })
      .overrideGuard(AuthGuard)
      .useValue({
        canActivate(context: ExecutionContext) {
          const req = context.switchToHttp().getRequest<{
            user?: { sub: string };
          }>();
          req.user = { sub: 'user-1' };
          return true;
        },
      })
      .compile();

    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  it.each(['put', 'patch'] as const)(
    'accepts %s /me for autoUpdate and import token updates',
    async (method) => {
      const server = app.getHttpServer() as Server;

      const autoRes = await request(server)
        [method]('/me')
        .send({ autoUpdate: true })
        .expect(200);

      expect(autoRes.body).toMatchObject({
        id: 'user-1',
        autoUpdate: true,
        hasCabinetUserId: true,
      });
      expect(updateMock).toHaveBeenCalledWith('user-1', { autoUpdate: true });

      const tokenRes = await request(server)
        [method]('/me')
        .send({ divingFishImportToken: 'df-token' })
        .expect(200);

      expect(tokenRes.body).toMatchObject({
        id: 'user-1',
        hasDivingFishImportToken: true,
      });
      expect(updateProviderConfigurationMock).toHaveBeenCalledWith({
        friendCode: '123456789012345',
        ownerUserId: 'user-1',
        resetProviders: ['divingFish'],
      });
    },
  );

  it('rejects PUT /me enabling autoUpdate without a bound cabinetUserId', async () => {
    userState.cabinetUserId = null;
    const server = app.getHttpServer() as Server;

    const res = await request(server)
      .put('/me')
      .send({ autoUpdate: true })
      .expect(400);

    expect(res.body).toMatchObject({
      message: '请先绑定二维码再开启自动更新',
    });
    expect(updateMock).not.toHaveBeenCalled();
  });
});

describe('MeController import token validation', () => {
  it('rejects non-ASCII import tokens with 400 and trims valid ASCII / clears blank tokens', async () => {
    const userState = {
      id: 'user-1',
      friendCode: '123456789012345',
      cabinetUserId: 10001,
      autoUpdate: false,
      divingFishImportToken: null as string | null,
      lxnsImportToken: null as string | null,
      passwordHash: null as string | null,
    };
    const updateMock = jest.fn(
      (_userId: string, patch: Record<string, unknown>) => {
        Object.assign(userState, patch);
        return Promise.resolve();
      },
    );
    const moduleRef = await Test.createTestingModule({
      controllers: [MeController],
      providers: [
        {
          provide: UsersService,
          useValue: {
            getById: jest.fn(() => Promise.resolve({ ...userState })),
            getByIdWithPasswordHash: jest.fn(() =>
              Promise.resolve({ ...userState }),
            ),
            update: updateMock,
          },
        },
        { provide: CabinetService, useValue: {} },
        { provide: AccountDeletionService, useValue: {} },
        {
          provide: ProberExportService,
          useValue: {
            updateProviderConfiguration: jest.fn().mockResolvedValue(undefined),
          },
        },
        { provide: QrLoginService, useValue: {} },
        { provide: AuthSessionService, useValue: {} },
      ],
    })
      .overrideGuard(AuthGuard)
      .useValue({
        canActivate(context: ExecutionContext) {
          const req = context.switchToHttp().getRequest<{
            user?: { sub: string };
          }>();
          req.user = { sub: 'user-1' };
          return true;
        },
      })
      .compile();

    const app = moduleRef.createNestApplication();
    await app.init();
    try {
      const server = app.getHttpServer() as Server;

      const badRes = await request(server)
        .patch('/me')
        .send({ lxnsImportToken: '请填写落雪Token' })
        .expect(400);
      expect((badRes.body as { message?: string }).message).toContain('ASCII');
      expect(updateMock).not.toHaveBeenCalled();

      await request(server)
        .patch('/me')
        .send({ lxnsImportToken: '  lx-ascii-123  ' })
        .expect(200);
      expect(updateMock).toHaveBeenCalledWith('user-1', {
        lxnsImportToken: 'lx-ascii-123',
      });

      await request(server)
        .patch('/me')
        .send({ divingFishImportToken: '   ' })
        .expect(200);
      expect(updateMock).toHaveBeenCalledWith('user-1', {
        divingFishImportToken: null,
      });
    } finally {
      await app.close();
    }
  });
});
