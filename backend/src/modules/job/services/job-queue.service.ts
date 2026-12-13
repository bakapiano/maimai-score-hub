import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import type { Model } from 'mongoose';
import {
  DiscardPolicy,
  RetentionPolicy,
  StorageType,
  StringCodec,
  type JetStreamClient,
  type JetStreamManager,
  type StreamConfig,
} from 'nats';

import {
  DXNET_JETSTREAM_STREAM,
  DXNET_JETSTREAM_SUBJECT_PREFIX,
  getDxnetDeliveryJobId,
  getDxnetPinnedSubject,
  getDxnetSharedSubject,
  type DxnetWorkerJobData,
} from '@maimai-score-hub/shared';
import { runMaintenanceWithLease } from '../../../common/redis/redis-lease.defaults';
import { RedisLeaseService } from '../../../common/redis/redis-lease.service';
import { RedisService } from '../../../common/redis/redis.service';
import { SdgbNatsClientService } from '../../sdgb-worker/services/sdgb-nats-client.service';
import { JobEntity } from '../schemas/job.schema';
import { TERMINAL_STATUSES } from './job.constants';

const sc = StringCodec();

const NANOS_PER_MS = 1_000_000;
const DXNET_STREAM_MAX_AGE_NS = 24 * 60 * 60 * 1_000 * NANOS_PER_MS;
const DXNET_STREAM_DUPLICATE_WINDOW_NS = 2 * 60 * 1_000 * NANOS_PER_MS;
const DXNET_DELIVERY_TRACKER_TTL_SECONDS = 24 * 60 * 60;

export function buildDxnetStreamConfig(): Partial<StreamConfig> {
  return {
    name: DXNET_JETSTREAM_STREAM,
    subjects: [`${DXNET_JETSTREAM_SUBJECT_PREFIX}.>`],
    retention: RetentionPolicy.Workqueue,
    storage: StorageType.File,
    discard: DiscardPolicy.Old,
    max_age: DXNET_STREAM_MAX_AGE_NS,
    duplicate_window: DXNET_STREAM_DUPLICATE_WINDOW_NS,
    max_msgs: 100_000,
    max_bytes: 256 * 1024 * 1024,
  };
}

