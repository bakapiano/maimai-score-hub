import { Injectable, Logger, Optional } from '@nestjs/common';
import { and, eq, inArray, isNotNull, ne } from 'drizzle-orm';

import {
  buildB50RatingSummary,
  DXNET_PRIORITY,
  type B50ScoreLike,
  type SdgbWorkerMusicEntry,
} from '@maimai-score-hub/shared';

import { PgService } from '../../../common/pg/pg.service';
import { musics, qrLoginAttempts, users } from '../../../common/pg/schema';
import { getRating } from '../../../common/rating';
import { BotFriendMutationBarrierService } from '../../bots/services/bot-friend-mutation-barrier.service';
import {
  BotFriendSnapshotService,
  type BotFriendRow,
} from '../../bots/services/bot-friend-snapshot.service';
import { BotStatusService } from '../../bots/services/bot-status.service';
import { JobService } from '../../job/services/job.service';
import type { ChartPayload } from '../../music/music.types';
import { SdgbJobDispatcher } from '../../sdgb-worker/services/sdgb-job.dispatcher';
import { DxnetRoutingControlService } from '../../job/services/dxnet-routing-control.service';
import type {
  CabinetRatingSource,
  QrLoginAttemptEntity as QrIdentityAttempt,
} from '../auth.types';
import { randomUUID } from 'node:crypto';

export type CabinetIdentityScan = Awaited<
  ReturnType<SdgbJobDispatcher['scanQr']>
>;

export type CabinetIdentityMatchStage = 'adding_rival' | 'waiting_snapshot';

export interface PreparedCabinetIdentity {
  cabinetUserId: number;
  rivalName: string;
  rating: number;
  totalAwake: number | null;
  ratingSource: CabinetRatingSource;
  lastRomVersion?: string | null;
  lastDataVersion?: string | null;
  bot: {
    friendCode: string;
    cabinetUserId: number;
  };
}

export type PreparedCabinetIdentityCore = Omit<PreparedCabinetIdentity, 'bot'>;

interface ResolveOptions {
  tagPrefix: string;
  context: string;
  source?: 'qr_login' | 'cabinet_binding';
  onStage?: (stage: CabinetIdentityMatchStage) => void | Promise<void>;
}

const IDENTITY_RATING_TOLERANCE = 50;

/** Shared slow-path identity resolver used by QR login and QR binding. */
@Injectable()
export class CabinetIdentityMatcherService {
  private readonly logger = new Logger(CabinetIdentityMatcherService.name);

  constructor(
    private readonly sdgb: SdgbJobDispatcher,
    private readonly botStatus: BotStatusService,
    private readonly snapshot: BotFriendSnapshotService,
    private readonly jobs: JobService,
    private readonly pg: PgService,
    private readonly routingControl: DxnetRoutingControlService,
    @Optional()
    private readonly friendMutationBarrier?: BotFriendMutationBarrierService,
  ) {}

  async isClaimIdentityEnabled(): Promise<boolean> {
    const control = await this.routingControl.get();
    return this.routingControl.isClaimFlowEnabled(control, 'qr_identity', null);
  }

  async prepareIdentity(
    scan: CabinetIdentityScan,
  ): Promise<PreparedCabinetIdentityCore> {
    if (!scan.rivalName) {
      throw new Error('cabinet did not return rival name; cannot match');
    }
    if (
      typeof scan.playerRating === 'number' &&
      Number.isFinite(scan.playerRating)
    ) {
      const totalAwake =
        typeof scan.totalAwake === 'number' && Number.isFinite(scan.totalAwake)
          ? scan.totalAwake
          : null;
      const lastRomVersion = scan.lastRomVersion ?? null;
      const lastDataVersion = scan.lastDataVersion ?? null;
      if (lastRomVersion || lastDataVersion) {
        this.logger.log(
          `QR preview identity cabinetUserId=${scan.cabinetUserId} rating=${scan.playerRating} totalAwake=${totalAwake ?? 'null'} lastRomVersion=${lastRomVersion ?? ''} lastDataVersion=${lastDataVersion ?? ''}`,
        );
      }
      return {
        cabinetUserId: scan.cabinetUserId,
        rivalName: scan.rivalName,
        rating: scan.playerRating,
        totalAwake,
        ratingSource: 'preview',
        ...(lastRomVersion !== null ? { lastRomVersion } : {}),
        ...(lastDataVersion !== null ? { lastDataVersion } : {}),
      };
    }

    const rating = await this.computeB50(scan.music);
    if (rating === null) {
      throw new Error(
        '无法从机台成绩计算 rating（可能 music 表未同步），请稍后重试',
      );
    }
    return {
      cabinetUserId: scan.cabinetUserId,
      rivalName: scan.rivalName,
      rating,
      totalAwake: null,
      ratingSource: 'computed_b50',
    };
  }

