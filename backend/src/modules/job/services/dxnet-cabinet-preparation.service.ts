import type {
  CabinetFriendshipStatus,
  DxnetJobErrorCode,
  PrepareCabinetFriendshipBody,
} from '@maimai-score-hub/shared';
import {
  ConflictException,
  GoneException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';

import { DXNET_JOB_USER_ERROR_MESSAGES } from '../../../common/errors/user-error-messages';
import { PgService } from '../../../common/pg/pg.service';
import { UpstreamCircuitService } from '../../../common/upstream-circuit';
import {
  ACTIVE_QUEUE_STATUSES,
  botStatuses,
  jobs,
  qrLoginAttempts,
  type JobCabinetFriendship,
  type JobRow,
  type NewJobRow,
} from '../../../common/pg/schema';
import { BotFriendshipPoolService } from '../../bots/services/bot-friendship-pool.service';
import { BotStatusService } from '../../bots/services/bot-status.service';
import { SdgbJobDispatcher } from '../../sdgb-worker/services/sdgb-job.dispatcher';
import type { SdgbJobView } from '../../sdgb-worker/services/sdgb-job.view';
import { DxnetBotAssignmentBusyException } from '../dxnet-job.exceptions';
import { JobFriendshipService } from './job-friendship.service';

const BOT_FRIEND_LIMIT_THRESHOLD = 95;
const FRESH_SNAPSHOT_MAX_AGE_MS = 5 * 60_000;

@Injectable()
export class DxnetCabinetPreparationService {
  private readonly logger = new Logger(DxnetCabinetPreparationService.name);

  constructor(
    private readonly pg: PgService,
    private readonly friendship: JobFriendshipService,
    private readonly bots: BotStatusService,
    private readonly sdgb: SdgbJobDispatcher,
    @Optional() private readonly friendshipPool?: BotFriendshipPoolService,
    @Optional() private readonly upstreamCircuit?: UpstreamCircuitService,
  ) {}

  async prepare(jobId: string, body: PrepareCabinetFriendshipBody) {
    const [initialJob] = await this.pg.db
      .select()
      .from(jobs)
      .where(eq(jobs.id, jobId))
      .limit(1);
    if (!initialJob) {
      throw new NotFoundException('Job not found');
    }
    this.assertExecution(initialJob, body.execution);
    const force = body.force === true;
    const currentStatus =
      initialJob.cabinetFriendship?.status ?? 'not_required';
    if (!force && isPreparedStatus(currentStatus)) {
      return { status: currentStatus };
    }
    if (force && currentStatus === 'failed') {
      return { status: 'failed' };
    }

    const botFriendCode = initialJob.botUserFriendCode;
    if (!botFriendCode) {
      throw new ConflictException({ code: 'invalid_route' });
    }
    const [target, bot] = await Promise.all([
      this.resolveTargetIdentity(initialJob),
      this.bots.getByFriendCode(botFriendCode),
    ]);
    if (force && target.cabinetUserId === null) {
      // Unbound manual-friend user cannot self-heal via SDGB addRival.
      return { status: 'not_required' };
    }
    if (target.cabinetUserId === null || bot?.cabinetUserId === null || !bot) {
      throw new ConflictException({
        code: 'bot_ineligible',
        reason: 'cabinet_binding',
      });
    }

    return this.executeAddRivalAndApply({
      job: initialJob,
      execution: body.execution,
      botFriendCode,
      botCabinetUserId: bot.cabinetUserId,
      botFriendCount: bot.friendCount ?? null,
      targetCabinetUserId: target.cabinetUserId,
      expectedFriendCode: target.expectedFriendCode,
      force,
    });
  }

  private async executeAddRivalAndApply(input: {
    job: JobRow;
    execution: PrepareCabinetFriendshipBody['execution'];
    botFriendCode: string;
    botCabinetUserId: number;
    botFriendCount: number | null;
    targetCabinetUserId: number;
    expectedFriendCode: string | null;
    force: boolean;
  }): Promise<{ status: CabinetFriendshipStatus }> {
    let job = input.job;
    try {
      const dxnetPolicy =
        await this.upstreamCircuit?.getTrafficPolicy('dxnet');
      if (dxnetPolicy && !dxnetPolicy.allowInteractive) {
        const maintenanceError =
          DXNET_JOB_USER_ERROR_MESSAGES.upstream_maintenance;
        const failPatch = JSON.stringify({
          status: 'failed',
          lastError: maintenanceError,
        });
        const [failedJob] = await this.pg.db
          .update(jobs)
          .set({
            cabinetFriendship:
              sql`COALESCE(${jobs.cabinetFriendship}, '{}'::jsonb) || ${failPatch}::jsonb` as unknown as JobCabinetFriendship,
            status: 'failed',
            errorCode: 'upstream_maintenance',
            error: maintenanceError,
            runAt: null,
            updatedAt: new Date(),
          })
          .where(this.executionFilter(job, input.execution))
          .returning();
        if (!failedJob) {
          throw new ConflictException({ code: 'stale_execution' });
        }
        this.logger.warn(
          `Skipping addRival during DXNet upstream maintenance job=${job.id} state=${dxnetPolicy.state}`,
        );
        return { status: 'failed' };
      }

      if (!input.force) {
        const skipped = await this.trySkipOrRecordIdentitySnapshot(
          job,
          input.execution,
          input.botFriendCode,
          input.expectedFriendCode,
        );
        if (skipped) {
          return { status: 'ready' };
        }
      }
      if (input.expectedFriendCode && this.friendshipPool) {
        const leaseResult = await this.friendshipPool
          .acquireLease({
            jobId: job.id,
            botFriendCode: input.botFriendCode,
            userFriendCode: input.expectedFriendCode,
            kind: 'cabinet_temp',
            targetState: 'adding',
            leaseExpiresAt: job.deadlineAt ?? undefined,
          })
          .catch(() => ({ acquired: true, blockedByEviction: false }));
        if (!leaseResult.acquired) {
          throw new DxnetBotAssignmentBusyException(
            'Bot friendship eviction is in progress; deferring addRival',
          );
        }
      }
      const idempotencyKey = this.addRivalIdempotencyKey(
        job.id,
        input.execution.deliveryEpoch,
        input.botFriendCode,
        input.force,
      );
      const sdgbJobId = await this.enqueueOrReuseAddRival(
        job,
        input.execution,
        input.botFriendCode,
        input.botCabinetUserId,
        input.targetCabinetUserId,
        input.force,
      );
      const runningPatch = JSON.stringify({
        status: 'running',
        sdgbJobId,
        lastError: null,
      });
      const [running] = await this.pg.db
        .update(jobs)
        .set({
          cabinetFriendship:
            sql`COALESCE(${jobs.cabinetFriendship}, '{}'::jsonb) || ${runningPatch}::jsonb` as unknown as JobCabinetFriendship,
          updatedAt: new Date(),
        })
        .where(this.executionFilter(job, input.execution))
        .returning();
      if (!running) {
        throw new ConflictException({ code: 'stale_execution' });
      }
      job = running;
      const terminal = await this.sdgb.waitForTerminal(sdgbJobId, {
        timeoutMs: 90_000,
        idempotencyKey,
      });
      return this.applyTerminal(
        job,
        input.execution,
        terminal,
        input.botFriendCount,
        input.expectedFriendCode,
      );
    } catch (error) {
      if (
        error instanceof ConflictException ||
        error instanceof GoneException ||
        error instanceof DxnetBotAssignmentBusyException
      ) {
        throw error;
      }
      const errPatch = JSON.stringify({ lastError: errorMessage(error) });
      await this.pg.db
        .update(jobs)
        .set({
          cabinetFriendship:
            sql`COALESCE(${jobs.cabinetFriendship}, '{}'::jsonb) || ${errPatch}::jsonb` as unknown as JobCabinetFriendship,
          updatedAt: new Date(),
        })
        .where(this.executionFilter(job, input.execution));
      throw new DxnetBotAssignmentBusyException(
        'Cabinet prerequisite is temporarily unavailable',
      );
    }
  }

  private async resolveTargetIdentity(job: JobRow): Promise<{
    cabinetUserId: number | null;
    expectedFriendCode: string | null;
  }> {
    const identityAttemptId = getIdentityAttemptId(job);
    if (identityAttemptId) {
      const [attempt] = await this.pg.db
        .select({
          cabinetUserId: qrLoginAttempts.cabinetUserId,
          expectedFriendCode: qrLoginAttempts.expectedFriendCode,
        })
        .from(qrLoginAttempts)
        .where(eq(qrLoginAttempts.id, identityAttemptId))
        .limit(1);
      return {
        cabinetUserId: attempt?.cabinetUserId ?? null,
        expectedFriendCode: attempt?.expectedFriendCode ?? null,
      };
    }
    return {
      cabinetUserId: job.friendCode
        ? await this.friendship.getTargetCabinetUserId(job.friendCode)
        : null,
      expectedFriendCode: job.friendCode ?? null,
    };
  }

  private async trySkipOrRecordIdentitySnapshot(
    job: JobRow,
    execution: PrepareCabinetFriendshipBody['execution'],
    botFriendCode: string,
    expectedFriendCode: string | null,
  ): Promise<boolean> {
    const identityAttemptId = getIdentityAttemptId(job);
    if (!identityAttemptId) {
      return false;
    }
    if (
      job.cabinetFriendship?.sdgbJobId &&
      job.cabinetFriendship.botFriendCode === botFriendCode
    ) {
      return false;
    }
    const botRow = await this.loadBotFriendSnapshot(botFriendCode);
    if (!botRow?.friendsSnapshotUpdatedAt) {
      return false;
    }
    const friends = botRow.friends ?? [];
    const snapshotAgeMs =
      Date.now() - new Date(botRow.friendsSnapshotUpdatedAt).getTime();
    if (
      expectedFriendCode &&
      snapshotAgeMs <= FRESH_SNAPSHOT_MAX_AGE_MS &&
      friends.some((friend) => friend.friendCode === expectedFriendCode)
    ) {
      const readyPatch = JSON.stringify({
        status: 'ready',
        lastError: null,
      });
      const [updated] = await this.pg.db
        .update(jobs)
        .set({
          cabinetFriendship:
            sql`COALESCE(${jobs.cabinetFriendship}, '{}'::jsonb) || ${readyPatch}::jsonb` as unknown as JobCabinetFriendship,
          updatedAt: new Date(),
        })
        .where(this.executionFilter(job, execution))
        .returning();
      if (!updated) {
        throw new ConflictException({ code: 'stale_execution' });
      }
      await this.updateIdentityAttemptBaseline(
        identityAttemptId,
        botFriendCode,
        null,
      );
      this.logger.log(
        `skipping addRival for identity job=${job.id} expectedFc=${expectedFriendCode} already in fresh snapshot of bot=${botFriendCode}`,
      );
      return true;
    }

    const beforeFriendCodes = friends.map((friend) => friend.friendCode);
    await this.updateIdentityAttemptBaseline(
      identityAttemptId,
      botFriendCode,
      beforeFriendCodes,
    );
    return false;
  }

  private async loadBotFriendSnapshot(botFriendCode: string): Promise<{
    friends: Array<{ friendCode: string }> | null;
    friendsSnapshotUpdatedAt: Date | null;
  } | null> {
    try {
      const [botRow] = await this.pg.db
        .select({
          friends: botStatuses.friends,
          friendsSnapshotUpdatedAt: botStatuses.friendsSnapshotUpdatedAt,
        })
        .from(botStatuses)
        .where(eq(botStatuses.friendCode, botFriendCode))
        .limit(1);
      return botRow ?? null;
    } catch {
      return null;
    }
  }

  private async findExistingBotFriendshipSource(
    botFriendCode: string,
    targetFriendCode: string,
  ): Promise<'snapshot' | 'pool' | null> {
    if (await this.isFriendInBotSnapshot(botFriendCode, targetFriendCode)) {
      return 'snapshot';
    }
    if (!this.friendshipPool) {
      return null;
    }
    const confirmed = await this.friendshipPool
      .hasRecentlyConfirmedFriendship(
        botFriendCode,
        targetFriendCode,
        10 * 60_000,
      )
      .catch(() => false);
    return confirmed ? 'pool' : null;
  }

  private async isFriendInBotSnapshot(
    botFriendCode: string,
    friendCode: string,
  ): Promise<boolean> {
    const botRow = await this.loadBotFriendSnapshot(botFriendCode);
    return (botRow?.friends ?? []).some(
      (friend) => friend.friendCode === friendCode,
    );
  }

  private async updateIdentityAttemptBaseline(
    identityAttemptId: string,
    botFriendCode: string,
    beforeFriendCodes: string[] | null,
  ): Promise<void> {
    try {
      await this.pg.db
        .update(qrLoginAttempts)
        .set({
          botUserFriendCode: botFriendCode,
          beforeFriendCodes,
        })
        .where(eq(qrLoginAttempts.id, identityAttemptId));
    } catch {
      // Best-effort: missing delta baseline falls back to full-snapshot matching.
    }
  }

  private addRivalIdempotencyKey(
    jobId: string,
    deliveryEpoch: number,
    botFriendCode: string,
    force = false,
  ): string {
    const base = `dxnet:${jobId}:delivery:${deliveryEpoch}:bot:${botFriendCode}:add-rival`;
    return force ? `${base}:heal` : base;
  }

  private async enqueueOrReuseAddRival(
    job: JobRow,
    execution: PrepareCabinetFriendshipBody['execution'],
    botFriendCode: string,
    botCabinetUserId: number,
    targetCabinetUserId: number,
    force = false,
  ): Promise<string> {
    if (
      !force &&
      job.cabinetFriendship?.sdgbJobId &&
      job.cabinetFriendship.botFriendCode === botFriendCode
    ) {
      return job.cabinetFriendship.sdgbJobId;
    }
    const idempotencyKey = this.addRivalIdempotencyKey(
      job.id,
      execution.deliveryEpoch,
      botFriendCode,
      force,
    );
    const enqueued = await this.sdgb.enqueueAddRival(
      { botCabinetUserId, targetCabinetUserId },
      {
        idempotencyKey,
        tag: `dxnet-prepare:${job.id}`,
        priority: job.priority,
        timeoutMs: 90_000,
      },
    );
    return enqueued.id;
  }

  private async applyTerminal(
    job: JobRow,
    execution: PrepareCabinetFriendshipBody['execution'],
    terminal: SdgbJobView,
    botFriendCount: number | null,
    targetFriendCode: string | null,
  ): Promise<{ status: CabinetFriendshipStatus }> {
    const outcome = await this.classifyTerminalOutcome(
      job,
      terminal,
      botFriendCount,
      targetFriendCode,
    );

    const cfPatch = JSON.stringify({
      status: outcome.status,
      lastError: outcome.failureMessage,
      ...(terminal.status === 'completed'
        ? {
            returnCode1: outcome.returnCode1,
            returnCode2: outcome.returnCode2,
          }
        : {}),
    });
    const set: Partial<NewJobRow> = {
      cabinetFriendship:
        sql`COALESCE(${jobs.cabinetFriendship}, '{}'::jsonb) || ${cfPatch}::jsonb` as unknown as JobCabinetFriendship,
      updatedAt: new Date(),
    };
    if (outcome.status === 'failed') {
      set.status = 'failed';
      set.errorCode = outcome.errorCode;
      set.error =
        outcome.failureMessage ?? 'Cabinet friendship preparation failed';
      set.runAt = null;
    }

    const [updated] = await this.pg.db
      .update(jobs)
      .set(set)
      .where(this.executionFilter(job, execution))
      .returning();
    if (!updated) {
      throw new ConflictException({ code: 'stale_execution' });
    }
    await this.syncPoolAfterTerminal(
      job.id,
      job.botUserFriendCode,
      targetFriendCode,
      outcome.status,
    );
    return { status: outcome.status };
  }

  private async syncPoolAfterTerminal(
    jobId: string,
    botFriendCode: string | null,
    targetFriendCode: string | null,
    status: CabinetFriendshipStatus,
  ): Promise<void> {
    if (!this.friendshipPool || !botFriendCode || !targetFriendCode) {
      return;
    }
    if (status === 'ready') {
      await this.friendshipPool
        .markActive({
          botFriendCode,
          userFriendCode: targetFriendCode,
          kind: 'cabinet_temp',
        })
        .catch(() => {});
    } else if (status === 'failed') {
      await this.friendshipPool
        .markAbsentIfAdding({
          botFriendCode,
          userFriendCode: targetFriendCode,
        })
        .catch(() => {});
      await this.friendshipPool.releaseLease(jobId).catch(() => {});
    }
  }

  private async classifyTerminalOutcome(
    job: JobRow,
    terminal: SdgbJobView,
    botFriendCount: number | null,
    targetFriendCode: string | null,
  ): Promise<{
    status: CabinetFriendshipStatus;
    errorCode: DxnetJobErrorCode | null;
    failureMessage: string | null;
    returnCode1: number | null;
    returnCode2: number | null;
  }> {
    if (terminal.status === 'completed') {
      const code1 = terminal.result?.returnCode1;
      const code2 = terminal.result?.returnCode2;
      const returnCode1 = Number.isInteger(code1) ? Number(code1) : null;
      const returnCode2 = Number.isInteger(code2) ? Number(code2) : null;
      if (returnCode1 !== null && returnCode1 > 0) {
        return {
          status: 'ready',
          errorCode: null,
          failureMessage: terminal.error ?? null,
          returnCode1,
          returnCode2,
        };
      }
      if (returnCode1 === 0 && returnCode2 === 0) {
        return this.classifyZeroZeroOutcome(
          job,
          botFriendCount,
          targetFriendCode,
        );
      }
      return {
        status: 'uncertain',
        errorCode: null,
        failureMessage: terminal.error ?? null,
        returnCode1,
        returnCode2,
      };
    }

    if (
      terminal.outcomeUnknown ||
      terminal.failureClass === 'outcome_unknown' ||
      terminal.failureClass === 'invalid_response'
    ) {
      return {
        status: 'uncertain',
        errorCode: null,
        failureMessage: terminal.error ?? null,
        returnCode1: null,
        returnCode2: null,
      };
    }

    return {
      status: 'failed',
      errorCode: 'cabinet_friendship_failed',
      failureMessage: DXNET_JOB_USER_ERROR_MESSAGES.cabinet_friendship_failed,
      returnCode1: null,
      returnCode2: null,
    };
  }

  private async classifyZeroZeroOutcome(
    job: JobRow,
    botFriendCount: number | null,
    targetFriendCode: string | null,
  ): Promise<{
    status: CabinetFriendshipStatus;
    errorCode: DxnetJobErrorCode | null;
    failureMessage: string | null;
    returnCode1: number;
    returnCode2: number;
  }> {
    const dxnetPolicy = await this.upstreamCircuit?.getTrafficPolicy('dxnet');
    if (dxnetPolicy && (!dxnetPolicy.allowInteractive || dxnetPolicy.softWindow)) {
      this.logger.warn(
        `addRival returned (0, 0) during DXNet maintenance window job=${job.id} fc=${job.friendCode ?? '-'} bot=${job.botUserFriendCode ?? '-'} state=${dxnetPolicy.state} softWindow=${dxnetPolicy.softWindow}; classifying as upstream_maintenance`,
      );
      return {
        status: 'failed',
        errorCode: 'upstream_maintenance',
        failureMessage: DXNET_JOB_USER_ERROR_MESSAGES.upstream_maintenance,
        returnCode1: 0,
        returnCode2: 0,
      };
    }

    const botNearLimit =
      typeof botFriendCount === 'number' &&
      botFriendCount >= BOT_FRIEND_LIMIT_THRESHOLD;
    if (botNearLimit) {
      this.logger.warn(
        `addRival rejected job=${job.id} fc=${job.friendCode ?? '-'} bot=${job.botUserFriendCode ?? '-'} botFriends=${botFriendCount ?? 'unknown'} rc1=0 rc2=0 errorCode=cabinet_friendship_failed`,
      );
      return {
        status: 'failed',
        errorCode: 'cabinet_friendship_failed',
        failureMessage: DXNET_JOB_USER_ERROR_MESSAGES.cabinet_friendship_failed,
        returnCode1: 0,
        returnCode2: 0,
      };
    }

    const identityAttemptId = getIdentityAttemptId(job);
    if (isIdentityResolutionJob(job)) {
      // Wahlap UserFriendRegistApi returns (0, 0) both when the user's friend
      // list is full (100) and when the bot and user are already friends.
      // Continue to get_full_friend_list so already-friend users still succeed,
      // and only report cabinet_friend_limit_reached if the user is absent there.
      if (identityAttemptId && job.botUserFriendCode) {
        await this.updateIdentityAttemptBaseline(
          identityAttemptId,
          job.botUserFriendCode,
          null,
        );
      }
      this.logger.warn(
        `addRival returned (0, 0) for identity job=${job.id} bot=${job.botUserFriendCode ?? '-'} botFriends=${botFriendCount ?? 'unknown'}; continuing to friend-list verification`,
      );
      return {
        status: 'uncertain',
        errorCode: null,
        failureMessage: 'add_rival_rc_0_0',
        returnCode1: 0,
        returnCode2: 0,
      };
    }

    if (targetFriendCode && job.botUserFriendCode) {
      const knownSource = await this.findExistingBotFriendshipSource(
        job.botUserFriendCode,
        targetFriendCode,
      );
      if (knownSource) {
        this.logger.warn(
          `addRival returned (0, 0) for job=${job.id} fc=${targetFriendCode} bot=${job.botUserFriendCode} already present (${knownSource}); continuing to DXNet verification`,
        );
        return {
          status: 'uncertain',
          errorCode: null,
          failureMessage: 'add_rival_rc_0_0',
          returnCode1: 0,
          returnCode2: 0,
        };
      }
    }

    this.logger.warn(
      `addRival rejected job=${job.id} fc=${job.friendCode ?? '-'} bot=${job.botUserFriendCode ?? '-'} botFriends=${botFriendCount ?? 'unknown'} rc1=0 rc2=0 errorCode=cabinet_friend_limit_reached`,
    );
    return {
      status: 'failed',
      errorCode: 'cabinet_friend_limit_reached',
      failureMessage:
        DXNET_JOB_USER_ERROR_MESSAGES.cabinet_friend_limit_reached,
      returnCode1: 0,
      returnCode2: 0,
    };
  }

  private assertExecution(
    job: JobRow,
    execution: PrepareCabinetFriendshipBody['execution'],
  ): void {
    if (['completed', 'failed', 'canceled'].includes(job.status)) {
      throw new GoneException({ code: 'job_terminal' });
    }
    if (job.deadlineAt && job.deadlineAt.getTime() <= Date.now()) {
      throw new GoneException({ code: 'job_terminal' });
    }
    if (
      job.completionPending ||
      job.routing?.version !== 2 ||
      job.routing.deliveryEpoch !== execution.deliveryEpoch ||
      !job.execution ||
      job.execution.deliveryEpoch !== execution.deliveryEpoch ||
      job.execution.attemptsStarted !== execution.attemptsStarted ||
      job.execution.workerId !== execution.workerId
    ) {
      throw new ConflictException({ code: 'stale_execution' });
    }
  }

  private executionFilter(
    job: JobRow,
    execution: PrepareCabinetFriendshipBody['execution'],
  ): SQL {
    return and(
      eq(jobs.id, job.id),
      inArray(jobs.status, [...ACTIVE_QUEUE_STATUSES]),
      eq(jobs.completionPending, false),
      sql`(${jobs.routing}->>'deliveryEpoch')::int = ${execution.deliveryEpoch}`,
      sql`(${jobs.execution}->>'deliveryEpoch')::int = ${execution.deliveryEpoch}`,
      sql`(${jobs.execution}->>'attemptsStarted')::int = ${execution.attemptsStarted}`,
      sql`${jobs.execution}->>'workerId' = ${execution.workerId}`,
    )!;
  }
}

function getIdentityAttemptId(job: JobRow): string | null {
  return typeof job.context?.identityAttemptId === 'string'
    ? job.context.identityAttemptId
    : null;
}

function isIdentityResolutionJob(job: JobRow): boolean {
  return (
    job.jobType === 'get_full_friend_list' || getIdentityAttemptId(job) !== null
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isPreparedStatus(status: CabinetFriendshipStatus): boolean {
  return ['not_required', 'ready', 'uncertain', 'failed'].includes(status);
}
