import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { and, eq, sql } from 'drizzle-orm';
import { createHash, randomUUID } from 'node:crypto';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type AuthenticatorTransportFuture,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';

import type { PasskeySummary } from '@maimai-score-hub/shared';
import { isEntityId, newEntityId } from '../../../common/pg/ids';
import { descNullsLast } from '../../../common/pg/pg-order';
import { isPgUniqueViolation, PgService } from '../../../common/pg/pg.service';
import {
  passkeyCredentials,
  type PasskeyCredentialRow,
} from '../../../common/pg/schema';
import { RedisService } from '../../../common/redis/redis.service';
import { DauService } from '../../observability/services/dau.service';
import { MetricsService } from '../../observability/services/metrics.service';
import { UsersService } from '../../users/services/users.service';
import { AuthService } from './auth.service';
import type { SessionMeta } from './auth-session.service';

type PasskeyCeremony = {
  type: 'registration' | 'authentication';
  challenge: string;
  userId?: string;
  passwordUpdatedAt?: string | null;
};

type PasskeySummarySource = Pick<
  PasskeyCredentialRow,
  | 'id'
  | 'name'
  | 'transports'
  | 'deviceType'
  | 'backedUp'
  | 'createdAt'
  | 'lastUsedAt'
>;

const CEREMONY_TTL_SECONDS = 300;
const PASSKEY_LIMIT = 10;
const PUBLIC_RATE_LIMIT = 30;
const PASSWORD_FAILURE_LIMIT = 5;
const PASSWORD_FAILURE_TTL_SECONDS = 600;

function passkeyError(code: string, message: string) {
  return { code, message };
}

@Injectable()
export class PasskeyService {
  private readonly rpName: string;
  private readonly rpID: string;
  private readonly expectedOrigins: string[];

  constructor(
    private readonly pg: PgService,
    private readonly users: UsersService,
    private readonly auth: AuthService,
    private readonly redis: RedisService,
    config: ConfigService,
    @Optional() private readonly metrics?: MetricsService,
    @Optional() private readonly dau?: DauService,
  ) {
    const production = config.get<string>('NODE_ENV') === 'production';
    this.rpName = config.get<string>(
      'WEBAUTHN_RP_NAME',
      production ? 'maimai score hub' : 'maimai score hub (Local)',
    );
    this.rpID = config.get<string>(
      'WEBAUTHN_RP_ID',
      production ? 'maiscorehub.bakapiano.com' : 'localhost',
    );
    const defaultOrigin = production
      ? 'https://maiscorehub.bakapiano.com'
      : 'http://localhost:3001';
    this.expectedOrigins = config
      .get<string>('WEBAUTHN_ORIGINS', defaultOrigin)
      .split(',')
      .map((origin) => origin.trim().replace(/\/$/, ''))
      .filter(Boolean);
    if (!this.rpID || this.expectedOrigins.length === 0) {
      throw new Error('WebAuthn RP ID and origins must be configured');
    }
  }

  async createAuthenticationOptions(clientIp: string) {
    await this.enforcePublicRateLimit(clientIp);
    const options = await generateAuthenticationOptions({
      rpID: this.rpID,
      userVerification: 'required',
      timeout: 60_000,
    });
    const ceremonyId = await this.storeCeremony({
      type: 'authentication',
      challenge: options.challenge,
    });
    return { ceremonyId, options };
  }