  async startClaimResolution(
    scan: CabinetIdentityScan,
    input: {
      purpose: 'login' | 'cabinet_binding';
      ownerUserId?: string | null;
      expectedFriendCode?: string | null;
    },
  ): Promise<{ attemptId: string; identity: PreparedCabinetIdentityCore }> {
    const identity = await this.prepareIdentity(scan);
    const attemptId = randomUUID();
    const dxnetJobId = randomUUID();
    await this.pg.db.insert(qrLoginAttempts).values({
      id: attemptId,
      purpose: input.purpose,
      ownerUserId: input.ownerUserId ?? null,
      expectedFriendCode: input.expectedFriendCode ?? null,
      status: 'pending',
      cabinetUserId: identity.cabinetUserId,
      rivalName: identity.rivalName,
      computedRating: identity.rating,
      expectedAwakeningCount: identity.totalAwake,
      ratingSource: identity.ratingSource,
      beforeFriendCodes: null,
      botUserFriendCode: null,
      dxnetJobId,
      resolvedFriendCode: null,
      token: null,
      refreshToken: null,
      error: null,
    });
    try {
      const job = await this.jobs.createIdentityResolution({
        jobId: dxnetJobId,
        attemptId,
        source: input.purpose === 'login' ? 'qr_login' : 'cabinet_binding',
      });
      if (job.jobId !== dxnetJobId) {
        throw new Error('DXNet identity job id mismatch');
      }
    } catch (error) {
      await this.pg.db
        .update(qrLoginAttempts)
        .set({
          status: 'failed',
          error: error instanceof Error ? error.message : String(error),
        })
        .where(eq(qrLoginAttempts.id, attemptId));
      throw error;
    }
    return { attemptId, identity };
  }