function getPositiveInt(
  config: ConfigService,
  key: string,
  fallback: number,
): number {
  const raw = config.get<string | number>(key);
  if (raw === null || raw === undefined || raw === '') {
    return fallback;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isStreamNotFoundError(err: unknown): boolean {
  const msg = errorMessage(err).toLowerCase();
  const code = (err as { code?: unknown; api_error?: { err_code?: number } })
    ?.api_error?.err_code;
  return (
    code === 10059 || msg.includes('stream not found') || msg.includes('404')
  );
}

function isMessageNotFoundError(err: unknown): boolean {
  const msg = errorMessage(err).toLowerCase();
  const apiCode = (err as { api_error?: { err_code?: number } })?.api_error
    ?.err_code;
  const rawCode = (err as { code?: unknown })?.code;
  const errCode =
    typeof rawCode === 'string' || typeof rawCode === 'number'
      ? String(rawCode)
      : '';
  return (
    apiCode === 10037 ||
    errCode === '404' ||
    msg.includes('not found') ||
    msg.includes('404')
  );
}

type QueueRepairCursor = { createdAt: Date; id: string };
type TrackedDeliveryRecord = { seq: number; subject: string };

@Injectable()
export class JobQueueService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(JobQueueService.name);
  private readonly queueRepairIntervalMs: number;
  private readonly queueRepairStartupDelayMs: number;
  private readonly queueRepairMinAgeMs: number;
  private readonly queueRepairBatchSize: number;
  private readonly queueRepairScanSize: number;
  private readonly deadlineSweepIntervalMs: number;
  private queueRepairInterval: NodeJS.Timeout | null = null;
  private queueRepairStartupTimer: NodeJS.Timeout | null = null;
  private deadlineSweepInterval: NodeJS.Timeout | null = null;
  private streamReady = false;
  private ensureStreamPromise: Promise<void> | null = null;

  constructor(
    @InjectModel(JobEntity.name)
    private readonly jobModel: Model<JobEntity>,
    private readonly leases: RedisLeaseService,
    private readonly redis: RedisService,
    private readonly natsClient: SdgbNatsClientService,
    config: ConfigService,
  ) {
    this.queueRepairIntervalMs = getPositiveInt(
      config,
      'DXNET_QUEUE_REPAIR_INTERVAL_MS',
      60_000,
    );
    this.queueRepairStartupDelayMs = getPositiveInt(
      config,
      'DXNET_QUEUE_REPAIR_STARTUP_DELAY_MS',
      15_000,
    );
    this.queueRepairMinAgeMs = getPositiveInt(
      config,
      'DXNET_QUEUE_REPAIR_MIN_AGE_MS',
      30_000,
    );
    this.queueRepairBatchSize = getPositiveInt(
      config,
      'DXNET_QUEUE_REPAIR_BATCH_SIZE',
      100,
    );
    this.queueRepairScanSize = getPositiveInt(
      config,
      'DXNET_QUEUE_REPAIR_SCAN_SIZE',
      Math.max(1_000, this.queueRepairBatchSize * 10),
    );
    this.deadlineSweepIntervalMs = getPositiveInt(
      config,
      'DXNET_DEADLINE_SWEEP_INTERVAL_MS',
      60_000,
    );
  }

  async onModuleInit(): Promise<void> {
    await this.retireRemovedJobTypes();
    try {
      await this.ensureStream();
    } catch (err) {
      this.logger.warn(
        `failed to initialize DXNet JetStream stream on startup (will retry on publish): ${errorMessage(err)}`,
      );
    }

    this.queueRepairStartupTimer = setTimeout(() => {
      this.queueRepairStartupTimer = null;
      void this.runQueueRepair();
      this.queueRepairInterval = setInterval(
        () => void this.runQueueRepair(),
        this.queueRepairIntervalMs,
      );
    }, this.queueRepairStartupDelayMs);
    this.deadlineSweepInterval = setInterval(
      () => void this.runDeadlineSweep(),
      this.deadlineSweepIntervalMs,
    );
  }

  private async retireRemovedJobTypes(): Promise<void> {
    const result = await this.jobModel.updateMany(
      {
        jobType: 'get_user_recent_event',
        status: { $nin: TERMINAL_STATUSES },
      },
      {
        $set: {
          status: 'canceled',
          runAt: null,
          completionPending: false,
          error: 'job type removed; replaced by targeted update_score',
          updatedAt: new Date(),
        },
      },
    );
    if (result.modifiedCount) {
      this.logger.warn(
        `retired ${result.modifiedCount} legacy recent-event jobs`,
      );
    }
  }

  onModuleDestroy(): void {
    if (this.queueRepairStartupTimer) {
      clearTimeout(this.queueRepairStartupTimer);
    }
    if (this.queueRepairInterval) {
      clearInterval(this.queueRepairInterval);
    }
    if (this.deadlineSweepInterval) {
      clearInterval(this.deadlineSweepInterval);
    }
  }

  async enqueueWorkerJob(job: JobEntity): Promise<void> {
    if (TERMINAL_STATUSES.includes(job.status)) {
      return;
    }
    const { subject, deliveryId } = this.deliveryTarget(job);
    await this.publishDelivery(job, subject, deliveryId, deliveryId);
  }

  async promoteOrEnqueueWorkerJob(job: JobEntity): Promise<void> {
    if (TERMINAL_STATUSES.includes(job.status)) {
      return;
    }
    const { subject, deliveryId } = this.deliveryTarget(job);
    await this.removeCurrentDelivery(job).catch((err) => {
      this.logger.warn(
        `failed to delete prior DXNet delivery ${deliveryId} before wake: ${errorMessage(err)}`,
      );
    });
    // Use a distinct msgID so JetStream's dedup window never swallows a user wake.
    const wakeMsgId = `${deliveryId}-w${Date.now()}`;
    await this.publishDelivery(job, subject, deliveryId, wakeMsgId);
  }

  async removeCurrentDelivery(job: JobEntity): Promise<void> {
    const { deliveryId } = this.deliveryTarget(job);
    const trackerKey = this.deliveryTrackerKey(deliveryId);
    const tracked = await this.redis.getJson<TrackedDeliveryRecord>(trackerKey);
    if (!tracked || typeof tracked.seq !== 'number') {
      return;
    }
    try {
      const jsm = await this.getJetStreamManager();
      await jsm.streams.deleteMessage(DXNET_JETSTREAM_STREAM, tracked.seq);
    } catch (err) {
      if (!isMessageNotFoundError(err) && !isStreamNotFoundError(err)) {
        throw err;
      }
    } finally {
      await this.redis.del(trackerKey).catch(() => undefined);
    }
  }

  private async publishDelivery(
    job: JobEntity,
    subject: string,
    deliveryId: string,
    msgID: string,
  ): Promise<void> {
    const routing = job.routing;
    if (!routing || routing.version !== 2) {
      throw new Error(`DXNet job ${job.id} has invalid v2 routing`);
    }
    await this.ensureStream();
    const js = await this.getJetStream();
    const payload: DxnetWorkerJobData = {
      jobId: job.id,
      deliveryEpoch: routing.deliveryEpoch,
    };
    const ack = await js.publish(subject, sc.encode(JSON.stringify(payload)), {
      msgID,
    });
    if (typeof ack?.seq === 'number' && ack.seq > 0) {
      await this.redis
        .setJson(
          this.deliveryTrackerKey(deliveryId),
          { seq: ack.seq, subject } satisfies TrackedDeliveryRecord,
          { ttlSeconds: DXNET_DELIVERY_TRACKER_TTL_SECONDS },
        )
        .catch(() => undefined);
    }
  }

  private deliveryTarget(job: JobEntity): {
    subject: string;
    deliveryId: string;
  } {
    const routing = job.routing;
    if (routing?.version !== 2) {
      throw new Error(`DXNet job ${job.id} has no routing v2 metadata`);
    }
    const subject =
      routing.deliveryMode === 'shared'
        ? getDxnetSharedSubject(routing.lane)
        : job.botUserFriendCode
          ? getDxnetPinnedSubject(job.botUserFriendCode, routing.lane)
          : null;
    if (!subject) {
      throw new Error(`DXNet pinned job ${job.id} has no botUserFriendCode`);
    }
    return {
      subject,
      deliveryId: getDxnetDeliveryJobId(job.id, routing.deliveryEpoch),
    };
  }

  private deliveryTrackerKey(deliveryId: string): string {
    return this.redis.key(`dxnet:js-delivery:${deliveryId}`);
  }

  private async getJetStream(): Promise<JetStreamClient> {
    const nc = await this.natsClient.getConnection();
    return nc.jetstream();
  }

  private async getJetStreamManager(): Promise<JetStreamManager> {
    const nc = await this.natsClient.getConnection();
    return nc.jetstreamManager();
  }

  private async ensureStream(): Promise<void> {
    if (this.streamReady) {
      return;
    }
    if (!this.ensureStreamPromise) {
      this.ensureStreamPromise = this.ensureStreamInternal().finally(() => {
        this.ensureStreamPromise = null;
      });
    }
    return this.ensureStreamPromise;
  }

  private async ensureStreamInternal(): Promise<void> {
    const jsm = await this.getJetStreamManager();
    try {
      await jsm.streams.info(DXNET_JETSTREAM_STREAM);
      this.streamReady = true;
      return;
    } catch (err) {
      if (!isStreamNotFoundError(err)) {
        throw err;
      }
    }
    await jsm.streams.add(buildDxnetStreamConfig());
    this.streamReady = true;
    this.logger.log(
      `Created NATS JetStream stream ${DXNET_JETSTREAM_STREAM} (${DXNET_JETSTREAM_SUBJECT_PREFIX}.>)`,
    );
  }

  private async isDeliveryPresent(deliveryId: string): Promise<boolean> {
    const tracked = await this.redis.getJson<TrackedDeliveryRecord>(
      this.deliveryTrackerKey(deliveryId),
    );
    if (!tracked || typeof tracked.seq !== 'number') {
      return false;
    }
    try {
      const jsm = await this.getJetStreamManager();
      await jsm.streams.getMessage(DXNET_JETSTREAM_STREAM, {
        seq: tracked.seq,
      });
      return true;
    } catch (err) {
      if (isMessageNotFoundError(err) || isStreamNotFoundError(err)) {
        return false;
      }
      throw err;
    }
  }

  private async runQueueRepair(): Promise<void> {
    await runMaintenanceWithLease(
      this.leases,
      'dxnet-queue-repair',
      ({ signal }) => this.repairMissingQueuedJobs(signal),
    ).catch((err) => {
      this.logger.warn(`dxnet queue repair failed: ${errorMessage(err)}`);
    });
  }

  private async repairMissingQueuedJobs(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const cutoff = new Date(Date.now() - this.queueRepairMinAgeMs);
    const cursorKey = this.redis.key('dxnet:queue-repair-cursor');
    const cursor = await this.loadQueueRepairCursor(cursorKey);
    const jobs = await this.findQueueRepairCandidates(cutoff, cursor);
    let repaired = 0;
    let lastScanned: JobEntity | null = null;
    for (const snapshot of jobs) {
      if (repaired >= this.queueRepairBatchSize) {
        break;
      }
      signal?.throwIfAborted();
      lastScanned = snapshot;
      if (await this.repairQueuedJob(snapshot)) {
        repaired += 1;
      }
    }
    if (repaired > 0) {
      this.logger.warn(`repaired ${repaired} missing dxnet JetStream jobs`);
    }
    await this.persistQueueRepairCursor(
      cursorKey,
      jobs.length,
      repaired,
      lastScanned,
    );
  }

  private async loadQueueRepairCursor(
    cursorKey: string,
  ): Promise<QueueRepairCursor | null> {
    const rawCursor = await this.redis.getJson<{
      createdAt?: string;
      id?: string;
    }>(cursorKey);
    const cursorDate = rawCursor?.createdAt
      ? new Date(rawCursor.createdAt)
      : null;
    const cursor =
      cursorDate &&
      Number.isFinite(cursorDate.getTime()) &&
      typeof rawCursor?.id === 'string'
        ? { createdAt: cursorDate, id: rawCursor.id }
        : null;
    return cursor;
  }

  private async findQueueRepairCandidates(
    cutoff: Date,
    cursor: QueueRepairCursor | null,
  ): Promise<JobEntity[]> {
    return this.jobModel
      .find({
        'routing.version': 2,
        status: 'queued',
        ...(cursor
          ? {
              $or: [
                { createdAt: { $gt: cursor.createdAt, $lte: cutoff } },
                {
                  createdAt: cursor.createdAt,
                  id: { $gt: cursor.id },
                },
              ],
            }
          : { createdAt: { $lte: cutoff } }),
      })
      .sort({ createdAt: 1, id: 1 })
      .limit(this.queueRepairScanSize)
      .lean<JobEntity[]>();
  }

  private async repairQueuedJob(snapshot: JobEntity): Promise<boolean> {
    try {
      const { deliveryId } = this.deliveryTarget(snapshot);
      if (await this.isDeliveryPresent(deliveryId)) {
        return false;
      }
      if (snapshot.routing?.version !== 2) {
        return false;
      }
      const nextEpoch = snapshot.routing.deliveryEpoch + 1;
      const clearClaim = snapshot.routing.deliveryMode === 'shared';
      const updated = await this.jobModel.findOneAndUpdate(
        {
          id: snapshot.id,
          status: 'queued',
          'routing.version': 2,
          'routing.deliveryEpoch': snapshot.routing.deliveryEpoch,
        },
        {
          $set: {
            'routing.deliveryEpoch': nextEpoch,
            execution: null,
            ...(clearClaim
              ? {
                  botUserFriendCode: null,
                  'cabinetFriendship.status':
                    snapshot.cabinetFriendship?.status === 'not_required'
                      ? 'not_required'
                      : 'pending',
                  'cabinetFriendship.botFriendCode': null,
                  'cabinetFriendship.deliveryEpoch': null,
                  'cabinetFriendship.attemptsStarted': null,
                  'cabinetFriendship.sdgbJobId': null,
                  'cabinetFriendship.lastError': null,
                }
              : {}),
            updatedAt: new Date(),
          },
        },
        { new: true },
      );
      if (!updated) {
        return false;
      }
      await this.enqueueWorkerJob(updated.toObject() as JobEntity);
      return true;
    } catch (err) {
      this.logger.warn(
        `failed to repair missing dxnet JetStream job ${snapshot.id}: ${errorMessage(err)}`,
      );
      return false;
    }
  }

  private async persistQueueRepairCursor(
    cursorKey: string,
    scannedCount: number,
    repairedCount: number,
    lastScanned: JobEntity | null,
  ): Promise<void> {
    const hasMore =
      scannedCount >= this.queueRepairScanSize ||
      repairedCount >= this.queueRepairBatchSize;
    if (lastScanned && hasMore) {
      await this.redis.setJson(
        cursorKey,
        {
          createdAt: lastScanned.createdAt.toISOString(),
          id: lastScanned.id,
        },
        { ttlSeconds: 24 * 60 * 60 },
      );
    } else {
      await this.redis.del(cursorKey);
    }
  }

  private async runDeadlineSweep(): Promise<void> {
    await runMaintenanceWithLease(
      this.leases,
      'dxnet-deadline-sweep',
      ({ signal }) => this.sweepDeadlines(signal),
    ).catch((err) => {
      this.logger.warn(`dxnet deadline sweep failed: ${errorMessage(err)}`);
    });
  }

  private async sweepDeadlines(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const now = new Date();
    const jobs = await this.jobModel
      .find({
        'routing.version': 2,
        status: { $in: ['queued', 'processing'] },
        deadlineAt: { $lte: now },
      })
      .limit(this.queueRepairBatchSize)
      .lean<JobEntity[]>();
    for (const job of jobs) {
      signal?.throwIfAborted();
      const background = job.routing?.lane === 'background';
      const noEligibleClaimBot =
        !background &&
        job.routing?.assignmentMode === 'claim' &&
        !job.botUserFriendCode &&
        job.cabinetFriendship?.status === 'pending';
      const result = await this.jobModel.updateOne(
        {
          id: job.id,
          'routing.deliveryEpoch': job.routing?.deliveryEpoch,
          status: { $in: ['queued', 'processing'] },
          deadlineAt: { $lte: now },
          completionPending:
            job.completionPending === true ? true : { $ne: true },
        },
        {
          $set: {
            status: background ? 'canceled' : 'failed',
            errorCode: background
              ? null
              : noEligibleClaimBot
                ? 'cabinet_bot_unavailable'
                : 'job_deadline_exceeded',
            error: background
              ? 'Background DXNet job expired'
              : noEligibleClaimBot
                ? 'No eligible cabinet Bot became available before deadline'
                : 'DXNet job deadline exceeded',
            completionPending: false,
            runAt: null,
            updatedAt: now,
          },
        },
      );
      if (result.modifiedCount > 0) {
        await this.removeCurrentDelivery(job).catch((err) => {
          this.logger.warn(
            `failed to remove deadlined DXNet delivery ${job.id}: ${errorMessage(err)}`,
          );
        });
      }
    }
  }
}
