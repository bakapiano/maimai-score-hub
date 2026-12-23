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
} from '@nestjs/common';
import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';

import { DXNET_JOB_USER_ERROR_MESSAGES } from '../../../common/errors/user-error-messages';
import { PgService } from '../../../common/pg/pg.service';
import {
  ACTIVE_QUEUE_STATUSES,
  botStatuses,
  jobs,
  qrLoginAttempts,
  type JobCabinetFriendship,
  type JobRow,
  type NewJobRow,
} from '../../../common/pg/schema';
import { BotStatusService } from '../../bots/services/bot-status.service';
import { SdgbJobDispatcher } from '../../sdgb-worker/services/sdgb-job.dispatcher';
import type { SdgbJobView } from '../../sdgb-worker/services/sdgb-job.view';
import { DxnetBotAssignmentBusyException } from '../dxnet-job.exceptions';
import { JobFriendshipService } from './job-friendship.service';

const BOT_FRIEND_LIMIT_THRESHOLD = 95;

@Injectable()
export class DxnetCabinetPreparationService {
  private readonly logger = new Logger(DxnetCabinetPreparationService.name);

  constructor(
    private readonly pg: PgService,
    private readonly friendship: JobFriendshipService,
    private readonly bots: BotStatusService,
    private readonly sdgb: SdgbJobDispatcher,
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
    let job: JobRow = initialJob;
    this.assertExecution(job, body.execution);
    const currentStatus = job.cabinetFriendship?.status ?? 'not_required';
    if (isPreparedStatus(currentStatus)) {
      return { status: currentStatus };
    }

    const botFriendCode = job.botUserFriendCode;
    if (!botFriendCode) {
      throw new ConflictException({ code: 'invalid_route' });
    }
    const [targetCabinetUserId, bot] = await Promise.all([
      this.resolveTargetCabinetUserId(job),
      this.bots.getByFriendCode(botFriendCode),
    ]);
    if (targetCabinetUserId === null || bot?.cabinetUserId === null || !bot) {
      throw new ConflictException({
        code: 'bot_ineligible',
        reason: 'cabinet_binding',
      });
    }

    try {
      await this.recordPreAddRivalSnapshotForIdentityAttempt(
        job,
        botFriendCode,
      );
      const idempotencyKey = this.addRivalIdempotencyKey(
        job.id,
        body.execution.deliveryEpoch,
        botFriendCode,
      );
      const sdgbJobId = await this.enqueueOrReuseAddRival(
        job,
        body.execution,
        botFriendCode,
        bot.cabinetUserId,
        targetCabinetUserId,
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
        .where(this.executionFilter(job, body.execution))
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
        body.execution,
        terminal,
        bot.friendCount ?? null,
      );
    } catch (error) {
      if (
        error instanceof ConflictException ||
        error instanceof GoneException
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
        .where(this.executionFilter(job, body.execution));
      throw new DxnetBotAssignmentBusyException(
        'Cabinet prerequisite is temporarily unavailable',
      );
    }
  }

  private async resolveTargetCabinetUserId(
    job: JobRow,
  ): Promise<number | null> {
    const identityAttemptId =
      typeof job.context?.identityAttemptId === 'string'
        ? job.context.identityAttemptId
        : null;
    if (identityAttemptId) {
      const [attempt] = await this.pg.db
        .select({ cabinetUserId: qrLoginAttempts.cabinetUserId })
        .from(qrLoginAttempts)
        .where(eq(qrLoginAttempts.id, identityAttemptId))
        .limit(1);
      return attempt?.cabinetUserId ?? null;
    }
    return job.friendCode
      ? this.friendship.getTargetCabinetUserId(job.friendCode)
      : null;
  }

  private async recordPreAddRivalSnapshotForIdentityAttempt(
    job: JobRow,
    botFriendCode: string,
  ): Promise<void> {
    const identityAttemptId =
      typeof job.context?.identityAttemptId === 'string'
        ? job.context.identityAttemptId
        : null;
    if (!identityAttemptId) {
      return;
    }
    if (
      job.cabinetFriendship?.sdgbJobId &&
      job.cabinetFriendship.botFriendCode === botFriendCode
    ) {
      return;
    }
    try {
      const [botRow] = await this.pg.db
        .select({
          friends: botStatuses.friends,
          friendsSnapshotUpdatedAt: botStatuses.friendsSnapshotUpdatedAt,
        })
        .from(botStatuses)
        .where(eq(botStatuses.friendCode, botFriendCode))
        .limit(1);
      if (!botRow?.friendsSnapshotUpdatedAt) {
        return;
      }
      const beforeFriendCodes = (botRow.friends ?? []).map(
        (friend) => friend.friendCode,
      );
      await this.pg.db
        .update(qrLoginAttempts)
        .set({
          botUserFriendCode: botFriendCode,
          beforeFriendCodes,
        })
        .where(eq(qrLoginAttempts.id, identityAttemptId));
    } catch {
      // Best-effort: missing pre-addRival delta baseline falls back to full-snapshot matching.
    }
  }

  private addRivalIdempotencyKey(
    jobId: string,
    deliveryEpoch: number,
    botFriendCode: string,
  ): string {
    return `dxnet:${jobId}:delivery:${deliveryEpoch}:bot:${botFriendCode}:add-rival`;
  }

  private async enqueueOrReuseAddRival(
    job: JobRow,
    execution: PrepareCabinetFriendshipBody['execution'],
    botFriendCode: string,
    botCabinetUserId: number,
    targetCabinetUserId: number,
  ): Promise<string> {
    if (
      job.cabinetFriendship?.sdgbJobId &&
      job.cabinetFriendship.botFriendCode === botFriendCode
    ) {
      return job.cabinetFriendship.sdgbJobId;
    }
    const idempotencyKey = this.addRivalIdempotencyKey(
      job.id,
      execution.deliveryEpoch,
      botFriendCode,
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
  ): Promise<{ status: CabinetFriendshipStatus }> {
    let status: CabinetFriendshipStatus;
    let errorCode: DxnetJobErrorCode | null = null;
    let failureMessage: string | null = terminal.error ?? null;
    let returnCode1: number | null = null;
    let returnCode2: number | null = null;

    if (terminal.status === 'completed') {
      const code1 = terminal.result?.returnCode1;
      const code2 = terminal.result?.returnCode2;
      returnCode1 = Number.isInteger(code1) ? Number(code1) : null;
      returnCode2 = Number.isInteger(code2) ? Number(code2) : null;

      if (returnCode1 !== null && returnCode1 > 0) {
        status = 'ready';
      } else if (returnCode1 === 0 && returnCode2 === 0) {
        const botNearLimit =
          typeof botFriendCount === 'number' &&
          botFriendCount >= BOT_FRIEND_LIMIT_THRESHOLD;
        status = 'failed';
        if (botNearLimit) {
          errorCode = 'cabinet_friendship_failed';
          failureMessage =
            DXNET_JOB_USER_ERROR_MESSAGES.cabinet_friendship_failed;
        } else {
          errorCode = 'cabinet_friend_limit_reached';
          failureMessage =
            DXNET_JOB_USER_ERROR_MESSAGES.cabinet_friend_limit_reached;
        }
        this.logger.warn(
          `addRival rejected job=${job.id} fc=${job.friendCode ?? '-'} bot=${job.botUserFriendCode ?? '-'} botFriends=${botFriendCount ?? 'unknown'} rc1=${returnCode1} rc2=${returnCode2} errorCode=${errorCode}`,
        );
      } else {
        status = 'uncertain';
      }
    } else if (
      terminal.outcomeUnknown ||
      terminal.failureClass === 'outcome_unknown' ||
      terminal.failureClass === 'invalid_response'
    ) {
      status = 'uncertain';
    } else {
      status = 'failed';
      errorCode = 'cabinet_friendship_failed';
      failureMessage = DXNET_JOB_USER_ERROR_MESSAGES.cabinet_friendship_failed;
    }

    const cfPatch = JSON.stringify({
      status,
      lastError: failureMessage,
      ...(terminal.status === 'completed' ? { returnCode1, returnCode2 } : {}),
    });
    const set: Partial<NewJobRow> = {
      cabinetFriendship:
        sql`COALESCE(${jobs.cabinetFriendship}, '{}'::jsonb) || ${cfPatch}::jsonb` as unknown as JobCabinetFriendship,
      updatedAt: new Date(),
    };
    if (status === 'failed') {
      set.status = 'failed';
      set.errorCode = errorCode;
      set.error = failureMessage ?? 'Cabinet friendship preparation failed';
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
    return { status };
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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isPreparedStatus(status: CabinetFriendshipStatus): boolean {
  return ['not_required', 'ready', 'uncertain', 'failed'].includes(status);
}