  async resolveAttemptSnapshot(
    attempt: QrIdentityAttempt,
    freshAfter: Date,
  ): Promise<
    | { kind: 'waiting' }
    | { kind: 'found'; friendCode: string; botFriendCode: string }
    | { kind: 'failed'; error: string }
  > {
    if (
      !attempt.botUserFriendCode ||
      !attempt.rivalName ||
      attempt.computedRating === null
    ) {
      return { kind: 'waiting' };
    }
    const snapshot = await this.snapshot.get(attempt.botUserFriendCode);
    if (
      !snapshot?.updatedAt ||
      snapshot.updatedAt.getTime() < freshAfter.getTime()
    ) {
      return { kind: 'waiting' };
    }
    try {
      return {
        kind: 'found',
        friendCode: await this.findUniqueFriendCode(snapshot.friends, {
          cabinetUserId: attempt.cabinetUserId,
          rivalName: attempt.rivalName,
          rating: attempt.computedRating,
          totalAwake: attempt.expectedAwakeningCount ?? null,
          ratingSource: attempt.ratingSource ?? 'computed_b50',
          beforeFriendCodes: attempt.beforeFriendCodes ?? null,
        }),
        botFriendCode: attempt.botUserFriendCode,
      };
    } catch (error) {
      return {
        kind: 'failed',
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async resolveAttemptFromFriends(
    attempt: QrIdentityAttempt,
    friends: ReadonlyArray<BotFriendRow>,
  ): Promise<
    | { kind: 'found'; friendCode: string; botFriendCode: string }
    | { kind: 'failed'; error: string }
  > {
    if (
      !attempt.botUserFriendCode ||
      !attempt.rivalName ||
      attempt.computedRating === null
    ) {
      return {
        kind: 'failed',
        error: '二维码匹配上下文不完整',
      };
    }
    try {
      return {
        kind: 'found',
        friendCode: await this.findUniqueFriendCode(friends, {
          cabinetUserId: attempt.cabinetUserId,
          rivalName: attempt.rivalName,
          rating: attempt.computedRating,
          totalAwake: attempt.expectedAwakeningCount ?? null,
          ratingSource: attempt.ratingSource ?? 'computed_b50',
          beforeFriendCodes: attempt.beforeFriendCodes ?? null,
        }),
        botFriendCode: attempt.botUserFriendCode,
      };
    } catch (error) {
      return {
        kind: 'failed',
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async prepare(scan: CabinetIdentityScan): Promise<PreparedCabinetIdentity> {
    const identity = await this.prepareIdentity(scan);

    const control = await this.routingControl.get();
    const pickedBot = await this.botStatus.pickAvailableCabinetBot({
      allowlist: control.botAllowlist,
    });
    if (!pickedBot || pickedBot.cabinetUserId === null) {
      throw new Error('同步服务暂时繁忙，请稍后重试或改用好友码登录');
    }

    return {
      ...identity,
      bot: {
        friendCode: pickedBot.friendCode,
        cabinetUserId: pickedBot.cabinetUserId,
      },
    };
  }

  async match(
    scan: CabinetIdentityScan,
    options: ResolveOptions,
  ): Promise<PreparedCabinetIdentity & { friendCode: string }> {
    const prepared = await this.prepare(scan);
    const friendCode = await this.resolveFriendCode(prepared, options);
    return { ...prepared, friendCode };
  }

  async resolveFriendCode(
    identity: PreparedCabinetIdentity,
    options: ResolveOptions,
  ): Promise<string> {
    try {
      const preSnap =
        typeof this.snapshot?.get === 'function'
          ? await this.snapshot.get(identity.bot.friendCode).catch(() => null)
          : null;
      const beforeFriendCodes = preSnap?.updatedAt
        ? preSnap.friends.map((friend) => friend.friendCode)
        : null;

      await options.onStage?.('adding_rival');
      const runAddRival = () =>
        this.sdgb.addRival(
          {
            botCabinetUserId: identity.bot.cabinetUserId,
            targetCabinetUserId: identity.cabinetUserId,
          },
          {
            tag: `${options.tagPrefix}-add:${identity.cabinetUserId}`,
            timeoutMs: 60_000,
            priority: DXNET_PRIORITY.immediate,
          },
        );
      const rival = this.friendMutationBarrier
        ? await this.friendMutationBarrier.runWithMutationSlot(
            identity.bot.friendCode,
            'interactive',
            runAddRival,
          )
        : await runAddRival();
      this.logger.log(
        `${options.context} addRival rc1=${rival.returnCode1} rc2=${rival.returnCode2}`,
      );
      const addRivalReturnedZeroZero = this.checkAddRivalZeroZero(
        rival,
        preSnap?.friends.length ?? 0,
      );
      const triggeredAt = new Date();

      await options.onStage?.('waiting_snapshot');
      const refreshJob = await this.jobs.create({
        friendCode: identity.bot.friendCode,
        jobType: 'get_full_friend_list',
        source: options.source ?? 'qr_login',
        botUserFriendCode: identity.bot.friendCode,
        cancelActiveJobs: false,
      });
      this.logger.log(
        `${options.context} dispatched full friend-list refresh job=${refreshJob.jobId} bot=${identity.bot.friendCode}`,
      );

      const snap = await this.pollFreshSnapshot(
        identity.bot.friendCode,
        triggeredAt,
      );
      if (!snap?.updatedAt) {
        throw new Error(
          '未在超时时间内拿到 bot 最新好友列表快照（worker 未上报），请稍后重试',
        );
      }
      this.logger.log(
        `${options.context} snapshot updatedAt=${snap.updatedAt.toISOString()} friends=${snap.friends.length}`,
      );
      return await this.matchRefreshedFriendSnapshot(
        snap.friends,
        identity,
        addRivalReturnedZeroZero ? null : beforeFriendCodes,
        addRivalReturnedZeroZero,
      );
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      this.logger.warn(
        `${options.context} resolveFriendCode failed purpose=${options.source ?? 'qr_login'} cabinetUserId=${identity.cabinetUserId} rivalName=${identity.rivalName} computedRating=${identity.rating} ratingSource=${identity.ratingSource ?? 'computed_b50'} totalAwake=${identity.totalAwake ?? 'null'} bot=${identity.bot.friendCode} error=${errorMessage}`,
      );
      throw error;
    }
  }

  private checkAddRivalZeroZero(
    rival: { returnCode1: number; returnCode2: number },
    botFriendCount: number,
  ): boolean {
    if (rival.returnCode1 !== 0 || rival.returnCode2 !== 0) {
      return false;
    }
    if (botFriendCount >= 95) {
      throw new Error('自动加好友失败，请稍后重试或改用好友码登录');
    }
    // Wahlap UserFriendRegistApi returns (0, 0) both when the user's friend
    // list is full (100) and when the bot and user are already friends.
    return true;
  }

  private async matchRefreshedFriendSnapshot(
    friends: ReadonlyArray<BotFriendRow>,
    identity: PreparedCabinetIdentity,
    beforeFriendCodes: readonly string[] | null,
    addRivalReturnedZeroZero: boolean,
  ): Promise<string> {
    try {
      return await this.findUniqueFriendCode(friends, {
        cabinetUserId: identity.cabinetUserId,
        rivalName: identity.rivalName,
        rating: identity.rating,
        totalAwake: identity.totalAwake ?? null,
        ratingSource: identity.ratingSource ?? 'computed_b50',
        beforeFriendCodes,
      });
    } catch (matchError) {
      const matchMessage =
        matchError instanceof Error ? matchError.message : String(matchError);
      if (addRivalReturnedZeroZero && matchMessage.includes('未找到')) {
        throw new Error(
          '你的舞萌好友可能已满 100 人，请删除 1 位好友后重新扫码',
        );
      }
      throw matchError;
    }
  }

  private async pollFreshSnapshot(botFriendCode: string, triggeredAt: Date) {
    const snapshotWaitDeadlineMs = 90_000;
    const snapshotPollIntervalMs = 2_000;
    const deadline = Date.now() + snapshotWaitDeadlineMs;
    let snap = await this.snapshot.get(botFriendCode);
    while (
      Date.now() < deadline &&
      (!snap?.updatedAt || snap.updatedAt.getTime() <= triggeredAt.getTime())
    ) {
      await new Promise((resolve) =>
        setTimeout(resolve, snapshotPollIntervalMs),
      );
      snap = await this.snapshot.get(botFriendCode);
    }
    return snap?.updatedAt && snap.updatedAt.getTime() > triggeredAt.getTime()
      ? snap
      : null;
  }

  private async findFriendCodesBoundToOtherCabinetUser(
    friendCodes: readonly string[],
    cabinetUserId: number,
  ): Promise<Set<string>> {
    if (friendCodes.length === 0 || !this.pg?.db?.select) {
      return new Set();
    }
    const rows = await this.pg.db
      .select({
        friendCode: users.friendCode,
      })
      .from(users)
      .where(
        and(
          inArray(users.friendCode, [...friendCodes]),
          isNotNull(users.cabinetUserId),
          ne(users.cabinetUserId, cabinetUserId),
        ),
      );
    return new Set(rows.map((row) => row.friendCode));
  }

  private async findUniqueFriendCode(
    friends: ReadonlyArray<BotFriendRow>,
    expected: {
      cabinetUserId: number;
      rivalName: string;
      rating: number;
      totalAwake: number | null;
      ratingSource: CabinetRatingSource;
      beforeFriendCodes?: readonly string[] | null;
    },
  ): Promise<string> {
    const { rivalName, rating, totalAwake, ratingSource } = expected;
    const normalizedRivalName = rivalName.trim();
    const rawNameMatches = friends.filter(
      (candidate) => (candidate.userName ?? '').trim() === normalizedRivalName,
    );

    const boundToOther = await this.findFriendCodesBoundToOtherCabinetUser(
      rawNameMatches.map((candidate) => candidate.friendCode),
      expected.cabinetUserId,
    );
    const nameMatches = rawNameMatches.filter(
      (candidate) => !boundToOther.has(candidate.friendCode),
    );
    const excludedBoundCount = rawNameMatches.length - nameMatches.length;

    const beforeSet = Array.isArray(expected.beforeFriendCodes)
      ? new Set(expected.beforeFriendCodes)
      : null;
    const filterDelta = (candidates: readonly BotFriendRow[]) =>
      beforeSet
        ? candidates.filter((candidate) => !beforeSet.has(candidate.friendCode))
        : null;
    const isZeroActivity =
      rating === 0 && (totalAwake === null || totalAwake === 0);

    if (ratingSource === 'preview') {
      return this.matchPreviewCandidates({
        friends,
        nameMatches,
        excludedBoundCount,
        rivalName,
        normalizedRivalName,
        rating,
        totalAwake,
        isZeroActivity,
        filterDelta,
      });
    }

    return this.matchLegacyB50Candidates({
      friends,
      nameMatches,
      excludedBoundCount,
      rivalName,
      normalizedRivalName,
      rating,
      isZeroActivity,
      filterDelta,
    });
  }

  private matchLegacyB50Candidates(input: {
    friends: ReadonlyArray<BotFriendRow>;
    nameMatches: ReadonlyArray<BotFriendRow>;
    excludedBoundCount: number;
    rivalName: string;
    normalizedRivalName: string;
    rating: number;
    isZeroActivity: boolean;
    filterDelta: (candidates: readonly BotFriendRow[]) => BotFriendRow[] | null;
  }): string {
    const {
      friends,
      nameMatches,
      excludedBoundCount,
      rivalName,
      normalizedRivalName,
      rating,
      isZeroActivity,
      filterDelta,
    } = input;

    // Legacy computed_b50 path: two-tier exact + ±50 tolerance matching.
    const exactMatches = nameMatches.filter(
      (candidate) => candidate.rating === rating,
    );
    if (exactMatches.length === 1) {
      return exactMatches[0].friendCode;
    }
    if (exactMatches.length > 1) {
      if (!isZeroActivity) {
        const deltaMatches = filterDelta(exactMatches);
        if (deltaMatches && deltaMatches.length === 1) {
          this.logger.log(
            `identity delta disambiguation ratingSource=computed_b50 tier=exact name=${normalizedRivalName} computedRating=${rating} totalMatches=${exactMatches.length} friendCode=${deltaMatches[0].friendCode}`,
          );
          return deltaMatches[0].friendCode;
        }
      }
      const candidates = exactMatches
        .map(
          (candidate) =>
            `${candidate.friendCode}(${candidate.userName}|${candidate.rating})`,
        )
        .join(', ');
      this.logger.warn(
        `identity match failed reason=ambiguous_exact_match name=${normalizedRivalName} computedRating=${rating} count=${exactMatches.length} excludedBound=${excludedBoundCount} candidates=[${candidates}]`,
      );
      throw new Error(
        `候选好友里找到 ${exactMatches.length} 个 name=${rivalName} rating=${rating} 的记录，请使用 friendCode 登录`,
      );
    }

    // Tier 2: tolerant match within ±50 rating (covers AP/AP+ +1 bonuses
    // unavailable in SDGB scanQr music payloads).
    const tolerantMatches = nameMatches.filter(
      (candidate) =>
        candidate.rating !== null &&
        Number.isFinite(candidate.rating) &&
        Math.abs(candidate.rating - rating) <= IDENTITY_RATING_TOLERANCE,
    );
    if (tolerantMatches.length === 1) {
      const matched = tolerantMatches[0];
      const matchedRating = matched.rating!;
      const diff = matchedRating - rating;
      this.logger.log(
        `identity tolerant match name=${normalizedRivalName} computedRating=${rating} matchedRating=${matchedRating} diff=${diff >= 0 ? `+${diff}` : diff} friendCode=${matched.friendCode}`,
      );
      return matched.friendCode;
    }
    if (tolerantMatches.length > 1) {
      if (!isZeroActivity) {
        const deltaMatches = filterDelta(tolerantMatches);
        if (deltaMatches && deltaMatches.length === 1) {
          const matched = deltaMatches[0];
          const matchedRating = matched.rating!;
          const diff = matchedRating - rating;
          this.logger.log(
            `identity delta disambiguation ratingSource=computed_b50 tier=tolerant name=${normalizedRivalName} computedRating=${rating} matchedRating=${matchedRating} diff=${diff >= 0 ? `+${diff}` : diff} totalMatches=${tolerantMatches.length} friendCode=${matched.friendCode}`,
          );
          return matched.friendCode;
        }
      }
      const candidates = tolerantMatches
        .map(
          (candidate) =>
            `${candidate.friendCode}(${candidate.userName}|${candidate.rating}|diff=${(candidate.rating ?? 0) - rating})`,
        )
        .join(', ');
      this.logger.warn(
        `identity match failed reason=ambiguous_tolerant_match name=${normalizedRivalName} computedRating=${rating} tolerance=${IDENTITY_RATING_TOLERANCE} count=${tolerantMatches.length} excludedBound=${excludedBoundCount} candidates=[${candidates}]`,
      );
      throw new Error(
        `候选好友里找到 ${tolerantMatches.length} 个 name=${rivalName} rating≈${rating}(±${IDENTITY_RATING_TOLERANCE}) 的记录，请使用 friendCode 登录`,
      );
    }

    const hasRatingMismatch = nameMatches.some(
      (candidate) =>
        candidate.rating !== null &&
        Number.isFinite(candidate.rating) &&
        Math.abs(candidate.rating - rating) > IDENTITY_RATING_TOLERANCE,
    );
    const reason = hasRatingMismatch
      ? 'rating_mismatch'
      : excludedBoundCount > 0
        ? 'already_bound'
        : 'name_not_found';
    const sample = formatCandidateSample(friends);
    const nameMatchSample = formatCandidateSample(nameMatches);
    this.logger.warn(
      `identity match failed reason=${reason} name=${normalizedRivalName} computedRating=${rating} tolerance=${IDENTITY_RATING_TOLERANCE} excludedBound=${excludedBoundCount} friendsCount=${friends.length} nameMatches=[${nameMatchSample}] sample=[${sample}]`,
    );
    throw new Error(
      `bot 好友列表里未找到 name=${rivalName} rating=${rating}(±${IDENTITY_RATING_TOLERANCE}) 的记录 (sample: ${sample})`,
    );
  }

  private matchPreviewCandidates(input: {
    friends: ReadonlyArray<BotFriendRow>;
    nameMatches: ReadonlyArray<BotFriendRow>;
    excludedBoundCount: number;
    rivalName: string;
    normalizedRivalName: string;
    rating: number;
    totalAwake: number | null;
    isZeroActivity: boolean;
    filterDelta: (candidates: readonly BotFriendRow[]) => BotFriendRow[] | null;
  }): string {
    const {
      friends,
      nameMatches,
      excludedBoundCount,
      rivalName,
      normalizedRivalName,
      rating,
      totalAwake,
      isZeroActivity,
      filterDelta,
    } = input;

    // Preview mode: exact rating match ONLY (Wahlap GetUserPreviewApi.playerRating
    // matches DXNet rating_block identically, no ±50 tolerance needed).
    const ratingMatches = nameMatches.filter(
      (candidate) => candidate.rating === rating,
    );

    // When both preview totalAwake and DXNet snapshot awakeningCount are known,
    // require an exact match; keep candidates with null/absent awakeningCount for
    // rolling-deploy compatibility with older DXNet workers.
    const verifiedMatches =
      totalAwake !== null && Number.isFinite(totalAwake)
        ? ratingMatches.filter(
            (candidate) =>
              candidate.awakeningCount === null ||
              candidate.awakeningCount === undefined ||
              !Number.isFinite(candidate.awakeningCount) ||
              candidate.awakeningCount === totalAwake,
          )
        : ratingMatches;

    if (verifiedMatches.length === 1) {
      return verifiedMatches[0].friendCode;
    }

    if (verifiedMatches.length > 1) {
      // Zero-activity fail-closed: (rating=0, totalAwake=0/null) has low entropy,
      // so never guess via delta when multiple matching candidates exist.
      if (isZeroActivity) {
        const candidates = verifiedMatches
          .map(
            (candidate) =>
              `${candidate.friendCode}(${candidate.userName}|${candidate.rating}|awake=${candidate.awakeningCount ?? 'null'})`,
          )
          .join(', ');
        this.logger.warn(
          `identity match failed reason=ambiguous_zero_activity ratingSource=preview name=${normalizedRivalName} rating=${rating} totalAwake=${totalAwake ?? 'null'} count=${verifiedMatches.length} excludedBound=${excludedBoundCount} candidates=[${candidates}]`,
        );
        throw new Error(
          `零活跃度账号在候选好友里找到 ${verifiedMatches.length} 个同名同分记录，无法安全确认身份，请使用 friendCode 登录`,
        );
      }

      const deltaMatches = filterDelta(verifiedMatches);
      if (deltaMatches && deltaMatches.length === 1) {
        this.logger.log(
          `identity delta disambiguation ratingSource=preview name=${normalizedRivalName} rating=${rating} totalAwake=${totalAwake ?? 'null'} totalMatches=${verifiedMatches.length} friendCode=${deltaMatches[0].friendCode}`,
        );
        return deltaMatches[0].friendCode;
      }

      const candidates = verifiedMatches
        .map(
          (candidate) =>
            `${candidate.friendCode}(${candidate.userName}|${candidate.rating}|awake=${candidate.awakeningCount ?? 'null'})`,
        )
        .join(', ');
      this.logger.warn(
        `identity match failed reason=ambiguous_preview_match ratingSource=preview name=${normalizedRivalName} rating=${rating} totalAwake=${totalAwake ?? 'null'} count=${verifiedMatches.length} deltaCount=${deltaMatches?.length ?? 'none'} excludedBound=${excludedBoundCount} candidates=[${candidates}]`,
      );
      throw new Error(
        `候选好友里找到 ${verifiedMatches.length} 个 name=${rivalName} rating=${rating} 的记录，请使用 friendCode 登录`,
      );
    }

    const reason =
      ratingMatches.length > 0
        ? 'awakening_mismatch'
        : nameMatches.some(
              (candidate) =>
                candidate.rating !== null && Number.isFinite(candidate.rating),
            )
          ? 'rating_mismatch'
          : excludedBoundCount > 0
            ? 'already_bound'
            : 'name_not_found';
    const sample = friends
      .slice(0, 5)
      .map(
        (candidate) =>
          `${candidate.friendCode}(${candidate.userName}|${candidate.rating}|awake=${candidate.awakeningCount ?? 'null'})`,
      )
      .join(', ');
    const nameMatchSample = nameMatches
      .slice(0, 5)
      .map(
        (candidate) =>
          `${candidate.friendCode}(${candidate.userName}|${candidate.rating}|awake=${candidate.awakeningCount ?? 'null'})`,
      )
      .join(', ');
    this.logger.warn(
      `identity match failed reason=${reason} ratingSource=preview name=${normalizedRivalName} rating=${rating} totalAwake=${totalAwake ?? 'null'} excludedBound=${excludedBoundCount} friendsCount=${friends.length} nameMatches=[${nameMatchSample}] sample=[${sample}]`,
    );
    throw new Error(
      `bot 好友列表里未找到 name=${rivalName} rating=${rating}${totalAwake !== null ? ` awake=${totalAwake}` : ''} 的记录 (sample: ${sample})`,
    );
  }

  /** Map cabinet observations to the shared current-catalog B50 calculation. */
  private async computeB50(
    music: SdgbWorkerMusicEntry[],
  ): Promise<number | null> {
    const allMusic: Array<{
      id: string;
      type?: string;
      isNew?: boolean | null;
      charts?: ChartPayload[];
    }> = await this.pg.db
      .select({
        id: musics.id,
        type: musics.type,
        isNew: musics.isNew,
        charts: musics.charts,
      })
      .from(musics);
    const byId = new Map(allMusic.map((item) => [item.id, item]));

    const rows: B50ScoreLike[] = [];
    for (const entry of music) {
      const metadata = byId.get(String(entry.musicId));
      if (!metadata) {
        continue;
      }
      for (const detail of entry.userRivalMusicDetailList ?? []) {
        if (detail.level === 10) {
          continue;
        }
        const detailLevel =
          metadata.charts?.[detail.level]?.detailLevel ?? null;
        if (detailLevel === null) {
          continue;
        }
        const fc = detail.achievement === 1010000 ? 'app' : undefined;
        const rowRating = getRating(
          detailLevel,
          detail.achievement / 10_000,
          fc,
        );
        if (!Number.isFinite(rowRating) || rowRating <= 0) {
          continue;
        }
        rows.push({
          musicId: metadata.id,
          type: metadata.type,
          isNew: metadata.isNew ?? null,
          rating: rowRating,
        });
      }
    }
    if (!rows.length) {
      return null;
    }

    return buildB50RatingSummary(rows, byId).totalSum;
  }
}

function formatCandidateSample(
  candidates: ReadonlyArray<BotFriendRow>,
): string {
  return candidates
    .slice(0, 5)
    .map((c) => `${c.friendCode}(${c.userName}|${c.rating})`)
    .join(', ');
}
