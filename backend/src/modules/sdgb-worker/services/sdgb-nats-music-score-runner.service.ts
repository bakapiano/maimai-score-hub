import type { GetMusicScoreResult } from '@maimai-score-hub/shared';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { and, eq, inArray, sql } from 'drizzle-orm';

import { PgService } from '../../../common/pg/pg.service';
import {
  ACTIVE_QUEUE_STATUSES,
  sdgbJobs,
  type NewSdgbJobRow,
  type SdgbJobStage,
  type SdgbSessionCleanupStatus,
} from '../../../common/pg/schema';
import { DauService } from '../../observability/services/dau.service';
import {
  MetricsService,
  type CleanupStatusLabel,
} from '../../observability/services/metrics.service';
import { ObservabilityIngestService } from '../../observability/services/observability-ingest.service';
import type { SdgbJobEntity } from '../sdgb-job.types';
import { sdgbTimelineEventName } from './sdgb-job.view';
import {
  SdgbNatsRpcError,
  SdgbNatsRpcService,
  type CleanupSessionInput,
  type CleanupSessionRpcResult,
  type GetMusicScoreProgressUpdate,
} from './sdgb-nats-rpc.service';

export type SdgbMusicScorePersister = (
  job: SdgbJobEntity,
  result: GetMusicScoreResult,
) => Promise<{ syncId: string; scoreCount: number }>;

export class SdgbMusicScorePersistError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'SdgbMusicScorePersistError';
    this.code = code;
  }
}

type SdgbJobPatch = Partial<NewSdgbJobRow>;

@Injectable()
export class SdgbNatsMusicScoreRunnerService {
  private readonly logger = new Logger(SdgbNatsMusicScoreRunnerService.name);
  private persister: SdgbMusicScorePersister | null = null;
  private readonly inFlight = new Map<string, Promise<void>>();
  private readonly stageTracker = new Map<
    string,
    { stage: string; startedAtMs: number }
  >();

  constructor(
    private readonly pg: PgService,
    private readonly natsRpc: SdgbNatsRpcService,
    private readonly observability: ObservabilityIngestService,
    @Optional() private readonly metrics?: MetricsService,
    @Optional() private readonly dau?: DauService,
  ) {}

  isEnabled(): boolean {
    return this.natsRpc.isEnabled();
  }

  registerPersister(persister: SdgbMusicScorePersister): void {
    this.persister = persister;
  }

  startExecution(doc: SdgbJobEntity): Promise<void> {
    const existing = this.inFlight.get(doc.id);
    if (existing) {
      return existing;
    }
    const run = this.execute(doc).finally(() => {
      this.inFlight.delete(doc.id);
    });
    this.inFlight.set(doc.id, run);
    return run;
  }

  async cleanupSession(
    input: CleanupSessionInput,
  ): Promise<CleanupSessionRpcResult> {
    const res = await this.natsRpc.cleanupSession(input);
    const now = new Date();
    const set: SdgbJobPatch = {
      cleanupStatus: res.cleanupStatus as SdgbSessionCleanupStatus,
      cleanupErrorCode: res.cleanupErrorCode,
      cleanupUpdatedAt: now,
      cleanupBlockedUntil: res.cleanupBlockedUntil,
      updatedAt: now,
    };
    if (res.workerMeta?.workerId) {
      set.lastWorkerId = res.workerMeta.workerId;
    }
    await this.pg.db
      .update(sdgbJobs)
      .set(set)
      .where(eq(sdgbJobs.id, input.jobId));
    return res;
  }

