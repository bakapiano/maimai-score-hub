import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { randomUUID } from 'node:crypto';
import type { Model } from 'mongoose';
import { DXNET_PRIORITY } from '@maimai-score-hub/shared';

import {
  SdgbJobEntity,
  type SdgbJobDocument,
} from '../schemas/sdgb-job.schema';
import { ObservabilityIngestService } from '../../observability/services/observability-ingest.service';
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
 * (`scan_qr`, `add_rival`, `get_rival_hash`, `get_user_map`) bypass MongoDB
 * completely through `SdgbJobDispatcher` over NATS Core.
 */
@Injectable()
export class SdgbJobService {
  constructor(
    @InjectModel(SdgbJobEntity.name)
    private readonly model: Model<SdgbJobDocument>,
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
    const id = randomUUID();
    const now = new Date();
    const priority = input.priority ?? DXNET_PRIORITY.immediate;
    const doc = await this.model.create({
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
    });
    const entity = doc.toObject() as SdgbJobEntity;
    void this.natsMusicScore.startExecution(entity);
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
    const doc = await this.model.findOne({ id: jobId }).lean<SdgbJobEntity>();
    if (!doc) {
      throw new NotFoundException('Sdgb job not found');
    }
    return doc;
  }

  async get(jobId: string): Promise<SdgbJobView> {
    return toView(await this.getEntity(jobId));
  }

  async getOwned(jobId: string, ownerUserId: string): Promise<SdgbJobView> {
    const doc = await this.model
      .findOne({ id: jobId, ownerUserId })
      .lean<SdgbJobEntity>();
    if (!doc) {
      throw new NotFoundException('Sdgb job not found');
    }
    return toView(doc);
  }

  async getActiveOwned(ownerUserId: string): Promise<SdgbJobView | null> {
    const now = new Date();
    const doc = await this.model
      .findOne({
        ownerUserId,
        jobType: 'get_music_score',
        $or: [
          { status: { $in: ['queued', 'processing'] } },
          { cleanupStatus: 'pending' },
          {
            cleanupStatus: 'unconfirmed',
            cleanupBlockedUntil: { $gt: now },
          },
        ],
      })
      .sort({ createdAt: -1 })
      .lean<SdgbJobEntity>();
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
