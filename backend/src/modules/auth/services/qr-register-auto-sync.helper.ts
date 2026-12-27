import type { Logger } from '@nestjs/common';

import type { JobService } from '../../job/services/job.service';
import type { SdgbJobDispatcher } from '../../sdgb-worker/services/sdgb-job.dispatcher';
import type { SyncService } from '../../sync/services/sync.service';

const QR_REGISTER_RIVAL_TIMEOUT_MS = 12_000;

export interface QrRegisterAutoSyncDeps {
  sdgb: SdgbJobDispatcher;
  jobs: JobService;
  syncs?: SyncService;
  logger: Logger;
}

export interface QrRegisterAutoSyncInput {
  attemptId: string;
  friendCode: string;
  cabinetUserId: number;
  ownerUserId: string;
  botUserFriendCode: string | null;
}

export async function shouldTriggerQrRegisterAutoSync(
  created: boolean,
  friendCode: string,
  syncs: SyncService | undefined,
  logger: Logger,
): Promise<boolean> {
  if (created) {
    return true;
  }
  if (!syncs || typeof syncs.hasSync !== 'function') {
    return false;
  }
  try {
    return !(await syncs.hasSync(friendCode));
  } catch (err) {
    logger.warn(
      `Failed to check existing sync state for friendCode=${friendCode}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return false;
  }
}

export async function runQrRegisterInitialAutoSync(
  deps: QrRegisterAutoSyncDeps,
  input: QrRegisterAutoSyncInput,
): Promise<{
  rival: { ok: boolean; scoreCount: number; error?: string };
  dxnet: { ok: boolean; jobId?: string; skipped?: boolean; error?: string };
}> {
  const [rival, dxnet] = await Promise.all([
    runQrRegisterRivalSync(deps, input),
    runQrRegisterDxnetSync(deps, input),
  ]);
  deps.logger.log(
    `QR-register initial auto-sync attemptId=${input.attemptId} friendCode=${input.friendCode} cabinetUid=${input.cabinetUserId} rivalOk=${rival.ok} rivalScores=${rival.scoreCount}${rival.error ? ` rivalError=${rival.error}` : ''} dxnetOk=${dxnet.ok}${dxnet.jobId ? ` dxnetJobId=${dxnet.jobId}` : ''}${dxnet.skipped ? ' dxnetSkipped=true' : ''}${dxnet.error ? ` dxnetError=${dxnet.error}` : ''}`,
  );
  return { rival, dxnet };
}

async function runQrRegisterRivalSync(
  deps: QrRegisterAutoSyncDeps,
  input: QrRegisterAutoSyncInput,
): Promise<{ ok: boolean; scoreCount: number; error?: string }> {
  if (
    !deps.syncs ||
    typeof deps.syncs.createFromRivalMusic !== 'function' ||
    typeof deps.sdgb?.getRivalHash !== 'function'
  ) {
    return { ok: false, scoreCount: 0, error: 'rival_sync_unavailable' };
  }
  try {
    const rival = await deps.sdgb.getRivalHash(
      { cabinetUserId: input.cabinetUserId },
      {
        tag: `qr-register-rival:${input.friendCode}`,
        timeoutMs: QR_REGISTER_RIVAL_TIMEOUT_MS,
        idempotencyKey: `qr-register-rival:${input.attemptId}`,
      },
    );
    const music = Array.isArray(rival?.music) ? rival.music : [];
    if (!music.length) {
      return { ok: true, scoreCount: 0 };
    }
    const sync = await deps.syncs.createFromRivalMusic(
      {
        friendCode: input.friendCode,
        sourceId: `qr-register-rival:${input.attemptId}`,
        music,
        ownerUserId: input.ownerUserId,
      },
      { ownerUserId: input.ownerUserId },
    );
    return {
      ok: true,
      scoreCount: Array.isArray(sync?.scores) ? sync.scores.length : 0,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    deps.logger.warn(
      `QR-register rival sync failed (continuing with DXNet half) attemptId=${input.attemptId} friendCode=${input.friendCode}: ${message}`,
    );
    return { ok: false, scoreCount: 0, error: message };
  }
}

async function runQrRegisterDxnetSync(
  deps: QrRegisterAutoSyncDeps,
  input: QrRegisterAutoSyncInput,
): Promise<{ ok: boolean; jobId?: string; skipped?: boolean; error?: string }> {
  if (typeof deps.jobs?.create !== 'function') {
    return { ok: false, error: 'job_service_unavailable' };
  }
  try {
    const active =
      typeof deps.jobs.getActiveUpdateScoreByFriendCode === 'function'
        ? await deps.jobs.getActiveUpdateScoreByFriendCode(input.friendCode)
        : null;
    if (active) {
      return { ok: true, jobId: active.id, skipped: true };
    }
    const created = await deps.jobs.create({
      friendCode: input.friendCode,
      jobType: 'update_score',
      source: 'user_sync',
      ...(input.botUserFriendCode
        ? { botUserFriendCode: input.botUserFriendCode }
        : {}),
      expectedCabinetUserId: input.cabinetUserId,
      cancelActiveJobs: false,
      context: {
        ownerUserId: input.ownerUserId,
        trigger: 'qr_register_auto_sync',
        qrAttemptId: input.attemptId,
        temporaryCabinetFriendship: true,
      },
    });
    return { ok: true, jobId: created.jobId };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    deps.logger.warn(
      `QR-register DXNet sync enqueue failed (continuing with rival half) attemptId=${input.attemptId} friendCode=${input.friendCode}: ${message}`,
    );
    return { ok: false, error: message };
  }
}
