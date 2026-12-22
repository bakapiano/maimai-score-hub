import { DXNET_PRIORITY } from '@maimai-score-hub/shared';
import {
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { and, eq, gt, inArray, or } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';

import { isProcessDraining } from '../../../common/lifecycle/shutdown-state';
import { descNullsLast } from '../../../common/pg/pg-order';
import { PgService } from '../../../common/pg/pg.service';
import { ACTIVE_QUEUE_STATUSES, sdgbJobs } from '../../../common/pg/schema';
import { ObservabilityIngestService } from '../../observability/services/observability-ingest.service';
import type { SdgbJobEntity } from '../sdgb-job.types';
import { toSdgbJobView as toView, type SdgbJobView } from './sdgb-job.view';
import {
  SdgbNatsMusicScoreRunnerService,
  type SdgbMusicScorePersister,
} from './sdgb-nats-music-score-runner.service';
import type {
  CleanupSessionInput,
  CleanupSessionRpcResult,
} from './sdgb-nats-rpc.service';

export type { SdgbJobView } from './sdgb-job.view';

/**
 * Durable session store and NATS execution coordinator for stateful
 * `get_music_score` cabinet QR syncs (~113/day). All stateless SDGB RPCs
 * (`scan_qr`, `add_rival`, `get_rival_hash`, `get_user_map`) bypass PostgreSQL
 * completely through `SdgbJobDispatcher` over NATS Core.
 */
const SDGB_QUEUED_LEASE_MS = 30_000;

@Injectable()
export class SdgbJobService {
  private readonly logger = new Logger(SdgbJobService.name);

  constructor(
    private readonly pg: PgService,
    private readonly observability: ObservabilityIngestService,
    private readonly natsMusicScore: SdgbNatsMusicScoreRunnerService,
  ) {}

  registerMusicScorePersister(persister: SdgbMusicScorePersister): void {
    this.natsMusicScore.registerPersister(persister);
  }

  async cleanupMusicScoreSession(
    input: CleanupSessionInput,
  ): Promise<CleanupSessionRpcResult> {
    return this.natsMusicScore.cleanupSession(input);
  }

  async enqueue(input: {
    jobType: 'get_music_score';
    payload: Record<string, unknown>;
    requesterTag?: string | null;
    ownerUserId?: string | null;
    ownerFriendCode?: string | null;
    priority?: number;
    idempotencyKey?: string | null;
  }): Promise<SdgbJobView> {
    if (isProcessDraining() || this.natsMusicScore.isShuttingDown?.()) {
      throw new ServiceUnavailableException(
        'Backend instance is draining; retry on healthy replica',
      );
    }
    const id = randomUUID();
    const now = new Date();
    const priority = input.priority ?? DXNET_PRIORITY.immediate;
    const [entity] = await this.pg.db
      .insert(sdgbJobs)
      .values({
        id,
        jobType: 'get_music_score',
        lane: 'interactive',
        routingVersion: 2,
        priority,
        idempotencyKey: input.idempotencyKey ?? null,
        status: 'queued',
        stage: 'queued',
        cleanupStatus: 'not_required',
        cleanupErrorCode: null,
        cleanupUpdatedAt: null,
        cleanupBlockedUntil: null,
        progress: null,
        payload: input.payload,
        result: null,
        error: null,
        errorCode: null,
        executing: false,
        claimedAt: null,
        executionToken: null,
        leaseExpiresAt: new Date(now.getTime() + SDGB_QUEUED_LEASE_MS),
        executionWorkerId: null,
        executionMembershipEpoch: null,
        executionNetworkEpoch: null,
        attempt: 0,
        maxAttempts: 1,
        retryAt: null,
        retryReason: null,
        failureClass: null,
        lastWorkerId: null,
        outcomeUnknown: false,
        requesterTag: input.requesterTag ?? null,
        ownerUserId: input.ownerUserId ?? null,
        ownerFriendCode: input.ownerFriendCode ?? null,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    void this.natsMusicScore.startExecution(entity).catch((err: unknown) => {
      this.logger.error(
        `unhandled SDGB music-score execution error job=${id}: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
    this.observability.recordJobTimelineEvent({
      ts: now,
      jobId: id,
      jobKind: 'sdgb',
      jobType: 'get_music_score',
      eventName: 'queued',
      toStatus: 'queued',
      attrs: {
        requesterTag: input.requesterTag ?? '',
        priority,
      },
    });
    return toView(entity);
  }

  async getEntity(jobId: string): Promise<SdgbJobEntity> {
    const [doc] = await this.pg.db
      .select()
      .from(sdgbJobs)
      .where(eq(sdgbJobs.id, jobId))
      .limit(1);
    if (!doc) {
      throw new NotFoundException('Sdgb job not found');
    }
    return doc;
  }

  async get(jobId: string): Promise<SdgbJobView> {
    return toView(await this.getEntity(jobId));
  }

  async getOwned(jobId: string, ownerUserId: string): Promise<SdgbJobView> {
    const [doc] = await this.pg.db
      .select()
      .from(sdgbJobs)
      .where(and(eq(sdgbJobs.id, jobId), eq(sdgbJobs.ownerUserId, ownerUserId)))
      .limit(1);
    if (!doc) {
      throw new NotFoundException('Sdgb job not found');
    }
    return toView(doc);
  }

  async getActiveOwned(ownerUserId: string): Promise<SdgbJobView | null> {
    const now = new Date();
    const [doc] = await this.pg.db
      .select()
      .from(sdgbJobs)
      .where(
        and(
          eq(sdgbJobs.ownerUserId, ownerUserId),
          eq(sdgbJobs.jobType, 'get_music_score'),
          or(
            inArray(sdgbJobs.status, [...ACTIVE_QUEUE_STATUSES]),
            eq(sdgbJobs.cleanupStatus, 'pending'),
            and(
              eq(sdgbJobs.cleanupStatus, 'unconfirmed'),
              gt(sdgbJobs.cleanupBlockedUntil, now),
            ),
          ),
        ),
      )
      .orderBy(descNullsLast(sdgbJobs.createdAt))
      .limit(1);
    return doc ? toView(doc) : null;
  }

  async waitForTerminal(
    jobId: string,
    opts: { timeoutMs?: number; pollIntervalMs?: number } = {},
  ): Promise<SdgbJobView> {
    const timeoutMs = opts.timeoutMs ?? 120_000;
    const pollIntervalMs = opts.pollIntervalMs ?? 250;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const job = await this.get(jobId);
      if (job.status === 'completed' || job.status === 'failed') {
        return job;
      }
      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    }
    throw new Error(`sdgb job ${jobId} timed out after ${timeoutMs}ms`);
  }
}
