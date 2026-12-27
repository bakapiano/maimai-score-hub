import {
  BadRequestException,
  NotFoundException,
  UnauthorizedException,
  type CanActivate,
  type ExecutionContext,
  type INestApplication,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { urlencoded } from 'express';
import type { Request } from 'express';
import request from 'supertest';

import { OAuthController } from '../../api/oauth/oauth.controller';
import { createCorsOptionsDelegate } from '../../common/http/cors-policy';
import { RedisService } from '../../common/redis/redis.service';
import { AuthGuard } from '../auth/guards/auth.guard';
import { AuthService } from '../auth/services/auth.service';
import { AuthSessionService } from '../auth/services/auth-session.service';
import { JobService } from '../job/services/job.service';
import { MusicService } from '../music/services/music.service';
import { SyncService } from '../sync/services/sync.service';
import { UsersService } from '../users/services/users.service';
import { OAuthBearerGuard } from './guards/oauth-bearer.guard';
import { isValidLoopbackRedirectUri, loadOAuthClients } from './oauth.clients';
import {
  OAUTH_ACCESS_TOKEN_PREFIX,
  OAUTH_ACCESS_TOKEN_TTL_SECONDS,
  OAUTH_AUTH_CODE_TTL_SECONDS,
  OAuthService,
  computePkceS256Challenge,
} from './oauth.service';

class InMemoryRedisService {
  private readonly store = new Map<
    string,
    { raw: string; expiresAtMs: number | null }
  >();

  nowMs = Date.now();

  key(name: string): string {
    return `test:${name}`;
  }

  private readAlive(key: string): string | null {
    const entry = this.store.get(key);
    if (!entry) {
      return null;
    }
    if (entry.expiresAtMs !== null && this.nowMs >= entry.expiresAtMs) {
      this.store.delete(key);
      return null;
    }
    return entry.raw;
  }

  getJson<T>(key: string): Promise<T | null> {
    const raw = this.readAlive(key);
    return Promise.resolve(raw ? (JSON.parse(raw) as T) : null);
  }

  getDelJson<T>(key: string): Promise<T | null> {
    const raw = this.readAlive(key);
    this.store.delete(key);
    return Promise.resolve(raw ? (JSON.parse(raw) as T) : null);
  }

  setJson(
    key: string,
    value: unknown,
    options: { ttlSeconds?: number } = {},
  ): Promise<void> {
    const expiresAtMs =
      options.ttlSeconds && options.ttlSeconds > 0
        ? this.nowMs + options.ttlSeconds * 1000
        : null;
    this.store.set(key, { raw: JSON.stringify(value), expiresAtMs });
    return Promise.resolve();
  }

  advanceSeconds(seconds: number): void {
    this.nowMs += seconds * 1000;
  }

  rawKeys(): string[] {
    return Array.from(this.store.keys());
  }
}

class StubSessionAuthGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<{
      headers: Record<string, string | undefined>;
      user?: { sub: string; friendCode: string };
    }>();
    if (!req.headers.authorization?.startsWith('Bearer session-')) {
      throw new UnauthorizedException('Missing session token');
    }
    req.user = { sub: 'user-1', friendCode: '123456789012345' };
    return true;
  }
}

const VALID_VERIFIER =
  'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk_extra_entropy_12345';
const VALID_CHALLENGE = computePkceS256Challenge(VALID_VERIFIER);

const SAMPLE_USER = {
  id: 'user-1',
  _id: 'user-1',
  friendCode: '123456789012345',
  username: 'bakapiano',
  profile: {
    username: 'ｍａｉｍａｉ',
    rating: 16322,
    title: '虹',
    avatarUrl: 'https://example.com/avatar.png',
    titleColor: 'rainbow',
    ratingBgUrl: null,
    courseRankUrl: null,
    classRankUrl: null,
    awakeningCount: null,
  },
};

