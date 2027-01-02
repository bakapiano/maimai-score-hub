/* eslint-disable max-lines */
import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Interval } from '@nestjs/schedule';
import {
  and,
  asc,
  eq,
  gt,
  inArray,
  isNull,
  lte,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import { StringCodec } from 'nats';
import { createHash, randomUUID } from 'node:crypto';
import { hostname } from 'node:os';

import { descNullsLast } from '../../../common/pg/pg-order';
import {
  PgService,
  type PgExecutor,
  type PgTransaction,
} from '../../../common/pg/pg.service';
import {
  ACTIVE_QUEUE_STATUSES,
  proberExportJobs,
  proberExportStates,
  type NewProberExportStateRow,
  type ProberExportJobRow,
  type ProberExportProvider,
  type ProberExportProviderResult,
  type ProberExportProviders,
  type ProberExportResult,
  type ProberExportStateRow,
  type ProberExportStatus,
  type ProberExportTrigger,
  type ProviderExportState,
} from '../../../common/pg/schema';
import {
  ProberExportSupersededError,
  type ProberUploadOptions,
} from '../../../common/prober/prober-export.errors';
import { runMaintenanceWithLease } from '../../../common/redis/redis-lease.defaults';
import {
  RedisLeaseService,
  type RedisLeaseContext,
} from '../../../common/redis/redis-lease.service';
import { RedisService } from '../../../common/redis/redis.service';
import { MetricsService } from '../../observability/services/metrics.service';
import { ObservabilityIngestService } from '../../observability/services/observability-ingest.service';
import { SdgbNatsClientService } from '../../sdgb-worker/services/sdgb-nats-client.service';
import {
  type CurrentExportSnapshot,
  SyncService,
} from '../../sync/services/sync.service';
import { UsersService } from '../../users/services/users.service';
import {
  PROBER_EXPORT_AUTO_SUBJECT,
  PROBER_EXPORT_JETSTREAM_STREAM,
  PROBER_EXPORT_MANUAL_SUBJECT,
  buildProberExportStreamConfig,
  isProberExportStreamNotFoundError,
  type ProberExportJobData,
} from '../prober-export.queue';
import { providerDefault } from '../prober-export.types';

type UserWithTokens = {
  id?: string | null;
  _id?: unknown;
  divingFishImportToken?: string | null;
  lxnsImportToken?: string | null;
};

type SyncExportResponse = {
  status: number | string;
  reason?: string;
  scores?: number;
  exported?: number;
  skipped?: number;
  response?: unknown;
};

type ProviderExecution = {
  result: ProberExportProviderResult;
  invalidToken: boolean;
  tokenSuperseded?: boolean;
};

function getConfigRevision(provider?: ProviderExportState | null): number {
  return typeof provider?.configRevision === 'number' &&
    Number.isFinite(provider.configRevision)
    ? provider.configRevision
    : 0;
}

type CurrentProberExportDelivery =
  | { kind: 'auto'; friendCode: string }
  | { kind: 'manual'; jobId: string; friendCode: string };

export type ProberExportProcessOutcome =
  | { kind: 'done' }
  | { kind: 'not_found' }
  | { kind: 'lease_busy'; delayMs: number };

export type ProberExportJobView = {
  id: string;
  kind: 'auto' | 'manual';
  trigger: ProberExportTrigger;
  friendCode: string;
  syncId: string;
  requestedScoreVersion: number | null;
  exportedScoreVersion: number | null;
  sourceJobId: string | null;
  sourceTaskId: string | null;
  targets: ProberExportProvider[];
  status: ProberExportStatus;
  attempts: number;
  result: ProberExportResult | null;
  error: string | null;
  claimedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type ProberExportStateView = {
  providers: Record<
    ProberExportProvider,
    {
      enabled: boolean;
      lastSuccessVersion: number | null;
      status: 'idle' | 'processing' | 'failed';
      error: string | null;
      updatedAt: string | null;
    }
  >;
};

const RECONCILE_INTERVAL_MS = Number(
  process.env.PROBER_EXPORT_RECONCILE_INTERVAL_MS ?? 30_000,
);
const RECONCILE_BATCH_SIZE = 1000;
const RECONCILE_CURSOR_KEY = 'prober-export:reconcile:after-fc';
const RECONCILE_CURSOR_TTL_SECONDS = 3600;
const RECONCILE_TICK_FENCE_KEY = 'prober-export:reconcile:tick';
const RECONCILE_TICK_FENCE_MS = Math.max(1000, RECONCILE_INTERVAL_MS - 5_000);
const CLAIM_TTL_MS = Number(process.env.PROBER_EXPORT_CLAIM_TTL_MS ?? 90_000);
const CLAIM_HEARTBEAT_MS = Number(
  process.env.PROBER_EXPORT_CLAIM_HEARTBEAT_MS ?? 30_000,
);
const HARD_TIMEOUT_MS = Number(
  process.env.PROBER_EXPORT_HARD_TIMEOUT_MS ?? 25 * 60_000,
);
const ORPHAN_PROCESSING_MS = Number(
  process.env.PROBER_EXPORT_ORPHAN_PROCESSING_MS ?? 30 * 60_000,
);
const NOT_FOUND_404_RETRY_MS = 24 * 60 * 60_000;
const TERMINAL_STATUSES: ProberExportStatus[] = [
  'completed',
  'partial_failed',
  'failed',
  'skipped',
];

function toIsoOrNull(value: string | Date | null | undefined): string | null {
  if (!value) {
    return null;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  return typeof value === 'string' ? value : null;
}

function toEpochMs(value: string | Date | null | undefined): number | null {
  if (!value) {
    return null;
  }
  if (value instanceof Date) {
    return value.getTime();
  }
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function toView(doc: ProberExportJobRow): ProberExportJobView {
  return {
    id: doc.id,
    kind: doc.kind ?? (doc.trigger === 'manual' ? 'manual' : 'auto'),
    trigger: doc.trigger,
    friendCode: doc.friendCode,
    syncId: doc.syncId,
    requestedScoreVersion: doc.requestedScoreVersion ?? null,
    exportedScoreVersion: doc.exportedScoreVersion ?? null,
    sourceJobId: doc.sourceJobId ?? null,
    sourceTaskId: doc.sourceTaskId ?? null,
    targets: doc.targets ?? [],
    status: doc.status,
    attempts: doc.attempts ?? 0,
    result: doc.result ?? null,
    error: doc.error ?? null,
    claimedAt: doc.claimedAt?.toISOString() ?? null,
    completedAt: doc.completedAt?.toISOString() ?? null,
    createdAt: doc.createdAt.toISOString(),
    updatedAt: doc.updatedAt.toISOString(),
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isInvalidTokenError(
  target: ProberExportProvider,
  message: string,
): boolean {
  if (target === 'divingFish') {
    return /Diving-fish responded 400/i.test(message) && /token/i.test(message);
  }
  return /LXNS responded 401/i.test(message);
}

export function isValidProberImportToken(token: string): boolean {
  return /^[\x21-\x7E]+$/.test(token);
}

export function classifyProberExportError(
  invalidToken: boolean,
  message: string,
): string {
  if (invalidToken) {
    return 'invalid_token';
  }
  if (/\b404\b|not found|玩家不存在|未找到/i.test(message)) {
    return 'not_found_404';
  }
  if (/timeout|abort|timed out/i.test(message)) {
    return 'timeout';
  }
  if (/429|rate limit/i.test(message)) {
    return 'rate_limited';
  }
  if (/responded 5\d\d|502|503|504/i.test(message)) {
    return 'upstream_5xx';
  }
  if (/fetch failed|econn|enotfound|network|socket/i.test(message)) {
    return 'network_error';
  }
  return 'other';
}

const sc = StringCodec();

@Injectable()
export class ProberExportService implements OnModuleInit {
  private readonly logger = new Logger(ProberExportService.name);
  private readonly instanceId = `${hostname()}:${process.pid}`;
  private readonly autoExportEnabled: boolean;
  private bootstrapAfterId: string | null = null;
  private bootstrapComplete = false;
  private streamReady = false;
  private ensureStreamPromise: Promise<void> | null = null;

  constructor(
    private readonly pg: PgService,
    private readonly users: UsersService,
    private readonly syncs: SyncService,
    private readonly leases: RedisLeaseService,
    private readonly redis: RedisService,
    private readonly observability: ObservabilityIngestService,
    private readonly natsClient: SdgbNatsClientService,
    config: ConfigService,
    @Optional() private readonly metrics?: MetricsService,
  ) {
    this.autoExportEnabled =
      config.get<string>('PROBER_AUTO_EXPORT_ENABLED', 'true') === 'true';
  }

  async onModuleInit(): Promise<void> {
    try {
      await this.ensureStream();
    } catch (error) {
      this.logger.warn(
        `failed to initialize prober export JetStream stream on startup (will retry on publish): ${errorMessage(error)}`,
      );
    }
  }

  /** Compatibility facade for existing score finalizers during rollout. */
  async enqueueAutoExportForSync(input: {
    trigger: Exclude<ProberExportTrigger, 'manual'>;
    friendCode: string;
    syncId: string;
    sourceJobId?: string | null;
    sourceTaskId?: string | null;
    scoreVersion?: number | null;
  }): Promise<null> {
    await this.ensureAutoExportWake(input.friendCode, input.scoreVersion);
    return null;
  }

  async ensureAutoExportWake(
    friendCode: string,
    scoreVersion?: number | null,
    options?: { uniqueSalt?: string | null },
  ): Promise<void> {
    if (!this.autoExportEnabled) {
      return;
    }
    const state = await this.ensureStateFromUser(friendCode);
    if (!state || !this.hasEnabledProvider(state)) {
      return;
    }
    let resolvedVersion =
      typeof scoreVersion === 'number' && Number.isFinite(scoreVersion)
        ? scoreVersion
        : null;
    if (resolvedVersion === null) {
      const [ver] = await this.syncs.getExportVersions([friendCode]);
      resolvedVersion =
        ver &&
        typeof ver.scoreVersion === 'number' &&
        Number.isFinite(ver.scoreVersion)
          ? ver.scoreVersion
          : null;
    }
    await this.ensureQueueDelivery(
      this.autoWakeId(friendCode, resolvedVersion, options?.uniqueSalt),
      { kind: 'auto', friendCode },
      10,
    );
  }

  async updateProviderConfiguration(input: {
    friendCode: string;
    ownerUserId?: string | null;
    resetProviders?: ProberExportProvider[];
  }): Promise<void> {
    const state = await this.ensureStateFromUser(
      input.friendCode,
      input.ownerUserId,
      input.resetProviders ?? [],
    );
    if (state && this.hasEnabledProvider(state)) {
      await this.ensureAutoExportWake(input.friendCode, null, {
        uniqueSalt: String(Date.now()),
      });
    }
  }

  async enqueueManualExport(input: {
    friendCode: string;
    syncId: string;
    target: ProberExportProvider;
  }): Promise<ProberExportJobView> {
    const user = (await this.users.findByFriendCode(
      input.friendCode,
    )) as UserWithTokens | null;
    if (!user) {
      throw new NotFoundException('User not found');
    }
    if (!this.tokenFor(user, input.target)) {
      throw new BadRequestException(
        input.target === 'divingFish'
          ? 'User missing divingFishImportToken'
          : 'User missing lxnsImportToken',
      );
    }
    await this.ensureStateFromUser(input.friendCode);
    const snapshot = await this.syncs.getCurrentExportSnapshot(
      input.friendCode,
    );
    const now = new Date();
    const id = randomUUID();
    const [created] = await this.pg.db
      .insert(proberExportJobs)
      .values({
        id,
        kind: 'manual',
        trigger: 'manual',
        friendCode: input.friendCode,
        ownerUserId: this.extractUserId(user),
        syncId: snapshot.syncId,
        requestedScoreVersion: snapshot.scoreVersion,
        exportedScoreVersion: null,
        sourceJobId: null,
        sourceTaskId: null,
        targets: [input.target],
        status: 'queued',
        attempts: 0,
        result: null,
        error: null,
        claimToken: null,
        claimedAt: null,
        completedAt: null,
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    try {
      await this.ensureQueueDelivery(
        id,
        { kind: 'manual', jobId: id, friendCode: input.friendCode },
        1,
      );
      this.recordTimeline(created, null, 'queued', now);
    } catch (error) {
      const failedAt = new Date();
      const [failed] = await this.pg.db
        .update(proberExportJobs)
        .set({
          status: 'failed',
          error: `failed to enqueue manual export: ${errorMessage(error)}`,
          completedAt: failedAt,
          updatedAt: failedAt,
        })
        .where(
          and(
            eq(proberExportJobs.id, id),
            eq(proberExportJobs.status, 'queued'),
          ),
        )
        .returning();
      if (failed) {
        this.recordTimeline(failed, 'queued', 'failed', failedAt);
      }
      throw error;
    }
    return toView(created);
  }

  async getForUser(
    exportJobId: string,
    friendCode: string,
  ): Promise<ProberExportJobView> {
    const [doc] = await this.pg.db
      .select()
      .from(proberExportJobs)
      .where(
        and(
          eq(proberExportJobs.id, exportJobId),
          eq(proberExportJobs.friendCode, friendCode),
        ),
      )
      .limit(1);
    if (!doc) {
      throw new NotFoundException('Prober export job not found');
    }
    return toView(doc);
  }

  async getRecentForUser(
    friendCode: string,
    limit: number,
  ): Promise<ProberExportJobView[]> {
    const docs = await this.pg.db
      .select()
      .from(proberExportJobs)
      .where(eq(proberExportJobs.friendCode, friendCode))
      .orderBy(descNullsLast(proberExportJobs.createdAt))
      .limit(Math.min(100, Math.max(1, limit)));
    return docs.map(toView);
  }

  async getStateForUser(
    friendCode: string,
  ): Promise<ProberExportStateView | null> {
    const [state] = await this.pg.db
      .select()
      .from(proberExportStates)
      .where(eq(proberExportStates.friendCode, friendCode))
      .limit(1);
    if (!state) {
      return null;
    }
    return {
      providers: {
        divingFish: this.toProviderStateView(state.providers.divingFish),
        lxns: this.toProviderStateView(state.providers.lxns),
      },
    };
  }

  async processDelivery(
    data: ProberExportJobData,
  ): Promise<ProberExportProcessOutcome> {
    if (!('kind' in data)) {
      return this.processLegacyDelivery(data.jobId);
    }
    const currentData: CurrentProberExportDelivery = data;
    if (currentData.kind === 'manual') {
      const [job] = await this.pg.db
        .select({ status: proberExportJobs.status })
        .from(proberExportJobs)
        .where(eq(proberExportJobs.id, currentData.jobId))
        .limit(1);
      if (!job || TERMINAL_STATUSES.includes(job.status)) {
        return { kind: 'not_found' };
      }
    }

    const state = await this.ensureStateFromUser(currentData.friendCode);
    if (!state) {
      return { kind: 'not_found' };
    }
    const lease = await this.leases.run(
      {
        name: `prober-export-user:${this.friendHash(currentData.friendCode)}`,
        ttlMs: CLAIM_TTL_MS,
        renewEveryMs: CLAIM_HEARTBEAT_MS,
        hardTimeoutMs: HARD_TIMEOUT_MS,
        abortGraceMs: 30_000,
      },
      (context) => this.processUnderLease(currentData, context),
    );
    if (!lease.acquired || lease.value === 'claim_busy') {
      return { kind: 'lease_busy', delayMs: this.leaseRetryDelay() };
    }
    return { kind: 'done' };
  }

  private async processLegacyDelivery(
    jobId: string,
  ): Promise<ProberExportProcessOutcome> {
    const [legacy] = await this.pg.db
      .select()
      .from(proberExportJobs)
      .where(eq(proberExportJobs.id, jobId))
      .limit(1);
    if (!legacy) {
      return { kind: 'not_found' };
    }
    if (legacy.trigger === 'manual') {
      return this.processDelivery({
        kind: 'manual',
        jobId,
        friendCode: legacy.friendCode,
      });
    }
    const completedAt = new Date();
    const [skipped] = await this.pg.db
      .update(proberExportJobs)
      .set({
        status: 'skipped',
        error: 'superseded by version reconciliation',
        completedAt,
        updatedAt: completedAt,
      })
      .where(
        and(
          eq(proberExportJobs.id, jobId),
          inArray(proberExportJobs.status, [...ACTIVE_QUEUE_STATUSES]),
        ),
      )
      .returning();
    if (skipped) {
      this.recordTimeline(skipped, legacy.status, 'skipped', completedAt);
    }
    await this.ensureAutoExportWake(legacy.friendCode);
    return { kind: 'done' };
  }

  @Interval(RECONCILE_INTERVAL_MS)
  async reconcileScheduled(): Promise<void> {
    const won = await this.redis.setNx(
      this.redis.key(RECONCILE_TICK_FENCE_KEY),
      this.instanceId,
      RECONCILE_TICK_FENCE_MS,
    );
    if (!won) {
      return;
    }
    await this.reconcile();
  }

  async reconcile(): Promise<void> {
    await runMaintenanceWithLease(
      this.leases,
      'prober-export-reconcile',
      ({ signal }) => this.reconcileOnce(signal),
    );
  }

  private async reconcileOnce(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (!this.autoExportEnabled) {
      await this.repairQueuedManualJobs(signal);
      await this.releaseOrphanAttempts(signal);
      return;
    }
    await this.bootstrapEnabledStates(signal);
    const now = new Date();
    const afterFriendCode = await this.readReconcileCursor();
    const enabledFilter = sql`(COALESCE((${proberExportStates.providers}->'divingFish'->>'enabled')::boolean, false) OR COALESCE((${proberExportStates.providers}->'lxns'->>'enabled')::boolean, false))`;
    const whereClause = afterFriendCode
      ? and(enabledFilter, gt(proberExportStates.friendCode, afterFriendCode))
      : enabledFilter;

    const states = await this.pg.db
      .select()
      .from(proberExportStates)
      .where(whereClause)
      .orderBy(asc(proberExportStates.friendCode))
      .limit(RECONCILE_BATCH_SIZE);

    const versions = states.length
      ? await this.syncs.getExportVersions(
          states.map((state) => state.friendCode),
        )
      : [];
    const byFriendCode = new Map(
      versions.map((version) => [version.friendCode, version] as const),
    );

    for (const state of states) {
      signal.throwIfAborted();
      const version = byFriendCode.get(state.friendCode);
      if (version && this.stateNeedsExport(state, version.scoreVersion, now)) {
        await this.ensureQueueDelivery(
          this.autoWakeId(state.friendCode, version.scoreVersion),
          { kind: 'auto', friendCode: state.friendCode },
          10,
        );
      }
    }

    await this.advanceReconcileCursor(afterFriendCode, states);
    await this.repairQueuedManualJobs(signal);
    await this.releaseOrphanAttempts(signal);
  }

  private async readReconcileCursor(): Promise<string | null> {
    const raw = await this.redis.getJson<string>(
      this.redis.key(RECONCILE_CURSOR_KEY),
    );
    return typeof raw === 'string' && raw.length > 0 ? raw : null;
  }

  private async advanceReconcileCursor(
    afterFriendCode: string | null,
    states: Array<{ friendCode: string }>,
  ): Promise<void> {
    const cursorKey = this.redis.key(RECONCILE_CURSOR_KEY);
    if (states.length === RECONCILE_BATCH_SIZE) {
      const lastFc = states.at(-1)?.friendCode;
      if (lastFc) {
        await this.redis.setJson(cursorKey, lastFc, {
          ttlSeconds: RECONCILE_CURSOR_TTL_SECONDS,
        });
      }
      return;
    }
    if (afterFriendCode) {
      await this.redis.del(cursorKey);
    }
  }

  private async bootstrapEnabledStates(signal: AbortSignal): Promise<void> {
    if (this.bootstrapComplete) {
      return;
    }
    const users = (await this.users.listUsersWithProberTokens({
      afterId: this.bootstrapAfterId as never,
      limit: 250,
    })) as Array<UserWithTokens & { friendCode: string }>;

    if (users.length) {
      signal.throwIfAborted();
      const existingStates = await this.pg.db
        .select({
          friendCode: proberExportStates.friendCode,
          ownerUserId: proberExportStates.ownerUserId,
          providers: proberExportStates.providers,
        })
        .from(proberExportStates)
        .where(
          inArray(
            proberExportStates.friendCode,
            users.map((u) => u.friendCode),
          ),
        );
      const existingByFriendCode = new Map(
        existingStates.map((state) => [state.friendCode, state] as const),
      );
      const now = new Date();
      const toInsert: NewProberExportStateRow[] = [];
      const toUpdate: Array<{
        friendCode: string;
        ownerUserId: string | null;
        divingFishEnabled: boolean;
        lxnsEnabled: boolean;
      }> = [];

      for (const user of users) {
        const owner = this.extractUserId(user);
        const divingFishEnabled = !!user.divingFishImportToken;
        const lxnsEnabled = !!user.lxnsImportToken;
        const existing = existingByFriendCode.get(user.friendCode);
        if (
          existing &&
          this.stateMatchesUserConfig(
            existing,
            owner,
            divingFishEnabled,
            lxnsEnabled,
          )
        ) {
          continue;
        }
        if (!existing) {
          toInsert.push({
            friendCode: user.friendCode,
            ownerUserId: owner,
            providers: this.initialProviders(divingFishEnabled, lxnsEnabled),
            claimToken: null,
            claimUntil: null,
            claimedBy: null,
            heartbeatAt: null,
            nextReconcileAt: now,
          });
        } else {
          toUpdate.push({
            friendCode: user.friendCode,
            ownerUserId: owner,
            divingFishEnabled,
            lxnsEnabled,
          });
        }
      }

      if (toInsert.length) {
        signal.throwIfAborted();
        await this.pg.db
          .insert(proberExportStates)
          .values(toInsert)
          .onConflictDoNothing();
      }
      for (const patch of toUpdate) {
        signal.throwIfAborted();
        await this.pg.db
          .update(proberExportStates)
          .set({
            ownerUserId: patch.ownerUserId,
            providers: this.buildProviderConfigPatchSql(
              patch.divingFishEnabled,
              patch.lxnsEnabled,
              [],
            ),
          })
          .where(eq(proberExportStates.friendCode, patch.friendCode));
      }
    }
    if (users.length === 250) {
      this.bootstrapAfterId = this.extractUserId(users.at(-1));
    } else {
      this.bootstrapAfterId = null;
      this.bootstrapComplete = true;
    }
  }

  // The external side effect and both fencing layers are deliberately kept in
  // one control-flow scope so every exit releases the same claim.
  // eslint-disable-next-line max-lines-per-function
  private async processUnderLease(
    data: CurrentProberExportDelivery,
    lease: RedisLeaseContext,
  ): Promise<'done' | 'claim_busy'> {
    lease.assertActive();
    const claimToken = randomUUID();
    const now = new Date();
    const [state] = await this.pg.db
      .update(proberExportStates)
      .set({
        claimToken,
        claimedBy: this.instanceId,
        claimUntil: new Date(now.getTime() + CLAIM_TTL_MS),
        heartbeatAt: now,
      })
      .where(
        and(
          eq(proberExportStates.friendCode, data.friendCode),
          or(
            isNull(proberExportStates.claimUntil),
            lte(proberExportStates.claimUntil, now),
          ),
        ),
      )
      .returning();
    if (!state) {
      return 'claim_busy';
    }

    const controller = new AbortController();
    const relayAbort = () => controller.abort(lease.signal.reason);
    lease.signal.addEventListener('abort', relayAbort, { once: true });
    let heartbeatRunning = false;
    const heartbeat = setInterval(() => {
      if (heartbeatRunning || controller.signal.aborted) {
        return;
      }
      heartbeatRunning = true;
      void this.renewClaim(data.friendCode, claimToken)
        .then((renewed) => {
          if (!renewed) {
            controller.abort(new Error('export claim lost'));
          }
        })
        .catch((error) => controller.abort(error))
        .finally(() => {
          heartbeatRunning = false;
        });
    }, CLAIM_HEARTBEAT_MS);
    heartbeat.unref?.();

    let attemptId: string | null = null;
    let processingTargets: ProberExportProvider[] = [];
    let publishedStateResult = false;
    const capturedRevisions: Record<ProberExportProvider, number> = {
      divingFish: getConfigRevision(state.providers?.divingFish),
      lxns: getConfigRevision(state.providers?.lxns),
    };
    try {
      const [user, snapshot] = await Promise.all([
        this.users.findByFriendCode(
          data.friendCode,
        ) as Promise<UserWithTokens | null>,
        this.syncs.getCurrentExportSnapshot(data.friendCode),
      ]);
      if (!user) {
        throw new Error('User not found');
      }

      const targets =
        data.kind === 'manual'
          ? await this.claimManualJob(data.jobId, claimToken, snapshot)
          : this.resolveDueTargets(state, snapshot.scoreVersion, user);
      if (!targets?.length) {
        return 'done';
      }

      if (data.kind === 'manual') {
        attemptId = data.jobId;
      } else {
        attemptId = await this.createAutoAttempt(
          data.friendCode,
          user,
          snapshot,
          targets,
          claimToken,
        );
      }
      if (!attemptId) {
        throw new Error('export attempt was not created');
      }

      const markedProviders = await this.markProvidersProcessing(
        data.friendCode,
        claimToken,
        targets,
        snapshot.scoreVersion,
        capturedRevisions,
      );
      processingTargets = targets;
      const executions = await this.executeExportTargets({
        friendCode: data.friendCode,
        claimToken,
        targets,
        capturedRevisions,
        markedProviders,
        user,
        snapshot,
        kind: data.kind,
        lease,
        signal: controller.signal,
      });
      lease.assertActive();
      controller.signal.throwIfAborted();

      const result = Object.fromEntries(
        [...executions].map(([target, execution]) => [
          target,
          execution.result,
        ]),
      ) as ProberExportResult;

      const { completedJob, supersededTargets } = await this.pg.withTransaction(
        async (tx) => {
          const { superseded } = await this.publishStateResult(
            {
              friendCode: data.friendCode,
              claimToken,
              scoreVersion: snapshot.scoreVersion,
              executions,
              providersBefore: state.providers,
              capturedRevisions,
            },
            tx,
          );
          const effectiveResult: ProberExportResult = { ...result };
          for (const target of superseded) {
            effectiveResult[target] = {
              status: 'skipped',
              message: 'provider configuration superseded during export',
            };
          }
          const effectiveStatus = this.aggregateStatus(
            targets,
            effectiveResult,
          );
          const completed = await this.completeAttempt(
            attemptId!,
            claimToken,
            snapshot.scoreVersion,
            effectiveStatus,
            effectiveResult,
            superseded.length === targets.length
              ? 'provider configuration superseded during export'
              : null,
            { tx, requireUpdated: true },
          );
          return { completedJob: completed, supersededTargets: superseded };
        },
      );
      publishedStateResult = true;
      if (completedJob) {
        this.recordTimeline(
          completedJob,
          'processing',
          completedJob.status,
          completedJob.completedAt ?? new Date(),
        );
      }
      await this.recheckAutoExportAfterPublish(
        data.friendCode,
        snapshot.scoreVersion,
        supersededTargets.length > 0,
      );
      return 'done';
    } catch (error) {
      const reason = errorMessage(error);
      if (processingTargets.length > 0 && !publishedStateResult) {
        await this.markProvidersFailed(
          data.friendCode,
          claimToken,
          processingTargets,
          reason,
          capturedRevisions,
        ).catch(() => undefined);
      }
      if (attemptId && !publishedStateResult) {
        await this.completeAttempt(
          attemptId,
          claimToken,
          null,
          'failed',
          {},
          reason,
        ).catch(() => undefined);
      }
      throw error;
    } finally {
      clearInterval(heartbeat);
      lease.signal.removeEventListener('abort', relayAbort);
      await this.releaseClaim(data.friendCode, claimToken).catch(
        () => undefined,
      );
    }
  }

  private async claimManualJob(
    jobId: string,
    claimToken: string,
    snapshot: CurrentExportSnapshot,
  ): Promise<ProberExportProvider[] | null> {
    const now = new Date();
    const [job] = await this.pg.db
      .update(proberExportJobs)
      .set({
        status: 'processing',
        claimToken,
        claimedAt: now,
        exportedScoreVersion: snapshot.scoreVersion,
        error: null,
        attempts: sql`${proberExportJobs.attempts} + 1`,
        updatedAt: now,
      })
      .where(
        and(
          eq(proberExportJobs.id, jobId),
          eq(proberExportJobs.status, 'queued'),
        ),
      )
      .returning();
    if (job) {
      this.recordTimeline(job, 'queued', 'processing', now);
    }
    return job?.targets ?? null;
  }

  private async createAutoAttempt(
    friendCode: string,
    user: UserWithTokens,
    snapshot: CurrentExportSnapshot,
    targets: ProberExportProvider[],
    claimToken: string,
  ): Promise<string> {
    const id = randomUUID();
    const now = new Date();
    const [created] = await this.pg.db
      .insert(proberExportJobs)
      .values({
        id,
        kind: 'auto',
        trigger: 'auto_latest',
        friendCode,
        ownerUserId: this.extractUserId(user),
        syncId: snapshot.syncId,
        requestedScoreVersion: snapshot.scoreVersion,
        exportedScoreVersion: snapshot.scoreVersion,
        sourceJobId: null,
        sourceTaskId: null,
        targets,
        status: 'processing',
        attempts: 1,
        result: null,
        error: null,
        claimToken,
        claimedAt: now,
        completedAt: null,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    this.recordTimeline(created, null, 'processing', now);
    return id;
  }

  private async recheckAutoExportAfterPublish(
    friendCode: string,
    exportedScoreVersion: number,
    configSuperseded: boolean,
  ): Promise<void> {
    const [latest] = await this.syncs
      .getExportVersions([friendCode])
      .catch(() => []);
    if (configSuperseded) {
      await this.ensureAutoExportWake(
        friendCode,
        latest?.scoreVersion ?? exportedScoreVersion,
        { uniqueSalt: String(Date.now()) },
      ).catch((err) => {
        this.logger.warn(
          `failed to reschedule auto-export after config supersede fc=${friendCode}: ${errorMessage(err)}`,
        );
      });
      return;
    }
    if (latest && latest.scoreVersion > exportedScoreVersion) {
      await this.ensureAutoExportWake(friendCode, latest.scoreVersion).catch(
        (err) => {
          this.logger.warn(
            `failed to reschedule auto-export for newer scoreVersion fc=${friendCode} v=${latest.scoreVersion}: ${errorMessage(err)}`,
          );
        },
      );
    }
  }

  private computeNextAttemptAtIso(
    now: Date,
    succeeded: boolean,
    execution: ProviderExecution,
    failureCount: number,
  ): string | null {
    if (succeeded) {
      return null;
    }
    if (!execution.invalidToken) {
      const errorClass = classifyProberExportError(
        false,
        execution.result.message ?? '',
      );
      if (errorClass === 'not_found_404') {
        return new Date(now.getTime() + NOT_FOUND_404_RETRY_MS).toISOString();
      }
    }
    return this.nextRetryAt(now, failureCount).toISOString();
  }

  private async rejectNonAsciiToken(
    friendCode: string,
    target: ProberExportProvider,
    provider: 'diving_fish' | 'lxns',
    kind: 'auto' | 'manual',
    token: string,
  ): Promise<ProviderExecution> {
    const cleared = await this.users.clearProberImportToken(
      friendCode,
      target,
      token,
    );
    const tokenSuperseded = cleared === false;
    this.metrics?.recordProberExport({
      provider,
      kind,
      status: 'failed',
      errorClass: 'invalid_token',
      durationSeconds: 0,
    });
    return {
      invalidToken: !tokenSuperseded,
      tokenSuperseded,
      result: {
        status: 'failed',
        message: '导入 Token 包含非法字符，请重新填写纯 ASCII 字符 Token',
      },
    };
  }

  private async publishStateResult(
    input: {
      friendCode: string;
      claimToken: string;
      scoreVersion: number;
      executions: Map<ProberExportProvider, ProviderExecution>;
      providersBefore: ProberExportProviders;
      capturedRevisions: Record<ProberExportProvider, number>;
    },
    executor: PgExecutor = this.pg.db,
  ): Promise<{ superseded: ProberExportProvider[] }> {
    const now = new Date();
    let providersExpr: SQL = sql`${proberExportStates.providers}`;
    const tokenSupersededTargets = new Set<ProberExportProvider>();

    for (const [target, execution] of input.executions) {
      if (execution.tokenSuperseded) {
        tokenSupersededTargets.add(target);
        continue;
      }
      const expectedRevision = input.capturedRevisions[target];
      const succeeded =
        execution.result.status === 'success' ||
        execution.result.status === 'skipped';
      const failureCount = succeeded
        ? 0
        : (input.providersBefore[target].failureCount ?? 0) + 1;
      const nextAttemptAt = this.computeNextAttemptAtIso(
        now,
        succeeded,
        execution,
        failureCount,
      );
      const patch: Record<string, unknown> = {
        lastAttemptVersion: input.scoreVersion,
        status: succeeded ? 'idle' : 'failed',
        failureCount,
        error: succeeded ? null : (execution.result.message ?? 'export failed'),
        result: execution.result,
        updatedAt: now.toISOString(),
        nextAttemptAt,
      };
      if (execution.invalidToken) {
        patch.enabled = false;
      }

      const patchJson = JSON.stringify(patch);
      const targetLiteral = target === 'divingFish' ? 'divingFish' : 'lxns';
      const pathLiteral = `{${targetLiteral}}`;

      const mergedTarget = succeeded
        ? sql`(COALESCE(${providersExpr}->${targetLiteral}, '{}'::jsonb) || ${patchJson}::jsonb || jsonb_build_object('lastSuccessVersion', GREATEST(COALESCE((${providersExpr}->${targetLiteral}->>'lastSuccessVersion')::int, ${input.scoreVersion}), ${input.scoreVersion})))`
        : sql`(COALESCE(${providersExpr}->${targetLiteral}, '{}'::jsonb) || ${patchJson}::jsonb)`;

      providersExpr = sql`CASE
        WHEN COALESCE((${providersExpr}->${targetLiteral}->>'configRevision')::int, 0) = ${expectedRevision}
        THEN jsonb_set(${providersExpr}, ${pathLiteral}::text[], ${mergedTarget}, true)
        ELSE ${providersExpr}
      END`;
    }

    const updated = await executor
      .update(proberExportStates)
      .set({
        claimToken: null,
        claimedBy: null,
        claimUntil: null,
        heartbeatAt: null,
        nextReconcileAt: new Date(now.getTime() + RECONCILE_INTERVAL_MS),
        providers: providersExpr as unknown as ProberExportProviders,
      })
      .where(
        and(
          eq(proberExportStates.friendCode, input.friendCode),
          eq(proberExportStates.claimToken, input.claimToken),
        ),
      )
      .returning({
        friendCode: proberExportStates.friendCode,
        providers: proberExportStates.providers,
      });

    if (updated.length !== 1) {
      throw new Error('export claim lost');
    }

    const updatedProviders = updated[0].providers;
    const superseded: ProberExportProvider[] = [];
    for (const target of input.executions.keys()) {
      const currentRevision = updatedProviders
        ? getConfigRevision(updatedProviders[target])
        : input.capturedRevisions[target];
      if (
        tokenSupersededTargets.has(target) ||
        currentRevision !== input.capturedRevisions[target]
      ) {
        superseded.push(target);
      }
    }
    return { superseded };
  }

  private async completeAttempt(
    attemptId: string,
    claimToken: string,
    exportedScoreVersion: number | null,
    status: ProberExportStatus,
    result: ProberExportResult,
    error: string | null,
    options?: { tx?: PgTransaction; requireUpdated?: boolean },
  ): Promise<ProberExportJobRow | null> {
    const completedAt = new Date();
    const executor: PgExecutor = options?.tx ?? this.pg.db;
    const [completed] = await executor
      .update(proberExportJobs)
      .set({
        status,
        result,
        error,
        exportedScoreVersion,
        claimToken: null,
        completedAt,
        updatedAt: completedAt,
      })
      .where(
        and(
          eq(proberExportJobs.id, attemptId),
          eq(proberExportJobs.status, 'processing'),
          eq(proberExportJobs.claimToken, claimToken),
        ),
      )
      .returning();
    if (!completed) {
      if (options?.requireUpdated) {
        throw new Error('export attempt claim lost');
      }
      return null;
    }
    if (!options?.tx) {
      this.recordTimeline(completed, 'processing', status, completedAt);
    }
    return completed;
  }

  private recordTimeline(
    job: ProberExportJobRow,
    fromStatus: ProberExportStatus | null,
    toStatus: ProberExportStatus,
    ts: Date,
  ): void {
    const terminal = TERMINAL_STATUSES.includes(toStatus);
    this.observability.recordJobTimelineEvent({
      ts,
      jobId: job.id,
      jobKind: 'prober_export',
      jobType: job.trigger,
      eventName: toStatus === 'processing' ? 'picked' : toStatus,
      fromStatus,
      toStatus,
      workerId: toStatus === 'queued' ? null : this.instanceId,
      durationMs: terminal ? ts.getTime() - job.createdAt.getTime() : null,
      errorClass:
        toStatus === 'failed' || toStatus === 'partial_failed'
          ? 'prober_export_failed'
          : null,
      message: job.error,
      attrs: {
        kind: job.kind,
        targets: job.targets.join(','),
      },
    });
  }

  private async exportTarget(
    snapshot: CurrentExportSnapshot,
    target: ProberExportProvider,
    user: UserWithTokens,
    signal: AbortSignal,
    kind: 'auto' | 'manual' = 'auto',
    uploadOptions?: ProberUploadOptions,
  ): Promise<ProviderExecution> {
    const provider = target === 'divingFish' ? 'diving_fish' : 'lxns';
    const startedAt = Date.now();
    const token = this.tokenFor(user, target);
    if (!token) {
      this.metrics?.recordProberExport({
        provider,
        kind,
        status: 'failed',
        errorClass: 'invalid_token',
        durationSeconds: 0,
      });
      return {
        invalidToken: true,
        result: {
          status: 'failed',
          message:
            target === 'divingFish'
              ? 'User missing divingFishImportToken'
              : 'User missing lxnsImportToken',
        },
      };
    }
    if (!isValidProberImportToken(token.trim())) {
      return this.rejectNonAsciiToken(
        snapshot.friendCode,
        target,
        provider,
        kind,
        token,
      );
    }
    try {
      const response =
        target === 'divingFish'
          ? await this.syncs.exportSnapshotToDivingFish(
              snapshot,
              token,
              signal,
              uploadOptions,
            )
          : await this.syncs.exportSnapshotToLxns(
              snapshot,
              token,
              signal,
              uploadOptions,
            );
      const result = this.toProviderResult(response);
      this.metrics?.recordProberExport({
        provider,
        kind,
        status:
          result.status === 'success'
            ? 'completed'
            : result.status === 'skipped'
              ? 'skipped'
              : 'failed',
        errorClass:
          result.status === 'failed'
            ? classifyProberExportError(false, result.message ?? '')
            : null,
        durationSeconds: (Date.now() - startedAt) / 1000,
      });
      return { invalidToken: false, result };
    } catch (error) {
      if (error instanceof ProberExportSupersededError) {
        if (error.reason === 'claim_lost') {
          throw new Error('export claim lost');
        }
        this.metrics?.recordProberExport({
          provider,
          kind,
          status: 'skipped',
          errorClass: null,
          durationSeconds: (Date.now() - startedAt) / 1000,
        });
        return {
          invalidToken: false,
          tokenSuperseded: true,
          result: {
            status: 'skipped',
            message: 'provider configuration superseded during export',
          },
        };
      }
      const message = errorMessage(error);
      const invalidToken = isInvalidTokenError(target, message);
      let tokenSuperseded = false;
      if (invalidToken) {
        const cleared = await this.users.clearProberImportToken(
          snapshot.friendCode,
          target,
          token,
        );
        if (cleared === false) {
          tokenSuperseded = true;
        }
      }
      this.metrics?.recordProberExport({
        provider,
        kind,
        status: 'failed',
        errorClass: classifyProberExportError(invalidToken, message),
        durationSeconds: (Date.now() - startedAt) / 1000,
      });
      return {
        invalidToken: invalidToken && !tokenSuperseded,
        tokenSuperseded,
        result: { status: 'failed', message },
      };
    }
  }

  private async ensureStateFromUser(
    friendCode: string,
    ownerUserId?: string | null,
    resetProviders: ProberExportProvider[] = [],
  ): Promise<ProberExportStateRow | null> {
    const user = (await this.users.findByFriendCode(
      friendCode,
    )) as UserWithTokens | null;
    if (!user) {
      return null;
    }
    const divingFishEnabled = !!user.divingFishImportToken;
    const lxnsEnabled = !!user.lxnsImportToken;
    const owner = this.normalizeUserId(ownerUserId) ?? this.extractUserId(user);
    const [existing] = await this.pg.db
      .select()
      .from(proberExportStates)
      .where(eq(proberExportStates.friendCode, friendCode))
      .limit(1);

    if (
      !existing &&
      !divingFishEnabled &&
      !lxnsEnabled &&
      resetProviders.length === 0
    ) {
      return null;
    }
    if (
      existing &&
      resetProviders.length === 0 &&
      this.stateMatchesUserConfig(
        existing,
        owner,
        divingFishEnabled,
        lxnsEnabled,
      )
    ) {
      return existing;
    }

    if (existing) {
      const [updated] = await this.pg.db
        .update(proberExportStates)
        .set({
          ownerUserId: owner,
          providers: this.buildProviderConfigPatchSql(
            divingFishEnabled,
            lxnsEnabled,
            resetProviders,
          ),
        })
        .where(eq(proberExportStates.friendCode, friendCode))
        .returning();
      return updated ?? null;
    }

    const [inserted] = await this.pg.db
      .insert(proberExportStates)
      .values({
        friendCode,
        ownerUserId: owner,
        providers: this.initialProviders(divingFishEnabled, lxnsEnabled),
        claimToken: null,
        claimUntil: null,
        claimedBy: null,
        heartbeatAt: null,
        nextReconcileAt: new Date(),
      })
      .onConflictDoNothing()
      .returning();

    if (inserted) {
      return inserted;
    }

    // Raced with a concurrent insert; apply config/reset update to existing row.
    const [updated] = await this.pg.db
      .update(proberExportStates)
      .set({
        ownerUserId: owner,
        providers: this.buildProviderConfigPatchSql(
          divingFishEnabled,
          lxnsEnabled,
          resetProviders,
        ),
      })
      .where(eq(proberExportStates.friendCode, friendCode))
      .returning();
    return updated ?? null;
  }

  private buildProviderConfigPatchSql(
    divingFishEnabled: boolean,
    lxnsEnabled: boolean,
    resetProviders: ProberExportProvider[],
  ): ProberExportProviders {
    const resetSet = new Set(resetProviders);
    const buildTargetPatch = (
      targetLiteral: 'divingFish' | 'lxns',
      enabled: boolean,
    ): SQL => {
      const currentObj = sql`COALESCE(${proberExportStates.providers}->${targetLiteral}, '{}'::jsonb)`;
      if (resetSet.has(targetLiteral)) {
        const { configRevision: _rev, ...resetBase } = {
          ...providerDefault(),
          enabled,
        };
        void _rev;
        const resetJson = JSON.stringify(resetBase);
        return sql`(${currentObj} || ${resetJson}::jsonb || jsonb_build_object('configRevision', COALESCE((${currentObj}->>'configRevision')::int, 0) + 1))`;
      }
      const enabledJson = JSON.stringify({ enabled });
      return sql`(${currentObj} || ${enabledJson}::jsonb || CASE WHEN COALESCE((${currentObj}->>'enabled')::boolean, false) IS DISTINCT FROM ${enabled} THEN jsonb_build_object('configRevision', COALESCE((${currentObj}->>'configRevision')::int, 0) + 1) ELSE '{}'::jsonb END)`;
    };

    return sql`jsonb_set(
      jsonb_set(
        ${proberExportStates.providers},
        '{divingFish}'::text[],
        ${buildTargetPatch('divingFish', divingFishEnabled)},
        true
      ),
      '{lxns}'::text[],
      ${buildTargetPatch('lxns', lxnsEnabled)},
      true
    )` as unknown as ProberExportProviders;
  }

  private initialProviders(
    divingFishEnabled: boolean,
    lxnsEnabled: boolean,
  ): ProberExportProviders {
    return {
      divingFish: { ...providerDefault(), enabled: divingFishEnabled },
      lxns: { ...providerDefault(), enabled: lxnsEnabled },
    };
  }

  private stateMatchesUserConfig(
    existing: Pick<ProberExportStateRow, 'ownerUserId' | 'providers'>,
    owner: string | null,
    divingFishEnabled: boolean,
    lxnsEnabled: boolean,
  ): boolean {
    return (
      (existing.ownerUserId ?? '') === (owner ?? '') &&
      existing.providers?.divingFish?.enabled === divingFishEnabled &&
      existing.providers?.lxns?.enabled === lxnsEnabled
    );
  }

  private extractUserId(
    user: UserWithTokens | null | undefined,
  ): string | null {
    if (!user) {
      return null;
    }
    return this.normalizeUserId(user.id ?? user._id);
  }

  private normalizeUserId(value: unknown): string | null {
    if (value === null || value === undefined) {
      return null;
    }
    if (typeof value === 'string') {
      return value.length > 0 ? value : null;
    }
    if (
      typeof value === 'object' &&
      'toHexString' in value &&
      typeof (value as { toHexString?: unknown }).toHexString === 'function'
    ) {
      return (value as { toHexString: () => string }).toHexString();
    }
    if (
      typeof value === 'object' &&
      'toString' in value &&
      typeof (value as { toString?: unknown }).toString === 'function'
    ) {
      const s = (value as { toString: () => string }).toString();
      return s && s !== '[object Object]' ? s : null;
    }
    return null;
  }

  private resolveDueTargets(
    state: ProberExportStateRow,
    scoreVersion: number,
    user: UserWithTokens,
  ): ProberExportProvider[] {
    const nowMs = Date.now();
    return (['divingFish', 'lxns'] as const).filter((target) => {
      const provider = state.providers[target];
      const nextAttemptMs = toEpochMs(provider.nextAttemptAt);
      const due =
        provider.enabled &&
        (provider.lastSuccessVersion === null ||
          provider.lastSuccessVersion < scoreVersion) &&
        (nextAttemptMs === null || nextAttemptMs <= nowMs);
      return due && !!this.tokenFor(user, target);
    });
  }

  private stateNeedsExport(
    state: ProberExportStateRow,
    scoreVersion: number,
    now: Date,
  ): boolean {
    const nowMs = now.getTime();
    return (['divingFish', 'lxns'] as const).some((target) => {
      const provider = state.providers[target];
      const nextAttemptMs = toEpochMs(provider.nextAttemptAt);
      return (
        provider.enabled &&
        (provider.lastSuccessVersion === null ||
          provider.lastSuccessVersion < scoreVersion) &&
        (nextAttemptMs === null || nextAttemptMs <= nowMs)
      );
    });
  }

  private async executeExportTargets(input: {
    friendCode: string;
    claimToken: string;
    targets: ProberExportProvider[];
    capturedRevisions: Record<ProberExportProvider, number>;
    markedProviders: ProberExportProviders | null;
    user: UserWithTokens;
    snapshot: CurrentExportSnapshot;
    kind: 'auto' | 'manual';
    lease: RedisLeaseContext;
    signal: AbortSignal;
  }): Promise<Map<ProberExportProvider, ProviderExecution>> {
    const executions = new Map<ProberExportProvider, ProviderExecution>();
    for (const target of input.targets) {
      input.lease.assertActive();
      input.signal.throwIfAborted();
      const check = await this.verifyTargetStillActive(
        input.friendCode,
        input.claimToken,
        target,
        input.capturedRevisions[target],
        input.user,
        input.markedProviders,
      );
      if (check === 'claim_lost') {
        throw new Error('export claim lost');
      }
      if (check === 'superseded') {
        executions.set(target, {
          invalidToken: false,
          tokenSuperseded: true,
          result: {
            status: 'skipped',
            message: 'provider configuration superseded during export',
          },
        });
        continue;
      }
      const beforeRequest = async (): Promise<void> => {
        input.lease.assertActive();
        input.signal.throwIfAborted();
        const recheck = await this.verifyTargetStillActive(
          input.friendCode,
          input.claimToken,
          target,
          input.capturedRevisions[target],
          input.user,
        );
        if (recheck === 'claim_lost') {
          throw new ProberExportSupersededError(
            'export claim lost',
            'claim_lost',
          );
        }
        if (recheck === 'superseded') {
          throw new ProberExportSupersededError(
            'provider configuration superseded during export',
            'superseded',
          );
        }
      };
      executions.set(
        target,
        await this.exportTarget(
          input.snapshot,
          target,
          input.user,
          input.signal,
          input.kind,
          { beforeRequest },
        ),
      );
    }
    return executions;
  }

  private async verifyTargetStillActive(
    friendCode: string,
    claimToken: string,
    target: ProberExportProvider,
    expectedRevision: number,
    initialUser: UserWithTokens,
    markedProviders?: ProberExportProviders | null,
  ): Promise<'active' | 'superseded' | 'claim_lost'> {
    if (
      markedProviders &&
      (getConfigRevision(markedProviders[target]) !== expectedRevision ||
        markedProviders[target]?.enabled !== true)
    ) {
      return 'superseded';
    }
    const [[currentState], currentUser] = await Promise.all([
      this.pg.db
        .select({
          claimToken: proberExportStates.claimToken,
          providers: proberExportStates.providers,
        })
        .from(proberExportStates)
        .where(eq(proberExportStates.friendCode, friendCode))
        .limit(1),
      this.users.findByFriendCode(friendCode) as Promise<UserWithTokens | null>,
    ]);
    if (!currentState || currentState.claimToken !== claimToken) {
      return 'claim_lost';
    }
    const providerState = currentState.providers?.[target];
    if (
      !providerState ||
      !providerState.enabled ||
      getConfigRevision(providerState) !== expectedRevision
    ) {
      return 'superseded';
    }
    const initialToken = this.tokenFor(initialUser, target);
    const currentToken = currentUser
      ? this.tokenFor(currentUser, target)
      : null;
    if (!currentUser || !currentToken || currentToken !== initialToken) {
      return 'superseded';
    }
    return 'active';
  }

  private async markProvidersProcessing(
    friendCode: string,
    claimToken: string,
    targets: ProberExportProvider[],
    scoreVersion: number,
    capturedRevisions: Record<ProberExportProvider, number>,
  ): Promise<ProberExportProviders | null> {
    const now = new Date();
    let providersExpr: SQL = sql`${proberExportStates.providers}`;
    const patchJson = JSON.stringify({
      status: 'processing',
      lastAttemptVersion: scoreVersion,
      updatedAt: now.toISOString(),
    });
    for (const target of targets) {
      const targetLiteral = target === 'divingFish' ? 'divingFish' : 'lxns';
      const pathLiteral = `{${targetLiteral}}`;
      const expectedRevision = capturedRevisions[target];
      providersExpr = sql`CASE
        WHEN COALESCE((${providersExpr}->${targetLiteral}->>'configRevision')::int, 0) = ${expectedRevision}
        THEN jsonb_set(
          ${providersExpr},
          ${pathLiteral}::text[],
          COALESCE(${providersExpr}->${targetLiteral}, '{}'::jsonb) || ${patchJson}::jsonb,
          true
        )
        ELSE ${providersExpr}
      END`;
    }

    const updated = await this.pg.db
      .update(proberExportStates)
      .set({
        providers: providersExpr as unknown as ProberExportProviders,
      })
      .where(
        and(
          eq(proberExportStates.friendCode, friendCode),
          eq(proberExportStates.claimToken, claimToken),
        ),
      )
      .returning({
        friendCode: proberExportStates.friendCode,
        providers: proberExportStates.providers,
      });

    if (updated.length !== 1) {
      throw new Error('export claim lost');
    }
    return updated[0].providers ?? null;
  }

  private async markProvidersFailed(
    friendCode: string,
    claimToken: string,
    targets: ProberExportProvider[],
    message: string,
    capturedRevisions: Record<ProberExportProvider, number>,
  ): Promise<void> {
    if (!targets.length) {
      return;
    }
    const now = new Date();
    let providersExpr: SQL = sql`${proberExportStates.providers}`;
    const patchJson = JSON.stringify({
      status: 'failed',
      error: message,
      updatedAt: now.toISOString(),
    });
    for (const target of targets) {
      const targetLiteral = target === 'divingFish' ? 'divingFish' : 'lxns';
      const pathLiteral = `{${targetLiteral}}`;
      const expectedRevision = capturedRevisions[target];
      providersExpr = sql`CASE
        WHEN ${providersExpr}->${targetLiteral}->>'status' = 'processing'
          AND COALESCE((${providersExpr}->${targetLiteral}->>'configRevision')::int, 0) = ${expectedRevision}
        THEN jsonb_set(
          ${providersExpr},
          ${pathLiteral}::text[],
          COALESCE(${providersExpr}->${targetLiteral}, '{}'::jsonb) || ${patchJson}::jsonb,
          true
        )
        ELSE ${providersExpr}
      END`;
    }

    await this.pg.db
      .update(proberExportStates)
      .set({
        providers: providersExpr as unknown as ProberExportProviders,
      })
      .where(
        and(
          eq(proberExportStates.friendCode, friendCode),
          eq(proberExportStates.claimToken, claimToken),
        ),
      );
  }

  private async renewClaim(
    friendCode: string,
    claimToken: string,
  ): Promise<boolean> {
    const now = new Date();
    const updated = await this.pg.db
      .update(proberExportStates)
      .set({
        heartbeatAt: now,
        claimUntil: new Date(now.getTime() + CLAIM_TTL_MS),
      })
      .where(
        and(
          eq(proberExportStates.friendCode, friendCode),
          eq(proberExportStates.claimToken, claimToken),
        ),
      )
      .returning({ friendCode: proberExportStates.friendCode });
    return updated.length === 1;
  }

  private async releaseClaim(
    friendCode: string,
    claimToken: string,
  ): Promise<void> {
    await this.pg.db
      .update(proberExportStates)
      .set({
        claimToken: null,
        claimUntil: null,
        claimedBy: null,
        heartbeatAt: null,
      })
      .where(
        and(
          eq(proberExportStates.friendCode, friendCode),
          eq(proberExportStates.claimToken, claimToken),
        ),
      );
  }

  private async repairQueuedManualJobs(signal: AbortSignal): Promise<void> {
    const queued = await this.pg.db
      .select({
        id: proberExportJobs.id,
        friendCode: proberExportJobs.friendCode,
      })
      .from(proberExportJobs)
      .where(
        and(
          eq(proberExportJobs.status, 'queued'),
          eq(proberExportJobs.kind, 'manual'),
        ),
      )
      .orderBy(asc(proberExportJobs.createdAt))
      .limit(200);
    for (const job of queued) {
      signal.throwIfAborted();
      await this.ensureQueueDelivery(
        job.id,
        { kind: 'manual', jobId: job.id, friendCode: job.friendCode },
        1,
      );
    }
  }

  private async releaseOrphanAttempts(signal: AbortSignal): Promise<void> {
    const before = new Date(Date.now() - ORPHAN_PROCESSING_MS);
    const processingJobs = await this.pg.db
      .select({
        id: proberExportJobs.id,
        kind: proberExportJobs.kind,
        friendCode: proberExportJobs.friendCode,
        claimToken: proberExportJobs.claimToken,
      })
      .from(proberExportJobs)
      .where(
        and(
          eq(proberExportJobs.status, 'processing'),
          lte(proberExportJobs.claimedAt, before),
        ),
      )
      .limit(200);
    for (const job of processingJobs) {
      signal.throwIfAborted();
      const activeState = job.claimToken
        ? await this.pg.db
            .select({ friendCode: proberExportStates.friendCode })
            .from(proberExportStates)
            .where(
              and(
                eq(proberExportStates.friendCode, job.friendCode),
                eq(proberExportStates.claimToken, job.claimToken),
                gt(proberExportStates.claimUntil, new Date()),
              ),
            )
            .limit(1)
        : [];
      if (activeState.length > 0) {
        continue;
      }
      const claimTokenPredicate =
        job.claimToken === null
          ? isNull(proberExportJobs.claimToken)
          : eq(proberExportJobs.claimToken, job.claimToken);

      if (job.kind === 'manual') {
        const requeuedAt = new Date();
        const [requeued] = await this.pg.db
          .update(proberExportJobs)
          .set({
            status: 'queued',
            claimToken: null,
            claimedAt: null,
            error: 'orphan manual export claim released',
            updatedAt: requeuedAt,
          })
          .where(
            and(
              eq(proberExportJobs.id, job.id),
              eq(proberExportJobs.status, 'processing'),
              claimTokenPredicate,
            ),
          )
          .returning();
        if (requeued) {
          this.recordTimeline(requeued, 'processing', 'queued', requeuedAt);
        }
      } else {
        const failedAt = new Date();
        const [failed] = await this.pg.db
          .update(proberExportJobs)
          .set({
            status: 'failed',
            claimToken: null,
            error: 'orphan automatic export claim released',
            completedAt: failedAt,
            updatedAt: failedAt,
          })
          .where(
            and(
              eq(proberExportJobs.id, job.id),
              eq(proberExportJobs.status, 'processing'),
              claimTokenPredicate,
            ),
          )
          .returning();
        if (failed) {
          this.recordTimeline(failed, 'processing', 'failed', failedAt);
        }
      }
    }
  }

  async ensureStream(): Promise<void> {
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
    const nc = await this.natsClient.getConnection();
    const jsm = await nc.jetstreamManager();
    try {
      await jsm.streams.info(PROBER_EXPORT_JETSTREAM_STREAM);
      this.streamReady = true;
      return;
    } catch (error) {
      if (!isProberExportStreamNotFoundError(error)) {
        throw error;
      }
    }
    await jsm.streams.add(buildProberExportStreamConfig());
    this.streamReady = true;
    this.logger.log(
      `Created NATS JetStream stream ${PROBER_EXPORT_JETSTREAM_STREAM}`,
    );
  }

  private async ensureQueueDelivery(
    jobId: string,
    data: ProberExportJobData,
    priority: number,
  ): Promise<void> {
    await this.ensureStream();
    const nc = await this.natsClient.getConnection();
    const js = nc.jetstream();
    const isManual =
      priority <= 1 || !('kind' in data) || data.kind === 'manual';
    const subject = isManual
      ? PROBER_EXPORT_MANUAL_SUBJECT
      : PROBER_EXPORT_AUTO_SUBJECT;
    await js.publish(subject, sc.encode(JSON.stringify(data)), {
      msgID: jobId,
    });
  }

  async markManualDeliveryFailed(
    jobId: string,
    failedReason?: string,
  ): Promise<void> {
    const failedAt = new Date();
    const [failed] = await this.pg.db
      .update(proberExportJobs)
      .set({
        status: 'failed',
        error: failedReason || 'JetStream delivery failed',
        completedAt: failedAt,
        updatedAt: failedAt,
      })
      .where(
        and(
          eq(proberExportJobs.id, jobId),
          inArray(proberExportJobs.status, [...ACTIVE_QUEUE_STATUSES]),
          eq(proberExportJobs.kind, 'manual'),
        ),
      )
      .returning();
    if (failed) {
      this.recordTimeline(failed, null, 'failed', failedAt);
    }
  }

  private aggregateStatus(
    targets: ProberExportProvider[],
    result: ProberExportResult,
  ): ProberExportStatus {
    const entries = targets
      .map((target) => result[target])
      .filter((entry): entry is ProberExportProviderResult => !!entry);
    if (
      !entries.length ||
      entries.every((entry) => entry.status === 'skipped')
    ) {
      return 'skipped';
    }
    if (entries.every((entry) => entry.status === 'failed')) {
      return 'failed';
    }
    if (entries.some((entry) => entry.status === 'failed')) {
      return 'partial_failed';
    }
    return 'completed';
  }

  private toProviderResult(
    response: SyncExportResponse,
  ): ProberExportProviderResult {
    if (response.status === 'skipped') {
      return {
        status: 'skipped',
        message: response.reason ?? 'skipped',
        scores: response.scores,
        exported: response.exported,
        skipped: response.skipped,
        response: response.response,
      };
    }
    return {
      status: 'success',
      message: `导出 ${response.exported ?? 0} 条成绩`,
      scores: response.scores,
      exported: response.exported,
      skipped: response.skipped,
      response: response.response,
    };
  }

  private tokenFor(
    user: UserWithTokens,
    target: ProberExportProvider,
  ): string | null {
    return target === 'divingFish'
      ? (user.divingFishImportToken ?? null)
      : (user.lxnsImportToken ?? null);
  }

  private hasEnabledProvider(state: ProberExportStateRow): boolean {
    return state.providers.divingFish.enabled || state.providers.lxns.enabled;
  }

  private toProviderStateView(provider: ProviderExportState) {
    return {
      enabled: provider.enabled,
      lastSuccessVersion: provider.lastSuccessVersion,
      status: provider.status,
      error: provider.error,
      updatedAt: toIsoOrNull(provider.updatedAt),
    };
  }

  private autoWakeId(
    friendCode: string,
    scoreVersion?: number | null,
    uniqueSalt?: string | null,
  ): string {
    const hash = this.friendHash(friendCode);
    if (uniqueSalt) {
      return `auto-export-${hash}-v${scoreVersion ?? 'any'}-${uniqueSalt}`;
    }
    if (typeof scoreVersion === 'number' && Number.isFinite(scoreVersion)) {
      return `auto-export-${hash}-v${scoreVersion}`;
    }
    return `auto-export-${hash}-t${Math.floor(Date.now() / 10_000)}`;
  }

  private friendHash(friendCode: string): string {
    return createHash('sha256').update(friendCode).digest('hex').slice(0, 24);
  }

  private leaseRetryDelay(): number {
    return 2_000 + Math.floor(Math.random() * 3_001);
  }

  private nextRetryAt(now: Date, failureCount: number): Date {
    const base = Math.min(
      6 * 60 * 60_000,
      60_000 * 2 ** Math.min(8, Math.max(0, failureCount - 1)),
    );
    const jitter = Math.floor(Math.random() * Math.min(30_000, base / 4));
    return new Date(now.getTime() + base + jitter);
  }
}
