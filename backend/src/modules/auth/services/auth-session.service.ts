import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import type { AuthSessionSummary } from '@maimai-score-hub/shared';
import { and, eq, gt, isNull, ne, or } from 'drizzle-orm';
import { createHash, randomBytes } from 'node:crypto';

import { isEntityId, newEntityId } from '../../../common/pg/ids';
import { descNullsLast } from '../../../common/pg/pg-order';
import { PgService } from '../../../common/pg/pg.service';
import { authSessions } from '../../../common/pg/schema';
import { RedisService } from '../../../common/redis/redis.service';
import { UsersService } from '../../users/services/users.service';

export type SessionMeta = {
  userAgent?: string | null;
};

export type IssuedSessionPair = {
  token: string;
  refreshToken: string;
  sessionId: string;
};

type GraceEntry = {
  sid: string;
  token: string;
  refreshToken: string;
};

const DEFAULT_ACCESS_TOKEN_TTL = '7d';
const DEFAULT_REFRESH_TOKEN_TTL_DAYS = 180;
const ROTATION_GRACE_SECONDS = 30;
const ROTATION_GRACE_POLL_DELAYS_MS = [50, 100, 150] as const;
const MAX_USER_AGENT_LENGTH = 300;

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function generateRawRefreshToken(): string {
  return randomBytes(32).toString('base64url');
}

function parseDurationToSeconds(raw: string, fallbackSeconds: number): number {
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    const parsed = Number.parseInt(trimmed, 10);
    return parsed > 0 ? parsed : fallbackSeconds;
  }
  const match = /^(\d+)\s*([smhd])$/i.exec(trimmed);
  if (!match) {
    return fallbackSeconds;
  }
  const amount = Number.parseInt(match[1], 10);
  const unit = match[2].toLowerCase();
  const multiplier =
    unit === 's' ? 1 : unit === 'm' ? 60 : unit === 'h' ? 3600 : 86_400;
  return amount > 0 ? amount * multiplier : fallbackSeconds;
}

function sanitizeUserAgent(userAgent?: string | null): string | null {
  if (!userAgent || typeof userAgent !== 'string') {
    return null;
  }
  const trimmed = userAgent.trim();
  if (!trimmed) {
    return null;
  }
  return trimmed.slice(0, MAX_USER_AGENT_LENGTH);
}

const OS_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/iPhone/i, 'iPhone'],
  [/iPad/i, 'iPad'],
  [/Android/i, 'Android'],
  [/Windows/i, 'Windows'],
  [/Macintosh|Mac OS X/i, 'macOS'],
  [/CrOS/i, 'Chromebook'],
  [/Linux/i, 'Linux'],
];