const SAMPLE_MUSICS = [
  {
    id: '11814',
    title: 'Test DX Song',
    type: 'DX',
    artist: 'Test Artist',
    bpm: 180,
    version: 'PRiSM',
    charts: [
      { cid: 'c0', level: '5', detailLevel: 5.0, notes: { total: 200 } },
      { cid: 'c1', level: '8', detailLevel: 8.0, notes: { total: 350 } },
      { cid: 'c2', level: '12', detailLevel: 12.4, notes: { total: 600 } },
      {
        cid: 'c3',
        level: '14+',
        detailLevel: 14.8,
        notes: { total: 1000 },
        charter: 'Test Charter',
      },
    ],
  },
  {
    id: '834',
    title: 'Test Old Song',
    type: 'SD',
    artist: 'Classic Artist',
    bpm: 150,
    version: 'maimai',
    charts: [
      { cid: 'o0', level: '4', detailLevel: 4.0, notes: { total: 150 } },
      { cid: 'o1', level: '7', detailLevel: 7.0, notes: { total: 300 } },
      { cid: 'o2', level: '11', detailLevel: 11.2, notes: { total: 500 } },
      {
        cid: 'o3',
        level: '14',
        detailLevel: 14.3,
        notes: { total: 800 },
        charter: 'Old Charter',
      },
    ],
  },
];

const SAMPLE_SCORES = [
  {
    musicId: '11814',
    cid: 'c3',
    chartIndex: 3,
    type: 'dx',
    score: '100.6423%',
    dxScore: '2920',
    fc: 'ap',
    fs: 'fsd',
    rating: 334,
    isNew: true,
  },
  {
    musicId: '834',
    cid: 'o3',
    chartIndex: 3,
    type: 'standard',
    score: '100.1200%',
    dxScore: '2200',
    fc: 'fc',
    fs: null,
    rating: 310,
    isNew: false,
  },
];

function createTestService(opts?: { activeJob?: { id: string } | null }) {
  const redis = new InMemoryRedisService();
  const usersService = { getById: jest.fn().mockResolvedValue(SAMPLE_USER) };
  const syncService = {
    getLatestWithScores: jest.fn().mockResolvedValue({ scores: SAMPLE_SCORES }),
    hasSync: jest.fn().mockResolvedValue(true),
  };
  const musicService = { findAll: jest.fn().mockResolvedValue(SAMPLE_MUSICS) };
  const jobService = {
    getActiveUpdateScoreByFriendCode: jest
      .fn()
      .mockResolvedValue(opts?.activeJob ?? null),
  };

  const service = new OAuthService(
    redis as unknown as RedisService,
    usersService as unknown as UsersService,
    syncService as unknown as SyncService,
    musicService as unknown as MusicService,
    jobService as unknown as JobService,
  );
  return { redis, usersService, syncService, musicService, jobService, service };
}

async function createOAuthTestApp(): Promise<{
  app: INestApplication;
  redis: InMemoryRedisService;
}> {
  const redis = new InMemoryRedisService();
  const moduleRef = await Test.createTestingModule({
    controllers: [OAuthController],
    providers: [
      OAuthService,
      OAuthBearerGuard,
      { provide: RedisService, useValue: redis },
      {
        provide: UsersService,
        useValue: { getById: jest.fn().mockResolvedValue(SAMPLE_USER) },
      },
      {
        provide: SyncService,
        useValue: {
          getLatestWithScores: jest
            .fn()
            .mockResolvedValue({ scores: SAMPLE_SCORES }),
          hasSync: jest.fn().mockResolvedValue(true),
        },
      },
      {
        provide: JobService,
        useValue: {
          getActiveUpdateScoreByFriendCode: jest.fn().mockResolvedValue(null),
        },
      },
      {
        provide: MusicService,
        useValue: { findAll: jest.fn().mockResolvedValue(SAMPLE_MUSICS) },
      },
      { provide: AuthService, useValue: { verifyToken: jest.fn() } },
      { provide: AuthSessionService, useValue: {} },
    ],
  })
    .overrideGuard(AuthGuard)
    .useClass(StubSessionAuthGuard)
    .compile();

  const app = moduleRef.createNestApplication();
  app.use(urlencoded({ extended: true }));
  app.enableCors(
    createCorsOptionsDelegate(['https://maiscorehub.bakapiano.com']),
  );
  app.setGlobalPrefix('api/v1');
  await app.init();
  return { app, redis };
}

