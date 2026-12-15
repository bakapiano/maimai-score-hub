/**
 * PostgreSQL COPY formatting utilities and queue-table COPY mappers (A08, A09)
 * split out from `bulk-copy-mappers.ts` to keep each file concise.
 */
import { scrubMongoDoc } from './migration-safety';
import {
  jsonClean,
  type MongoDoc,
  sanitizePgString,
  toAutoUpdateProbeState,
  toAutoUpdateRun,
  toAutoUpdateTask,
  toJob,
  toProberExportJob,
  toProberExportState,
  toSdgbJob,
} from './transform';

/** Escapes a string value for PostgreSQL `COPY ... FROM STDIN` text format (A09). */
export function copyEsc(s: string): string {
  return sanitizePgString(s)
    .replace(/\\/g, '\\\\')
    .replace(/\t/g, '\\t')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r');
}

export function copyVal(v: unknown): string {
  if (v === null || v === undefined) {
    return '\\N';
  }
  if (v instanceof Date) {
    return Number.isNaN(v.getTime()) ? '\\N' : v.toISOString();
  }
  if (typeof v === 'boolean') {
    return v ? 't' : 'f';
  }
  if (typeof v === 'number') {
    return Number.isFinite(v) ? String(v) : '\\N';
  }
  if (Buffer.isBuffer(v)) {
    return `\\\\x${v.toString('hex')}`;
  }
  return copyEsc(String(v as string));
}

export function copyJson(v: unknown): string {
  if (v === null || v === undefined) {
    return '\\N';
  }
  return copyEsc(JSON.stringify(jsonClean(v)));
}

export function copyTextArray(arr: string[] | null | undefined): string {
  if (arr === null || arr === undefined) {
    return '\\N';
  }
  const inner = arr
    .map(
      (el) =>
        `"${sanitizePgString(String(el)).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`,
    )
    .join(',');
  return copyEsc(`{${inner}}`);
}

export function copyIntArray(arr: number[] | null | undefined): string {
  if (arr === null || arr === undefined) {
    return '\\N';
  }
  return `{${arr.map((n) => Math.trunc(n)).join(',')}}`;
}

export const QUEUE_COPY_TABLES = {
  jobs: [
    'id',
    'friend_code',
    'job_type',
    'priority',
    'routing',
    'execution',
    'cabinet_friendship',
    'deadline_at',
    'error_code',
    'completion_pending',
    'bot_user_friend_code',
    'friend_request_sent_at',
    'friend_request_wait_started_at',
    'status',
    'stage',
    'result',
    'profile',
    'error',
    'score_progress',
    'update_score_duration',
    'diffs_to_scrape',
    'music_ids',
    'score_fetch_targets',
    'fcfs_only',
    'context',
    'run_at',
    'created_at',
    'updated_at',
  ],
  sdgb_jobs: [
    'id',
    'job_type',
    'lane',
    'routing_version',
    'priority',
    'idempotency_key',
    'status',
    'stage',
    'cleanup_status',
    'cleanup_error_code',
    'cleanup_updated_at',
    'cleanup_blocked_until',
    'progress',
    'payload',
    'result',
    'result_storage',
    'result_ref',
    'result_summary',
    'error',
    'error_code',
    'executing',
    'claimed_at',
    'execution_token',
    'lease_expires_at',
    'execution_worker_id',
    'execution_membership_epoch',
    'execution_network_epoch',
    'completion_execution_hash',
    'attempt',
    'max_attempts',
    'retry_at',
    'retry_reason',
    'failure_class',
    'last_worker_id',
    'outcome_unknown',
    'requester_tag',
    'owner_user_id',
    'owner_friend_code',
    'created_at',
    'updated_at',
  ],
  prober_export_jobs: [
    'id',
    'trigger',
    'kind',
    'friend_code',
    'owner_user_id',
    'sync_id',
    'requested_score_version',
    'exported_score_version',
    'source_job_id',
    'source_task_id',
    'targets',
    'status',
    'attempts',
    'result',
    'error',
    'claimed_at',
    'claim_token',
    'completed_at',
    'created_at',
    'updated_at',
  ],
  auto_update_tasks: [
    'id',
    'type',
    'friend_code',
    'cabinet_user_id',
    'status',
    'priority',
    'run_at',
    'attempts',
    'last_error',
    'metrics',
    'created_at',
    'updated_at',
  ],
  prober_export_states: [
    'friend_code',
    'owner_user_id',
    'providers',
    'claim_token',
    'claim_until',
    'claimed_by',
    'heartbeat_at',
    'next_reconcile_at',
    'created_at',
    'updated_at',
  ],
  auto_update_probe_states: [
    'friend_code',
    'cabinet_user_id',
    'enabled',
    'tier',
    'last_rival_hash',
    'last_observed_rival_hash',
    'last_rival_probe_at',
    'next_rival_probe_at',
    'last_score_changed_at',
    'map_fingerprint',
    'map_distance_sum',
    'last_map_probe_at',
    'last_map_delta_at',
    'next_map_probe_at',
    'last_auto_update_activity_at',
    'pending_full_update_at',
    'rival_error_count',
    'map_error_count',
    'last_fcfs_update_at',
    'next_fcfs_update_at',
    'pending_fcfs_music_ids',
    'pending_fcfs_window_start',
    'pending_fcfs_window_end',
    'pending_fcfs_requested_at',
    'pending_fcfs_count',
    'fcfs_error_count',
    'backoff_until',
    'habit_multiplier',
    'load_multiplier',
    'scheduler_version',
    'created_at',
    'updated_at',
  ],
  auto_update_runs: [
    'bucket_key',
    'triggered_at',
    'ran_on',
    'status',
    'finished_at',
    'last_error',
    'total_users',
    'triggered',
    'skipped_no_change',
    'failed',
  ],
} as const;