const CLIENT_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/MicroMessenger/i, '微信'],
  [/QQ\//i, 'QQ'],
  [/EdgA?\/|Edge\//i, 'Edge'],
  [/Firefox\/|FxiOS\//i, 'Firefox'],
  [/; wv\)/i, 'App'],
  [/Chrome\/|CriOS\//i, 'Chrome'],
  [/Safari\//i, 'Safari'],
];

function matchFirstPattern(
  ua: string,
  patterns: ReadonlyArray<readonly [RegExp, string]>,
): string {
  for (const [pattern, label] of patterns) {
    if (pattern.test(ua)) {
      return label;
    }
  }
  return '';
}

export function parseDeviceLabel(userAgent?: string | null): string {
  if (!userAgent || !userAgent.trim()) {
    return '未知设备';
  }
  const os = matchFirstPattern(userAgent, OS_PATTERNS);
  const client = matchFirstPattern(userAgent, CLIENT_PATTERNS);
  if (os && client) {
    return `${os} · ${client}`;
  }
  return os || client || '未知设备';
}

@Injectable()
export class AuthSessionService {
  private readonly logger = new Logger(AuthSessionService.name);
  private readonly accessTokenTtl: string;
  private readonly accessTokenTtlSeconds: number;
  private readonly refreshTokenTtlMs: number;

  constructor(
    private readonly pg: PgService,
    private readonly jwt: JwtService,
    private readonly users: UsersService,
    private readonly redis: RedisService,
    config: ConfigService,
  ) {
    this.accessTokenTtl =
      config.get<string>('AUTH_ACCESS_TOKEN_TTL')?.trim() ||
      DEFAULT_ACCESS_TOKEN_TTL;
    this.accessTokenTtlSeconds = parseDurationToSeconds(
      this.accessTokenTtl,
      7 * 86_400,
    );
    const configuredDays = Number(
      config.get<string>('AUTH_REFRESH_TOKEN_TTL_DAYS') ??
        DEFAULT_REFRESH_TOKEN_TTL_DAYS,
    );
    const days =
      Number.isFinite(configuredDays) && configuredDays >= 1
        ? configuredDays
        : DEFAULT_REFRESH_TOKEN_TTL_DAYS;
    this.refreshTokenTtlMs = days * 86_400 * 1000;
  }

  async createSession(
    userId: string,
    friendCode: string,
    meta: SessionMeta = {},
  ): Promise<IssuedSessionPair> {
    const ownerId = this.assertUserId(userId);
    const now = new Date();
    const sessionId = newEntityId(now);
    const rawRefreshToken = generateRawRefreshToken();
    const userAgent = sanitizeUserAgent(meta.userAgent);
    const deviceLabel = parseDeviceLabel(userAgent);

    await this.pg.db.insert(authSessions).values({
      id: sessionId,
      userId: ownerId,
      tokenHash: sha256Hex(rawRefreshToken),
      previousTokenHash: null,
      rotatedAt: null,
      deviceLabel,
      userAgent,
      lastUsedAt: now,
      expiresAt: new Date(now.getTime() + this.refreshTokenTtlMs),
      revokedAt: null,
    });

    const token = await this.signAccessToken(userId, friendCode, sessionId);
    return {
      token,
      refreshToken: rawRefreshToken,
      sessionId,
    };
  }

  async refreshSession(
    rawRefreshToken: string,
    meta: SessionMeta = {},
  ): Promise<{ token: string; refreshToken: string }> {
    const trimmed = rawRefreshToken.trim();
    if (!trimmed) {
      throw new UnauthorizedException('登录状态已失效，请重新登录');
    }

    const tokenHash = sha256Hex(trimmed);
    const cachedGrace = await this.readGraceEntry(tokenHash);
    if (cachedGrace) {
      if (await this.isSessionRevoked(cachedGrace.sid)) {
        throw new UnauthorizedException('登录状态已失效，请重新登录');
      }
      return {
        token: cachedGrace.token,
        refreshToken: cachedGrace.refreshToken,
      };
    }

    const now = new Date();
    const nextRefreshToken = generateRawRefreshToken();
    const nextHash = sha256Hex(nextRefreshToken);
    const nextExpiresAt = new Date(now.getTime() + this.refreshTokenTtlMs);
    const userAgent = sanitizeUserAgent(meta.userAgent);
    const updateFields: {
      tokenHash: string;
      previousTokenHash: string;
      rotatedAt: Date;
      lastUsedAt: Date;
      expiresAt: Date;
      userAgent?: string;
      deviceLabel?: string;
    } = {
      tokenHash: nextHash,
      previousTokenHash: tokenHash,
      rotatedAt: now,
      lastUsedAt: now,
      expiresAt: nextExpiresAt,
    };
    if (userAgent) {
      updateFields.userAgent = userAgent;
      updateFields.deviceLabel = parseDeviceLabel(userAgent);
    }

    const [rotated] = await this.pg.db
      .update(authSessions)
      .set(updateFields)
      .where(
        and(
          eq(authSessions.tokenHash, tokenHash),
          isNull(authSessions.revokedAt),
          gt(authSessions.expiresAt, now),
        ),
      )
      .returning();

    if (!rotated) {
      const racedGrace = await this.readGraceEntry(tokenHash);
      if (racedGrace && !(await this.isSessionRevoked(racedGrace.sid))) {
        return {
          token: racedGrace.token,
          refreshToken: racedGrace.refreshToken,
        };
      }

      const [reused] = await this.pg.db
        .select({
          id: authSessions.id,
          rotatedAt: authSessions.rotatedAt,
        })
        .from(authSessions)
        .where(
          and(
            eq(authSessions.previousTokenHash, tokenHash),
            isNull(authSessions.revokedAt),
          ),
        )
        .limit(1);
      if (reused) {
        const rotatedAgeMs = reused.rotatedAt
          ? now.getTime() - new Date(reused.rotatedAt).getTime()
          : Infinity;
        if (rotatedAgeMs <= ROTATION_GRACE_SECONDS * 1000) {
          const waitedGrace = await this.waitForGraceEntry(tokenHash);
          if (waitedGrace && !(await this.isSessionRevoked(waitedGrace.sid))) {
            return {
              token: waitedGrace.token,
              refreshToken: waitedGrace.refreshToken,
            };
          }
        } else {
          await this.revokeByIdInternal(reused.id);
          this.logger.warn(
            `Detected rotated refresh token reuse for session ${reused.id}; session revoked.`,
          );
        }
      }
      throw new UnauthorizedException('登录状态已失效，请重新登录');
    }

    const sessionId = rotated.id;
    const userId = rotated.userId;
    let user: Awaited<ReturnType<UsersService['getById']>>;
    try {
      user = await this.users.getById(userId);
    } catch {
      await this.revokeByIdInternal(rotated.id);
      throw new UnauthorizedException('账号不存在或已删除');
    }

    const token = await this.signAccessToken(
      userId,
      user.friendCode,
      sessionId,
    );
    await this.writeGraceEntry(tokenHash, {
      sid: sessionId,
      token,
      refreshToken: nextRefreshToken,
    });
    this.users.updateLastActiveAt(userId).catch(() => {});

    return { token, refreshToken: nextRefreshToken };
  }

  async upgradeLegacyToken(
    payload: { sub?: string; friendCode?: string; sid?: string; exp?: number },
    rawAccessToken: string,
    meta: SessionMeta = {},
  ): Promise<{ token: string; refreshToken: string }> {
    if (!payload.sub || !payload.friendCode) {
      throw new UnauthorizedException('无效的登录凭证');
    }
    if (payload.sid) {
      throw new UnauthorizedException('当前凭证无需升级');
    }

    const legacyHash = sha256Hex(rawAccessToken.trim());
    const grace = await this.readLegacyGrace(legacyHash);
    if (grace) {
      if (await this.isSessionRevoked(grace.sid)) {
        throw new UnauthorizedException('登录状态已失效，请重新登录');
      }
      return { token: grace.token, refreshToken: grace.refreshToken };
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const remainingSec = Math.max(
      60,
      payload.exp ? payload.exp - nowSec : 30 * 86_400,
    );
    const acquired = await this.acquireLegacyUpgradeMark(
      legacyHash,
      remainingSec,
    );
    if (!acquired) {
      const raced = await this.readLegacyGrace(legacyHash);
      if (raced && !(await this.isSessionRevoked(raced.sid))) {
        return { token: raced.token, refreshToken: raced.refreshToken };
      }
      throw new UnauthorizedException('旧登录凭证已升级，请重新登录');
    }

    let user: Awaited<ReturnType<UsersService['getById']>>;
    try {
      user = await this.users.getById(payload.sub);
    } catch {
      throw new UnauthorizedException('账号不存在或已删除');
    }

    const issued = await this.createSession(
      String(user._id),
      user.friendCode,
      meta,
    );
    await this.writeLegacyGrace(legacyHash, {
      sid: issued.sessionId,
      token: issued.token,
      refreshToken: issued.refreshToken,
    });
    this.users.updateLastActiveAt(String(user._id)).catch(() => {});
    return { token: issued.token, refreshToken: issued.refreshToken };
  }

  async logout(rawRefreshToken?: string, currentSid?: string) {
    const trimmed = rawRefreshToken?.trim();
    if (trimmed) {
      const hash = sha256Hex(trimmed);
      const found = await this.pg.db
        .update(authSessions)
        .set({ revokedAt: new Date() })
        .where(
          and(
            or(
              eq(authSessions.tokenHash, hash),
              eq(authSessions.previousTokenHash, hash),
            ),
            isNull(authSessions.revokedAt),
          ),
        )
        .returning({ id: authSessions.id });
      await Promise.all(found.map((row) => this.markSessionRevoked(row.id)));
      return { ok: true as const };
    }

    if (currentSid && isEntityId(currentSid)) {
      await this.revokeByIdInternal(currentSid);
    }
    return { ok: true as const };
  }

  async listSessions(
    userId: string,
    currentSid?: string,
  ): Promise<AuthSessionSummary[]> {
    const ownerId = this.assertUserId(userId);
    const now = new Date();
    const rows = await this.pg.db
      .select()
      .from(authSessions)
      .where(
        and(
          eq(authSessions.userId, ownerId),
          isNull(authSessions.revokedAt),
          gt(authSessions.expiresAt, now),
        ),
      )
      .orderBy(descNullsLast(authSessions.lastUsedAt));

    return rows.map((row) => ({
      id: row.id,
      deviceLabel: row.deviceLabel,
      userAgent: row.userAgent ?? null,
      current: Boolean(currentSid && row.id === currentSid),
      createdAt: new Date(row.createdAt).toISOString(),
      lastUsedAt: new Date(row.lastUsedAt).toISOString(),
      expiresAt: new Date(row.expiresAt).toISOString(),
    }));
  }

  async revokeSession(userId: string, sessionId: string) {
    const ownerId = this.assertUserId(userId);
    if (!isEntityId(sessionId)) {
      throw new NotFoundException('登录设备不存在');
    }
    const [updated] = await this.pg.db
      .update(authSessions)
      .set({ revokedAt: new Date() })
      .where(
        and(
          eq(authSessions.id, sessionId),
          eq(authSessions.userId, ownerId),
          isNull(authSessions.revokedAt),
        ),
      )
      .returning({ id: authSessions.id });
    if (!updated) {
      throw new NotFoundException('登录设备不存在或已下线');
    }
    await this.markSessionRevoked(updated.id);
    return { ok: true as const };
  }

  async revokeOtherSessions(
    userId: string,
    keepSid?: string,
  ): Promise<{ ok: true; revokedCount: number }> {
    const ownerId = this.assertUserId(userId);
    const conditions = [
      eq(authSessions.userId, ownerId),
      isNull(authSessions.revokedAt),
    ];
    if (keepSid && isEntityId(keepSid)) {
      conditions.push(ne(authSessions.id, keepSid));
    }

    const revoked = await this.pg.db
      .update(authSessions)
      .set({ revokedAt: new Date() })
      .where(and(...conditions))
      .returning({ id: authSessions.id });
    if (revoked.length === 0) {
      return { ok: true as const, revokedCount: 0 };
    }

    await Promise.all(revoked.map((row) => this.markSessionRevoked(row.id)));
    return { ok: true as const, revokedCount: revoked.length };
  }

  async deleteAllForUser(userId: string): Promise<number> {
    if (!isEntityId(userId)) {
      return 0;
    }
    const deleted = await this.pg.db
      .delete(authSessions)
      .where(eq(authSessions.userId, userId))
      .returning({ id: authSessions.id, revokedAt: authSessions.revokedAt });
    const activeIds = deleted
      .filter((row) => row.revokedAt === null)
      .map((row) => row.id);
    await this.markSessionsRevoked(activeIds);
    return deleted.length;
  }

  async markSessionsRevoked(sessionIds: ReadonlyArray<string>): Promise<void> {
    if (sessionIds.length === 0) {
      return;
    }
    await Promise.all(sessionIds.map((id) => this.markSessionRevoked(id)));
  }

  async isSessionRevoked(sid: string): Promise<boolean> {
    try {
      const value = await this.redis.getJson<number>(this.revokedKey(sid));
      return value === 1;
    } catch (error) {
      this.logger.warn(
        `Failed to check Redis revocation for sid=${sid}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
  }

  private async signAccessToken(
    userId: string,
    friendCode: string,
    sessionId: string,
  ): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    return this.jwt.signAsync(
      {
        sub: userId,
        friendCode,
        sid: sessionId,
        typ: 'access',
        iat: now,
      },
      { expiresIn: this.accessTokenTtl as never },
    );
  }

  private async revokeByIdInternal(id: string): Promise<void> {
    await this.pg.db
      .update(authSessions)
      .set({ revokedAt: new Date() })
      .where(and(eq(authSessions.id, id), isNull(authSessions.revokedAt)));
    await this.markSessionRevoked(id);
  }

  private async markSessionRevoked(sid: string): Promise<void> {
    try {
      await this.redis.setJson(this.revokedKey(sid), 1, {
        ttlSeconds: this.accessTokenTtlSeconds,
      });
    } catch (error) {
      this.logger.warn(
        `Failed to write Redis revocation marker for sid=${sid}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private async readGraceEntry(tokenHash: string): Promise<GraceEntry | null> {
    try {
      return await this.redis.getJson<GraceEntry>(this.graceKey(tokenHash));
    } catch {
      return null;
    }
  }

  private async waitForGraceEntry(
    tokenHash: string,
  ): Promise<GraceEntry | null> {
    for (const delayMs of ROTATION_GRACE_POLL_DELAYS_MS) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      const entry = await this.readGraceEntry(tokenHash);
      if (entry) {
        return entry;
      }
    }
    return null;
  }

  private async writeGraceEntry(
    tokenHash: string,
    entry: GraceEntry,
  ): Promise<void> {
    try {
      await this.redis.setJson(this.graceKey(tokenHash), entry, {
        ttlSeconds: ROTATION_GRACE_SECONDS,
      });
    } catch {
      // Best-effort grace cache.
    }
  }

  private async readLegacyGrace(
    legacyHash: string,
  ): Promise<GraceEntry | null> {
    try {
      return await this.redis.getJson<GraceEntry>(
        this.legacyGraceKey(legacyHash),
      );
    } catch {
      return null;
    }
  }

  private async writeLegacyGrace(
    legacyHash: string,
    entry: GraceEntry,
  ): Promise<void> {
    try {
      await this.redis.setJson(this.legacyGraceKey(legacyHash), entry, {
        ttlSeconds: ROTATION_GRACE_SECONDS,
      });
    } catch {
      // Best-effort grace cache.
    }
  }

  private async acquireLegacyUpgradeMark(
    legacyHash: string,
    ttlSeconds: number,
  ): Promise<boolean> {
    try {
      return await this.redis.setNx(
        this.legacyUsedKey(legacyHash),
        '1',
        ttlSeconds * 1000,
      );
    } catch {
      return true;
    }
  }

  private revokedKey(sid: string): string {
    return this.redis.key(`auth:revoked-sid:${sid}`);
  }

  private graceKey(tokenHash: string): string {
    return this.redis.key(`auth:rt:grace:${tokenHash}`);
  }

  private legacyGraceKey(legacyHash: string): string {
    return this.redis.key(`auth:legacy:grace:${legacyHash}`);
  }

  private legacyUsedKey(legacyHash: string): string {
    return this.redis.key(`auth:legacy:used:${legacyHash}`);
  }

  private assertUserId(id: string): string {
    if (!isEntityId(id)) {
      throw new BadRequestException('Invalid user id');
    }
    return id;
  }
}