describe('OAuthService PKCE S256 & Redirect Validation', () => {
  it('validates RFC 8252 loopback redirect URIs strictly', () => {
    expect(isValidLoopbackRedirectUri('http://127.0.0.1:5173/')).toBe(true);
    expect(
      isValidLoopbackRedirectUri('http://127.0.0.1:41234/oauth/callback'),
    ).toBe(true);
    expect(
      isValidLoopbackRedirectUri('http://localhost:5173/oauth/callback'),
    ).toBe(true);

    expect(isValidLoopbackRedirectUri('http://127.0.0.1/callback')).toBe(false);
    expect(isValidLoopbackRedirectUri('https://127.0.0.1:5173/')).toBe(false);
    expect(isValidLoopbackRedirectUri('http://127.0.0.1:99999/')).toBe(false);
    expect(isValidLoopbackRedirectUri('http://evil.com:5173/')).toBe(false);
    expect(isValidLoopbackRedirectUri('http://user:pass@127.0.0.1:5173/')).toBe(
      false,
    );
    expect(isValidLoopbackRedirectUri('http://127.0.0.1:5173/#frag')).toBe(
      false,
    );
  });

  it('completes full PKCE S256 flow and stores hashed keys in Redis', async () => {
    const { redis, service } = createTestService();
    const authResult = await service.createAuthorizationCode('user-1', {
      client_id: 'b50-studio',
      redirect_uri: 'https://b50.bakapiano.com/oauth/callback',
      response_type: 'code',
      scope: 'scores:read profile:read',
      code_challenge: VALID_CHALLENGE,
      code_challenge_method: 'S256',
      state: 'csrf-state-123',
    });

    const redirect = new URL(authResult.redirectUrl);
    expect(redirect.searchParams.get('code')).toBe(authResult.code);
    expect(redirect.searchParams.get('state')).toBe('csrf-state-123');
    expect(redis.rawKeys().every((k) => !k.includes(authResult.code))).toBe(
      true,
    );

    const tokenRes = await service.exchangeAuthorizationCode({
      grant_type: 'authorization_code',
      code: authResult.code,
      redirect_uri: 'https://b50.bakapiano.com/oauth/callback',
      client_id: 'b50-studio',
      code_verifier: VALID_VERIFIER,
    });

    expect(tokenRes.token_type).toBe('Bearer');
    expect(tokenRes.expires_in).toBe(OAUTH_ACCESS_TOKEN_TTL_SECONDS);
    expect(tokenRes.access_token.startsWith(OAUTH_ACCESS_TOKEN_PREFIX)).toBe(
      true,
    );
    expect(
      redis.rawKeys().every((k) => !k.includes(tokenRes.access_token)),
    ).toBe(true);

    const verified = await service.verifyAccessToken(tokenRes.access_token);
    expect(verified).toMatchObject({
      userId: 'user-1',
      friendCode: '123456789012345',
      clientId: 'b50-studio',
      scopes: ['scores:read', 'profile:read'],
    });
  });

  it('rejects single-use code replay on second exchange attempt', async () => {
    const { service } = createTestService();
    const authResult = await service.createAuthorizationCode('user-1', {
      client_id: 'b50-studio',
      redirect_uri: 'https://b50.bakapiano.com/',
      response_type: 'code',
      scope: 'scores:read',
      code_challenge: VALID_CHALLENGE,
      code_challenge_method: 'S256',
    });

    await service.exchangeAuthorizationCode({
      grant_type: 'authorization_code',
      code: authResult.code,
      redirect_uri: 'https://b50.bakapiano.com/',
      client_id: 'b50-studio',
      code_verifier: VALID_VERIFIER,
    });

    await expect(
      service.exchangeAuthorizationCode({
        grant_type: 'authorization_code',
        code: authResult.code,
        redirect_uri: 'https://b50.bakapiano.com/',
        client_id: 'b50-studio',
        code_verifier: VALID_VERIFIER,
      }),
    ).rejects.toThrow(BadRequestException);
  });
});

