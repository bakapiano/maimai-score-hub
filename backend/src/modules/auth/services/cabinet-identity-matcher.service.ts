import { Injectable, Logger } from '@nestjs/common';
import { eq } from 'drizzle-orm';

import {
  buildB50RatingSummary,
  DXNET_PRIORITY,
  type B50ScoreLike,
  type SdgbWorkerMusicEntry,
} from '@maimai-score-hub/shared';

import { PgService } from '../../../common/pg/pg.service';
import { musics, qrLoginAttempts } from '../../../common/pg/schema';
import { getRating } from '../../../common/rating';
import { BotFriendSnapshotService } from '../../bots/services/bot-friend-snapshot.service';
import { BotStatusService } from '../../bots/services/bot-status.service';
import { JobService } from '../../job/services/job.service';
import type { ChartPayload } from '../../music/music.types';
import { SdgbJobDispatcher } from '../../sdgb-worker/services/sdgb-job.dispatcher';
import { DxnetRoutingControlService } from '../../job/services/dxnet-routing-control.service';
import type { QrLoginAttemptEntity as QrIdentityAttempt } from '../auth.types';
import { randomUUID } from 'node:crypto';

export type CabinetIdentityScan = Awaited<
  ReturnType<SdgbJobDispatcher['scanQr']>
>;

export type CabinetIdentityMatchStage = 'adding_rival' | 'waiting_snapshot';

export interface PreparedCabinetIdentity {
  cabinetUserId: number;
  rivalName: string;
  rating: number;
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
        friendCode: this.findUniqueFriendCode(
          snapshot.friends,
          attempt.rivalName,
          attempt.computedRating,
        ),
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
      throw new Error(
        '当前没有可用的、配置了 cabinetUserId 的 bot，请稍后重试或使用 friendCode 登录',
      );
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
      await options.onStage?.('adding_rival');
      const rival = await this.sdgb.addRival(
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
      this.logger.log(
        `${options.context} addRival rc1=${rival.returnCode1} rc2=${rival.returnCode2}`,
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
      return this.findUniqueFriendCode(
        snap.friends,
        identity.rivalName,
        identity.rating,
      );
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      this.logger.warn(
        `${options.context} resolveFriendCode failed purpose=${options.source ?? 'qr_login'} cabinetUserId=${identity.cabinetUserId} rivalName=${identity.rivalName} computedRating=${identity.rating} bot=${identity.bot.friendCode} error=${errorMessage}`,
      );
      throw error;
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

  private findUniqueFriendCode(
    friends: Array<{
      friendCode: string;
      userName: string | null;
      rating: number | null;
    }>,
    rivalName: string,
    rating: number,
  ): string {
    const normalizedRivalName = rivalName.trim();
    const nameMatches = friends.filter(
      (candidate) => (candidate.userName ?? '').trim() === normalizedRivalName,
    );

    // Tier 1: exact (name, rating) match.
    const exactMatches = nameMatches.filter(
      (candidate) => candidate.rating === rating,
    );
    if (exactMatches.length === 1) {
      return exactMatches[0].friendCode;
    }
    if (exactMatches.length > 1) {
      const candidates = exactMatches
        .map(
          (candidate) =>
            `${candidate.friendCode}(${candidate.userName}|${candidate.rating})`,
        )
        .join(', ');
      this.logger.warn(
        `identity match failed reason=ambiguous_exact_match name=${normalizedRivalName} computedRating=${rating} count=${exactMatches.length} candidates=[${candidates}]`,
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
      const candidates = tolerantMatches
        .map(
          (candidate) =>
            `${candidate.friendCode}(${candidate.userName}|${candidate.rating}|diff=${(candidate.rating ?? 0) - rating})`,
        )
        .join(', ');
      this.logger.warn(
        `identity match failed reason=ambiguous_tolerant_match name=${normalizedRivalName} computedRating=${rating} tolerance=${IDENTITY_RATING_TOLERANCE} count=${tolerantMatches.length} candidates=[${candidates}]`,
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
    const reason = hasRatingMismatch ? 'rating_mismatch' : 'name_not_found';
    const sample = friends
      .slice(0, 5)
      .map(
        (candidate) =>
          `${candidate.friendCode}(${candidate.userName}|${candidate.rating})`,
      )
      .join(', ');
    const nameMatchSample = nameMatches
      .slice(0, 5)
      .map(
        (candidate) =>
          `${candidate.friendCode}(${candidate.userName}|${candidate.rating})`,
      )
      .join(', ');
    this.logger.warn(
      `identity match failed reason=${reason} name=${normalizedRivalName} computedRating=${rating} tolerance=${IDENTITY_RATING_TOLERANCE} friendsCount=${friends.length} nameMatches=[${nameMatchSample}] sample=[${sample}]`,
    );
    throw new Error(
      `bot 好友列表里未找到 name=${rivalName} rating=${rating}(±${IDENTITY_RATING_TOLERANCE}) 的记录 (sample: ${sample})`,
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