  async verifyAuthentication(
    clientIp: string,
    ceremonyId: string,
    rawResponse: Record<string, unknown>,
    meta?: SessionMeta,
  ) {
    await this.enforcePublicRateLimit(clientIp);
    const ceremony = await this.consumeCeremony(ceremonyId);
    if (ceremony.type !== 'authentication') {
      this.recordAuthFailure('challenge_expired');
      throw new BadRequestException(
        passkeyError('challenge_expired', '登录请求已过期，请重试'),
      );
    }

    const response = rawResponse as unknown as AuthenticationResponseJSON;
    const credentialId = typeof response.id === 'string' ? response.id : '';
    const [credential] = await this.pg.db
      .select()
      .from(passkeyCredentials)
      .where(eq(passkeyCredentials.credentialId, credentialId))
      .limit(1);
    if (!credential?.publicKey) {
      this.recordAuthFailure('invalid_passkey');
      throw this.invalidPasskey();
    }

    let user: Awaited<ReturnType<UsersService['getById']>>;
    try {
      user = await this.users.getById(credential.userId);
    } catch {
      this.recordAuthFailure('invalid_passkey');
      throw this.invalidPasskey();
    }

    const returnedUserHandle = response.response?.userHandle;
    if (
      returnedUserHandle &&
      returnedUserHandle !==
        this.userHandle(String(user._id)).toString('base64url')
    ) {
      this.recordAuthFailure('invalid_passkey');
      throw this.invalidPasskey();
    }

    try {
      const verification = await verifyAuthenticationResponse({
        response,
        expectedChallenge: ceremony.challenge,
        expectedOrigin: this.expectedOrigins,
        expectedRPID: this.rpID,
        requireUserVerification: true,
        credential: {
          id: credential.credentialId,
          publicKey: new Uint8Array(credential.publicKey),
          counter: credential.counter,
          transports: credential.transports as AuthenticatorTransportFuture[],
        },
      });
      if (
        !verification.verified ||
        !verification.authenticationInfo.userVerified
      ) {
        this.recordAuthFailure('invalid_passkey');
        throw this.invalidPasskey();
      }

      const now = new Date();
      const newCounter = verification.authenticationInfo.newCounter;
      await this.pg.db
        .update(passkeyCredentials)
        .set({
          counter: sql`GREATEST(${passkeyCredentials.counter}, ${newCounter})`,
          backedUp: verification.authenticationInfo.credentialBackedUp,
          deviceType: verification.authenticationInfo.credentialDeviceType,
          lastUsedAt: now,
        })
        .where(eq(passkeyCredentials.id, credential.id));
      this.auth.updateLastActiveAt(String(user._id));
      const issued = await this.auth.issueTokenForUser(user as never, meta);
      this.recordAuthSuccess(user.friendCode);
      return issued;
    } catch (error) {
      if (error instanceof HttpException) {
        throw error;
      }
      this.recordAuthFailure('invalid_passkey');
      throw this.invalidPasskey();
    }
  }

  async list(userId: string): Promise<PasskeySummary[]> {
    const ownerId = this.assertEntityId(userId);
    const rows = await this.pg.db
      .select({
        id: passkeyCredentials.id,
        name: passkeyCredentials.name,
        transports: passkeyCredentials.transports,
        deviceType: passkeyCredentials.deviceType,
        backedUp: passkeyCredentials.backedUp,
        createdAt: passkeyCredentials.createdAt,
        lastUsedAt: passkeyCredentials.lastUsedAt,
      })
      .from(passkeyCredentials)
      .where(eq(passkeyCredentials.userId, ownerId))
      .orderBy(descNullsLast(passkeyCredentials.createdAt));
    return rows.map((row) => this.toSummary(row));
  }

  async createRegistrationOptions(userId: string, password: string) {
    const passwordState = await this.verifyManagementPassword(userId, password);
    const ownerId = this.assertEntityId(userId);
    const [user, credentials] = await Promise.all([
      this.users.getById(userId),
      this.pg.db
        .select({
          credentialId: passkeyCredentials.credentialId,
          transports: passkeyCredentials.transports,
        })
        .from(passkeyCredentials)
        .where(eq(passkeyCredentials.userId, ownerId)),
    ]);
    if (credentials.length >= PASSKEY_LIMIT) {
      throw new ConflictException(
        passkeyError('passkey_limit_reached', '最多只能创建 10 个网站密钥'),
      );
    }

    const accountName = this.accountName(
      user as unknown as Record<string, unknown>,
    );
    const options = await generateRegistrationOptions({
      rpName: this.rpName,
      rpID: this.rpID,
      userID: new Uint8Array(this.userHandle(userId)),
      userName: accountName,
      userDisplayName: accountName,
      timeout: 60_000,
      attestationType: 'none',
      authenticatorSelection: {
        residentKey: 'required',
        userVerification: 'required',
      },
      excludeCredentials: credentials.map((credential) => ({
        id: credential.credentialId,
        transports: credential.transports as AuthenticatorTransportFuture[],
      })),
    });
    const ceremonyId = await this.storeCeremony({
      type: 'registration',
      challenge: options.challenge,
      userId,
      passwordUpdatedAt: passwordState.passwordUpdatedAt?.toISOString() ?? null,
    });
    return { ceremonyId, options };
  }