  private async execute(doc: SdgbJobEntity): Promise<void> {
    const jobId = doc.id;
    const qrCode =
      typeof doc.payload?.qrCode === 'string' ? doc.payload.qrCode : '';
    const expectedCabinetUserId = Number(doc.payload?.expectedCabinetUserId);
    const startedAt = new Date();
    this.stageTracker.set(jobId, {
      stage: 'qr_auth',
      startedAtMs: startedAt.getTime(),
    });

    await this.pg.db
      .update(sdgbJobs)
      .set({
        status: 'processing',
        stage: 'qr_auth',
        executing: true,
        claimedAt: startedAt,
        updatedAt: startedAt,
      })
      .where(and(eq(sdgbJobs.id, jobId), eq(sdgbJobs.status, 'queued')));

    try {
      const resp = await this.natsRpc.executeGetMusicScore({
        jobId,
        qrCode,
        expectedCabinetUserId,
        onProgress: (ev) => this.applyProgress(jobId, ev),
      });

      const finishedAt = new Date();
      const baseSet: SdgbJobPatch = {
        cleanupStatus: resp.cleanupStatus as SdgbSessionCleanupStatus,
        cleanupErrorCode: resp.cleanupErrorCode,
        cleanupUpdatedAt: finishedAt,
        cleanupBlockedUntil: resp.cleanupBlockedUntil,
        updatedAt: finishedAt,
      };
      if (resp.workerMeta?.workerId) {
        baseSet.lastWorkerId = resp.workerMeta.workerId;
      }

      if (resp.err) {
        await this.markFailed(jobId, doc, {
          ...baseSet,
          errorCode: resp.err.code,
          error: resp.err.message,
          failureClass: resp.err.failureClass,
          outcomeUnknown: resp.err.outcomeUnknown,
        });
        return;
      }

      if (resp.cleanupStatus !== 'succeeded') {
        await this.markFailed(jobId, doc, {
          ...baseSet,
          errorCode: resp.cleanupErrorCode ?? 'SESSION_CLEANUP_UNCONFIRMED',
          error:
            'cannot persist cabinet scores before session cleanup succeeds',
          failureClass: null,
          outcomeUnknown: false,
        });
        return;
      }

      let result: Record<string, unknown>;
      const persistStartMs = Date.now();
      this.flushCurrentStage(jobId, persistStartMs);
      if (this.persister && doc.ownerUserId && doc.ownerFriendCode) {
        result = await this.persister(doc, {
          cabinetUserId: resp.cabinetUserId,
          musicDetails: resp.musicDetails,
        });
      } else {
        result = {
          cabinetUserId: resp.cabinetUserId,
          detailsCount: resp.detailsCount,
        };
      }
      this.metrics?.recordJobStageDuration(
        'cabinet_qr',
        'persist',
        Math.max(0, (Date.now() - persistStartMs) / 1000),
      );

      await this.markCompleted(jobId, doc, {
        ...baseSet,
        result,
        progress: { detailsFetched: resp.detailsCount },
      });
    } catch (err) {
      const code =
        err instanceof SdgbMusicScorePersistError ||
        err instanceof SdgbNatsRpcError
          ? err.code
          : 'GET_MUSIC_FAILED';
      const failureClass =
        err instanceof SdgbNatsRpcError ? err.failureClass : null;
      const outcomeUnknown =
        err instanceof SdgbNatsRpcError ? err.outcomeUnknown : false;
      const message = err instanceof Error ? err.message : String(err);
      await this.markFailed(jobId, doc, {
        errorCode: code,
        error: message,
        failureClass,
        outcomeUnknown,
      });
    } finally {
      this.stageTracker.delete(jobId);
    }
  }

  private async applyProgress(
    jobId: string,
    ev: GetMusicScoreProgressUpdate,
  ): Promise<void> {
    const now = new Date();
    const set: SdgbJobPatch = { updatedAt: now };
    if (ev.stage) {
      set.stage = ev.stage as SdgbJobStage;
      const tracked = this.stageTracker.get(jobId);
      if (tracked && tracked.stage !== ev.stage) {
        this.metrics?.recordJobStageDuration(
          'cabinet_qr',
          tracked.stage,
          Math.max(0, (now.getTime() - tracked.startedAtMs) / 1000),
        );
        this.stageTracker.set(jobId, {
          stage: ev.stage,
          startedAtMs: now.getTime(),
        });
      }
    }
    if (ev.cleanupStatus) {
      set.cleanupStatus = ev.cleanupStatus as SdgbSessionCleanupStatus;
      set.cleanupUpdatedAt = now;
    }
    if (ev.cleanupErrorCode !== null) {
      set.cleanupErrorCode = ev.cleanupErrorCode;
    }
    if (ev.cleanupBlockedUntil !== null) {
      set.cleanupBlockedUntil = ev.cleanupBlockedUntil;
    }
    if (ev.detailsFetched > 0) {
      set.progress = { detailsFetched: ev.detailsFetched };
    }
    if (ev.workerMeta?.workerId) {
      set.executionWorkerId = ev.workerMeta.workerId;
      set.lastWorkerId = ev.workerMeta.workerId;
    }
    await this.pg.db
      .update(sdgbJobs)
      .set(set)
      .where(
        and(
          eq(sdgbJobs.id, jobId),
          inArray(sdgbJobs.status, [...ACTIVE_QUEUE_STATUSES]),
        ),
      );
  }

