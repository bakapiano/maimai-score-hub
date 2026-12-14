import {
  ConflictException,
  Injectable,
  Logger,
  OnModuleInit,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import {
  GetMusicScoreResultSchema,
  type CabinetScoreJob,
  type GetMusicScoreResult,
} from '@maimai-score-hub/shared';

import { RedisService } from '../../common/redis/redis.service';
import { ProberExportService } from '../prober-export/services/prober-export.service';
import type { SdgbJobEntity } from '../sdgb-worker/sdgb-job.types';
import {
  SdgbMusicScorePersistError,
  type SdgbMusicScorePersistContext,
} from '../sdgb-worker/services/sdgb-nats-music-score-runner.service';
import {
  SdgbJobService,
  type SdgbJobView,
} from '../sdgb-worker/services/sdgb-job.service';
import { SyncService } from '../sync/services/sync.service';
import { UsersService } from '../users/services/users.service';

const CREATE_LOCK_TTL_MS = 10_000;

export type CabinetScorePersistContext = SdgbMusicScorePersistContext;

@Injectable()
export class CabinetScoreSyncService implements OnModuleInit {
  private readonly logger = new Logger(CabinetScoreSyncService.name);

  constructor(
    private readonly redis: RedisService,
    private readonly sdgbJobs: SdgbJobService,
    private readonly users: UsersService,
    private readonly syncs: SyncService,
    private readonly proberExports: ProberExportService,
  ) {}

  onModuleInit(): void {
    this.sdgbJobs.registerMusicScorePersister(
      (job, result, ctx?: CabinetScorePersistContext) =>
        this.persistNatsMusicScoreResult(job, result, ctx),
    );
  }

  async persistNatsMusicScoreResult(
    job: SdgbJobEntity,
    rawResult: GetMusicScoreResult,
    ctx?: CabinetScorePersistContext,
  ): Promise<{
    syncId: string;
    scoreCount: number;
    hasUnresolvedCharts?: boolean;
  }> {
    const result = GetMusicScoreResultSchema.parse(rawResult);
    if (!job.ownerUserId || !job.ownerFriendCode) {
      throw new SdgbMusicScorePersistError(
        'SYNC_PERSIST_FAILED',
        'job owner missing',
      );
    }
    const user = await this.users.getById(job.ownerUserId);
    const expected = Number(job.payload.expectedCabinetUserId);
    if (user.cabinetUserId !== expected || result.cabinetUserId !== expected) {
      throw new SdgbMusicScorePersistError(
        'CABINET_USER_MISMATCH',
        'cabinet user id mismatch',
      );
    }
    const sync = await this.syncs.createFromUserMusic({
      friendCode: job.ownerFriendCode,
      sourceId: job.id,
      musicDetails: result.musicDetails,
      ownerUserId: job.ownerUserId,
      ...(ctx
        ? {
            txHooks: {
              beforeCommit: (tx) => ctx.lockExecutionInTx(tx),
              afterCommitInTx: async (tx, committed) => {
                if (!committed.sync?.id) {
                  throw new SdgbMusicScorePersistError(
                    'NO_SCORE_DATA',
                    'no usable scores',
                  );
                }
                const marked = await ctx.markCompletedInTx(tx, {
                  syncId: committed.sync.id,
                  scoreCount: Array.isArray(committed.sync.scores)
                    ? committed.sync.scores.length
                    : 0,
                  ...(committed.hasUnresolvedCharts
                    ? { hasUnresolvedCharts: true }
                    : {}),
                });
                if (!marked) {
                  throw new SdgbMusicScorePersistError(
                    'EXECUTION_TOKEN_LOST',
                    'sdgb job execution token is no longer active',
                  );
                }
              },
            },
          }
        : {}),
    });
    if (!sync?.id) {
      throw new SdgbMusicScorePersistError('NO_SCORE_DATA', 'no usable scores');
    }
    if (sync.changedChartCount > 0) {
      void this.proberExports
        .ensureAutoExportWake(job.ownerFriendCode)
        .catch((err: Error) =>
          this.logger.warn(
            `cabinet score auto-export wake failed: ${err.message}`,
          ),
        );
    }
    return {
      syncId: sync.id,
      scoreCount: Array.isArray(sync.scores) ? sync.scores.length : 0,
      ...(sync.hasUnresolvedCharts ? { hasUnresolvedCharts: true } : {}),
    };
  }

  async create(ownerUserId: string, qrCode: string) {
    const user = await this.users.getById(ownerUserId);
    if (user.cabinetUserId === null || user.cabinetUserId === undefined) {
      throw new ConflictException({
        code: 'CABINET_NOT_BOUND',
        message: '请先完成二维码绑定',
      });
    }

    return this.withCreateLock(user.friendCode, 'cabinet', async () => {
      const cabinetActive = await this.sdgbJobs.getActiveOwned(ownerUserId);
      if (cabinetActive) {
        const retryAfter = cabinetActive?.cleanupBlockedUntil ?? undefined;
        throw new ConflictException({
          code: 'SESSION_CLEANUP_PENDING',
          message: '正在处理上一次二维码登录状态，请稍后再试',
          ...(retryAfter ? { retryAfter } : {}),
        });
      }

      const job = await this.sdgbJobs.enqueue({
        jobType: 'get_music_score',
        payload: {
          qrCode,
          expectedCabinetUserId: user.cabinetUserId,
        },
        requesterTag: `cabinet-score:${user.friendCode}`,
        ownerUserId,
        ownerFriendCode: user.friendCode,
      });
      return { jobId: job.id, job: this.toPublicJob(job) };
    });
  }

  async getOwned(jobId: string, ownerUserId: string): Promise<CabinetScoreJob> {
    return this.toPublicJob(await this.sdgbJobs.getOwned(jobId, ownerUserId));
  }

  async getActiveOwned(
    ownerUserId: string,
  ): Promise<{ job: CabinetScoreJob | null }> {
    const job = await this.sdgbJobs.getActiveOwned(ownerUserId);
    return { job: job ? this.toPublicJob(job) : null };
  }

  async withCreateLock<T>(
    friendCode: string,
    mode: 'dxnet' | 'cabinet',
    task: () => Promise<T>,
  ): Promise<T> {
    const key = this.redis.key(
      `lock:manual-score-create:${mode}:${friendCode}`,
    );
    const token = randomUUID();
    if (!(await this.redis.setNx(key, token, CREATE_LOCK_TTL_MS))) {
      throw new ConflictException({
        code: 'SYNC_IN_PROGRESS',
        message: '正在创建成绩更新任务，请稍后再试',
      });
    }
    try {
      return await task();
    } finally {
      await this.redis.compareAndDelete(key, token).catch(() => undefined);
    }
  }

  private toPublicJob(job: SdgbJobView): CabinetScoreJob {
    const summary = (job.result ?? {}) as {
      syncId?: unknown;
      scoreCount?: unknown;
    };
    const retryAfter = job.cleanupBlockedUntil ?? undefined;
    return {
      id: job.id,
      method: 'cabinet_qr',
      status: job.status,
      stage: job.stage ?? 'queued',
      cleanupStatus: job.cleanupStatus,
      progress: job.progress,
      syncId: typeof summary.syncId === 'string' ? summary.syncId : null,
      scoreCount:
        typeof summary.scoreCount === 'number' ? summary.scoreCount : null,
      error:
        job.error || job.errorCode
          ? {
              code: job.errorCode ?? 'CABINET_SCORE_JOB_FAILED',
              message: this.publicErrorMessage(job.errorCode, job.error),
              ...(retryAfter ? { retryAfter } : {}),
            }
          : null,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
    };
  }

  private publicErrorMessage(code: string | null, fallback: string | null) {
    const known: Record<string, string> = {
      QR_EXPIRED: '二维码已过期，请刷新后重新提交',
      QR_UPSTREAM_BUSY: '华立二维码服务暂时繁忙，请稍后重试',
      QR_AUTH_FAILED: '二维码验证失败，请刷新二维码后重试',
      CABINET_USER_MISMATCH: '二维码与当前绑定账号不一致',
      ACCOUNT_ALREADY_LOGGED_IN: '账号正在机台登录中，请结束游玩后再试',
      SESSION_CLEANUP_PENDING: '正在清理上一次登录状态，请稍后再试',
      SESSION_CLEANUP_UNCONFIRMED: '暂时无法确认已安全退出',
      WORKER_INTERRUPTED_SESSION_CLEANED:
        'Worker 中断，登录状态已清理；请使用新二维码重试',
      NO_SCORE_DATA: '未读取到可用成绩',
      SYNC_PERSIST_FAILED: '成绩保存失败',
    };
    return (code && known[code]) || fallback || '二维码成绩任务失败';
  }
}