  async verifyRegistration(
    userId: string,
    ceremonyId: string,
    name: string,
    rawResponse: Record<string, unknown>,
  ): Promise<PasskeySummary> {
    const ceremony = await this.consumeCeremony(ceremonyId);
    if (ceremony.type !== 'registration' || ceremony.userId !== userId) {
      throw new BadRequestException(
        passkeyError('challenge_expired', '创建请求已过期，请重试'),
      );
    }

    const user = await this.users.getById(userId);
    const currentPasswordUpdatedAt = user.passwordUpdatedAt
      ? new Date(user.passwordUpdatedAt).toISOString()
      : null;
    if (currentPasswordUpdatedAt !== (ceremony.passwordUpdatedAt ?? null)) {
      throw new BadRequestException(
        passkeyError('challenge_expired', '密码已变更，请重新创建网站密钥'),
      );
    }

    const ownerId = this.assertEntityId(userId);
    const [countRow] = await this.pg.db
      .select({ count: sql<number>`count(*)::int` })
      .from(passkeyCredentials)
      .where(eq(passkeyCredentials.userId, ownerId));
    if ((countRow?.count ?? 0) >= PASSKEY_LIMIT) {
      throw new ConflictException(
        passkeyError('passkey_limit_reached', '最多只能创建 10 个网站密钥'),
      );
    }

    const response = rawResponse as unknown as RegistrationResponseJSON;
    try {
      const verification = await verifyRegistrationResponse({
        response,
        expectedChallenge: ceremony.challenge,
        expectedOrigin: this.expectedOrigins,
        expectedRPID: this.rpID,
        requireUserPresence: true,
        requireUserVerification: true,
      });
      if (
        !verification.verified ||
        !verification.registrationInfo.userVerified
      ) {
        throw new Error('Registration was not verified');
      }

      const info = verification.registrationInfo;
      const [created] = await this.pg.db
        .insert(passkeyCredentials)
        .values({
          id: newEntityId(),
          userId: ownerId,
          credentialId: info.credential.id,
          publicKey: Buffer.from(info.credential.publicKey),
          counter: info.credential.counter,
          transports:
            info.credential.transports ?? response.response.transports ?? [],
          deviceType: info.credentialDeviceType,
          backedUp: info.credentialBackedUp,
          name: name.trim(),
          lastUsedAt: null,
        })
        .returning({
          id: passkeyCredentials.id,
          name: passkeyCredentials.name,
          transports: passkeyCredentials.transports,
          deviceType: passkeyCredentials.deviceType,
          backedUp: passkeyCredentials.backedUp,
          createdAt: passkeyCredentials.createdAt,
          lastUsedAt: passkeyCredentials.lastUsedAt,
        });
      return this.toSummary(created);
    } catch (error) {
      if (isPgUniqueViolation(error)) {
        throw new ConflictException(
          passkeyError('passkey_already_registered', '该网站密钥已经绑定'),
        );
      }
      if (error instanceof HttpException) {
        throw error;
      }
      throw new BadRequestException(
        passkeyError('invalid_passkey', '网站密钥创建失败，请重试'),
      );
    }
  }

  async rename(
    userId: string,
    id: string,
    name: string,
  ): Promise<PasskeySummary> {
    const ownerId = this.assertEntityId(userId);
    const credentialId = this.assertEntityId(id);
    const [updated] = await this.pg.db
      .update(passkeyCredentials)
      .set({ name: name.trim() })
      .where(
        and(
          eq(passkeyCredentials.id, credentialId),
          eq(passkeyCredentials.userId, ownerId),
        ),
      )
      .returning({
        id: passkeyCredentials.id,
        name: passkeyCredentials.name,
        transports: passkeyCredentials.transports,
        deviceType: passkeyCredentials.deviceType,
        backedUp: passkeyCredentials.backedUp,
        createdAt: passkeyCredentials.createdAt,
        lastUsedAt: passkeyCredentials.lastUsedAt,
      });
    if (!updated) {
      throw new NotFoundException(
        passkeyError('passkey_not_found', '网站密钥不存在'),
      );
    }
    return this.toSummary(updated);
  }

  async delete(userId: string, id: string, password: string) {
    const ownerId = this.assertEntityId(userId);
    const credentialId = this.assertEntityId(id);
    const [exists] = await this.pg.db
      .select({ id: passkeyCredentials.id })
      .from(passkeyCredentials)
      .where(
        and(
          eq(passkeyCredentials.id, credentialId),
          eq(passkeyCredentials.userId, ownerId),
        ),
      )
      .limit(1);
    if (!exists) {
      throw new NotFoundException(
        passkeyError('passkey_not_found', '网站密钥不存在'),
      );
    }
    await this.verifyManagementPassword(userId, password);
    const [deleted] = await this.pg.db
      .delete(passkeyCredentials)
      .where(
        and(
          eq(passkeyCredentials.id, credentialId),
          eq(passkeyCredentials.userId, ownerId),
        ),
      )
      .returning({ id: passkeyCredentials.id });
    if (!deleted) {
      throw new NotFoundException(
        passkeyError('passkey_not_found', '网站密钥不存在'),
      );
    }
    return { ok: true as const };
  }