  private async markCompleted(
    jobId: string,
    doc: SdgbJobEntity,
    extra: SdgbJobPatch,
  ): Promise<void> {
    const now = new Date();
    await this.pg.db
      .update(sdgbJobs)
      .set({
        ...extra,
        status: 'completed',
        stage: 'persist',
        executing: false,
        error: null,
        errorCode: null,
        executionToken: null,
        executionWorkerId: null,
        executionMembershipEpoch: null,
        executionNetworkEpoch: null,
        payload: sql`${sdgbJobs.payload} - 'qrCode'` as unknown as Record<
          string,
          unknown
        >,
        updatedAt: now,
      })
      .where(eq(sdgbJobs.id, jobId));

    const durationMs = Math.max(0, now.getTime() - doc.createdAt.getTime());
    this.metrics?.recordJobTerminal({
      kind: 'cabinet_qr',
      type: 'get_music_score',
      status: 'completed',
      durationSeconds: durationMs / 1000,
    });
    this.recordCleanupStatusMetric(extra.cleanupStatus);
    if (doc.ownerFriendCode) {
      this.dau?.recordActiveUser('sync', doc.ownerFriendCode);
    }
    this.observability.recordJobTimelineEvent({
      ts: now,
      jobId,
      jobKind: 'sdgb',
      jobType: 'get_music_score',
      eventName: sdgbTimelineEventName('completed'),
      fromStatus: 'processing',
      toStatus: 'completed',
      durationMs,
      errorClass: null,
      message: null,
    });
  }

  private async markFailed(
    jobId: string,
    doc: SdgbJobEntity,
    extra: SdgbJobPatch,
  ): Promise<void> {
    const now = new Date();
    const message = typeof extra.error === 'string' ? extra.error : null;
    const errorCode =
      typeof extra.errorCode === 'string' ? extra.errorCode : '';
    await this.pg.db
      .update(sdgbJobs)
      .set({
        ...extra,
        status: 'failed',
        executing: false,
        executionToken: null,
        executionWorkerId: null,
        executionMembershipEpoch: null,
        executionNetworkEpoch: null,
        payload: sql`${sdgbJobs.payload} - 'qrCode'` as unknown as Record<
          string,
          unknown
        >,
        updatedAt: now,
      })
      .where(eq(sdgbJobs.id, jobId));

    const durationMs = Math.max(0, now.getTime() - doc.createdAt.getTime());
    this.metrics?.recordJobTerminal({
      kind: 'cabinet_qr',
      type: 'get_music_score',
      status: 'failed',
      errorClass: errorCode || 'sdgb_job_failed',
      durationSeconds: durationMs / 1000,
    });
    this.recordCleanupStatusMetric(extra.cleanupStatus);
    this.logger.warn(
      `NATS get_music_score failed job=${jobId} code=${errorCode}: ${message ?? ''}`,
    );
    this.observability.recordJobTimelineEvent({
      ts: now,
      jobId,
      jobKind: 'sdgb',
      jobType: 'get_music_score',
      eventName: sdgbTimelineEventName('failed'),
      fromStatus: 'processing',
      toStatus: 'failed',
      durationMs,
      errorClass: 'sdgb_job_failed',
      message,
    });
  }

  private flushCurrentStage(jobId: string, nowMs: number): void {
    const tracked = this.stageTracker.get(jobId);
    if (!tracked) {
      return;
    }
    this.metrics?.recordJobStageDuration(
      'cabinet_qr',
      tracked.stage,
      Math.max(0, (nowMs - tracked.startedAtMs) / 1000),
    );
    this.stageTracker.delete(jobId);
  }

  private recordCleanupStatusMetric(value: unknown): void {
    if (
      value === 'succeeded' ||
      value === 'pending' ||
      value === 'unconfirmed' ||
      value === 'not_required'
    ) {
      this.metrics?.recordCabinetScoreCleanup(value as CleanupStatusLabel);
    }
  }
}
