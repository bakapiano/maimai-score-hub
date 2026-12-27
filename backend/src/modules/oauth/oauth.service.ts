import {
  BadRequestException,
  Injectable,
  NotFoundException,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

import type { ChartPayload } from '../../common/pg/schema';
import {
  getRankByAchievement,
  normalizeAchievement,
} from '../../common/rating';
import { RedisService } from '../../common/redis/redis.service';
import { JobService } from '../job/services/job.service';
import { MusicService } from '../music/services/music.service';
import { buildRatingSummary } from '../score-export/score-export.buckets';
import {
  dxStarForScore,
  getDxScoreMax,
  parseDxScore,
} from '../score-export/services/score-export.helpers';
import type { MusicRow } from '../score-export/score-export.types';
import { SyncService } from '../sync/services/sync.service';
import type { SyncScore } from '../sync/sync.types';
import { UsersService } from '../users/services/users.service';
import { isAllowedRedirectUri, loadOAuthClients } from './oauth.clients';
import {
  OAUTH_SCOPE_DESCRIPTORS,
  type OAuthAccessTokenRecord,
  type OAuthAuthorizationCodeRecord,
  type OAuthAuthorizeInput,
  type OAuthAuthorizeResult,
  type OAuthB50Entry,
  type OAuthB50Response,
  type OAuthClientDefinition,
  type OAuthPublicClientInfo,
  type OAuthScope,
  type OAuthSyncStatus,
  type OAuthSyncStatusResponse,
  type OAuthTokenRequestInput,
  type OAuthTokenResponse,
  type OAuthUserInfoResponse,
} from './oauth.types';

export const OAUTH_AUTH_CODE_TTL_SECONDS = 60;
export const OAUTH_ACCESS_TOKEN_TTL_SECONDS = 3600;
export const OAUTH_ACCESS_TOKEN_PREFIX = 'msh_oa_';

/** RFC 7636 §4.1 code_verifier: 43-128 unreserved ASCII characters. */
const PKCE_CODE_VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;
/** RFC 7636 §4.2 S256 base64url code_challenge (43 chars for SHA-256). */
const PKCE_CODE_CHALLENGE_RE = /^[A-Za-z0-9_-]{43,128}$/;

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function computePkceS256Challenge(codeVerifier: string): string {
  return createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');
}

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

function oauthError(
  error: string,
  errorDescription: string,
): BadRequestException {
  return new BadRequestException({
    error,
    error_description: errorDescription,
  });
}

function toRankKey(rankTitle: string): string {
  return rankTitle.toLowerCase().replace(/\+/g, 'p');
}

@Injectable()
export class OAuthService {
  private readonly clients: Map<string, OAuthClientDefinition>;

  constructor(
    private readonly redis: RedisService,
    private readonly users: UsersService,
    private readonly syncs: SyncService,
    private readonly musicService: MusicService,
    @Optional() private readonly jobs?: JobService,
  ) {
    this.clients = new Map(
      loadOAuthClients().map((client) => [client.clientId, client]),
    );
  }

  private authCodeRedisKey(code: string): string {
    return this.redis.key(`oauth:code:v1:${sha256Hex(code)}`);
  }

  private accessTokenRedisKey(token: string): string {
    return this.redis.key(`oauth:token:v1:${sha256Hex(token)}`);
  }

  private resolveClient(clientId: string | undefined): OAuthClientDefinition {
    const trimmed = typeof clientId === 'string' ? clientId.trim() : '';
    const client = trimmed ? this.clients.get(trimmed) : undefined;
    if (!client) {
      throw oauthError('invalid_client', '未注册的 OAuth 客户端');
    }
    return client;
  }

  private resolveScopes(
    client: OAuthClientDefinition,
    rawScope?: string,
  ): OAuthScope[] {
    const trimmed = typeof rawScope === 'string' ? rawScope.trim() : '';
    if (!trimmed) {
      return [...client.allowedScopes];
    }

    const requested = Array.from(
      new Set(
        trimmed
          .split(/\s+/)
          .map((item) => item.trim())
          .filter(Boolean),
      ),
    );
    if (!requested.length) {
      return [...client.allowedScopes];
    }

    const allowed = new Set<string>(client.allowedScopes);
    for (const scope of requested) {
      if (!allowed.has(scope)) {
        throw oauthError('invalid_scope', `不支持的权限范围: ${scope}`);
      }
    }
    return requested as OAuthScope[];
  }

  validateClientForConsent(input: {
    clientId: string;
    redirectUri?: string;
    scope?: string;
  }): OAuthPublicClientInfo {
    const client = this.resolveClient(input.clientId);
    const redirectUri =
      typeof input.redirectUri === 'string' ? input.redirectUri.trim() : '';
    if (!redirectUri || !isAllowedRedirectUri(client, redirectUri)) {
      throw oauthError(
        'invalid_request',
        'redirect_uri 不在允许的回调地址列表中',
      );
    }
    const scopes = this.resolveScopes(client, input.scope);
    return {
      clientId: client.clientId,
      name: client.name,
      description: client.description,
      ...(client.homepageUrl ? { homepageUrl: client.homepageUrl } : {}),
      redirectUri,
      scopes: scopes.map((scope) => OAUTH_SCOPE_DESCRIPTORS[scope]),
    };
  }

  async createAuthorizationCode(
    userId: string,
    input: OAuthAuthorizeInput,
  ): Promise<OAuthAuthorizeResult> {
    const client = this.resolveClient(input.client_id);

    if (input.response_type !== 'code') {
      throw oauthError(
        'unsupported_response_type',
        '仅支持 response_type=code',
      );
    }

    const redirectUri =
      typeof input.redirect_uri === 'string' ? input.redirect_uri.trim() : '';
    if (!redirectUri || !isAllowedRedirectUri(client, redirectUri)) {
      throw oauthError('invalid_request', 'redirect_uri 无效或未获许可');
    }

    const codeChallengeMethod =
      typeof input.code_challenge_method === 'string'
        ? input.code_challenge_method.trim()
        : '';
    if (codeChallengeMethod !== 'S256') {
      throw oauthError(
        'invalid_request',
        '必须使用 PKCE code_challenge_method=S256',
      );
    }

    const codeChallenge =
      typeof input.code_challenge === 'string'
        ? input.code_challenge.trim()
        : '';
    if (!PKCE_CODE_CHALLENGE_RE.test(codeChallenge)) {
      throw oauthError('invalid_request', 'code_challenge 格式无效');
    }

    const scopes = this.resolveScopes(client, input.scope);
    const scope = scopes.join(' ');
    const state =
      typeof input.state === 'string' && input.state.length > 0
        ? input.state
        : null;
    if (state && state.length > 512) {
      throw oauthError('invalid_request', 'state 参数过长');
    }

    const user = await this.users.getById(userId);
    const code = randomBytes(32).toString('base64url');
    const record: OAuthAuthorizationCodeRecord = {
      userId: user.id,
      friendCode: user.friendCode,
      clientId: client.clientId,
      redirectUri,
      scope,
      scopes,
      codeChallenge,
      codeChallengeMethod: 'S256',
      createdAt: new Date().toISOString(),
    };

    await this.redis.setJson(this.authCodeRedisKey(code), record, {
      ttlSeconds: OAUTH_AUTH_CODE_TTL_SECONDS,
    });

    const targetUrl = new URL(redirectUri);
    targetUrl.searchParams.set('code', code);
    if (state !== null) {
      targetUrl.searchParams.set('state', state);
    }

    return {
      code,
      state,
      redirectUrl: targetUrl.toString(),
    };
  }

  async exchangeAuthorizationCode(
    input: OAuthTokenRequestInput,
  ): Promise<OAuthTokenResponse> {
    if (input.grant_type !== 'authorization_code') {
      throw oauthError(
        'unsupported_grant_type',
        '仅支持 grant_type=authorization_code',
      );
    }

    const clientId =
      typeof input.client_id === 'string' ? input.client_id.trim() : '';
    const client = this.resolveClient(clientId);

    const code = typeof input.code === 'string' ? input.code.trim() : '';
    if (!code) {
      throw oauthError('invalid_request', '缺少授权码 code');
    }

    const redirectUri =
      typeof input.redirect_uri === 'string' ? input.redirect_uri.trim() : '';
    if (!redirectUri) {
      throw oauthError('invalid_request', '缺少 redirect_uri');
    }

    const codeVerifier =
      typeof input.code_verifier === 'string' ? input.code_verifier.trim() : '';
    if (!PKCE_CODE_VERIFIER_RE.test(codeVerifier)) {
      throw oauthError('invalid_grant', 'PKCE code_verifier 格式无效');
    }

    // Atomically consume the single-use authorization code before checking
    // bindings so replays or brute-force retries cannot reuse a code.
    const record = await this.redis.getDelJson<OAuthAuthorizationCodeRecord>(
      this.authCodeRedisKey(code),
    );
    if (!record) {
      throw oauthError('invalid_grant', '授权码无效、已过期或已被使用');
    }

    if (record.clientId !== client.clientId) {
      throw oauthError('invalid_grant', 'client_id 与授权码不匹配');
    }

    if (record.redirectUri !== redirectUri) {
      throw oauthError('invalid_grant', 'redirect_uri 与授权码不匹配');
    }

    const computedChallenge = computePkceS256Challenge(codeVerifier);
    if (!constantTimeEquals(computedChallenge, record.codeChallenge)) {
      throw oauthError('invalid_grant', 'PKCE code_verifier 校验失败');
    }

    const accessToken = `${OAUTH_ACCESS_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
    const issuedAtMs = Date.now();
    const tokenRecord: OAuthAccessTokenRecord = {
      userId: record.userId,
      friendCode: record.friendCode,
      clientId: record.clientId,
      scope: record.scope,
      scopes: record.scopes,
      issuedAt: new Date(issuedAtMs).toISOString(),
      expiresAt: new Date(
        issuedAtMs + OAUTH_ACCESS_TOKEN_TTL_SECONDS * 1000,
      ).toISOString(),
    };

    await this.redis.setJson(
      this.accessTokenRedisKey(accessToken),
      tokenRecord,
      {
        ttlSeconds: OAUTH_ACCESS_TOKEN_TTL_SECONDS,
      },
    );

    return {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: OAUTH_ACCESS_TOKEN_TTL_SECONDS,
      scope: record.scope,
    };
  }

  async verifyAccessToken(
    rawToken: string,
  ): Promise<OAuthAccessTokenRecord | null> {
    const token = typeof rawToken === 'string' ? rawToken.trim() : '';
    if (!token || !token.startsWith(OAUTH_ACCESS_TOKEN_PREFIX)) {
      return null;
    }
    return this.redis.getJson<OAuthAccessTokenRecord>(
      this.accessTokenRedisKey(token),
    );
  }

  private resolveProfileRating(
    user: Awaited<ReturnType<UsersService['getById']>>,
  ): number {
    const raw = user.profile?.rating;
    return typeof raw === 'number' && Number.isFinite(raw)
      ? Math.round(raw)
      : 0;
  }

  private resolveDisplayName(
    user: Awaited<ReturnType<UsersService['getById']>>,
  ): string {
    return user.profile?.username || user.username || user.friendCode;
  }

  async getUserInfo(
    token: OAuthAccessTokenRecord,
  ): Promise<OAuthUserInfoResponse> {
    const user = await this.loadUserOrUnauthorized(token.userId);
    let rating = this.resolveProfileRating(user);

    if (rating === 0) {
      const computed = await this.computeB50RatingFallback(user.friendCode);
      if (computed > 0) {
        rating = computed;
      }
    }

    return {
      sub: user.id,
      username: user.username ?? null,
      displayName: this.resolveDisplayName(user),
      friendCode: user.friendCode,
      rating,
    };
  }

  async getSyncStatusForUser(userId: string): Promise<OAuthSyncStatusResponse> {
    const user = await this.loadUserOrUnauthorized(userId);
    const hasScores = await this.checkHasScores(user.friendCode);
    const syncStatus = await this.resolveSyncStatus(user.friendCode, hasScores);
    return { hasScores, syncStatus };
  }

  async getB50(token: OAuthAccessTokenRecord): Promise<OAuthB50Response> {
    const user = await this.loadUserOrUnauthorized(token.userId);

    const [syncResult, musics] = await Promise.all([
      this.loadLatestScoresOrEmpty(user.friendCode),
      this.musicService.findAll() as Promise<MusicRow[]>,
    ]);

    const { musicMap, chartMap } = this.buildCatalogMaps(musics);
    const summary = buildRatingSummary(syncResult, musicMap);

    const oldTop = summary ? summary.oldTop : [];
    const newTop = summary ? summary.newTop : [];
    const b35 = oldTop.map((score) =>
      this.toOAuthB50Entry(score, musicMap, chartMap),
    );
    const b15 = newTop.map((score) =>
      this.toOAuthB50Entry(score, musicMap, chartMap),
    );

    const hasScores = b35.length + b15.length > 0;
    const syncStatus = await this.resolveSyncStatus(user.friendCode, hasScores);

    const b35Sum = Math.round(summary ? summary.oldSum : 0);
    const b15Sum = Math.round(summary ? summary.newSum : 0);
    const totalSum = Math.round(summary ? summary.totalSum : 0);
    const profileRating = this.resolveProfileRating(user);

    return {
      generatedAt: new Date().toISOString(),
      syncStatus,
      user: {
        sub: user.id,
        username: user.username ?? null,
        displayName: this.resolveDisplayName(user),
        friendCode: user.friendCode,
        title: user.profile?.title ?? null,
        avatarUrl: user.profile?.avatarUrl ?? null,
        rating: totalSum > 0 ? totalSum : profileRating,
        b35Sum,
        b15Sum,
      },
      b35,
      b15,
    };
  }

  private async checkHasScores(friendCode: string): Promise<boolean> {
    try {
      if (typeof this.syncs.hasSync === 'function') {
        return await this.syncs.hasSync(friendCode);
      }
      const scores = await this.loadLatestScoresOrEmpty(friendCode);
      return scores.length > 0;
    } catch {
      return false;
    }
  }

  private async resolveSyncStatus(
    friendCode: string,
    hasScores: boolean,
  ): Promise<OAuthSyncStatus> {
    try {
      if (typeof this.jobs?.getActiveUpdateScoreByFriendCode === 'function') {
        const active =
          await this.jobs.getActiveUpdateScoreByFriendCode(friendCode);
        if (active) {
          return 'syncing';
        }
      }
    } catch {
      // Never fail OAuth B50/consent reads on transient job queue lookup errors.
    }
    return hasScores ? 'idle' : 'never_synced';
  }

  private async loadUserOrUnauthorized(userId: string) {
    try {
      return await this.users.getById(userId);
    } catch {
      throw new UnauthorizedException('授权对应的账号已不存在');
    }
  }

  private async loadLatestScoresOrEmpty(
    friendCode: string,
  ): Promise<SyncScore[]> {
    try {
      const sync = await this.syncs.getLatestWithScores(friendCode);
      return Array.isArray(sync.scores) ? sync.scores : [];
    } catch (err) {
      if (err instanceof NotFoundException) {
        return [];
      }
      throw err;
    }
  }

  private async computeB50RatingFallback(friendCode: string): Promise<number> {
    try {
      const [scores, musics] = await Promise.all([
        this.loadLatestScoresOrEmpty(friendCode),
        this.musicService.findAll() as Promise<MusicRow[]>,
      ]);
      if (!scores.length) {
        return 0;
      }
      const { musicMap } = this.buildCatalogMaps(musics);
      return Math.round(buildRatingSummary(scores, musicMap)?.totalSum ?? 0);
    } catch {
      return 0;
    }
  }

  private buildCatalogMaps(musics: MusicRow[]): {
    musicMap: Map<string, MusicRow>;
    chartMap: Map<string, ChartPayload>;
  } {
    const musicMap = new Map<string, MusicRow>();
    const chartMap = new Map<string, ChartPayload>();
    for (const music of musics) {
      musicMap.set(music.id, music);
      for (const chart of music.charts ?? []) {
        if (typeof chart.cid === 'string') {
          chartMap.set(chart.cid, chart);
        }
      }
    }
    return { musicMap, chartMap };
  }

  private resolveChart(
    score: SyncScore,
    music: MusicRow | undefined,
    chartMap: Map<string, ChartPayload>,
  ): ChartPayload | undefined {
    const byCid =
      typeof score.cid === 'string' ? chartMap.get(score.cid) : undefined;
    return byCid ?? music?.charts?.[score.chartIndex];
  }

  private extractMusicMeta(music: MusicRow | undefined) {
    return {
      title: music?.title ?? 'Unknown Title',
      artist: music?.artist ?? '',
      bpm: music?.bpm ?? null,
      version: music?.version ?? '',
    };
  }

  private extractChartMeta(chart: ChartPayload | undefined) {
    return {
      level: chart?.level ?? '',
      ds: typeof chart?.detailLevel === 'number' ? chart.detailLevel : null,
      charter: chart?.charter ?? '',
    };
  }

  private toOAuthB50Entry(
    score: SyncScore,
    musicMap: Map<string, MusicRow>,
    chartMap: Map<string, ChartPayload>,
  ): OAuthB50Entry {
    const music = musicMap.get(score.musicId);
    const chart = this.resolveChart(score, music, chartMap);
    const achievement = normalizeAchievement(score.score);
    const rankDef =
      achievement !== null ? getRankByAchievement(achievement) : null;
    const dxScoreNum = parseDxScore(score.dxScore);
    const dxMax = getDxScoreMax(chart);

    return {
      musicId: score.musicId,
      chartIndex: score.chartIndex,
      type: score.type,
      ...this.extractMusicMeta(music),
      ...this.extractChartMeta(chart),
      score: score.score ?? null,
      achievement,
      dxScore: dxScoreNum,
      dxMax,
      dxStars: dxStarForScore(dxScoreNum, dxMax),
      rating: typeof score.rating === 'number' ? Math.round(score.rating) : 0,
      fc: score.fc ?? null,
      fs: score.fs ?? null,
      rank: rankDef ? toRankKey(rankDef.title) : null,
      rankLabel: rankDef ? rankDef.title : null,
    };
  }
}