describe('OAuthService Failure & Edge Cases', () => {
  it('rejects invalid PKCE code_verifier and burns the code atomically', async () => {
    const { service } = createTestService();
    const authResult = await service.createAuthorizationCode('user-1', {
      client_id: 'b50-studio',
      redirect_uri: 'https://b50.bakapiano.com/',
      response_type: 'code',
      scope: 'scores:read',
      code_challenge: VALID_CHALLENGE,
      code_challenge_method: 'S256',
    });

    await expect(
      service.exchangeAuthorizationCode({
        grant_type: 'authorization_code',
        code: authResult.code,
        redirect_uri: 'https://b50.bakapiano.com/',
        client_id: 'b50-studio',
        code_verifier:
          'WRONG_verifier_value_with_valid_length_43_chars_minimum_99999',
      }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      service.exchangeAuthorizationCode({
        grant_type: 'authorization_code',
        code: authResult.code,
        redirect_uri: 'https://b50.bakapiano.com/',
        client_id: 'b50-studio',
        code_verifier: VALID_VERIFIER,
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('rejects expired authorization codes after 60s TTL', async () => {
    const { redis, service } = createTestService();
    const authResult = await service.createAuthorizationCode('user-1', {
      client_id: 'b50-studio',
      redirect_uri: 'https://b50.bakapiano.com/',
      response_type: 'code',
      scope: 'scores:read',
      code_challenge: VALID_CHALLENGE,
      code_challenge_method: 'S256',
    });

    redis.advanceSeconds(OAUTH_AUTH_CODE_TTL_SECONDS + 1);

    await expect(
      service.exchangeAuthorizationCode({
        grant_type: 'authorization_code',
        code: authResult.code,
        redirect_uri: 'https://b50.bakapiano.com/',
        client_id: 'b50-studio',
        code_verifier: VALID_VERIFIER,
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('rejects redirect_uri mismatch including loopback port mismatch', async () => {
    const { service } = createTestService();
    const authResult = await service.createAuthorizationCode('user-1', {
      client_id: 'b50-studio',
      redirect_uri: 'http://127.0.0.1:5173/oauth/callback',
      response_type: 'code',
      scope: 'scores:read',
      code_challenge: VALID_CHALLENGE,
      code_challenge_method: 'S256',
    });

    await expect(
      service.exchangeAuthorizationCode({
        grant_type: 'authorization_code',
        code: authResult.code,
        redirect_uri: 'http://127.0.0.1:5174/oauth/callback',
        client_id: 'b50-studio',
        code_verifier: VALID_VERIFIER,
      }),
    ).rejects.toThrow(BadRequestException);
  });
});

describe('OAuthService Client & Empty Sync Edge Cases', () => {
  it('rejects invalid client, disallowed redirect_uri, plain PKCE, and unknown scopes', async () => {
    const { service } = createTestService();
    expect(() =>
      service.validateClientForConsent({
        clientId: 'unknown-app',
        redirectUri: 'https://b50.bakapiano.com/',
      }),
    ).toThrow(BadRequestException);

    expect(() =>
      service.validateClientForConsent({
        clientId: 'b50-studio',
        redirectUri: 'https://evil.example/callback',
      }),
    ).toThrow(BadRequestException);

    expect(() =>
      service.validateClientForConsent({
        clientId: 'b50-studio',
        redirectUri: 'https://b50.bakapiano.com/',
        scope: 'scores:read admin:write',
      }),
    ).toThrow(BadRequestException);

    await expect(
      service.createAuthorizationCode('user-1', {
        client_id: 'b50-studio',
        redirect_uri: 'https://b50.bakapiano.com/',
        response_type: 'code',
        scope: 'scores:read',
        code_challenge: VALID_CHALLENGE,
        code_challenge_method: 'plain',
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('supports optional env override and graceful empty sync B50', async () => {
    const clients = loadOAuthClients({
      OAUTH_EXTRA_CLIENTS_JSON: JSON.stringify([
        {
          clientId: 'custom-tool',
          name: 'Custom Tool',
          description: 'Third-party test app',
          allowedScopes: ['profile:read'],
          redirectUris: ['https://tool.example/cb'],
          allowLoopbackRedirect: false,
        },
      ]),
    });
    expect(clients.some((c) => c.clientId === 'custom-tool')).toBe(true);

    const { service, syncService } = createTestService();
    syncService.getLatestWithScores.mockRejectedValueOnce(
      new NotFoundException('No sync found'),
    );
    const res = await service.getB50({
      userId: 'user-1',
      friendCode: '123456789012345',
      clientId: 'b50-studio',
      scope: 'scores:read',
      scopes: ['scores:read'],
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    });
    expect(res.b35).toEqual([]);
    expect(res.b15).toEqual([]);
    expect(res.syncStatus).toBe('never_synced');
    expect(res.user.rating).toBe(16322);
  });

  it('reports syncStatus=syncing when an update_score job is active and idle when scores exist', async () => {
    const { service, syncService, jobService } = createTestService({
      activeJob: { id: 'job-in-flight' },
    });
    syncService.getLatestWithScores.mockRejectedValueOnce(
      new NotFoundException('No sync yet'),
    );
    syncService.hasSync.mockResolvedValueOnce(false);

    const syncingB50 = await service.getB50({
      userId: 'user-1',
      friendCode: '123456789012345',
      clientId: 'b50-studio',
      scope: 'scores:read',
      scopes: ['scores:read'],
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    });
    expect(syncingB50.syncStatus).toBe('syncing');

    const syncingStatus = await service.getSyncStatusForUser('user-1');
    expect(syncingStatus).toEqual({ hasScores: false, syncStatus: 'syncing' });

    jobService.getActiveUpdateScoreByFriendCode.mockResolvedValue(null);
    syncService.hasSync.mockResolvedValueOnce(true);
    const idleStatus = await service.getSyncStatusForUser('user-1');
    expect(idleStatus).toEqual({ hasScores: true, syncStatus: 'idle' });
  });
});

describe('OAuth HTTP pipeline & CORS policy', () => {
  let app: INestApplication;
  const server = () => app.getHttpServer() as Parameters<typeof request>[0];

  beforeAll(async () => {
    ({ app } = await createOAuthTestApp());
  });

  afterAll(async () => {
    await app.close();
  });

  it('handles consent lookup, authorize, form-urlencoded token exchange, /b50, and /userinfo', async () => {
    const clientRes = await request(server())
      .get('/api/v1/oauth/clients/b50-studio')
      .query({
        redirect_uri: 'http://127.0.0.1:45678/callback',
        scope: 'scores:read profile:read',
      })
      .expect(200);
    expect(clientRes.body).toMatchObject({
      clientId: 'b50-studio',
      name: 'B50 Studio',
    });

    await request(server())
      .post('/api/v1/oauth/authorize')
      .send({ client_id: 'b50-studio' })
      .expect(401);

    const authRes = await request(server())
      .post('/api/v1/oauth/authorize')
      .set('Authorization', 'Bearer session-jwt')
      .send({
        client_id: 'b50-studio',
        redirect_uri: 'http://127.0.0.1:45678/callback',
        response_type: 'code',
        scope: 'scores:read profile:read',
        code_challenge: VALID_CHALLENGE,
        code_challenge_method: 'S256',
        state: 'st-1',
      })
      .expect(200);

    const tokenRes = await request(server())
      .post('/api/v1/oauth/token')
      .set('Origin', 'https://b50.bakapiano.com')
      .type('form')
      .send({
        grant_type: 'authorization_code',
        code: (authRes.body as { code: string }).code,
        redirect_uri: 'http://127.0.0.1:45678/callback',
        client_id: 'b50-studio',
        code_verifier: VALID_VERIFIER,
      })
      .expect(200);

    expect(tokenRes.headers['cache-control']).toBe('no-store');
    expect(tokenRes.headers['access-control-allow-origin']).toBe(
      'https://b50.bakapiano.com',
    );
    const accessToken = (tokenRes.body as { access_token: string })
      .access_token;

    const syncStatusRes = await request(server())
      .get('/api/v1/oauth/sync-status')
      .set('Authorization', 'Bearer session-jwt')
      .expect(200);
    expect(syncStatusRes.headers['cache-control']).toBe('no-store');
    expect(syncStatusRes.body).toEqual({
      hasScores: true,
      syncStatus: 'idle',
    });

    const b50Res = await request(server())
      .get('/api/v1/oauth/b50')
      .set('Origin', 'https://bakapiano.github.io')
      .set('Authorization', `Bearer ${accessToken}`)
      .expect(200);
    expect(b50Res.headers['access-control-allow-origin']).toBe(
      'https://bakapiano.github.io',
    );
    expect(b50Res.body).toMatchObject({
      user: {
        sub: 'user-1',
        friendCode: '123456789012345',
        rating: 644,
        b35Sum: 310,
        b15Sum: 334,
      },
      b15: [
        {
          musicId: '11814',
          ds: 14.8,
          dxStars: 5,
          rank: 'sssp',
          rankLabel: 'SSS+',
        },
      ],
      b35: [
        { musicId: '834', ds: 14.3, dxStars: 2, rank: 'sss', rankLabel: 'SSS' },
      ],
    });

    const userinfoRes = await request(server())
      .get('/api/v1/oauth/userinfo')
      .set('Origin', 'http://127.0.0.1:5173')
      .set('Authorization', `Bearer ${accessToken}`)
      .expect(200);
    expect(userinfoRes.body).toEqual({
      sub: 'user-1',
      username: 'bakapiano',
      displayName: 'ｍａｉｍａｉ',
      friendCode: '123456789012345',
      rating: 16322,
    });
  });
});

describe('OAuth HTTP Scope & Auth Guards', () => {
  let app: INestApplication;
  const server = () => app.getHttpServer() as Parameters<typeof request>[0];

  beforeAll(async () => {
    ({ app } = await createOAuthTestApp());
  });

  afterAll(async () => {
    await app.close();
  });

  it('enforces OAuth scope guard on /b50 and rejects missing/invalid tokens', async () => {
    const authRes = await request(server())
      .post('/api/v1/oauth/authorize')
      .set('Authorization', 'Bearer session-jwt')
      .send({
        client_id: 'b50-studio',
        redirect_uri: 'https://b50.bakapiano.com/',
        response_type: 'code',
        scope: 'profile:read',
        code_challenge: VALID_CHALLENGE,
        code_challenge_method: 'S256',
      })
      .expect(200);

    const tokenRes = await request(server())
      .post('/api/v1/oauth/token')
      .send({
        grant_type: 'authorization_code',
        code: (authRes.body as { code: string }).code,
        redirect_uri: 'https://b50.bakapiano.com/',
        client_id: 'b50-studio',
        code_verifier: VALID_VERIFIER,
      })
      .expect(200);
    const profileOnlyToken = (tokenRes.body as { access_token: string })
      .access_token;

    await request(server())
      .get('/api/v1/oauth/userinfo')
      .set('Authorization', `Bearer ${profileOnlyToken}`)
      .expect(200);
    await request(server())
      .get('/api/v1/oauth/b50')
      .set('Authorization', `Bearer ${profileOnlyToken}`)
      .expect(403);
    await request(server()).get('/api/v1/oauth/b50').expect(401);
    await request(server())
      .get('/api/v1/oauth/b50')
      .set('Authorization', 'Bearer invalid-token')
      .expect(401);
  });
});

describe('OAuth CORS Policy', () => {
  it('keeps strict CORS for non-OAuth routes while allowing OAuth web & loopback origins', async () => {
    const delegate = createCorsOptionsDelegate([
      'https://maiscorehub.bakapiano.com',
    ]);

    const check = (url: string, origin: string) =>
      new Promise<{ err: Error | null; allowed: boolean }>((resolve) => {
        delegate(
          { originalUrl: url, url, headers: { origin } } as unknown as Request,
          (err, opts) => {
            resolve({ err, allowed: Boolean(opts?.origin) });
          },
        );
      });

    expect(
      await check('/api/v1/oauth/b50', 'https://b50.bakapiano.com'),
    ).toEqual({ err: null, allowed: true });
    expect(
      await check('/api/v1/oauth/token', 'https://bakapiano.github.io'),
    ).toEqual({ err: null, allowed: true });
    expect(
      await check('/api/v1/oauth/userinfo', 'http://localhost:5173'),
    ).toEqual({ err: null, allowed: true });

    const evilOAuth = await check('/api/v1/oauth/b50', 'https://evil.example');
    expect(evilOAuth.err).toBeInstanceOf(Error);
    expect(evilOAuth.allowed).toBe(false);

    const b50OnMain = await check('/api/v1/me', 'https://b50.bakapiano.com');
    expect(b50OnMain.err).toBeInstanceOf(Error);
    expect(b50OnMain.allowed).toBe(false);

    expect(
      await check('/api/v1/me', 'https://maiscorehub.bakapiano.com'),
    ).toEqual({ err: null, allowed: true });
  });

  it('allows credential-less wildcard CORS on public catalog cover assets for canvas consumers', async () => {
    const delegate = createCorsOptionsDelegate([
      'https://maiscorehub.bakapiano.com',
    ]);

    const inspect = (url: string, origin: string) =>
      new Promise<{ err: Error | null; origin?: unknown; credentials?: unknown }>((resolve) => {
        delegate(
          { originalUrl: url, url, headers: { origin } } as unknown as Request,
          (err, opts) => {
            resolve({ err, origin: opts?.origin, credentials: opts?.credentials });
          },
        );
      });

    expect(
      await inspect('/api/v1/catalog/covers/11814?format=webp', 'https://b50.bakapiano.com'),
    ).toEqual({ err: null, origin: '*', credentials: false });
    expect(
      await inspect('/api/v1/catalog/covers/834?format=webp&size=thumb', 'http://127.0.0.1:5173'),
    ).toEqual({ err: null, origin: '*', credentials: false });

    const nonCover = await inspect('/api/v1/catalog/songs', 'https://b50.bakapiano.com');
    expect(nonCover.err).toBeInstanceOf(Error);
    expect(nonCover.origin).toBe(false);
  });
});