  private async verifyManagementPassword(userId: string, password: string) {
    const rateKey = this.passwordRateKey(userId);
    const failures = (await this.redis.getJson<number>(rateKey)) ?? 0;
    if (failures >= PASSWORD_FAILURE_LIMIT) {
      throw this.rateLimitError('密码验证失败次数过多，请稍后再试');
    }

    const state = await this.users.verifyAccountPassword(userId, password);
    if (!state.hasPassword) {
      throw new ConflictException(
        passkeyError('password_required', '请先设置账号密码'),
      );
    }
    if (!state.valid) {
      await this.redis.incrementWithExpiry(
        rateKey,
        PASSWORD_FAILURE_TTL_SECONDS,
      );
      throw new ForbiddenException(
        passkeyError('invalid_password', '当前密码不正确'),
      );
    }
    await this.redis.del(rateKey);
    return state;
  }

  private async enforcePublicRateLimit(clientIp: string) {
    const ipHash = createHash('sha256')
      .update(clientIp || 'unknown')
      .digest('hex')
      .slice(0, 24);
    const bucket = Math.floor(Date.now() / 60_000);
    const count = await this.redis.incrementWithExpiry(
      this.redis.key(`rate:webauthn:public:${ipHash}:${bucket}`),
      120,
    );
    if (count > PUBLIC_RATE_LIMIT) {
      throw this.rateLimitError('请求过于频繁，请稍后再试');
    }
  }

  private async storeCeremony(ceremony: PasskeyCeremony): Promise<string> {
    const ceremonyId = randomUUID();
    await this.redis.setJson(this.ceremonyKey(ceremonyId), ceremony, {
      ttlSeconds: CEREMONY_TTL_SECONDS,
    });
    return ceremonyId;
  }

  private async consumeCeremony(ceremonyId: string): Promise<PasskeyCeremony> {
    const ceremony = await this.redis.getDelJson<PasskeyCeremony>(
      this.ceremonyKey(ceremonyId),
    );
    if (!ceremony) {
      throw new BadRequestException(
        passkeyError('challenge_expired', '请求已过期，请重试'),
      );
    }
    return ceremony;
  }

  private ceremonyKey(ceremonyId: string): string {
    return this.redis.key(`webauthn:ceremony:${ceremonyId}`);
  }

  private passwordRateKey(userId: string): string {
    return this.redis.key(`rate:webauthn:password:${userId}`);
  }

  private accountName(user: Record<string, unknown>): string {
    if (typeof user.username === 'string' && user.username) {
      return user.username;
    }
    const profile = user.profile as { username?: unknown } | undefined;
    if (typeof profile?.username === 'string' && profile.username) {
      return profile.username;
    }
    const friendCode =
      typeof user.friendCode === 'string' ? user.friendCode : '';
    return friendCode
      ? `玩家 ····${friendCode.slice(-4)}`
      : `玩家 ${String(user._id).slice(-4)}`;
  }

  private userHandle(userId: string): Buffer {
    if (!isEntityId(userId)) {
      throw new BadRequestException('Invalid user id');
    }
    return Buffer.from(userId, 'hex');
  }

  private assertEntityId(id: string): string {
    if (!isEntityId(id)) {
      throw new NotFoundException(
        passkeyError('passkey_not_found', '网站密钥不存在'),
      );
    }
    return id;
  }

  private toSummary(credential: PasskeySummarySource): PasskeySummary {
    return {
      id: credential.id,
      name: credential.name,
      transports: credential.transports ?? [],
      deviceType: credential.deviceType,
      backedUp: credential.backedUp,
      createdAt: new Date(credential.createdAt).toISOString(),
      lastUsedAt: credential.lastUsedAt
        ? new Date(credential.lastUsedAt).toISOString()
        : null,
    };
  }

  private invalidPasskey(): UnauthorizedException {
    return new UnauthorizedException(
      passkeyError('invalid_passkey', 'Passkey 登录失败'),
    );
  }

  private recordAuthFailure(errorCode: string): void {
    this.metrics?.recordAuthLogin('passkey', 'failed', errorCode);
  }

  private recordAuthSuccess(friendCode: string): void {
    this.metrics?.recordAuthLogin('passkey', 'success');
    this.dau?.recordActiveUser('login', friendCode);
    this.dau?.recordActiveUser('site', friendCode);
  }

  private rateLimitError(message: string): HttpException {
    return new HttpException(
      passkeyError('rate_limited', message),
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}
