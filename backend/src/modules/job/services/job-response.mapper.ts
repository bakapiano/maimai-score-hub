import { getJobTypePriority } from '@maimai-score-hub/shared';

import { formatDxnetJobUserError } from '../../../common/errors/user-error-messages';
import type { JobRow } from '../../../common/pg/schema';
import type { JobResponse, WorkerJobResponse } from '../job.types';

function toIsoString(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : value;
}

// Nullish defaults are field serialization, not control-flow branches.
// eslint-disable-next-line complexity
export function toJobResponse(job: JobRow): JobResponse {
  if (!job.friendCode) {
    throw new Error(`Internal DXNet job ${job.id} has no public friendCode`);
  }
  return {
    id: job.id,
    friendCode: job.friendCode,
    jobType: job.jobType ?? 'send_friend_request',
    priority: job.priority ?? getJobTypePriority(job.jobType),
    botUserFriendCode: job.botUserFriendCode ?? null,
    friendRequestSentAt: job.friendRequestSentAt ?? null,
    friendRequestWaitStartedAt: job.friendRequestWaitStartedAt ?? null,
    status: job.status,
    stage: job.stage,
    profile: job.profile ?? undefined,
    scoreProgress: job.scoreProgress ?? null,
    updateScoreDuration: job.updateScoreDuration ?? null,
    diffsToScrape: job.diffsToScrape ?? null,
    musicIds: job.musicIds ?? null,
    scoreFetchTargets: job.scoreFetchTargets ?? null,
    fcfsOnly: job.fcfsOnly ?? false,
    context: job.context ?? null,
    runAt: job.runAt?.toISOString() ?? null,
    deadlineAt: job.deadlineAt?.toISOString() ?? null,
    cabinetFriendshipStatus: job.cabinetFriendship?.status ?? 'not_required',
    errorCode: job.errorCode ?? null,
    error: formatDxnetJobUserError(job.errorCode, job.error),
    createdAt: job.createdAt.toISOString(),
    updatedAt: job.updatedAt.toISOString(),
  };
}

// Nullish defaults are field serialization, not control-flow branches.
// eslint-disable-next-line complexity
export function toWorkerJobResponse(job: JobRow): WorkerJobResponse {
  const base = {
    id: job.id,
    friendCode: job.friendCode ?? null,
    jobType: job.jobType ?? 'send_friend_request',
    priority: job.priority ?? getJobTypePriority(job.jobType),
    botUserFriendCode: job.botUserFriendCode ?? null,
    friendRequestSentAt: job.friendRequestSentAt ?? null,
    friendRequestWaitStartedAt: job.friendRequestWaitStartedAt ?? null,
    status: job.status,
    stage: job.stage,
    profile: job.profile ?? undefined,
    result: job.result,
    scoreProgress: job.scoreProgress ?? null,
    updateScoreDuration: job.updateScoreDuration ?? null,
    diffsToScrape: job.diffsToScrape ?? null,
    musicIds: job.musicIds ?? null,
    scoreFetchTargets: job.scoreFetchTargets ?? null,
    fcfsOnly: job.fcfsOnly ?? false,
    context: job.context ?? null,
    runAt: job.runAt?.toISOString() ?? null,
    deadlineAt: job.deadlineAt?.toISOString() ?? null,
    cabinetFriendshipStatus: job.cabinetFriendship?.status ?? 'not_required',
    errorCode: job.errorCode ?? null,
    error: job.error ?? null,
    routing: job.routing ?? null,
    execution: job.execution
      ? {
          ...job.execution,
          startedAt: toIsoString(job.execution.startedAt),
        }
      : null,
    createdAt: job.createdAt.toISOString(),
    updatedAt: job.updatedAt.toISOString(),
  } satisfies WorkerJobResponse;
  return base;
}
