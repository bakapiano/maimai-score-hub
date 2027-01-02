import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { and, asc, eq, inArray, isNotNull, ne } from 'drizzle-orm';
import { randomUUID } from 'crypto';

import {
  isProcessDraining,
  markProcessDraining,
} from '../../../common/lifecycle/shutdown-state';
import {
  classifyQrScanErrorCode,
  DXNET_JOB_USER_ERROR_MESSAGES,
  formatDxnetJobUserError,
} from '../../../common/errors/user-error-messages';
import { PgService } from '../../../common/pg/pg.service';
import { jobs, qrLoginAttempts } from '../../../common/pg/schema';
import { SdgbJobDispatcher } from '../../sdgb-worker/services/sdgb-job.dispatcher';
import { UsersService } from '../../users/services/users.service';
import type { QrLoginAttemptEntity, QrLoginStatus } from '../auth.types';
import {
  CabinetIdentityMatcherService,
  type PreparedCabinetIdentity,
} from './cabinet-identity-matcher.service';
import type { BotFriendRow } from '../../bots/services/bot-friend-snapshot.service';
import { AuthService } from './auth.service';
import type { SessionMeta } from './auth-session.service';
import { JobService } from '../../job/services/job.service';
import { DauService } from '../../observability/services/dau.service';
import { MetricsService } from '../../observability/services/metrics.service';
import { SyncService } from '../../sync/services/sync.service';
import { RedisLeaseService } from '../../../common/redis/redis-lease.service';
import {
  runQrRegisterInitialAutoSync,
  shouldTriggerQrRegisterAutoSync,
} from './qr-register-auto-sync.helper';

const ACTIVE_ATTEMPT_STATUSES: QrLoginStatus[] = [
  'pending',
  'adding_rival',
  'waiting_snapshot',
];
const ATTEMPT_RECONCILE_INTERVAL_MS = 2_000;
const ATTEMPT_RECONCILE_BATCH_SIZE = 50;
type WorkerJobView = Awaited<ReturnType<JobService['getWorker']>>;

export interface QrLoginFastResult {
  kind: 'fast';
  token: string;
  refreshToken?: string;
  user: { id: string; friendCode: string; [key: string]: unknown };
}

export interface QrLoginAsyncResult {
  kind: 'async';
  attemptId: string;
}

export type QrLoginInitResult = QrLoginFastResult | QrLoginAsyncResult;

export interface QrLoginPollResult {
  attemptId: string;
  status: QrLoginStatus;
  token?: string | null;
  refreshToken?: string | null;
  user?: { id: string; friendCode: string; [key: string]: unknown } | null;
  error?: string | null;
}

/**
 * Thrown when the cabinet rejects the QR string as expired (errorID!=0,
 * userID=-1). Caller maps to a specific 400 response.
 */
export class QrExpiredError extends Error {
  constructor() {
    super('二维码已过期，请重新获取二维码后重试');
    this.name = 'QrExpiredError';
  }
}

/**
 * Thrown when the QR-login slow path resolves to a friendCode that is
 * already bound to a different cabinetUserId. Refusing overwrite prevents
 * addRival / (name, rating) collisions from hijacking an already-bound account.
 */
export class CabinetUserMismatchError extends Error {
  constructor() {
    super(
      '该好友码已绑定其他机台二维码，无法通过登录覆盖现有绑定；请确认二维码或使用好友码登录',
    );
    this.name = 'CabinetUserMismatchError';
  }
}

/**
 * QR-code login.
 *
 * Two paths:
 *  - FAST (sync): cabinetUserId already bound → look user up, sign a
 *    token, return { kind:'fast', token, user } from the original POST.
 *  - SLOW (async): brand-new user. The POST returns { kind:'async',
 *    attemptId } immediately; the FE polls /auth/qr-login/:id every
 *    second or two until status='matched' (token attached) or 'failed'
 *    (error attached). The actual work runs in the background:
 *      1. pick a bot
 *      2. addRival                    ← sdgb job
 *      3. dispatch high-priority full friend-list refresh job
 *      4. unique (name,rating) match in the snapshot → done
 */
