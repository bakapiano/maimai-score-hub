/* eslint-disable max-lines */
import {
  DXNET_ALL_DIFFICULTIES,
  DXNET_DEFAULT_DIFFICULTIES,
  getDxnetDeadlineAt,
  getDxnetPinnedQueueName,
  getDxnetRouteDefinition,
  getDxnetSharedQueueName,
  inferDxnetJobSource,
  type DxnetJobSource,
  type DxnetRouteDefinition,
  type DxnetRoutingControl,
  type ScoreFetchTarget,
} from '@maimai-score-hub/shared';
import {
  BadRequestException,
  ConflictException,
  forwardRef,
  GoneException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import {
  and,
  asc,
  eq,
  inArray,
  isNull,
  lt,
  lte,
  ne,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { StringCodec } from 'nats';

import { descNullsLast } from '../../../common/pg/pg-order';
import { PgService, type PgExecutor } from '../../../common/pg/pg.service';
import { UpstreamCircuitService } from '../../../common/upstream-circuit';
import { AUTO_UPDATE_V2_EVENTS_SUBJECTS } from '../../auto-update-v2/auto-update-v2.config';
import { SdgbNatsClientService } from '../../sdgb-worker/services/sdgb-nats-client.service';
import {
  ACTIVE_QUEUE_STATUSES,
  jobs,
  syncSourceReceipts,
  users,
  type JobCabinetFriendship,
  type JobRow,
  type NewJobRow,
} from '../../../common/pg/schema';
import { AutoUpdateActivityService } from '../../auto-update/services/auto-update-activity.service';
import { BotFriendshipPoolService } from '../../bots/services/bot-friendship-pool.service';
import {
  BotStatusService,
  DXNET_BOT_FRIENDS_FRESHNESS_MS,
  type BotStatus,
} from '../../bots/services/bot-status.service';
import { MusicService } from '../../music/services/music.service';
import { DauService } from '../../observability/services/dau.service';
import { MetricsService } from '../../observability/services/metrics.service';
import { ObservabilityIngestService } from '../../observability/services/observability-ingest.service';
import { ProberExportService } from '../../prober-export/services/prober-export.service';
import { SyncService } from '../../sync/services/sync.service';
import { JobTempCacheService } from '../cache/temp-cache.service';
import {
  DxnetAutoUpdateIneligibleException,
  DxnetBotAssignmentBusyException,
} from '../dxnet-job.exceptions';
import type {
  JobPatchBody,
  JobResponse,
  JobStatus,
  JobType,
  ScoreProgress,
} from '../job.types';
import { DxnetAssignmentMutexService } from './dxnet-assignment-mutex.service';
import { DxnetRoutingControlService } from './dxnet-routing-control.service';
import { JobFriendshipService } from './job-friendship.service';
import { JobQueueService } from './job-queue.service';
import { toJobResponse, toWorkerJobResponse } from './job-response.mapper';
import {
  initialStageForJobType,
  JOB_STAGE_MAP,
  VALID_STAGE,
  VALID_STATUS,
} from './job.constants';

export interface CreateDxnetJobInput {
  friendCode: string;
  jobType?: JobType;
  source?: DxnetJobSource;
  friendshipJobId?: string;
  botUserFriendCode?: string | null;
  expectedCabinetUserId?: number | null;
  diffsToScrape?: number[] | null;
  musicIds?: string[] | null;
  scoreFetchTargets?: ScoreFetchTarget[] | null;
  fcfsOnly?: boolean;
  context?: Record<string, unknown> | null;
  cancelActiveJobs?: boolean;
  runAt?: Date | string | null;
}

type CabinetStatus =
  | 'not_required'
  | 'pending'
  | 'running'
  | 'ready'
  | 'uncertain'
  | 'failed';

type V2Assignment = {
  assignmentMode: 'claim' | 'pinned';
  botUserFriendCode: string | null;
  cabinetStatus: CabinetStatus;
};

const COMPLETION_GRACE_MS = 5 * 60_000;
const STALE_COMPLETION_PENDING_MS = 60_000;
const MAX_PENDING_COMPLETION_RECOVERY_ATTEMPTS = 5;
const RECENT_STATS_CACHE_TTL_MS = 60_000;

export interface RecentJobStats {
  totalCount: number;
  completedCount: number;
  failedCount: number;
  successRate: number;
  avgDuration: number | null;
}

function isAutoUpdateJob(job: Pick<JobRow, 'routing' | 'context'>): boolean {
  if (job.routing?.source === 'auto_update') {
    return true;
  }
  const contextSource = job.context?.source;
  return (
    typeof contextSource === 'string' && contextSource.startsWith('auto_update')
  );
}

function sanitizeAutoUpdateJobType(source: unknown): string {
  if (source === 'auto_update_daily_full_update') {
    return 'daily_full_update';
  }
  if (source === 'auto_update_settled_full_update') {
    return 'settled_full_update';
  }
  if (source === 'auto_update_fast_fcfs') {
    return 'fast_fcfs_update';
  }
  return 'auto_update_score';
}

export function classifyDxnetJobErrorCode(
  job: Pick<JobRow, 'jobType' | 'stage' | 'errorCode' | 'error'>,
  fallbackCode: string,
): string {
  const isFriendAuthJob =
    job.jobType === 'send_friend_request' ||
    job.jobType === 'accept_friend_request';
  const rawCode = job.errorCode?.trim();
  if (rawCode) {
    if (
      rawCode === 'job_deadline_exceeded' &&
      isFriendAuthJob &&
      (job.stage === 'wait_acceptance' || job.stage === 'wait_user_request')
    ) {
      return 'user_friend_request_timeout';
    }
    return rawCode;
  }

  const msg = job.error ?? '';
  if (/等待.*超时|wait.*timeout/i.test(msg)) {
    return 'user_friend_request_timeout';
  }
  if (/未找到该好友代码|找不到.*好友/i.test(msg)) {
    return 'friend_code_not_found';
  }
  if (/好友请求已被取消或删除/i.test(msg)) {
    return 'friend_request_canceled';
  }
  if (/130103|好友数已达到上限/i.test(msg)) {
    return 'friend_limit_reached';
  }
  if (/friend_vs_block|还不是好友/i.test(msg)) {
    return 'not_friend_with_bot';
  }
  if (/Targeted Friend VS pages missed/i.test(msg)) {
    return 'targeted_score_missed';
  }
  if (/HTTP\s*567|567|限流/i.test(msg)) {
    return 'dxnet_rate_limited';
  }
  if (/HTTP\s*503|维护中|upstream_maintenance/i.test(msg)) {
    return 'upstream_maintenance';
  }
  if (/HTTP\s*5\d\d|ECONNRESET|请求超时|timed out|terminated/i.test(msg)) {
    return 'dxnet_upstream_error';
  }
  return fallbackCode;
}

function getDxnetTimelineEventName(input: {
  statusChanged: boolean;
  stageChanged: boolean;
  delayed: boolean;
  toStatus: JobStatus;
}): string {
  if (input.statusChanged) {
    if (input.toStatus === 'processing') {
      return 'picked';
    }
    if (['completed', 'failed', 'canceled'].includes(input.toStatus)) {
      return input.toStatus;
    }
    return 'status_changed';
  }
  if (input.delayed) {
    return 'delayed';
  }
  if (input.stageChanged) {
    return 'stage_changed';
  }
  return 'patched';
}

@Injectable()
export class JobService implements OnModuleInit {
  private readonly logger = new Logger(JobService.name);
  private recentStatsCache: {
    value: RecentJobStats;
    expiresAt: number;
  } | null = null;
  private recentStatsInflight: Promise<RecentJobStats> | null = null;

  constructor(
    private readonly pg: PgService,
    private readonly syncService: SyncService,
    private readonly tempCacheService: JobTempCacheService,
    private readonly proberExports: ProberExportService,
    private readonly jobQueue: JobQueueService,
    private readonly friendship: JobFriendshipService,
    private readonly observability: ObservabilityIngestService,
    private readonly botStatus: BotStatusService,
    private readonly routingControl: DxnetRoutingControlService,
    private readonly assignmentMutex: DxnetAssignmentMutexService,
    private readonly music: MusicService,
    @Optional() private readonly metrics?: MetricsService,
    @Optional() private readonly dau?: DauService,
    @Optional()
    @Inject(forwardRef(() => AutoUpdateActivityService))
    private readonly autoUpdateActivity?: AutoUpdateActivityService,
    @Optional() private readonly friendshipPool?: BotFriendshipPoolService,
    @Optional() private readonly upstreamCircuit?: UpstreamCircuitService,
    @Optional() private readonly natsClient?: SdgbNatsClientService,
  ) {}

  onModuleInit(): void {
    this.jobQueue?.registerPendingCompletionRecovery?.(async (signal) => {
      await this.recoverStalePendingCompletions(signal);
    });
  }

  async create(input: CreateDxnetJobInput) {
    const control = await this.routingControl.get();
    const prepared = await this.prepareScoreFetchInput(input);
    return this.createV2(prepared, control);
  }

  private async prepareScoreFetchInput(
    input: CreateDxnetJobInput,
  ): Promise<CreateDxnetJobInput> {
    const jobType = input.jobType ?? 'send_friend_request';
    const musicIds = input.musicIds
      ? [...new Set(input.musicIds.map((id) => id.trim()).filter(Boolean))]
      : [];
    const diffsToScrape = input.diffsToScrape
      ? [...new Set(input.diffsToScrape)].sort((a, b) => a - b)
      : [];
    if (jobType !== 'update_score') {
      if (musicIds.length || diffsToScrape.length || input.fcfsOnly === true) {
        throw new BadRequestException(
          'musicIds, fcfsOnly and diffsToScrape require update_score',
        );
      }
      return {
        ...input,
        diffsToScrape: null,
        musicIds: null,
        scoreFetchTargets: null,
        fcfsOnly: false,
      };
    }
    if (musicIds.length && diffsToScrape.length) {
      throw new BadRequestException(
        'diffsToScrape and musicIds are mutually exclusive',
      );
    }
    if (!musicIds.length) {
      return {
        ...input,
        diffsToScrape: diffsToScrape.length
          ? diffsToScrape
          : [...DXNET_DEFAULT_DIFFICULTIES],
        musicIds: null,
        scoreFetchTargets: null,
        fcfsOnly: input.fcfsOnly ?? false,
      };
    }
    const resolved = await this.music.resolveScoreFetchTargets(musicIds);
    if (resolved.missing.length) {
      throw new BadRequestException({
        code: 'unknown_music_ids',
        message: `Unknown chart musicIds: ${resolved.missing.join(', ')}`,
      });
    }
    const unplannable = resolved.targets.filter(
      (target) => target.genre === null && target.level === null,
    );
    if (unplannable.length) {
      throw new BadRequestException({
        code: 'unplannable_music_ids',
        message: `Charts have neither genre nor level page: ${unplannable
          .map((target) => target.musicId)
          .join(', ')}`,
      });
    }
    return {
      ...input,
      diffsToScrape: null,
      musicIds,
      scoreFetchTargets: resolved.targets,
      fcfsOnly: input.fcfsOnly ?? false,
    };
  }

  async createIdentityResolution(input: {
    jobId: string;
    attemptId: string;
    source: 'qr_login' | 'cabinet_binding';
  }): Promise<{ jobId: string }> {
    const control = await this.routingControl.get();
    if (!this.routingControl.isClaimFlowEnabled(control, 'qr_identity', null)) {
      throw new BadRequestException('QR identity claim flow is not enabled');
    }
    const id = input.jobId;
    const now = new Date();
    const definition = getDxnetRouteDefinition(
      input.source,
      'get_full_friend_list',
    );
    const [entity] = await this.pg.db
      .insert(jobs)
      .values({
        id,
        friendCode: null,
        jobType: 'get_full_friend_list',
        priority: definition.priority,
        routing: {
          version: 2,
          deliveryEpoch: 1,
          source: input.source,
          lane: definition.lane,
          assignmentMode: 'claim',
          deliveryMode: 'shared',
        },
        execution: null,
        cabinetFriendship: {
          status: 'pending',
          botFriendCode: null,
          deliveryEpoch: null,
          attemptsStarted: null,
          sdgbJobId: null,
          lastError: null,
        },
        deadlineAt: getDxnetDeadlineAt(definition.lane, now),
        errorCode: null,
        completionPending: false,
        botUserFriendCode: null,
        friendRequestSentAt: null,
        friendRequestWaitStartedAt: null,
        status: 'queued',
        stage: 'get_full_friend_list',
        error: null,
        context: {
          purpose:
            input.source === 'qr_login'
              ? 'qr_login_resolution'
              : 'cabinet_binding_resolution',
          identityAttemptId: input.attemptId,
        },
        runAt: null,
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    try {
      await this.jobQueue.enqueueWorkerJob(entity);
    } catch (error) {
      await this.pg.db
        .update(jobs)
        .set({
          status: 'failed',
          error: `failed to enqueue identity job: ${errorMessage(error)}`,
          updatedAt: new Date(),
        })
        .where(and(eq(jobs.id, id), eq(jobs.status, 'queued')));
      throw error;
    }
    return { jobId: id };
  }

  private async createV2(
    input: CreateDxnetJobInput,
    control: DxnetRoutingControl,
  ) {
    const id = randomUUID();
    const now = new Date();
    const jobType: JobType = input.jobType ?? 'send_friend_request';
    const source =
      input.source ?? inferDxnetJobSource(jobType, input.context ?? null);
    const definition = getDxnetRouteDefinition(source, jobType);

    const healthyBots = await this.botStatus.getHealthyBots(
      control.botAllowlist,
    );
    const { assignmentMode, botUserFriendCode, cabinetStatus } =
      await this.resolveV2Assignment({
        jobId: id,
        input,
        jobType,
        source,
        definition,
        control,
        healthyBots,
        now,
      });

    if (assignmentMode === 'pinned' && !botUserFriendCode) {
      throw new BadRequestException(`v2 pinned ${jobType} requires a Bot`);
    }
    const relationshipOwning =
      jobType === 'send_friend_request' ||
      jobType === 'accept_friend_request' ||
      (cabinetStatus !== 'not_required' && cabinetStatus !== 'ready');
    const persist = () =>
      this.persistV2Job({
        id,
        now,
        input,
        jobType,
        source,
        lane: definition.lane,
        priority: definition.priority,
        assignmentMode,
        botUserFriendCode,
        cabinetStatus,
      });

    if (relationshipOwning && botUserFriendCode) {
      const result = await this.assignmentMutex.run(
        botUserFriendCode,
        async ({ assertActive }) => {
          assertActive();
          await this.assertEffectiveFriendCapacity(botUserFriendCode, id);
          assertActive();
          return persist();
        },
      );
      if (!result.acquired) {
        throw new DxnetBotAssignmentBusyException();
      }
      return result.value;
    }
    return persist();
  }

  private async resolveV2Assignment(input: {
    jobId: string;
    input: CreateDxnetJobInput;
    jobType: JobType;
    source: DxnetJobSource;
    definition: DxnetRouteDefinition;
    control: DxnetRoutingControl;
    healthyBots: BotStatus[];
    now: Date;
  }): Promise<V2Assignment> {
    if (input.jobType === 'update_score') {
      return this.resolveV2UpdateScore(input);
    }
    if (
      input.jobType === 'send_friend_request' ||
      input.jobType === 'accept_friend_request'
    ) {
      return this.resolveV2FriendInteraction(
        input.input,
        input.healthyBots,
        input.now,
      );
    }
    return this.resolveV2FullFriendList(input.input, input.healthyBots);
  }

  private async resolveV2UpdateScore(input: {
    jobId: string;
    input: CreateDxnetJobInput;
    source: DxnetJobSource;
    definition: DxnetRouteDefinition;
    control: DxnetRoutingControl;
    healthyBots: BotStatus[];
    now: Date;
  }): Promise<V2Assignment> {
    const requestedBot = input.input.botUserFriendCode ?? null;
    const healthyCodes = input.healthyBots.map((bot) => bot.friendCode);
    const candidateBotCodes = requestedBot
      ? healthyCodes.filter((code) => code === requestedBot)
      : healthyCodes;
    const temporaryCabinetFriendship =
      input.input.context?.temporaryCabinetFriendship === true;
    const leaseExpiresAt = getDxnetDeadlineAt(input.definition.lane, input.now);

    if (this.friendshipPool) {
      const leased = await this.friendshipPool.tryAcquireActiveBot({
        jobId: input.jobId,
        userFriendCode: input.input.friendCode,
        candidateBotFriendCodes: candidateBotCodes,
        leaseExpiresAt,
        now: input.now,
      });
      if (leased) {
        return {
          assignmentMode: 'pinned',
          botUserFriendCode: leased.botFriendCode,
          cabinetStatus: temporaryCabinetFriendship ? 'ready' : 'not_required',
        };
      }
    }

    const freshBot = await this.friendship.resolveFreshSnapshotBot({
      friendCode: input.input.friendCode,
      botFriendCodes: candidateBotCodes,
      now: input.now,
    });
    const proofBot = await this.resolveV2ProofBot(
      input.input,
      freshBot,
      healthyCodes,
      input.now,
    );
    if (proofBot) {
      await this.friendshipPool
        ?.acquireLease({
          jobId: input.jobId,
          botFriendCode: proofBot,
          userFriendCode: input.input.friendCode,
          kind: temporaryCabinetFriendship ? 'cabinet_temp' : 'manual',
          targetState: 'active',
          leaseExpiresAt,
          now: input.now,
        })
        .catch(() => {});
      return {
        assignmentMode: 'pinned',
        botUserFriendCode: proofBot,
        cabinetStatus: temporaryCabinetFriendship ? 'ready' : 'not_required',
      };
    }
    if (freshBot && temporaryCabinetFriendship) {
      const acquired = this.friendshipPool
        ? await this.friendshipPool
            .tryAcquireSnapshotBot({
              jobId: input.jobId,
              botFriendCode: freshBot,
              userFriendCode: input.input.friendCode,
              kind: 'cabinet_temp',
              leaseExpiresAt,
              now: input.now,
            })
            .catch(() => false)
        : true;
      if (acquired) {
        return {
          assignmentMode: 'pinned',
          botUserFriendCode: freshBot,
          cabinetStatus: 'ready',
        };
      }
    }
    const cabinetUserId = await this.friendship.getTargetCabinetUserId(
      input.input.friendCode,
    );
    if (freshBot && cabinetUserId === null) {
      const acquired = this.friendshipPool
        ? await this.friendshipPool
            .tryAcquireSnapshotBot({
              jobId: input.jobId,
              botFriendCode: freshBot,
              userFriendCode: input.input.friendCode,
              kind: 'manual',
              leaseExpiresAt,
              now: input.now,
            })
            .catch(() => false)
        : true;
      if (acquired) {
        return {
          assignmentMode: 'pinned',
          botUserFriendCode: freshBot,
          cabinetStatus: 'not_required',
        };
      }
    }
    return this.resolveV2CabinetUpdate(input, cabinetUserId);
  }

  private async resolveV2ProofBot(
    input: CreateDxnetJobInput,
    freshBot: string | null,
    healthyCodes: string[],
    now: Date,
  ): Promise<string | null> {
    if (freshBot || !input.friendshipJobId) {
      return null;
    }
    const proof = await this.friendship.resolveCompletedFriendshipProof({
      friendCode: input.friendCode,
      friendshipJobId: input.friendshipJobId,
      now,
    });
    return proof && healthyCodes.includes(proof) ? proof : null;
  }

  private async resolveV2CabinetUpdate(
    input: {
      input: CreateDxnetJobInput;
      source: DxnetJobSource;
      definition: DxnetRouteDefinition;
      control: DxnetRoutingControl;
      healthyBots: BotStatus[];
      now: Date;
    },
    preloadedCabinetUserId?: number | null,
  ): Promise<V2Assignment> {
    const cabinetUserId =
      preloadedCabinetUserId !== undefined
        ? preloadedCabinetUserId
        : await this.friendship.getTargetCabinetUserId(input.input.friendCode);
    const useClaim =
      input.source === 'auto_update' ||
      this.routingControl.isClaimFlowEnabled(
        input.control,
        input.definition.claimFlow,
        input.input.friendCode,
      );
    if (useClaim && cabinetUserId !== null) {
      return {
        assignmentMode: 'claim',
        botUserFriendCode: null,
        cabinetStatus: 'pending',
      };
    }
    const pinned = this.pickPinnedCabinetBot(input, cabinetUserId);
    if (pinned) {
      return {
        assignmentMode: 'pinned',
        botUserFriendCode: pinned,
        cabinetStatus: 'pending',
      };
    }
    throw new BadRequestException({
      code: 'needs_friendship',
      message: '请先让当前账号与可用 Bot 成为好友后再更新成绩',
      recommendedBotFriendCode:
        input.healthyBots
          .filter((bot) => this.hasFreshRelationshipCapacity(bot, input.now))
          .sort(byFriendCount)[0]?.friendCode ?? null,
    });
  }

  private pickPinnedCabinetBot(
    input: {
      input: CreateDxnetJobInput;
      healthyBots: BotStatus[];
      now: Date;
    },
    cabinetUserId: number | null,
  ): string | null {
    if (cabinetUserId === null) {
      return null;
    }
    const candidate = input.healthyBots
      .filter(
        (bot) =>
          bot.cabinetUserId !== null &&
          this.hasFreshRelationshipCapacity(bot, input.now),
      )
      .sort(byFriendCount)[0];
    if (!candidate) {
      return null;
    }
    return candidate.friendCode;
  }

  private resolveV2FriendInteraction(
    input: CreateDxnetJobInput,
    healthyBots: BotStatus[],
    now: Date,
  ): V2Assignment {
    const requested = input.botUserFriendCode
      ? healthyBots.find((bot) => bot.friendCode === input.botUserFriendCode)
      : null;
    const picked =
      requested ??
      healthyBots
        .filter((bot) => this.hasFreshRelationshipCapacity(bot, now))
        .sort(byFriendCount)[0];
    if (!picked || !this.hasFreshRelationshipCapacity(picked, now)) {
      throw new BadRequestException({
        code: 'cabinet_bot_unavailable',
        message: '同步服务当前繁忙，请稍后重试或改用二维码更新',
      });
    }
    return {
      assignmentMode: 'pinned',
      botUserFriendCode: picked.friendCode,
      cabinetStatus: 'not_required',
    };
  }

  private resolveV2FullFriendList(
    input: CreateDxnetJobInput,
    healthyBots: BotStatus[],
  ): V2Assignment {
    const bot = input.botUserFriendCode ?? input.friendCode;
    if (!healthyBots.some((candidate) => candidate.friendCode === bot)) {
      throw new BadRequestException(
        'full friend-list refresh requires a healthy v2 Bot',
      );
    }
    return {
      assignmentMode: 'pinned',
      botUserFriendCode: bot,
      cabinetStatus: 'not_required',
    };
  }

  private async persistV2Job(input: {
    id: string;
    now: Date;
    input: CreateDxnetJobInput;
    jobType: JobType;
    source: DxnetJobSource;
    lane: 'interactive' | 'user_sync' | 'background';
    priority: number;
    assignmentMode: 'claim' | 'pinned';
    botUserFriendCode: string | null;
    cabinetStatus: CabinetStatus;
  }) {
    const runAt =
      input.input.runAt === undefined || input.input.runAt === null
        ? null
        : input.input.runAt instanceof Date
          ? input.input.runAt
          : this.parseIsoDate(input.input.runAt, 'runAt');

    let entity: JobRow;
    if (input.source === 'auto_update' && input.input.friendCode) {
      entity = await this.pg.withTransaction(async (tx) => {
        const ownerId = await this.lockAndVerifyAutoUpdateOwnerInTx(
          tx,
          input.input.friendCode,
          input.input.expectedCabinetUserId ?? null,
        );
        const context = {
          ...(input.input.context ?? {}),
          ownerUserId: ownerId,
        };
        return this.insertV2JobRow(tx, input, runAt, context);
      });
    } else {
      const context = await this.enrichUpdateScoreOwnerContext(
        input.jobType,
        input.input.friendCode,
        input.input.context ?? null,
      );
      entity = await this.insertV2JobRow(this.pg.db, input, runAt, context);
    }

    try {
      await this.jobQueue.enqueueWorkerJob(entity);
    } catch (error) {
      await this.pg.db
        .update(jobs)
        .set({
          status: 'failed',
          runAt: null,
          error: `failed to enqueue dxnet JetStream job: ${error instanceof Error ? error.message : String(error)}`,
          updatedAt: new Date(),
        })
        .where(and(eq(jobs.id, input.id), eq(jobs.status, 'queued')));
      throw error;
    }
    this.observability.recordJobTimelineEvent({
      ts: input.now,
      jobId: input.id,
      jobKind: 'dxnet',
      jobType: input.jobType,
      eventName: 'route_selected',
      toStatus: 'queued',
      toStage: entity.stage,
      botFriendCode: input.botUserFriendCode,
      attrs: {
        source: input.source,
        lane: input.lane,
        assignmentMode: input.assignmentMode,
        priority: input.priority,
        deliveryEpoch: 1,
      },
    });
    return { jobId: input.id, job: toJobResponse(entity) };
  }

  private async lockAndVerifyAutoUpdateOwnerInTx(
    tx: PgExecutor,
    friendCode: string,
    expectedCabinetUserId: number | null,
  ): Promise<string> {
    const raw = await tx.execute(sql`
      SELECT id, auto_update, cabinet_user_id
      FROM ${users}
      WHERE friend_code = ${friendCode}
      FOR SHARE
    `);
    const rows = Array.isArray(raw)
      ? raw
      : ((raw as { rows?: unknown[] })?.rows ?? []);
    const owner = rows[0] as
      | {
          id?: string;
          auto_update?: boolean;
          cabinet_user_id?: string | number | null;
        }
      | undefined;
    const actualCabinetUserId =
      owner?.cabinet_user_id !== null && owner?.cabinet_user_id !== undefined
        ? Number(owner.cabinet_user_id)
        : null;
    if (
      !owner?.id ||
      owner.auto_update !== true ||
      (expectedCabinetUserId !== null &&
        actualCabinetUserId !== expectedCabinetUserId)
    ) {
      throw new DxnetAutoUpdateIneligibleException();
    }
    return owner.id;
  }

  private async insertV2JobRow(
    executor: PgExecutor,
    input: {
      id: string;
      now: Date;
      input: CreateDxnetJobInput;
      jobType: JobType;
      source: DxnetJobSource;
      lane: 'interactive' | 'user_sync' | 'background';
      priority: number;
      assignmentMode: 'claim' | 'pinned';
      botUserFriendCode: string | null;
      cabinetStatus: CabinetStatus;
    },
    runAt: Date | null,
    context: Record<string, unknown> | null,
  ): Promise<JobRow> {
    if (input.input.cancelActiveJobs !== false) {
      await executor
        .update(jobs)
        .set({ status: 'canceled', runAt: null, updatedAt: input.now })
        .where(
          and(
            eq(jobs.friendCode, input.input.friendCode),
            inArray(jobs.status, [...ACTIVE_QUEUE_STATUSES]),
            eq(jobs.completionPending, false),
          ),
        );
    }

    const [entity] = await executor
      .insert(jobs)
      .values({
        id: input.id,
        friendCode: input.input.friendCode,
        jobType: input.jobType,
        priority: input.priority,
        routing: {
          version: 2,
          deliveryEpoch: 1,
          source: input.source,
          lane: input.lane,
          assignmentMode: input.assignmentMode,
          deliveryMode: input.assignmentMode === 'claim' ? 'shared' : 'pinned',
        },
        execution: null,
        cabinetFriendship: {
          status: input.cabinetStatus,
          botFriendCode: input.botUserFriendCode,
          deliveryEpoch: null,
          attemptsStarted: null,
          sdgbJobId: null,
          lastError: null,
        },
        deadlineAt: getDxnetDeadlineAt(input.lane, input.now),
        errorCode: null,
        completionPending: false,
        botUserFriendCode: input.botUserFriendCode,
        friendRequestSentAt: null,
        friendRequestWaitStartedAt:
          input.jobType === 'accept_friend_request'
            ? input.now.toISOString()
            : null,
        status: 'queued',
        stage: initialStageForJobType(input.jobType),
        error: null,
        result: null,
        diffsToScrape: input.input.diffsToScrape ?? null,
        musicIds: input.input.musicIds ?? null,
        scoreFetchTargets: input.input.scoreFetchTargets ?? null,
        fcfsOnly: input.input.fcfsOnly ?? false,
        context,
        runAt,
        createdAt: input.now,
        updatedAt: input.now,
      })
      .returning();
    return entity;
  }

  private async enrichUpdateScoreOwnerContext(
    jobType: JobType,
    friendCode: string,
    rawContext: Record<string, unknown> | null,
  ): Promise<Record<string, unknown> | null> {
    const context = rawContext ? { ...rawContext } : null;
    if (
      jobType !== 'update_score' ||
      !friendCode ||
      (typeof context?.ownerUserId === 'string' &&
        context.ownerUserId.length > 0)
    ) {
      return context;
    }
    const [owner] = await this.pg.db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.friendCode, friendCode))
      .limit(1);
    return owner?.id ? { ...(context ?? {}), ownerUserId: owner.id } : context;
  }

  private hasFreshRelationshipCapacity(
    bot: { friendCount: number | null; friendsUpdatedAt: string | null },
    now: Date,
  ): boolean {
    return (
      bot.friendCount !== null &&
      bot.friendCount < 70 &&
      !!bot.friendsUpdatedAt &&
      new Date(bot.friendsUpdatedAt).getTime() >=
        now.getTime() - DXNET_BOT_FRIENDS_FRESHNESS_MS
    );
  }

  private async assertEffectiveFriendCapacity(
    botFriendCode: string,
    currentJobId: string,
    workerAssignment = false,
  ): Promise<void> {
    const bot = await this.botStatus.getByFriendCode(botFriendCode);
    if (!bot || bot.friendCount === null) {
      if (workerAssignment) {
        throw botIneligible('capacity');
      }
      throw new BadRequestException({
        code: 'cabinet_bot_unavailable',
        message: '同步服务当前繁忙，请稍后重试或改用二维码更新',
      });
    }
    const [countRow] = await this.pg.db
      .select({ count: sql<number>`count(*)::int` })
      .from(jobs)
      .where(
        and(
          ne(jobs.id, currentJobId),
          eq(jobs.routingVersion, 2),
          eq(jobs.botUserFriendCode, botFriendCode),
          inArray(jobs.status, [...ACTIVE_QUEUE_STATUSES]),
          or(
            inArray(jobs.jobType, [
              'send_friend_request',
              'accept_friend_request',
            ]),
            sql`COALESCE(${jobs.cabinetFriendship}->>'status', '') <> 'not_required'`,
          ),
        ),
      );
    const owningJobs = Number(countRow?.count ?? 0);
    const prospectiveLoad = bot.friendCount + owningJobs + 1;
    if (prospectiveLoad >= 80) {
      if (workerAssignment) {
        throw botIneligible('capacity');
      }
      throw new BadRequestException({
        code: 'cabinet_bot_unavailable',
        message: '同步服务当前繁忙，请稍后重试或改用二维码更新',
      });
    }
  }

  async get(jobId: string): Promise<JobResponse> {
    const [job] = await this.pg.db
      .select()
      .from(jobs)
      .where(eq(jobs.id, jobId))
      .limit(1);
    if (!job || !job.friendCode) {
      throw new NotFoundException('Job not found');
    }
    return toJobResponse(job);
  }

  async findById(jobId: string): Promise<JobResponse | null> {
    const [job] = await this.pg.db
      .select()
      .from(jobs)
      .where(eq(jobs.id, jobId))
      .limit(1);
    if (!job?.friendCode) {
      return null;
    }
    return toJobResponse(job);
  }

  async findLatestDailyFullUpdate(
    dailyTaskId: string,
  ): Promise<JobResponse | null> {
    const [job] = await this.pg.db
      .select()
      .from(jobs)
      .where(
        and(
          eq(jobs.jobType, 'update_score'),
          eq(jobs.contextSource, 'auto_update_daily_full_update'),
          sql`${jobs.context} ? 'dailyTaskId'`,
          sql`${jobs.context} ->> 'dailyTaskId' = ${dailyTaskId}`,
        ),
      )
      .orderBy(descNullsLast(jobs.createdAt))
      .limit(1);
    if (!job?.friendCode) {
      return null;
    }
    return toJobResponse(job);
  }

  async findLatestFcfsUpdate(fcfsTaskId: string): Promise<JobResponse | null> {
    const [job] = await this.pg.db
      .select()
      .from(jobs)
      .where(
        and(
          eq(jobs.jobType, 'update_score'),
          eq(jobs.contextSource, 'auto_update_fast_fcfs'),
          sql`${jobs.context} ? 'fcfsTaskId'`,
          sql`${jobs.context} ->> 'fcfsTaskId' = ${fcfsTaskId}`,
        ),
      )
      .orderBy(descNullsLast(jobs.createdAt))
      .limit(1);
    if (!job?.friendCode) {
      return null;
    }
    return toJobResponse(job);
  }

  async findLatestSettledFullUpdate(
    settledTaskId: string,
  ): Promise<JobResponse | null> {
    const [job] = await this.pg.db
      .select()
      .from(jobs)
      .where(
        and(
          eq(jobs.jobType, 'update_score'),
          eq(jobs.contextSource, 'auto_update_settled_full_update'),
          sql`${jobs.context} ? 'settledTaskId'`,
          sql`${jobs.context} ->> 'settledTaskId' = ${settledTaskId}`,
        ),
      )
      .orderBy(descNullsLast(jobs.createdAt))
      .limit(1);
    if (!job?.friendCode) {
      return null;
    }
    return toJobResponse(job);
  }

  async getWorker(jobId: string) {
    const [job] = await this.pg.db
      .select()
      .from(jobs)
      .where(eq(jobs.id, jobId))
      .limit(1);
    if (!job) {
      throw new NotFoundException('Job not found');
    }
    return toWorkerJobResponse(job);
  }

  async wake(jobId: string): Promise<JobResponse> {
    const [existing] = await this.pg.db
      .select()
      .from(jobs)
      .where(eq(jobs.id, jobId))
      .limit(1);
    if (!existing) {
      throw new NotFoundException('Job not found');
    }

    if (
      ['completed', 'failed', 'canceled'].includes(existing.status) ||
      existing.completionPending
    ) {
      return toJobResponse(existing);
    }

    if (existing.routing?.version === 2) {
      const prevEpoch = existing.routing.deliveryEpoch;
      const nextRouting = {
        ...existing.routing,
        deliveryEpoch: prevEpoch + 1,
      };
      const [updated] = await this.pg.db
        .update(jobs)
        .set({
          status: 'queued',
          runAt: null,
          execution: null,
          routing: nextRouting,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(jobs.id, jobId),
            inArray(jobs.status, [...ACTIVE_QUEUE_STATUSES]),
            eq(jobs.completionPending, false),
            eq(jobs.routingVersion, 2),
            sql`(${jobs.routing}->>'deliveryEpoch')::int = ${prevEpoch}`,
          ),
        )
        .returning();

      if (!updated) {
        const [latest] = await this.pg.db
          .select()
          .from(jobs)
          .where(eq(jobs.id, jobId))
          .limit(1);
        if (!latest) {
          throw new NotFoundException('Job not found');
        }
        return toJobResponse(latest);
      }

      await this.jobQueue.promoteOrEnqueueWorkerJob(updated, existing);
      return toJobResponse(updated);
    }

    const [updated] = await this.pg.db
      .update(jobs)
      .set({
        runAt: null,
        updatedAt: new Date(),
      })
      .where(eq(jobs.id, jobId))
      .returning();

    if (!updated) {
      throw new NotFoundException('Job not found');
    }

    await this.jobQueue.promoteOrEnqueueWorkerJob(updated);
    return toJobResponse(updated);
  }

  async patch(jobId: string, body: JobPatchBody) {
    const [existing] = await this.pg.db
      .select()
      .from(jobs)
      .where(eq(jobs.id, jobId))
      .limit(1);
    if (!existing) {
      throw new NotFoundException('Job not found');
    }
    if (existing.routing?.version !== 2) {
      throw new ConflictException({
        code: 'invalid_route',
        message: 'DXNet job is missing routing v2 metadata',
      });
    }
    return this.patchV2(existing, body);
  }

  private async patchV2(existing: JobRow, body: JobPatchBody) {
    const execution = body.execution;
    if (!execution) {
      throw new ConflictException({
        code: 'stale_execution',
        message: 'routing v2 PATCH requires execution generation',
      });
    }
    this.assertV2JobMayMutate(existing, execution.deliveryEpoch);
    const botFriendCode =
      body.botUserFriendCode ?? existing.botUserFriendCode ?? null;
    if (!botFriendCode) {
      throw new ConflictException({
        code: 'invalid_route',
        message: 'v2 execution must identify its Bot',
      });
    }
    this.assertV2QueueRoute(existing, execution.queueName, botFriendCode);
    const generation = this.classifyExecutionGeneration(
      existing,
      execution,
      botFriendCode,
    );
    if (generation === 'new') {
      await this.assertV2AssignmentEligibility(
        existing,
        execution.workerId,
        botFriendCode,
      );
    }
    const reservesRelationship =
      generation === 'new' &&
      this.isRelationshipOwning(existing) &&
      !this.mayReuseCabinetPrerequisite(existing, botFriendCode);
    const mutate = () =>
      this.commitV2Patch(existing, body, botFriendCode, generation);
    if (reservesRelationship) {
      const result = await this.assignmentMutex.run(
        botFriendCode,
        async ({ assertActive }) => {
          assertActive();
          await this.assertEffectiveFriendCapacity(
            botFriendCode,
            existing.id,
            true,
          );
          assertActive();
          return mutate();
        },
      );
      if (!result.acquired) {
        throw new DxnetBotAssignmentBusyException();
      }
      return result.value;
    }
    return mutate();
  }

  private assertV2JobMayMutate(existing: JobRow, deliveryEpoch: number): void {
    if (['completed', 'failed', 'canceled'].includes(existing.status)) {
      throw new GoneException({ code: 'job_terminal' });
    }
    if (existing.deadlineAt && existing.deadlineAt.getTime() <= Date.now()) {
      throw new GoneException({ code: 'job_terminal' });
    }
    if (existing.completionPending) {
      throw new ConflictException({
        code: 'stale_execution',
        message: 'DXNet job completion is already pending',
      });
    }
    if (
      existing.routing?.version !== 2 ||
      existing.routing.deliveryEpoch !== deliveryEpoch
    ) {
      throw new ConflictException({ code: 'stale_execution' });
    }
  }

  private async assertV2AssignmentEligibility(
    existing: JobRow,
    workerId: string,
    botFriendCode: string,
  ): Promise<void> {
    const bot = await this.botStatus.getByFriendCode(botFriendCode);
    this.assertV2Heartbeat(bot, workerId);
    const control = await this.routingControl.get();
    if (!this.routingControl.isBotAllowed(control, botFriendCode)) {
      throw botIneligible('allowlist');
    }
    if (this.isRelationshipOwning(existing)) {
      this.assertV2RelationshipEligibility(existing, bot);
    }
  }

  private assertV2QueueRoute(
    existing: JobRow,
    queueName: string,
    botFriendCode: string,
  ): void {
    const routing = existing.routing;
    if (!routing) {
      throw new ConflictException({ code: 'invalid_route' });
    }
    let expectedQueue: string;
    if (routing.deliveryMode === 'shared') {
      expectedQueue = getDxnetSharedQueueName(routing.lane);
    } else {
      if (
        !existing.botUserFriendCode ||
        existing.botUserFriendCode !== botFriendCode
      ) {
        throw new ConflictException({ code: 'invalid_route' });
      }
      expectedQueue = getDxnetPinnedQueueName(
        existing.botUserFriendCode,
        routing.lane,
      );
    }
    if (queueName !== expectedQueue) {
      throw new ConflictException({
        code: 'invalid_route',
        message: `expected queue ${expectedQueue}`,
      });
    }
  }

  private assertV2Heartbeat(
    bot: BotStatus | null,
    workerId: string,
  ): asserts bot is BotStatus {
    if (
      !bot ||
      !bot.available ||
      !bot.workerId ||
      !this.botStatus.hasExpectedConsumers(bot) ||
      bot.workerId !== workerId ||
      Date.now() - new Date(bot.lastReportedAt).getTime() > 90_000
    ) {
      throw botIneligible('heartbeat');
    }
  }

  private assertV2RelationshipEligibility(
    existing: JobRow,
    bot: BotStatus,
  ): void {
    if (this.mayReuseCabinetPrerequisite(existing, bot.friendCode)) {
      return;
    }
    if (
      existing.cabinetFriendship?.status !== 'not_required' &&
      bot.cabinetUserId === null
    ) {
      throw botIneligible('cabinet_binding');
    }
    if (
      !bot.friendsUpdatedAt ||
      Date.now() - new Date(bot.friendsUpdatedAt).getTime() >
        DXNET_BOT_FRIENDS_FRESHNESS_MS
    ) {
      throw botIneligible('snapshot_stale');
    }
    if (bot.friendCount === null || bot.friendCount >= 70) {
      throw botIneligible('capacity');
    }
  }

  private classifyExecutionGeneration(
    existing: JobRow,
    incoming: NonNullable<JobPatchBody['execution']>,
    botFriendCode: string,
  ): 'new' | 'same' {
    const current = existing.execution;
    if (!current) {
      return 'new';
    }
    if (
      current.deliveryEpoch === incoming.deliveryEpoch &&
      current.attemptsStarted === incoming.attemptsStarted &&
      current.workerId === incoming.workerId &&
      existing.botUserFriendCode === botFriendCode
    ) {
      return 'same';
    }
    if (
      current.deliveryEpoch === incoming.deliveryEpoch &&
      incoming.attemptsStarted > current.attemptsStarted
    ) {
      return 'new';
    }
    throw new ConflictException({ code: 'stale_execution' });
  }

  private async commitV2Patch(
    existing: JobRow,
    body: JobPatchBody,
    botFriendCode: string,
    generation: 'new' | 'same',
  ) {
    const execution = body.execution;
    const { updateSet, finalStatuses } = this.buildPatchOperations(
      existing,
      body,
    );
    const stagedDataCompletion =
      body.status === 'completed' && existing.jobType === 'update_score';
    if (stagedDataCompletion) {
      updateSet.status = 'processing';
      updateSet.completionPending = true;
      updateSet.deadlineAt = new Date(
        Math.max(
          existing.deadlineAt?.getTime() ?? 0,
          Date.now() + COMPLETION_GRACE_MS,
        ),
      );
    } else if (
      body.status &&
      ['completed', 'failed', 'canceled'].includes(body.status)
    ) {
      updateSet.completionPending = false;
    }
    updateSet.botUserFriendCode = botFriendCode;
    updateSet.execution = {
      deliveryEpoch: execution.deliveryEpoch,
      attemptsStarted: execution.attemptsStarted,
      workerId: execution.workerId,
      startedAt:
        generation === 'same' && existing.execution?.startedAt
          ? existing.execution.startedAt
          : new Date().toISOString(),
    };
    const nextCabinetFriendship = this.buildNextCabinetFriendship(
      existing,
      generation,
      execution,
      botFriendCode,
    );
    if (nextCabinetFriendship !== undefined) {
      updateSet.cabinetFriendship = nextCabinetFriendship;
    }

    const predicates: SQL[] = [
      eq(jobs.id, existing.id),
      inArray(jobs.status, [...ACTIVE_QUEUE_STATUSES]),
      eq(jobs.completionPending, false),
      eq(jobs.routingVersion, 2),
      sql`(${jobs.routing}->>'deliveryEpoch')::int = ${execution.deliveryEpoch}`,
    ];
    if (generation === 'same') {
      predicates.push(
        sql`(${jobs.execution}->>'deliveryEpoch')::int = ${execution.deliveryEpoch}`,
        sql`(${jobs.execution}->>'attemptsStarted')::int = ${execution.attemptsStarted}`,
        sql`${jobs.execution}->>'workerId' = ${execution.workerId}`,
      );
    } else if (existing.execution) {
      predicates.push(
        sql`(${jobs.execution}->>'deliveryEpoch')::int = ${existing.execution.deliveryEpoch}`,
        sql`(${jobs.execution}->>'attemptsStarted')::int = ${existing.execution.attemptsStarted}`,
        sql`${jobs.execution}->>'workerId' = ${existing.execution.workerId}`,
      );
    } else {
      predicates.push(isNull(jobs.execution));
    }

    const [updated] = await this.pg.db
      .update(jobs)
      .set(updateSet)
      .where(and(...predicates))
      .returning();
    if (!updated) {
      throw new ConflictException({ code: 'stale_execution' });
    }
    let entity: JobRow = updated;
    if (stagedDataCompletion) {
      entity = await this.finalizeStagedCompletion(
        entity,
        existing.id,
        execution,
      );
    }
    this.cleanupFinalJobCache(existing.id, entity.status, finalStatuses);
    await this.syncFriendshipPoolForPatch(entity, generation, finalStatuses);
    if (!stagedDataCompletion) {
      await this.handleCompletedUpdateScore(entity, existing.id);
      await this.handleCompletedRegisterAuthJob(existing, entity);
    }
    this.recordPatchTimeline(existing, entity, body);
    return toWorkerJobResponse(entity);
  }

  private async syncFriendshipPoolForPatch(
    entity: JobRow,
    generation: 'new' | 'same',
    finalStatuses: JobStatus[],
  ): Promise<void> {
    if (!this.friendshipPool) {
      return;
    }
    if (finalStatuses.includes(entity.status)) {
      if (
        entity.status === 'completed' &&
        (entity.jobType === 'send_friend_request' ||
          entity.jobType === 'accept_friend_request') &&
        entity.botUserFriendCode &&
        entity.friendCode
      ) {
        await this.friendshipPool
          .markActive({
            botFriendCode: entity.botUserFriendCode,
            userFriendCode: entity.friendCode,
            kind: 'manual',
          })
          .catch(() => {});
      }
      const isNotFriendFailure =
        entity.status === 'failed' &&
        classifyDxnetJobErrorCode(entity, '') === 'not_friend_with_bot';
      await this.friendshipPool
        .releaseLease(entity.id, {
          markConfirmed:
            entity.status === 'completed' && entity.jobType === 'update_score',
          markAbsent: isNotFriendFailure,
          immediateEvict: isAutoUpdateJob(entity),
        })
        .catch(() => {});
      return;
    }
    if (
      generation === 'new' &&
      entity.status === 'processing' &&
      entity.botUserFriendCode &&
      entity.friendCode
    ) {
      const cfStatus = entity.cabinetFriendship?.status ?? 'not_required';
      await this.friendshipPool
        .acquireLease({
          jobId: entity.id,
          botFriendCode: entity.botUserFriendCode,
          userFriendCode: entity.friendCode,
          kind: cfStatus === 'not_required' ? 'manual' : 'cabinet_temp',
          targetState:
            cfStatus === 'not_required' || cfStatus === 'ready'
              ? 'active'
              : 'adding',
          leaseExpiresAt: entity.deadlineAt ?? undefined,
        })
        .catch(() => {});
    }
  }

  private async finalizeStagedCompletion(
    entity: JobRow,
    jobId: string,
    execution: NonNullable<JobPatchBody['execution']>,
  ): Promise<JobRow> {
    const completionCandidate: JobRow = {
      ...entity,
      status: 'completed',
      runAt: null,
    };
    const {
      committed: scoresCommitted,
      shouldWakeExport,
      hasUnresolvedCharts,
    } = await this.commitCompletedUpdateScore(completionCandidate);
    const set: Partial<NewJobRow> = {
      status: 'completed',
      completionPending: false,
      runAt: null,
      updatedAt: new Date(),
    };
    if (scoresCommitted && !hasUnresolvedCharts) {
      set.result = null;
    }
    const [finalized] = await this.pg.db
      .update(jobs)
      .set(set)
      .where(
        and(
          eq(jobs.id, jobId),
          eq(jobs.status, 'processing'),
          eq(jobs.completionPending, true),
          sql`(${jobs.routing}->>'deliveryEpoch')::int = ${execution.deliveryEpoch}`,
          sql`(${jobs.execution}->>'deliveryEpoch')::int = ${execution.deliveryEpoch}`,
          sql`(${jobs.execution}->>'attemptsStarted')::int = ${execution.attemptsStarted}`,
          sql`${jobs.execution}->>'workerId' = ${execution.workerId}`,
        ),
      )
      .returning();
    if (!finalized) {
      throw new ConflictException({ code: 'stale_execution' });
    }
    if (shouldWakeExport && finalized.friendCode) {
      this.scheduleAutoExportWake(finalized.friendCode, jobId);
    }
    return finalized;
  }

  async recoverStalePendingCompletions(
    signal?: AbortSignal,
    now = new Date(),
  ): Promise<number> {
    signal?.throwIfAborted();
    const staleBefore = new Date(now.getTime() - STALE_COMPLETION_PENDING_MS);
    const staleJobs = await this.pg.db
      .select()
      .from(jobs)
      .where(
        and(
          eq(jobs.routingVersion, 2),
          eq(jobs.status, 'processing'),
          eq(jobs.completionPending, true),
          lte(jobs.updatedAt, staleBefore),
        ),
      )
      .orderBy(asc(jobs.updatedAt), asc(jobs.id))
      .limit(20);

    let recovered = 0;
    for (const job of staleJobs) {
      signal?.throwIfAborted();
      if (await this.recoverSinglePendingCompletion(job)) {
        recovered += 1;
      }
    }
    return recovered;
  }

  private async lookupSyncReceipt(job: JobRow): Promise<
    | {
        status: 'present';
        hasUnresolvedCharts: boolean | null;
        changedChartCount: number | null;
      }
    | { status: 'absent' }
    | { status: 'lookup_error'; error: unknown }
  > {
    const sourceType =
      job.context?.autoUpdateFcfs === true
        ? 'auto_update_fcfs'
        : 'dxnet_update_score';
    try {
      const [receipt] = await this.pg.db
        .select({
          sourceId: syncSourceReceipts.sourceId,
          hasUnresolvedCharts: syncSourceReceipts.hasUnresolvedCharts,
          changedChartCount: syncSourceReceipts.changedChartCount,
        })
        .from(syncSourceReceipts)
        .where(
          and(
            eq(syncSourceReceipts.sourceType, sourceType),
            eq(syncSourceReceipts.sourceId, job.id),
          ),
        )
        .limit(1);
      if (!receipt) {
        return { status: 'absent' };
      }
      return {
        status: 'present',
        hasUnresolvedCharts:
          typeof receipt.hasUnresolvedCharts === 'boolean'
            ? receipt.hasUnresolvedCharts
            : null,
        changedChartCount:
          typeof receipt.changedChartCount === 'number'
            ? receipt.changedChartCount
            : null,
      };
    } catch (error) {
      return { status: 'lookup_error', error };
    }
  }

  private async recoverSinglePendingCompletion(job: JobRow): Promise<boolean> {
    const deliveryEpoch = job.routing?.deliveryEpoch;
    const epochPredicate =
      deliveryEpoch !== undefined
        ? sql`(${jobs.routing}->>'deliveryEpoch')::int = ${deliveryEpoch}`
        : sql`${jobs.routing}->>'deliveryEpoch' IS NULL`;
    const baseWhere = and(
      eq(jobs.id, job.id),
      eq(jobs.status, 'processing'),
      eq(jobs.completionPending, true),
      epochPredicate,
    );

    const initialReceipt = await this.lookupSyncReceipt(job);
    if (initialReceipt.status === 'lookup_error') {
      this.logger.warn(
        `deferring pending completion recovery job=${job.id} due to receipt lookup error: ${errorMessage(initialReceipt.error)}`,
      );
      await this.deferPendingCompletionWithoutRetryPenalty(baseWhere);
      return false;
    }
    if (initialReceipt.status === 'present') {
      return this.finalizeRecoveredPendingJob(
        job,
        baseWhere,
        initialReceipt.hasUnresolvedCharts === false,
        (initialReceipt.changedChartCount ?? 0) > 0,
      );
    }

    try {
      if (job.jobType === 'update_score' && job.friendCode && job.result) {
        const { committed, shouldWakeExport, hasUnresolvedCharts } =
          await this.commitCompletedUpdateScore({
            ...job,
            status: 'completed',
            runAt: null,
          });
        return this.finalizeRecoveredPendingJob(
          job,
          baseWhere,
          committed && !hasUnresolvedCharts,
          shouldWakeExport,
        );
      }

      const [failed] = await this.pg.db
        .update(jobs)
        .set({
          status: 'failed',
          completionPending: false,
          runAt: null,
          error: 'Stale pending completion missing score payload',
          updatedAt: new Date(),
        })
        .where(baseWhere)
        .returning();
      if (failed) {
        await this.jobQueue.removeCurrentDelivery(job).catch(() => undefined);
        return true;
      }
      return false;
    } catch (err) {
      return this.handlePendingCompletionRecoveryError(job, baseWhere, err);
    }
  }

  private async handlePendingCompletionRecoveryError(
    job: JobRow,
    baseWhere: SQL | undefined,
    err: unknown,
  ): Promise<boolean> {
    const attempts =
      Number(job.context?.pendingCompletionRecoveryAttempts ?? 0) + 1;
    this.logger.warn(
      `failed to recover stale pending completion job=${job.id} attempt=${attempts}: ${errorMessage(err)}`,
    );
    const receiptAfterError = await this.lookupSyncReceipt(job);
    if (receiptAfterError.status === 'lookup_error') {
      this.logger.warn(
        `deferring pending completion recovery job=${job.id} after error due to receipt lookup failure: ${errorMessage(receiptAfterError.error)}`,
      );
      await this.deferPendingCompletionWithoutRetryPenalty(baseWhere);
      return false;
    }
    if (receiptAfterError.status === 'present') {
      return this.finalizeRecoveredPendingJob(
        job,
        baseWhere,
        receiptAfterError.hasUnresolvedCharts === false,
        (receiptAfterError.changedChartCount ?? 0) > 0,
      );
    }
    if (attempts >= MAX_PENDING_COMPLETION_RECOVERY_ATTEMPTS) {
      const [failed] = await this.pg.db
        .update(jobs)
        .set({
          status: 'failed',
          completionPending: false,
          runAt: null,
          error: `Pending completion recovery exhausted: ${errorMessage(err)}`,
          context: {
            ...(job.context ?? {}),
            pendingCompletionRecoveryAttempts: attempts,
          },
          updatedAt: new Date(),
        })
        .where(baseWhere)
        .returning();
      if (failed) {
        await this.jobQueue.removeCurrentDelivery(job).catch(() => undefined);
        return true;
      }
      return false;
    }
    // Move failing job to the back of (updatedAt, id) so remaining backlog progresses.
    await this.pg.db
      .update(jobs)
      .set({
        context: {
          ...(job.context ?? {}),
          pendingCompletionRecoveryAttempts: attempts,
        },
        updatedAt: new Date(),
      })
      .where(baseWhere)
      .catch(() => undefined);
    return false;
  }

  private async deferPendingCompletionWithoutRetryPenalty(
    whereClause: SQL | undefined,
  ): Promise<void> {
    await this.pg.db
      .update(jobs)
      .set({ updatedAt: new Date() })
      .where(whereClause)
      .catch(() => undefined);
  }

  private async finalizeRecoveredPendingJob(
    job: JobRow,
    whereClause: SQL | undefined,
    stripResult: boolean,
    shouldWakeExport: boolean,
  ): Promise<boolean> {
    const set: Partial<NewJobRow> = {
      status: 'completed',
      completionPending: false,
      runAt: null,
      updatedAt: new Date(),
    };
    if (stripResult) {
      set.result = null;
    }
    const [finalized] = await this.pg.db
      .update(jobs)
      .set(set)
      .where(whereClause)
      .returning();
    if (!finalized) {
      return false;
    }
    this.cleanupFinalJobCache(job.id, finalized.status, [
      'completed',
      'failed',
      'canceled',
    ]);
    await this.jobQueue.removeCurrentDelivery(job).catch(() => undefined);
    if (shouldWakeExport && finalized.friendCode) {
      this.scheduleAutoExportWake(finalized.friendCode, job.id);
    }
    return true;
  }

  private buildNextCabinetFriendship(
    existing: JobRow,
    generation: 'new' | 'same',
    execution: NonNullable<JobPatchBody['execution']>,
    botFriendCode: string,
  ): JobCabinetFriendship | undefined {
    if (!existing.cabinetFriendship) {
      return undefined;
    }
    const next: JobCabinetFriendship = {
      ...existing.cabinetFriendship,
      botFriendCode,
    };
    if (generation !== 'new') {
      return next;
    }
    next.deliveryEpoch = execution.deliveryEpoch;
    next.attemptsStarted = execution.attemptsStarted;
    if (!this.mayReuseCabinetPrerequisite(existing, botFriendCode)) {
      next.status =
        existing.cabinetFriendship.status === 'not_required'
          ? 'not_required'
          : 'pending';
      next.sdgbJobId = null;
      next.lastError = null;
    }
    return next;
  }

  private mayReuseCabinetPrerequisite(
    existing: JobRow,
    botFriendCode: string,
  ): boolean {
    const friendship = existing.cabinetFriendship;
    if (
      existing.botUserFriendCode !== botFriendCode ||
      friendship?.botFriendCode !== botFriendCode
    ) {
      return false;
    }
    if (existing.routing?.assignmentMode === 'claim') {
      return (
        friendship.status === 'ready' ||
        friendship.status === 'uncertain' ||
        (friendship.status === 'running' && !!friendship.sdgbJobId)
      );
    }
    return (
      existing.routing?.assignmentMode === 'pinned' &&
      friendship.status === 'ready'
    );
  }

  private isRelationshipOwning(job: JobRow): boolean {
    return (
      job.jobType === 'send_friend_request' ||
      job.jobType === 'accept_friend_request' ||
      (!!job.cabinetFriendship &&
        job.cabinetFriendship.status !== 'not_required')
    );
  }

  private recordPatchTimeline(
    existing: JobRow,
    updated: JobRow,
    body: JobPatchBody,
  ): void {
    const statusChanged = existing.status !== updated.status;
    const stageChanged = existing.stage !== updated.stage;
    const delayed = body.runAt !== undefined && updated.runAt !== null;
    if (!statusChanged && !stageChanged && !delayed) {
      return;
    }

    const eventName = getDxnetTimelineEventName({
      statusChanged,
      stageChanged,
      delayed,
      toStatus: updated.status,
    });
    const isTerminal = ['completed', 'failed', 'canceled'].includes(
      updated.status,
    );
    const totalDurationMs = isTerminal
      ? Math.max(0, updated.updatedAt.getTime() - updated.createdAt.getTime())
      : null;

    this.recordPatchMetrics({
      existing,
      updated,
      statusChanged,
      stageChanged,
      isTerminal,
      totalDurationMs,
    });

    this.observability.recordJobTimelineEvent({
      ts: updated.updatedAt,
      jobId: updated.id,
      jobKind: 'dxnet',
      jobType: updated.jobType,
      eventName,
      fromStatus: statusChanged ? existing.status : null,
      toStatus: statusChanged ? updated.status : null,
      fromStage: stageChanged ? existing.stage : null,
      toStage: stageChanged ? updated.stage : null,
      botFriendCode: updated.botUserFriendCode,
      durationMs: totalDurationMs,
      errorClass: updated.status === 'failed' ? 'dxnet_job_failed' : null,
      message: updated.error,
      attrs: {
        runAt: updated.runAt ? updated.runAt.toISOString() : '',
      },
    });
  }

  private recordPatchMetrics(input: {
    existing: JobRow;
    updated: JobRow;
    statusChanged: boolean;
    stageChanged: boolean;
    isTerminal: boolean;
    totalDurationMs: number | null;
  }): void {
    const {
      existing,
      updated,
      statusChanged,
      stageChanged,
      isTerminal,
      totalDurationMs,
    } = input;
    const autoUpdate = isAutoUpdateJob(updated);
    const metricKind = autoUpdate ? 'auto_update' : 'dxnet';
    if (stageChanged && existing.stage && existing.updatedAt) {
      const stageDurationSec = Math.max(
        0,
        (updated.updatedAt.getTime() - existing.updatedAt.getTime()) / 1000,
      );
      this.metrics?.recordJobStageDuration(
        metricKind,
        existing.stage,
        stageDurationSec,
      );
    }

    if (!statusChanged || !isTerminal) {
      return;
    }

    this.recordTerminalJobMetrics(
      updated,
      totalDurationMs,
      autoUpdate,
      metricKind,
    );
    if (
      updated.context?.source === 'auto_update_v2_enrich' &&
      updated.friendCode
    ) {
      this.publishAu2JobTerminal({
        kind: 'v2_enrich',
        jobId: updated.id,
        friendCode: updated.friendCode,
        status: updated.status as 'completed' | 'failed' | 'canceled',
        errorCode: updated.errorCode ?? null,
        requestedDiffs: Array.isArray(updated.context.v2RequestedDiffs)
          ? (updated.context.v2RequestedDiffs as number[])
          : undefined,
        isFullEnrich: updated.context.v2FullEnrich === true,
        atMs: Date.now(),
      });
    }
  }

  private publishAu2JobTerminal(payload: Record<string, unknown>): void {
    if (!this.natsClient) {
      return;
    }
    void this.natsClient
      .getConnection()
      .then((nc) => {
        nc.publish(
          AUTO_UPDATE_V2_EVENTS_SUBJECTS.jobTerminal,
          StringCodec().encode(JSON.stringify(payload)),
        );
      })
      .catch(() => undefined);
  }

  private recordTerminalJobMetrics(
    updated: JobRow,
    totalDurationMs: number | null,
    autoUpdate: boolean,
    metricKind: 'dxnet' | 'auto_update',
  ): void {
    const classifiedErrorCode =
      updated.status === 'failed'
        ? classifyDxnetJobErrorCode(updated, `${metricKind}_job_failed`)
        : null;
    if (
      updated.status === 'failed' &&
      classifiedErrorCode === 'upstream_maintenance'
    ) {
      void this.upstreamCircuit
        ?.recordDxnetMaintenance('dxnet_job', 'dxnet_job_upstream_maintenance')
        .catch(() => {});
    } else if (
      updated.status === 'failed' &&
      classifiedErrorCode === 'dxnet_upstream_error'
    ) {
      void this.upstreamCircuit
        ?.recordDxnetFailure('dxnet_job', 'dxnet_job_upstream_error')
        .catch(() => {});
    }
    this.metrics?.recordJobTerminal({
      kind: metricKind,
      type: autoUpdate
        ? sanitizeAutoUpdateJobType(updated.context?.source)
        : updated.jobType,
      status: updated.status,
      errorClass: classifiedErrorCode,
      durationSeconds: totalDurationMs !== null ? totalDurationMs / 1000 : null,
    });
    if (
      updated.status === 'completed' &&
      updated.jobType === 'update_score' &&
      updated.friendCode
    ) {
      if (!autoUpdate) {
        this.dau?.recordActiveUser('sync', updated.friendCode);
      }
      void this.autoUpdateActivity
        ?.clearDxnetFriendCooldown(updated.friendCode)
        .catch((err: unknown) => {
          this.logger.warn(
            `Failed to clear auto-update friend-limit cooldown fc=${updated.friendCode}: ${errorMessage(err)}`,
          );
        });
    }
    if (
      updated.status === 'failed' &&
      (updated.jobType === 'send_friend_request' ||
        updated.jobType === 'accept_friend_request')
    ) {
      const authErrorCode = classifiedErrorCode || 'dxnet_job_failed';
      if (updated.context?.authFlow === 'register') {
        this.metrics?.recordAuthRegister('dxnet_qr', 'failed', authErrorCode);
      } else {
        this.metrics?.recordAuthLogin('dxnet_qr', 'failed', authErrorCode);
      }
    }
  }

  private buildPatchOperations(
    existing: JobRow,
    body: JobPatchBody,
  ): {
    updateSet: Partial<NewJobRow>;
    finalStatuses: JobStatus[];
  } {
    const update: Partial<NewJobRow> = {};
    const finalStatuses: JobStatus[] = ['completed', 'failed', 'canceled'];

    this.applyBotUserFriendCodePatch(update, body);
    this.applyStatusPatch(update, body);
    this.applyStagePatch(update, body, existing);
    this.applyMixedPatch(update, body);
    this.applyStringOrNullPatch(update, body);
    if (body.errorCode !== undefined) {
      update.errorCode = body.errorCode;
    }
    this.applyDatePatch(update, body);
    this.applyScorePatch(update, existing, body);
    if (body.status && finalStatuses.includes(body.status)) {
      update.runAt = null;
    }

    return { updateSet: update, finalStatuses };
  }

  private applyBotUserFriendCodePatch(
    update: Partial<NewJobRow>,
    body: JobPatchBody,
  ): void {
    if (body.botUserFriendCode === undefined) {
      return;
    }
    if (
      body.botUserFriendCode !== null &&
      typeof body.botUserFriendCode !== 'string'
    ) {
      throw new BadRequestException(
        'botUserFriendCode must be a string or null',
      );
    }
    update.botUserFriendCode = body.botUserFriendCode;
  }

  private applyStatusPatch(
    update: Partial<NewJobRow>,
    body: JobPatchBody,
  ): void {
    if (body.status === undefined) {
      return;
    }
    if (!VALID_STATUS.includes(body.status)) {
      throw new BadRequestException('Invalid status value');
    }
    update.status = body.status;
  }

  private applyStagePatch(
    update: Partial<NewJobRow>,
    body: JobPatchBody,
    existing: JobRow,
  ): void {
    if (body.stage === undefined) {
      return;
    }
    if (!VALID_STAGE.includes(body.stage)) {
      throw new BadRequestException('Invalid stage value');
    }
    if (!JOB_STAGE_MAP[existing.jobType]?.includes(body.stage)) {
      throw new BadRequestException(
        `Invalid stage ${body.stage} for jobType ${existing.jobType}`,
      );
    }
    update.stage = body.stage;
  }

  private applyMixedPatch(
    update: Partial<NewJobRow>,
    body: JobPatchBody,
  ): void {
    if (body.result !== undefined) {
      update.result = body.result;
    }
    if (body.profile !== undefined) {
      update.profile = body.profile;
    }
  }

  private applyStringOrNullPatch(
    update: Partial<NewJobRow>,
    body: JobPatchBody,
  ): void {
    this.applyNullableStringField(update, 'error', body.error, 'error');
    this.applyNullableStringField(
      update,
      'friendRequestSentAt',
      body.friendRequestSentAt,
      'friendRequestSentAt',
    );
    this.applyNullableStringField(
      update,
      'friendRequestWaitStartedAt',
      body.friendRequestWaitStartedAt,
      'friendRequestWaitStartedAt',
    );
  }

  private applyNullableStringField(
    update: Partial<NewJobRow>,
    key: 'error' | 'friendRequestSentAt' | 'friendRequestWaitStartedAt',
    value: string | null | undefined,
    field: string,
  ): void {
    if (value === undefined) {
      return;
    }
    if (value !== null && typeof value !== 'string') {
      throw new BadRequestException(`${field} must be a string or null`);
    }
    update[key] = value;
  }

  private applyDatePatch(update: Partial<NewJobRow>, body: JobPatchBody): void {
    if (body.runAt !== undefined) {
      update.runAt =
        body.runAt === null ? null : this.parseIsoDate(body.runAt, 'runAt');
    }
    update.updatedAt =
      body.updatedAt !== undefined
        ? this.parseIsoDate(body.updatedAt, 'updatedAt')
        : new Date();
  }

  private parseIsoDate(value: string, field: string): Date {
    if (typeof value !== 'string') {
      throw new BadRequestException(`${field} must be an ISO string`);
    }
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) {
      throw new BadRequestException(`${field} must be a valid ISO date`);
    }
    return parsed;
  }

  private applyScorePatch(
    update: Partial<NewJobRow>,
    existing: JobRow,
    body: JobPatchBody,
  ): void {
    if (body.updateScoreDuration !== undefined) {
      if (
        body.updateScoreDuration !== null &&
        typeof body.updateScoreDuration !== 'number'
      ) {
        throw new BadRequestException(
          'updateScoreDuration must be a number or null',
        );
      }
      update.updateScoreDuration = body.updateScoreDuration;
    }
    if (body.scoreProgress !== undefined) {
      update.scoreProgress = body.scoreProgress;
    }
    if (body.addCompletedDiff !== undefined) {
      if (
        typeof body.addCompletedDiff !== 'number' ||
        !Number.isInteger(body.addCompletedDiff) ||
        body.addCompletedDiff < 0 ||
        body.addCompletedDiff > 14
      ) {
        throw new BadRequestException(
          'addCompletedDiff must be an integer between 0 and 14',
        );
      }
      const diff = body.addCompletedDiff;
      if (body.scoreProgress !== undefined) {
        const base: ScoreProgress = update.scoreProgress ?? {
          completedDiffs: [],
          totalDiffs: 0,
        };
        const completedDiffs = base.completedDiffs.includes(diff)
          ? [...base.completedDiffs]
          : [...base.completedDiffs, diff];
        update.scoreProgress = {
          ...base,
          completedDiffs,
        };
      } else {
        const normalizedDiffs = sql`CASE
          WHEN jsonb_typeof(${jobs.scoreProgress}->'completedDiffs') = 'array'
          THEN ${jobs.scoreProgress}->'completedDiffs'
          ELSE '[]'::jsonb
        END`;
        update.scoreProgress = sql`jsonb_set(
          CASE
            WHEN jsonb_typeof(${jobs.scoreProgress}) = 'object'
            THEN ${jobs.scoreProgress}
            ELSE '{"completedDiffs":[],"totalDiffs":0}'::jsonb
          END,
          '{completedDiffs}',
          CASE
            WHEN (${normalizedDiffs}) @> jsonb_build_array(${diff}::int)
            THEN (${normalizedDiffs})
            ELSE (${normalizedDiffs}) || jsonb_build_array(${diff}::int)
          END,
          true
        )` as unknown as ScoreProgress;
      }
    }
  }

  private cleanupFinalJobCache(
    jobId: string,
    status: JobStatus,
    finalStatuses: JobStatus[],
  ): void {
    if (!finalStatuses.includes(status)) {
      return;
    }
    this.tempCacheService.deleteByJobId(jobId).catch((err) => {
      console.error(`Failed to delete temp cache for job ${jobId}:`, err);
    });
  }

  private async commitCompletedUpdateScore(updated: JobRow): Promise<{
    committed: boolean;
    shouldWakeExport: boolean;
    hasUnresolvedCharts: boolean;
    scoreVersion: number | null;
    changedChartCount: number;
  }> {
    if (
      updated.status !== 'completed' ||
      updated.jobType !== 'update_score' ||
      !updated.friendCode ||
      !updated.result
    ) {
      return {
        committed: false,
        shouldWakeExport: false,
        hasUnresolvedCharts: false,
        scoreVersion: null,
        changedChartCount: 0,
      };
    }
    const ownerUserId =
      typeof updated.context?.ownerUserId === 'string' &&
      updated.context.ownerUserId.length > 0
        ? updated.context.ownerUserId
        : null;
    const jobPayload = {
      id: updated.id,
      friendCode: updated.friendCode,
      jobType: updated.jobType,
      result: updated.result,
      context: updated.context,
    };
    const sync = ownerUserId
      ? await this.syncService.createFromJob(jobPayload, { ownerUserId })
      : await this.syncService.createFromJob(jobPayload);
    if (!sync?.id) {
      return {
        committed: false,
        shouldWakeExport: false,
        hasUnresolvedCharts: false,
        scoreVersion: null,
        changedChartCount: 0,
      };
    }
    const rawVersion = (sync as { scoreVersion?: unknown }).scoreVersion;
    return {
      committed: true,
      shouldWakeExport: sync.changedChartCount > 0,
      hasUnresolvedCharts: Boolean(
        (sync as { hasUnresolvedCharts?: boolean }).hasUnresolvedCharts,
      ),
      scoreVersion:
        typeof rawVersion === 'number' && Number.isFinite(rawVersion)
          ? rawVersion
          : null,
      changedChartCount: sync.changedChartCount,
    };
  }

  private scheduleAutoExportWake(
    friendCode: string,
    jobId: string,
    scoreVersion?: number | null,
  ): void {
    const promise =
      typeof scoreVersion === 'number' && Number.isFinite(scoreVersion)
        ? this.proberExports.ensureAutoExportWake(friendCode, scoreVersion)
        : this.proberExports.ensureAutoExportWake(friendCode);
    promise.catch((err: Error) => {
      this.logger.error(
        `Failed to enqueue auto-export for job ${jobId}: ${err?.message}`,
      );
    });
  }

  private async handleCompletedUpdateScore(
    updated: JobRow,
    jobId: string,
  ): Promise<boolean> {
    const { committed, shouldWakeExport, scoreVersion, changedChartCount } =
      await this.commitCompletedUpdateScore(updated);
    if (!committed) {
      return false;
    }
    if (shouldWakeExport && updated.friendCode) {
      this.scheduleAutoExportWake(updated.friendCode, jobId, scoreVersion);
    }
    if (
      updated.friendCode &&
      updated.context?.source !== 'auto_update_v2_enrich' &&
      !isAutoUpdateJob(updated)
    ) {
      this.publishAu2JobTerminal({
        kind: 'manual_sync',
        jobId,
        friendCode: updated.friendCode,
        status: 'completed',
        changedChartCount,
        atMs: Date.now(),
      });
    }
    return true;
  }

  private async handleCompletedRegisterAuthJob(
    existing: JobRow,
    updated: JobRow,
  ): Promise<void> {
    if (existing.status === 'completed' || updated.status !== 'completed') {
      return;
    }
    await this.ensureInitialRegisterSyncJob({
      id: updated.id,
      friendCode: updated.friendCode,
      botUserFriendCode: updated.botUserFriendCode,
      jobType: updated.jobType,
      status: updated.status,
      context: updated.context,
    });
  }

  async ensureInitialRegisterSyncJob(job: {
    id: string;
    friendCode: string | null;
    botUserFriendCode: string | null;
    jobType: JobType;
    status: JobStatus;
    context: Record<string, unknown> | null;
  }): Promise<string | null> {
    if (
      job.status !== 'completed' ||
      (job.jobType !== 'send_friend_request' &&
        job.jobType !== 'accept_friend_request') ||
      job.context?.authFlow !== 'register' ||
      !job.friendCode ||
      !job.botUserFriendCode
    ) {
      return null;
    }
    try {
      const [existingRegisterSync] = await this.pg.db
        .select({ id: jobs.id })
        .from(jobs)
        .where(
          and(
            eq(jobs.friendCode, job.friendCode),
            eq(jobs.jobType, 'update_score'),
            sql`${jobs.context}->>'registerJobId' = ${job.id}`,
          ),
        )
        .limit(1);
      if (existingRegisterSync) {
        return existingRegisterSync.id;
      }

      const active = await this.getActiveUpdateScoreByFriendCode(
        job.friendCode,
      );
      if (active) {
        return active.id;
      }

      if (
        typeof this.syncService.hasSync === 'function' &&
        (await this.syncService.hasSync(job.friendCode))
      ) {
        return null;
      }

      const created = await this.create({
        friendCode: job.friendCode,
        jobType: 'update_score',
        source: 'user_sync',
        botUserFriendCode: job.botUserFriendCode,
        friendshipJobId: job.id,
        cancelActiveJobs: false,
        context: {
          trigger: 'register_auto_sync',
          authFlow: 'register',
          registerJobId: job.id,
        },
      });
      this.logger.log(
        `Enqueued initial register auto-sync jobId=${created.jobId} friendCode=${job.friendCode} bot=${job.botUserFriendCode} registerJobId=${job.id}`,
      );
      return created.jobId;
    } catch (error) {
      this.logger.warn(
        `Failed to enqueue initial register auto-sync for friendCode=${job.friendCode} registerJobId=${job.id}: ${errorMessage(error)}`,
      );
      return null;
    }
  }

  async getActiveFriendCodesByBot(
    botUserFriendCode: string,
  ): Promise<string[]> {
    const activeJobs = await this.pg.db
      .select({ friendCode: jobs.friendCode })
      .from(jobs)
      .where(
        and(
          inArray(jobs.status, [...ACTIVE_QUEUE_STATUSES]),
          or(
            eq(jobs.botUserFriendCode, botUserFriendCode),
            and(
              isNull(jobs.botUserFriendCode),
              eq(jobs.jobType, 'update_score'),
            ),
          ),
        ),
      );

    return [
      ...new Set(
        activeJobs
          .map((job) => job.friendCode)
          .filter((friendCode): friendCode is string => !!friendCode),
      ),
    ];
  }

  async getActiveByFriendCode(friendCode: string): Promise<JobResponse | null> {
    const [job] = await this.pg.db
      .select()
      .from(jobs)
      .where(
        and(
          eq(jobs.friendCode, friendCode),
          inArray(jobs.jobType, ['update_score', 'send_friend_request']),
          inArray(jobs.status, [...ACTIVE_QUEUE_STATUSES]),
        ),
      )
      .orderBy(descNullsLast(jobs.createdAt))
      .limit(1);

    return job ? toJobResponse(job) : null;
  }

  async getActiveUpdateScoreByFriendCode(
    friendCode: string,
  ): Promise<JobResponse | null> {
    const [job] = await this.pg.db
      .select()
      .from(jobs)
      .where(
        and(
          eq(jobs.friendCode, friendCode),
          eq(jobs.jobType, 'update_score'),
          inArray(jobs.status, [...ACTIVE_QUEUE_STATUSES]),
        ),
      )
      .orderBy(descNullsLast(jobs.createdAt))
      .limit(1);

    return job ? toJobResponse(job) : null;
  }

  async getActiveFullUpdateScoreByFriendCode(
    friendCode: string,
  ): Promise<JobResponse | null> {
    const allDiffsSql = sql.join(
      DXNET_ALL_DIFFICULTIES.map((d) => sql`${d}`),
      sql`, `,
    );
    const [job] = await this.pg.db
      .select()
      .from(jobs)
      .where(
        and(
          eq(jobs.friendCode, friendCode),
          eq(jobs.jobType, 'update_score'),
          inArray(jobs.status, [...ACTIVE_QUEUE_STATUSES]),
          or(isNull(jobs.musicIds), sql`cardinality(${jobs.musicIds}) = 0`),
          or(
            isNull(jobs.diffsToScrape),
            sql`(cardinality(${jobs.diffsToScrape}) = ${DXNET_ALL_DIFFICULTIES.length} AND ${jobs.diffsToScrape} @> ARRAY[${allDiffsSql}]::integer[])`,
          ),
        ),
      )
      .orderBy(descNullsLast(jobs.createdAt))
      .limit(1);
    return job ? toJobResponse(job) : null;
  }

  async countActiveUpdateScoreBySource(source: string): Promise<number> {
    const [row] = await this.pg.db
      .select({ count: sql<number>`count(*)::int` })
      .from(jobs)
      .where(
        and(
          eq(jobs.jobType, 'update_score'),
          inArray(jobs.status, [...ACTIVE_QUEUE_STATUSES]),
          eq(jobs.contextSource, source),
        ),
      );
    return Number(row?.count ?? 0);
  }

  async countActiveUpdateScores(): Promise<number> {
    const [row] = await this.pg.db
      .select({ count: sql<number>`count(*)::int` })
      .from(jobs)
      .where(
        and(
          eq(jobs.jobType, 'update_score'),
          inArray(jobs.status, [...ACTIVE_QUEUE_STATUSES]),
        ),
      );
    return Number(row?.count ?? 0);
  }

  async getRecentStats(): Promise<RecentJobStats> {
    const now = Date.now();
    if (this.recentStatsCache && this.recentStatsCache.expiresAt > now) {
      return this.recentStatsCache.value;
    }
    if (this.recentStatsInflight) {
      return this.recentStatsInflight;
    }

    const request = this.computeRecentStats()
      .then((value) => {
        this.recentStatsCache = {
          value,
          expiresAt: Date.now() + RECENT_STATS_CACHE_TTL_MS,
        };
        return value;
      })
      .finally(() => {
        if (this.recentStatsInflight === request) {
          this.recentStatsInflight = null;
        }
      });

    this.recentStatsInflight = request;
    return request;
  }

  private async computeRecentStats(): Promise<RecentJobStats> {
    const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);

    const [row] = await this.pg.query<{
      total_count: number;
      completed_count: number;
      failed_count: number;
      avg_duration: number | null;
    }>(
      `SELECT
         COUNT(*)::int AS total_count,
         COUNT(*) FILTER (WHERE status = 'completed')::int AS completed_count,
         COUNT(*) FILTER (WHERE status = 'failed')::int AS failed_count,
         AVG(update_score_duration) FILTER (
           WHERE status = 'completed' AND update_score_duration > 0
         )::double precision AS avg_duration
       FROM jobs
       WHERE job_type = 'update_score'
         AND created_at >= $1`,
      [oneHourAgo],
    );

    const totalCount = Number(row?.total_count ?? 0);
    const completedCount = Number(row?.completed_count ?? 0);
    const failedCount = Number(row?.failed_count ?? 0);
    const avgRaw =
      row?.avg_duration !== null && row?.avg_duration !== undefined
        ? Number(row.avg_duration)
        : null;
    const avgDuration =
      avgRaw !== null && Number.isFinite(avgRaw) ? Math.round(avgRaw) : null;
    const terminalCount = completedCount + failedCount;

    return {
      totalCount,
      completedCount,
      failedCount,
      successRate:
        terminalCount > 0
          ? Math.round((completedCount / terminalCount) * 10000) / 100
          : 0,
      avgDuration,
    };
  }

  async cleanupOldJobs(): Promise<number> {
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    const deleted = await this.pg.db
      .delete(jobs)
      .where(
        and(
          lt(jobs.createdAt, sevenDaysAgo),
          inArray(jobs.status, ['completed', 'failed', 'canceled']),
          eq(jobs.completionPending, false),
        ),
      )
      .returning({ id: jobs.id });
    return deleted.length;
  }
}

function byFriendCount(
  left: { friendCount: number | null },
  right: { friendCount: number | null },
): number {
  return (
    (left.friendCount ?? Number.MAX_SAFE_INTEGER) -
    (right.friendCount ?? Number.MAX_SAFE_INTEGER)
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function botIneligible(
  reason:
    | 'heartbeat'
    | 'allowlist'
    | 'cabinet_binding'
    | 'snapshot_stale'
    | 'capacity',
): ConflictException {
  return new ConflictException({ code: 'bot_ineligible', reason });
}
