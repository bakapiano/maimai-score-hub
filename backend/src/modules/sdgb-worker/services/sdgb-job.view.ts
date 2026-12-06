import {
  type SdgbFailureClass,
  type SdgbJobEntity,
  type SdgbJobStage,
  type SdgbJobStatus,
  type SdgbJobType,
  type SdgbSessionCleanupStatus,
  type SdgbWorkerLane as StoredSdgbWorkerLane,
} from '../schemas/sdgb-job.schema';

export interface SdgbJobView {
  id: string;
  jobType: SdgbJobType;
  lane: StoredSdgbWorkerLane;
  routingVersion: number;
  priority: number;
  idempotencyKey: string | null;
  status: SdgbJobStatus;
  stage: SdgbJobStage | null;
  cleanupStatus: SdgbSessionCleanupStatus;
  cleanupErrorCode: string | null;
  cleanupUpdatedAt: string | null;
  cleanupBlockedUntil: string | null;
  progress: { detailsFetched: number } | null;
  payload: Record<string, unknown>;
  result: Record<string, unknown> | null;
  resultStorage?: 'inline' | 'redis' | null;
  resultRef?: string | null;
  resultSummary?: Record<string, unknown> | null;
  error: string | null;
  errorCode: string | null;
  executionToken: string | null;
  executionWorkerId: string | null;
  executionMembershipEpoch: number | null;
  executionNetworkEpoch: number | null;
  attempt: number;
  maxAttempts: number;
  retryAt: string | null;
  retryReason: string | null;
  failureClass: SdgbFailureClass | null;
  lastWorkerId: string | null;
  outcomeUnknown: boolean;
  requesterTag: string | null;
  createdAt: string;
  updatedAt: string;
}

export function toSdgbJobView(
  doc: SdgbJobEntity,
  redactSensitive = false,
): SdgbJobView {
  return {
    id: doc.id,
    jobType: doc.jobType,
    lane:
      doc.lane ??
      (doc.jobType === 'get_rival_hash' || doc.jobType === 'get_user_map'
        ? 'probe'
        : 'interactive'),
    routingVersion: doc.routingVersion ?? 2,
    priority: doc.priority ?? 0,
    idempotencyKey: doc.idempotencyKey ?? null,
    status: doc.status,
    stage: doc.stage ?? null,
    ...cleanupView(doc),
    progress: doc.progress ?? null,
    payload: payloadView(doc, redactSensitive),
    result: doc.result ?? null,
    resultStorage: doc.resultStorage ?? null,
    resultRef: doc.resultRef ?? null,
    resultSummary: doc.resultSummary ?? null,
    error: doc.error ?? null,
    errorCode: doc.errorCode ?? null,
    ...executionView(doc),
    ...retryView(doc),
    requesterTag: doc.requesterTag ?? null,
    createdAt: doc.createdAt.toISOString(),
    updatedAt: doc.updatedAt.toISOString(),
  };
}

export function sdgbTimelineEventName(status: SdgbJobStatus): string {
  if (status === 'processing') {
    return 'picked';
  }
  return status === 'completed' || status === 'failed'
    ? status
    : 'status_changed';
}

function payloadView(
  doc: SdgbJobEntity,
  redactSensitive: boolean,
): Record<string, unknown> {
  const payload = { ...(doc.payload ?? {}) };
  if (redactSensitive && doc.jobType === 'get_music_score') {
    if ('qrCode' in payload) {
      payload.qrCode = '[REDACTED]';
    }
    if ('expectedCabinetUserId' in payload) {
      payload.expectedCabinetUserId = '[REDACTED]';
    }
  }
  return payload;
}

function cleanupView(doc: SdgbJobEntity) {
  return {
    cleanupStatus: doc.cleanupStatus ?? ('not_required' as const),
    cleanupErrorCode: doc.cleanupErrorCode ?? null,
    cleanupUpdatedAt: doc.cleanupUpdatedAt?.toISOString() ?? null,
    cleanupBlockedUntil: doc.cleanupBlockedUntil?.toISOString() ?? null,
  };
}

function executionView(doc: SdgbJobEntity) {
  return {
    executionToken: doc.executionToken ?? null,
    executionWorkerId: doc.executionWorkerId ?? null,
    executionMembershipEpoch: doc.executionMembershipEpoch ?? null,
    executionNetworkEpoch: doc.executionNetworkEpoch ?? null,
  };
}

function retryView(doc: SdgbJobEntity) {
  return {
    attempt: doc.attempt ?? 0,
    maxAttempts: doc.maxAttempts ?? 1,
    retryAt: doc.retryAt?.toISOString() ?? null,
    retryReason: doc.retryReason ?? null,
    failureClass: doc.failureClass ?? null,
    lastWorkerId: doc.lastWorkerId ?? null,
    outcomeUnknown: doc.outcomeUnknown ?? false,
  };
}