@Injectable()
export class QrLoginService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(QrLoginService.name);
  private reconcileTimer: NodeJS.Timeout | null = null;
  private reconcileRunning = false;
  private readonly inFlightOperations = new Set<Promise<unknown>>();

  constructor(
    private readonly sdgb: SdgbJobDispatcher,
    private readonly users: UsersService,
    private readonly identityMatcher: CabinetIdentityMatcherService,
    private readonly auth: AuthService,
    private readonly pg: PgService,
    private readonly jobs: JobService,
    private readonly leases: RedisLeaseService,
    @Optional() private readonly metrics?: MetricsService,
    @Optional() private readonly dau?: DauService,
    @Optional() private readonly syncs?: SyncService,
  ) {}

  onModuleInit(): void {
    void this.runClaimAttemptReconcile();
    this.reconcileTimer = setInterval(
      () => void this.runClaimAttemptReconcile(),
      ATTEMPT_RECONCILE_INTERVAL_MS,
    );
    this.reconcileTimer.unref?.();
  }

  async onModuleDestroy(): Promise<void> {
    markProcessDraining();
    if (this.reconcileTimer) {
      clearInterval(this.reconcileTimer);
      this.reconcileTimer = null;
    }
    if (this.inFlightOperations.size === 0) {
      return;
    }
    const raw = Number(process.env.SDGB_SHUTDOWN_DRAIN_TIMEOUT_MS);
    const timeoutMs =
      Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 90_000;
    this.logger.log(
      `Draining ${this.inFlightOperations.size} in-flight QR-login operation(s) before shutdown (timeout=${timeoutMs}ms)...`,
    );
    const deadline = Date.now() + timeoutMs;
    while (this.inFlightOperations.size > 0) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        this.logger.warn(
          `QR-login shutdown drain timed out with ${this.inFlightOperations.size} operation(s) still active`,
        );
        return;
      }
      let timer: NodeJS.Timeout | null = null;
      try {
        await Promise.race([
          Promise.allSettled([...this.inFlightOperations]),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, remainingMs);
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer) {
          clearTimeout(timer);
        }
      }
    }
  }

  private trackInFlight<T>(promise: Promise<T>): Promise<T> {
    this.inFlightOperations.add(promise);
    const cleanup = () => {
      this.inFlightOperations.delete(promise);
    };
    promise.then(cleanup, cleanup);
    return promise;
  }

  /**
   * Sync entry. Either signs a token immediately (fast path) or returns
   * an attemptId that the FE polls.
   */
  async loginByQr(
    qrCode: string,
    meta?: SessionMeta,
  ): Promise<QrLoginInitResult> {
    if (isProcessDraining()) {
      throw new ServiceUnavailableException('服务正在更新，请稍后重试');
    }
    if (!qrCode || !qrCode.trim()) {
      throw new Error('qrCode required');
    }

    let scan: Awaited<ReturnType<SdgbJobDispatcher['scanQr']>>;
    try {
      scan = await this.trackInFlight(
        this.sdgb.scanQr(
          { qrCode: qrCode.trim(), skipMusic: true },
          { tag: `qr-login`, timeoutMs: 120_000 },
        ),
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes('QR_EXPIRED')) {
        this.metrics?.recordAuthLogin('cabinet_qr', 'failed', 'qr_expired');
        throw new QrExpiredError();
      }
      this.metrics?.recordAuthLogin(
        'cabinet_qr',
        'failed',
        classifyQrScanErrorCode(message, 'scan_failed'),
      );
      throw err;
    }

    // Fast path.
    const existing = await this.users.findByCabinetUserId(scan.cabinetUserId);
    if (existing) {
      this.logger.log(
        `QR-login fast path: cabinetUid=${scan.cabinetUserId} → friendCode=${existing.friendCode}`,
      );
      const issued = await this.auth.issueTokenForUser(existing as never, meta);
      this.metrics?.recordAuthLogin('cabinet_qr', 'success');
      this.dau?.recordActiveUser('login', existing.friendCode);
      this.dau?.recordActiveUser('site', existing.friendCode);
      return {
        kind: 'fast',
        ...issued,
      };
    }

    if (await this.identityMatcher.isClaimIdentityEnabled()) {
      const started = await this.identityMatcher.startClaimResolution(scan, {
        purpose: 'login',
      });
      this.logger.log(
        `QR-login claim path enqueued attemptId=${started.attemptId} cabinetUid=${started.identity.cabinetUserId}`,
      );
      return { kind: 'async', attemptId: started.attemptId };
    }

    const identity = await this.identityMatcher.prepare(scan);

    const attemptId = randomUUID();
    await this.pg.db.insert(qrLoginAttempts).values({
      id: attemptId,
      status: 'pending',
      purpose: 'login',
      ownerUserId: null,
      expectedFriendCode: null,
      cabinetUserId: identity.cabinetUserId,
      rivalName: identity.rivalName,
      computedRating: identity.rating,
      expectedAwakeningCount: identity.totalAwake,
      ratingSource: identity.ratingSource,
      beforeFriendCodes: null,
      botUserFriendCode: identity.bot.friendCode,
      dxnetJobId: null,
      resolvedFriendCode: null,
      token: null,
      refreshToken: null,
      error: null,
    });
    this.logger.log(
      `QR-login slow path enqueued attemptId=${attemptId} cabinetUid=${identity.cabinetUserId} name=${identity.rivalName} rating=${identity.rating} bot=${identity.bot.friendCode}`,
    );

    // Fire and forget — FE polls; tracked so graceful shutdown waits for landing.
    void this.trackInFlight(
      this.runSlowPath(attemptId, identity).catch((err) => {
        this.metrics?.recordAuthRegister(
          'cabinet_qr',
          'failed',
          'slow_path_failed',
        );
        const errorMessage = err instanceof Error ? err.message : String(err);
        this.logger.warn(
          `QR-login slow path failed attemptId=${attemptId} purpose=login cabinetUserId=${identity.cabinetUserId} rivalName=${identity.rivalName} computedRating=${identity.rating} bot=${identity.bot.friendCode} error=${errorMessage}`,
        );
        // Best effort: persist the failure so polling FE sees it.
        return this.pg.db
          .update(qrLoginAttempts)
          .set({
            status: 'failed',
            error: errorMessage,
          })
          .where(eq(qrLoginAttempts.id, attemptId))
          .catch(() => {});
      }),
    );

    return { kind: 'async', attemptId };
  }

  /**
   * Background worker for the slow path. Updates the attempt row at
   * each step so the FE can render progress (and we can debug).
   */
  private async runSlowPath(
    attemptId: string,
    identity: PreparedCabinetIdentity,
  ): Promise<void> {
    const friendCode = await this.identityMatcher.resolveFriendCode(identity, {
      tagPrefix: 'qr-login',
      context: `QR-login attemptId=${attemptId}`,
      source: 'qr_login',
      onStage: (stage) => this.setAttemptStatus(attemptId, stage),
    });
    await this.finalizeLoginForResolvedFriendCode({
      attemptId,
      friendCode,
      cabinetUserId: identity.cabinetUserId,
      rivalName: identity.rivalName,
      rating: identity.rating,
      awakeningCount: identity.totalAwake,
      botUserFriendCode: identity.bot.friendCode,
    });
  }

  private async finalizeLoginForResolvedFriendCode(input: {
    attemptId: string;
    friendCode: string;
    cabinetUserId: number;
    rivalName: string | null;
    rating: number | null;
    awakeningCount?: number | null;
    botUserFriendCode?: string | null;
  }): Promise<void> {
    const placeholderProfile = {
      avatarUrl: null,
      title: null,
      titleColor: null,
      username: input.rivalName,
      rating: input.rating,
      ratingBgUrl: null,
      courseRankUrl: null,
      classRankUrl: null,
      awakeningCount: input.awakeningCount ?? null,
    };
    let resolvedUser: Awaited<ReturnType<QrLoginService['findOrCreateQrUser']>>;
    try {
      resolvedUser = await this.findOrCreateQrUser(
        input.attemptId,
        input.friendCode,
        input.cabinetUserId,
        placeholderProfile,
      );
    } catch (err) {
      if (err instanceof CabinetUserMismatchError) {
        await this.setAttemptStatus(input.attemptId, 'failed', {
          error: err.message,
        });
        this.metrics?.recordAuthRegister(
          'cabinet_qr',
          'failed',
          'cabinet_user_mismatch',
        );
        return;
      }
      throw err;
    }
    const { user, created } = resolvedUser;
    const ownerUserId = String(user._id);
    const signed = await this.auth.issueTokenForUser(user as never);
    await this.users.updateLastActiveAt(ownerUserId).catch(() => undefined);

    const shouldAutoSync = await shouldTriggerQrRegisterAutoSync(
      created,
      input.friendCode,
      this.syncs,
      this.logger,
    );
    if (shouldAutoSync) {
      // Run BEFORE marking the attempt 'matched' so rivalName remains protected
      // by getRunningRivalNames() until the DXNet update_score job is persisted
      // and activeFriendCodes takes over cleanup protection with zero gap.
      await this.trackInFlight(
        runQrRegisterInitialAutoSync(
          {
            sdgb: this.sdgb,
            jobs: this.jobs,
            syncs: this.syncs,
            logger: this.logger,
          },
          {
            attemptId: input.attemptId,
            friendCode: input.friendCode,
            cabinetUserId: input.cabinetUserId,
            ownerUserId,
            botUserFriendCode: input.botUserFriendCode ?? null,
          },
        ),
      );
    }

    await this.setAttemptStatus(input.attemptId, 'matched', {
      resolvedFriendCode: input.friendCode,
      token: signed.token,
      refreshToken: signed.refreshToken,
    });
    this.metrics?.recordAuthRegister('cabinet_qr', 'success');
    this.dau?.recordActiveUser('login', input.friendCode);
    this.dau?.recordActiveUser('site', input.friendCode);
  }

  private async setAttemptStatus(
    attemptId: string,
    status: QrLoginStatus,
    extra: Partial<{
      botUserFriendCode: string | null;
      resolvedFriendCode: string | null;
      token: string | null;
      refreshToken: string | null;
      error: string | null;
    }> = {},
  ): Promise<void> {
    await this.pg.db
      .update(qrLoginAttempts)
      .set({ status, ...extra })
      .where(
        and(
          eq(qrLoginAttempts.id, attemptId),
          inArray(qrLoginAttempts.status, ACTIVE_ATTEMPT_STATUSES),
        ),
      );
  }

  private async findOrCreateQrUser(
    attemptId: string,
    friendCode: string,
    cabinetUserId: number,
    placeholderProfile: {
      username: string | null;
      rating: number | null;
      avatarUrl: null;
      title: null;
      titleColor: null;
      ratingBgUrl: null;
      courseRankUrl: null;
      classRankUrl: null;
      awakeningCount: number | null;
    },
  ) {
    const { user, created } = await this.users.findOrCreateByFriendCode({
      friendCode,
      cabinetUserId,
      profile: placeholderProfile,
    });
    if (created) {
      this.logger.log(
        `QR-login attemptId=${attemptId} created user fc=${friendCode} cabinetUid=${cabinetUserId}`,
      );
      return { user, created: true };
    }
    const existingCabinetUserId = user.cabinetUserId;
    if (
      existingCabinetUserId !== null &&
      existingCabinetUserId !== undefined &&
      existingCabinetUserId !== cabinetUserId
    ) {
      this.logger.warn(
        `QR-login attemptId=${attemptId} refused: friendCode=${friendCode} already bound to cabinetUid=${existingCabinetUserId} (scanned ${cabinetUserId})`,
      );
      throw new CabinetUserMismatchError();
    }
    let currentUser = user;
    if (existingCabinetUserId === null || existingCabinetUserId === undefined) {
      const bound = await this.users.bindCabinetUserIdIfUnbound(
        String(user._id),
        cabinetUserId,
      );
      if (!bound) {
        this.logger.warn(
          `QR-login attemptId=${attemptId} refused on atomic bind: friendCode=${friendCode} already bound to another cabinetUid (scanned ${cabinetUserId})`,
        );
        throw new CabinetUserMismatchError();
      }
      currentUser = { ...user, cabinetUserId };
    }
    if (!currentUser.profile) {
      return {
        user: await this.users.update(String(currentUser._id), {
          profile: placeholderProfile,
        }),
        created: false,
      };
    }
    return { user: currentUser, created: false };
  }

  /**
   * FE poll endpoint backing /auth/qr-login/:attemptId.
   */
  async pollAttempt(attemptId: string): Promise<QrLoginPollResult> {
    const findById = async () => {
      const [row] = await this.pg.db
        .select()
        .from(qrLoginAttempts)
        .where(eq(qrLoginAttempts.id, attemptId))
        .limit(1);
      return row ?? null;
    };
    let doc = await findById();
    if (!doc) {
      throw new Error('attempt not found');
    }
    if ((doc.purpose ?? 'login') !== 'login') {
      throw new Error('attempt is not a login attempt');
    }
    if (doc.status !== 'matched' && doc.status !== 'failed') {
      await this.advanceClaimAttemptWithLease(doc);
      doc = await findById();
      if (!doc) {
        throw new Error('attempt not found');
      }
    }
    const result: QrLoginPollResult = {
      attemptId,
      status: doc.status,
      token: doc.token ?? null,
      refreshToken: doc.refreshToken ?? null,
      error: doc.error
        ? formatDxnetJobUserError(
            null,
            doc.error,
            '扫码登录失败，请重新获取二维码后重试',
          )
        : null,
    };
    if (doc.status === 'matched' && doc.resolvedFriendCode) {
      const u = await this.users.findByFriendCode(doc.resolvedFriendCode);
      if (u) {
        result.user = { ...u, id: String(u._id), friendCode: u.friendCode };
      }
    }
    return result;
  }

  async pollCabinetBindingAttempt(attemptId: string, ownerUserId: string) {
    const findBindingAttempt = async () => {
      const [row] = await this.pg.db
        .select()
        .from(qrLoginAttempts)
        .where(
          and(
            eq(qrLoginAttempts.id, attemptId),
            eq(qrLoginAttempts.purpose, 'cabinet_binding'),
            eq(qrLoginAttempts.ownerUserId, ownerUserId),
          ),
        )
        .limit(1);
      return row ?? null;
    };
    let doc = await findBindingAttempt();
    if (!doc) {
      throw new Error('attempt not found');
    }
    if (doc.status !== 'matched' && doc.status !== 'failed') {
      await this.advanceClaimAttemptWithLease(doc);
      doc = await findBindingAttempt();
      if (!doc) {
        throw new Error('attempt not found');
      }
    }
    return {
      attemptId,
      status: doc.status,
      ...(doc.status === 'matched' ? { ok: true } : {}),
      error: doc.error
        ? formatDxnetJobUserError(
            null,
            doc.error,
            '二维码绑定失败，请重新获取二维码后重试',
          )
        : null,
    };
  }

  private async runClaimAttemptReconcile(): Promise<void> {
    if (this.reconcileRunning) {
      return;
    }
    this.reconcileRunning = true;
    try {
      const attempts = await this.pg.db
        .select()
        .from(qrLoginAttempts)
        .where(
          and(
            isNotNull(qrLoginAttempts.dxnetJobId),
            inArray(qrLoginAttempts.status, ACTIVE_ATTEMPT_STATUSES),
          ),
        )
        .orderBy(asc(qrLoginAttempts.updatedAt))
        .limit(ATTEMPT_RECONCILE_BATCH_SIZE);
      for (const attempt of attempts) {
        await this.advanceClaimAttemptWithLease(attempt).catch((error) => {
          this.logger.warn(
            `failed to reconcile identity attempt ${attempt.id}: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
      }
    } catch (error) {
      this.logger.warn(
        `identity attempt reconciliation failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      this.reconcileRunning = false;
    }
  }

  private async advanceClaimAttemptWithLease(
    attempt: QrLoginAttemptEntity,
  ): Promise<void> {
    await this.leases.run(
      {
        name: `qr-identity-attempt:${attempt.id}`,
        ttlMs: 15_000,
        renewEveryMs: 5_000,
        hardTimeoutMs: 30_000,
        abortGraceMs: 5_000,
      },
      ({ signal }) => this.advanceClaimAttempt(attempt, signal),
    );
  }

  private async advanceClaimAttempt(
    attempt: QrLoginAttemptEntity,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!attempt.dxnetJobId) {
      return;
    }
    signal?.throwIfAborted();
    const job = await this.jobs.getWorker(attempt.dxnetJobId);
    await this.syncClaimAttemptProgress(attempt, job);
    if (job.status === 'failed' || job.status === 'canceled') {
      const errorMessage = job.error ?? 'DXNet identity job failed';
      const reason =
        job.errorCode === 'cabinet_friend_limit_reached'
          ? 'cabinet_friend_limit_reached'
          : 'dxnet_identity_failed';
      this.logger.warn(
        `QR-identity attemptId=${attempt.id} failed purpose=${attempt.purpose} cabinetUserId=${attempt.cabinetUserId} rivalName=${attempt.rivalName} computedRating=${attempt.computedRating} bot=${job.botUserFriendCode ?? attempt.botUserFriendCode} reason=${reason} error=${errorMessage}`,
      );
      await this.setAttemptStatus(attempt.id, 'failed', {
        error: errorMessage,
      });
      this.recordAttemptFailure(attempt.purpose, reason);
      return;
    }
    if (job.status === 'completed') {
      await this.completeClaimAttempt(attempt, job, signal);
    }
  }

  private async syncClaimAttemptProgress(
    attempt: QrLoginAttemptEntity,
    job: WorkerJobView,
  ): Promise<void> {
    await this.pg.db
      .update(qrLoginAttempts)
      .set({
        botUserFriendCode:
          job.botUserFriendCode ?? attempt.botUserFriendCode ?? null,
        status: this.claimAttemptStatus(job, attempt.status),
      })
      .where(
        and(
          eq(qrLoginAttempts.id, attempt.id),
          inArray(qrLoginAttempts.status, ACTIVE_ATTEMPT_STATUSES),
        ),
      );
  }

  private claimAttemptStatus(
    job: WorkerJobView,
    fallback: QrLoginStatus,
  ): QrLoginStatus {
    if (
      job.status === 'processing' &&
      (job.cabinetFriendshipStatus === 'pending' ||
        job.cabinetFriendshipStatus === 'running')
    ) {
      return 'adding_rival';
    }
    if (job.status === 'processing' || job.status === 'completed') {
      return 'waiting_snapshot';
    }
    return fallback;
  }

  private async completeClaimAttempt(
    attempt: QrLoginAttemptEntity,
    job: WorkerJobView,
    signal?: AbortSignal,
  ): Promise<void> {
    signal?.throwIfAborted();
    const [current] = await this.pg.db
      .select()
      .from(qrLoginAttempts)
      .where(eq(qrLoginAttempts.id, attempt.id))
      .limit(1);
    if (!current || !ACTIVE_ATTEMPT_STATUSES.includes(current.status)) {
      return;
    }
    const freshAfter = this.claimSnapshotFreshAfter(job, current.createdAt);
    const resultFriends = extractJobResultFriends(job);
    let resolved:
      | { kind: 'waiting' }
      | { kind: 'found'; friendCode: string; botFriendCode: string }
      | { kind: 'failed'; error: string };
    if (resultFriends && resultFriends.length > 0) {
      resolved = await this.identityMatcher.resolveAttemptFromFriends(
        current,
        resultFriends,
      );
      if (
        resolved.kind === 'failed' &&
        isJobResultIncomplete(job) &&
        typeof this.identityMatcher.resolveAttemptSnapshot === 'function'
      ) {
        const snapshotResolved =
          await this.identityMatcher.resolveAttemptSnapshot(
            current,
            freshAfter,
          );
        if (snapshotResolved.kind === 'found') {
          resolved = snapshotResolved;
        }
      }
    } else {
      resolved = await this.identityMatcher.resolveAttemptSnapshot(
        current,
        freshAfter,
      );
    }
    if (resolved.kind === 'waiting') {
      const snapshotWaitStartedAt = Math.max(
        freshAfter.getTime(),
        new Date(job.updatedAt).getTime(),
      );
      if (Date.now() - snapshotWaitStartedAt > 90_000) {
        const timeoutError = '未在超时时间内拿到可确认身份的好友列表快照';
        this.logger.warn(
          `QR-identity attemptId=${current.id} failed purpose=${current.purpose} cabinetUserId=${current.cabinetUserId} rivalName=${current.rivalName} computedRating=${current.computedRating} bot=${current.botUserFriendCode} reason=snapshot_timeout error=${timeoutError}`,
        );
        await this.setAttemptStatus(attempt.id, 'failed', {
          error: timeoutError,
        });
        this.recordAttemptFailure(current.purpose, 'snapshot_timeout');
      }
      return;
    }
    if (resolved.kind === 'failed') {
      const isFriendLimit =
        resolved.error.includes('未找到') &&
        (await this.isAddRivalZeroZeroUncertain(job));
      const reason = isFriendLimit
        ? 'cabinet_friend_limit_reached'
        : 'identity_match_failed';
      const error = isFriendLimit
        ? DXNET_JOB_USER_ERROR_MESSAGES.cabinet_friend_limit_reached
        : resolved.error;
      this.logger.warn(
        `QR-identity attemptId=${current.id} failed purpose=${current.purpose} cabinetUserId=${current.cabinetUserId} rivalName=${current.rivalName} computedRating=${current.computedRating} bot=${current.botUserFriendCode} reason=${reason} error=${resolved.error}`,
      );
      await this.setAttemptStatus(attempt.id, 'failed', { error });
      this.recordAttemptFailure(current.purpose, reason);
      return;
    }
    signal?.throwIfAborted();
    await this.completeResolvedClaim(
      current,
      resolved.friendCode,
      resolved.botFriendCode ?? current.botUserFriendCode ?? null,
    );
  }

  private async isAddRivalZeroZeroUncertain(job: WorkerJobView) {
    if (job.cabinetFriendshipStatus !== 'uncertain') {
      return false;
    }
    const [row] = await this.pg.db
      .select({ cf: jobs.cabinetFriendship })
      .from(jobs)
      .where(eq(jobs.id, job.id))
      .limit(1);
    return row?.cf?.returnCode1 === 0 && row?.cf?.returnCode2 === 0;
  }

  private claimSnapshotFreshAfter(
    job: WorkerJobView,
    attemptCreatedAt?: Date | string | null,
  ): Date {
    const refreshTimestamp =
      job.result && typeof job.result === 'object'
        ? (job.result as { friendsUpdatedAt?: unknown }).friendsUpdatedAt
        : null;
    const parsed =
      typeof refreshTimestamp === 'string' ? new Date(refreshTimestamp) : null;
    const candidateMs =
      parsed && Number.isFinite(parsed.getTime())
        ? parsed.getTime()
        : new Date(job.updatedAt).getTime();
    const attemptMs = attemptCreatedAt
      ? new Date(attemptCreatedAt).getTime()
      : 0;
    const floorMs = Number.isFinite(attemptMs) ? attemptMs : 0;
    return new Date(Math.max(candidateMs, floorMs));
  }

  private async completeResolvedClaim(
    current: QrLoginAttemptEntity,
    friendCode: string,
    botUserFriendCode?: string | null,
  ): Promise<void> {
    if (current.purpose === 'cabinet_binding') {
      await this.completeCabinetBindingClaim(current, friendCode);
      return;
    }
    await this.finalizeLoginForResolvedFriendCode({
      attemptId: current.id,
      friendCode,
      cabinetUserId: current.cabinetUserId,
      rivalName: current.rivalName,
      rating: current.computedRating,
      awakeningCount: current.expectedAwakeningCount ?? null,
      botUserFriendCode: botUserFriendCode ?? current.botUserFriendCode ?? null,
    });
  }

  private async completeCabinetBindingClaim(
    current: QrLoginAttemptEntity,
    friendCode: string,
  ): Promise<void> {
    if (friendCode !== current.expectedFriendCode) {
      this.logger.warn(
        `QR-identity attemptId=${current.id} failed purpose=${current.purpose} cabinetUserId=${current.cabinetUserId} rivalName=${current.rivalName} computedRating=${current.computedRating} expectedFriendCode=${current.expectedFriendCode} resolvedFriendCode=${friendCode} reason=friend_code_mismatch`,
      );
      await this.setAttemptStatus(current.id, 'failed', {
        error: '二维码反查出的好友码与当前登录账号不一致',
      });
      this.metrics?.recordCabinetBind('failed', 'friend_code_mismatch');
      return;
    }
    if (!current.ownerUserId) {
      await this.setAttemptStatus(current.id, 'failed', {
        error: 'binding attempt has no owner',
      });
      this.metrics?.recordCabinetBind('failed', 'no_owner');
      return;
    }
    const bound = await this.users.bindCabinetUserIdIfUnbound(
      current.ownerUserId,
      current.cabinetUserId,
    );
    if (!bound) {
      await this.setAttemptStatus(current.id, 'failed', {
        error: '当前账号已绑定其他二维码，本次旧请求未覆盖现有绑定',
      });
      this.metrics?.recordCabinetBind('failed', 'already_bound');
      return;
    }
    await this.setAttemptStatus(current.id, 'matched', {
      resolvedFriendCode: friendCode,
    });
    this.metrics?.recordCabinetBind('success');
  }

  private recordAttemptFailure(
    purpose: string | undefined,
    errorCode: string,
  ): void {
    if (purpose === 'cabinet_binding') {
      this.metrics?.recordCabinetBind('failed', errorCode);
    } else {
      this.metrics?.recordAuthRegister('cabinet_qr', 'failed', errorCode);
    }
  }

  async getRunningRivalNames(): Promise<string[]> {
    const rows = await this.pg.db
      .select({ rivalName: qrLoginAttempts.rivalName })
      .from(qrLoginAttempts)
      .where(
        and(
          inArray(qrLoginAttempts.status, ACTIVE_ATTEMPT_STATUSES),
          isNotNull(qrLoginAttempts.rivalName),
          ne(qrLoginAttempts.rivalName, ''),
        ),
      );

    return [
      ...new Set(
        rows
          .map((row) => row.rivalName?.trim())
          .filter((name): name is string => Boolean(name)),
      ),
    ];
  }
}

function extractJobResultFriends(job: WorkerJobView): BotFriendRow[] | null {
  if (!job.result || typeof job.result !== 'object') {
    return null;
  }
  const rawFriends = (job.result as { friends?: unknown }).friends;
  if (!Array.isArray(rawFriends)) {
    return null;
  }
  const out: BotFriendRow[] = [];
  for (const item of rawFriends) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const row = item as Record<string, unknown>;
    if (typeof row.friendCode !== 'string' || !row.friendCode.trim()) {
      continue;
    }
    out.push({
      friendCode: row.friendCode.trim(),
      userName: typeof row.userName === 'string' ? row.userName : null,
      rating:
        typeof row.rating === 'number' && Number.isFinite(row.rating)
          ? row.rating
          : null,
      awakeningCount:
        typeof row.awakeningCount === 'number' &&
        Number.isFinite(row.awakeningCount)
          ? row.awakeningCount
          : null,
    });
  }
  return out.length > 0 ? out : null;
}

function isJobResultIncomplete(job: WorkerJobView): boolean {
  if (!job.result || typeof job.result !== 'object') {
    return false;
  }
  return (job.result as { isComplete?: unknown }).isComplete === false;
}