export type QueueTableName = keyof typeof QUEUE_COPY_TABLES;

export const QUEUE_COLLECTION_MAPPERS: Record<
  QueueTableName,
  (
    doc: MongoDoc,
    scrubPii: boolean,
  ) => { table: QueueTableName; line: string[] }
> = {
  jobs: (doc, scrubPii) => {
    const r = toJob(scrubMongoDoc('jobs', doc, scrubPii));
    return {
      table: 'jobs',
      line: [
        copyVal(r.id),
        copyVal(r.friendCode),
        copyVal(r.jobType),
        copyVal(r.priority),
        copyJson(r.routing),
        copyJson(r.execution),
        copyJson(r.cabinetFriendship),
        copyVal(r.deadlineAt),
        copyVal(r.errorCode),
        copyVal(r.completionPending),
        copyVal(r.botUserFriendCode),
        copyVal(r.friendRequestSentAt),
        copyVal(r.friendRequestWaitStartedAt),
        copyVal(r.status),
        copyVal(r.stage),
        copyJson(r.result),
        copyJson(r.profile),
        copyVal(r.error),
        copyJson(r.scoreProgress),
        copyVal(r.updateScoreDuration),
        copyIntArray(r.diffsToScrape),
        copyTextArray(r.musicIds),
        copyJson(r.scoreFetchTargets),
        copyVal(r.fcfsOnly),
        copyJson(r.context),
        copyVal(r.runAt),
        copyVal(r.createdAt),
        copyVal(r.updatedAt),
      ],
    };
  },
  sdgb_jobs: (doc, scrubPii) => {
    const r = toSdgbJob(scrubMongoDoc('sdgb_jobs', doc, scrubPii));
    return {
      table: 'sdgb_jobs',
      line: [
        copyVal(r.id),
        copyVal(r.jobType),
        copyVal(r.lane),
        copyVal(r.routingVersion),
        copyVal(r.priority),
        copyVal(r.idempotencyKey),
        copyVal(r.status),
        copyVal(r.stage),
        copyVal(r.cleanupStatus),
        copyVal(r.cleanupErrorCode),
        copyVal(r.cleanupUpdatedAt),
        copyVal(r.cleanupBlockedUntil),
        copyJson(r.progress),
        copyJson(r.payload),
        copyJson(r.result),
        copyVal(r.resultStorage),
        copyVal(r.resultRef),
        copyJson(r.resultSummary),
        copyVal(r.error),
        copyVal(r.errorCode),
        copyVal(r.executing),
        copyVal(r.claimedAt),
        copyVal(r.executionToken),
        copyVal(r.leaseExpiresAt),
        copyVal(r.executionWorkerId),
        copyVal(r.executionMembershipEpoch),
        copyVal(r.executionNetworkEpoch),
        copyVal(r.completionExecutionHash),
        copyVal(r.attempt),
        copyVal(r.maxAttempts),
        copyVal(r.retryAt),
        copyVal(r.retryReason),
        copyVal(r.failureClass),
        copyVal(r.lastWorkerId),
        copyVal(r.outcomeUnknown),
        copyVal(r.requesterTag),
        copyVal(r.ownerUserId),
        copyVal(r.ownerFriendCode),
        copyVal(r.createdAt),
        copyVal(r.updatedAt),
      ],
    };
  },
  prober_export_jobs: (doc, scrubPii) => {
    const r = toProberExportJob(
      scrubMongoDoc('prober_export_jobs', doc, scrubPii),
    );
    return {
      table: 'prober_export_jobs',
      line: [
        copyVal(r.id),
        copyVal(r.trigger),
        copyVal(r.kind),
        copyVal(r.friendCode),
        copyVal(r.ownerUserId),
        copyVal(r.syncId),
        copyVal(r.requestedScoreVersion),
        copyVal(r.exportedScoreVersion),
        copyVal(r.sourceJobId),
        copyVal(r.sourceTaskId),
        copyTextArray(r.targets),
        copyVal(r.status),
        copyVal(r.attempts),
        copyJson(r.result),
        copyVal(r.error),
        copyVal(r.claimedAt),
        copyVal(r.claimToken),
        copyVal(r.completedAt),
        copyVal(r.createdAt),
        copyVal(r.updatedAt),
      ],
    };
  },
  auto_update_tasks: (doc, scrubPii) => {
    const r = toAutoUpdateTask(
      scrubMongoDoc('auto_update_tasks', doc, scrubPii),
    );
    return {
      table: 'auto_update_tasks',
      line: [
        copyVal(r.id),
        copyVal(r.type),
        copyVal(r.friendCode),
        copyVal(r.cabinetUserId),
        copyVal(r.status),
        copyVal(r.priority),
        copyVal(r.runAt),
        copyVal(r.attempts),
        copyVal(r.lastError),
        copyJson(r.metrics),
        copyVal(r.createdAt),
        copyVal(r.updatedAt),
      ],
    };
  },
  prober_export_states: (doc) => {
    const r = toProberExportState(doc);
    return {
      table: 'prober_export_states',
      line: [
        copyVal(r.friendCode),
        copyVal(r.ownerUserId),
        copyJson(r.providers),
        copyVal(r.claimToken),
        copyVal(r.claimUntil),
        copyVal(r.claimedBy),
        copyVal(r.heartbeatAt),
        copyVal(r.nextReconcileAt),
        copyVal(r.createdAt),
        copyVal(r.updatedAt),
      ],
    };
  },
  auto_update_probe_states: (doc) => {
    const r = toAutoUpdateProbeState(doc);
    return {
      table: 'auto_update_probe_states',
      line: [
        copyVal(r.friendCode),
        copyVal(r.cabinetUserId),
        copyVal(r.enabled),
        copyVal(r.tier),
        copyVal(r.lastRivalHash),
        copyVal(r.lastObservedRivalHash),
        copyVal(r.lastRivalProbeAt),
        copyVal(r.nextRivalProbeAt),
        copyVal(r.lastScoreChangedAt),
        copyVal(r.mapFingerprint),
        copyVal(r.mapDistanceSum),
        copyVal(r.lastMapProbeAt),
        copyVal(r.lastMapDeltaAt),
        copyVal(r.nextMapProbeAt),
        copyVal(r.lastAutoUpdateActivityAt),
        copyVal(r.pendingFullUpdateAt),
        copyVal(r.rivalErrorCount),
        copyVal(r.mapErrorCount),
        copyVal(r.lastFcfsUpdateAt),
        copyVal(r.nextFcfsUpdateAt),
        copyTextArray(r.pendingFcfsMusicIds),
        copyVal(r.pendingFcfsWindowStart),
        copyVal(r.pendingFcfsWindowEnd),
        copyVal(r.pendingFcfsRequestedAt),
        copyVal(r.pendingFcfsCount),
        copyVal(r.fcfsErrorCount),
        copyVal(r.backoffUntil),
        copyVal(r.habitMultiplier),
        copyVal(r.loadMultiplier),
        copyVal(r.schedulerVersion),
        copyVal(r.createdAt),
        copyVal(r.updatedAt),
      ],
    };
  },
  auto_update_runs: (doc) => {
    const r = toAutoUpdateRun(doc);
    return {
      table: 'auto_update_runs',
      line: [
        copyVal(r.bucketKey),
        copyVal(r.triggeredAt),
        copyVal(r.ranOn),
        copyVal(r.status),
        copyVal(r.finishedAt),
        copyVal(r.lastError),
        copyVal(r.totalUsers),
        copyVal(r.triggered),
        copyVal(r.skippedNoChange),
        copyVal(r.failed),
      ],
    };
  },
};
