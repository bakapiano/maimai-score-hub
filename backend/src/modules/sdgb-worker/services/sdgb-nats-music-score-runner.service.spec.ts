import { PgDialect } from 'drizzle-orm/pg-core';

import type { SdgbJobEntity } from '../sdgb-job.types';
import { SdgbNatsTimeoutError } from './sdgb-nats-client.service';
import {
  SdgbMusicScorePersistError,
  SdgbNatsMusicScoreRunnerService,
} from './sdgb-nats-music-score-runner.service';
import { SdgbNatsRpcError } from './sdgb-nats-rpc.service';

function setupRunner(options?: {
  selectRows?: unknown[];
  selectQueue?: unknown[][];
  updateReturningQueue?: unknown[][];
}) {
  const updateSets: Array<Record<string, unknown>> = [];
  const updateWheres: unknown[] = [];
  const selectFields: Array<Record<string, unknown> | undefined> = [];
  const selectWheres: unknown[] = [];
  const selectQueue = options?.selectQueue
    ? [...options.selectQueue]
    : options?.selectRows
      ? [options.selectRows, []]
      : [[], []];
  const updateReturningQueue = [...(options?.updateReturningQueue ?? [])];
  const db = {
    select: jest.fn((fields?: Record<string, unknown>) => {
      selectFields.push(fields);
      const builder: Record<string, jest.Mock> = {
        from: jest.fn(() => builder),
        where: jest.fn((pred: unknown) => {
          selectWheres.push(pred);
          return builder;
        }),
        orderBy: jest.fn(() => builder),
        limit: jest.fn(() => Promise.resolve(selectQueue.shift() ?? [])),
      };
      return builder;
    }),
    update: jest.fn(() => {
      const builder: {
        set: jest.Mock;
        where: jest.Mock;
        returning: jest.Mock;
        catch: jest.Mock;
      } & PromiseLike<unknown[]> = {
        set: jest.fn((patch: Record<string, unknown>) => {
          updateSets.push(patch);
          return builder;
        }),
        where: jest.fn((pred: unknown) => {
          updateWheres.push(pred);
          return builder;
        }),
        returning: jest.fn(() => {
          const next = updateReturningQueue.shift();
          return Promise.resolve(next ?? [{ id: 'ms-job-1' }]);
        }),
        catch: jest.fn(() => Promise.resolve([])),
        then: (
          onfulfilled?: ((value: unknown[]) => unknown) | null,
          onrejected?: ((reason: unknown) => unknown) | null,
        ) => Promise.resolve<unknown[]>([]).then(onfulfilled, onrejected),
      } as never;
      return builder;
    }),
  };
  const pg = { db };
  const natsRpc = {
    isEnabled: jest.fn().mockReturnValue(true),
    executeGetMusicScore: jest.fn(),
    cleanupSession: jest.fn(),
  };
  const observability = {
    recordJobTimelineEvent: jest.fn(),
  };
  const runner = new SdgbNatsMusicScoreRunnerService(
    pg as never,
    natsRpc as never,
    observability as never,
  );
  const baseDoc = {
    id: 'ms-job-1',
    jobType: 'get_music_score',
    payload: { qrCode: 'SGWCMAID-1', expectedCabinetUserId: 12345 },
    ownerUserId: 'user-1',
    ownerFriendCode: '11112222',
    createdAt: new Date(Date.now() - 1000),
    updatedAt: new Date(),
  } as unknown as SdgbJobEntity;
  return {
    runner,
    db,
    selectFields,
    selectWheres,
    updateSets,
    updateWheres,
    natsRpc,
    observability,
    baseDoc,
  };
}

describe('SdgbNatsMusicScoreRunnerService execution', () => {
  it('tracks progress events, persists scores after cleanup succeeds, and clears qrCode', async () => {
    const { runner, updateSets, natsRpc, observability, baseDoc } =
      setupRunner();
    const persister = jest
      .fn()
      .mockResolvedValue({ syncId: 'sync-1', scoreCount: 321 });
    runner.registerPersister(persister);

    natsRpc.executeGetMusicScore.mockImplementation(
      async (input: { onProgress?: (ev: unknown) => Promise<void> }) => {
        await input.onProgress?.({
          jobId: 'ms-job-1',
          stage: 'get_music',
          cleanupStatus: 'pending',
          cleanupErrorCode: null,
          cleanupBlockedUntil: null,
          detailsFetched: 120,
          workerMeta: {
            workerId: 'azure-1',
            workerClass: 'stable',
            networkEpoch: 1,
            publicIp: '1.2.3.4',
          },
        });
        return {
          jobId: 'ms-job-1',
          cabinetUserId: 12345,
          musicDetails: [],
          detailsCount: 321,
          cleanupStatus: 'succeeded',
          cleanupErrorCode: null,
          cleanupBlockedUntil: null,
          workerMeta: {
            workerId: 'azure-1',
            workerClass: 'stable',
            networkEpoch: 1,
            publicIp: '1.2.3.4',
          },
        };
      },
    );

    await runner.startExecution(baseDoc);

    expect(persister).toHaveBeenCalledWith(
      baseDoc,
      {
        cabinetUserId: 12345,
        musicDetails: [],
      },
      expect.objectContaining({
        executionToken: expect.any(String) as unknown,
        lockExecutionInTx: expect.any(Function) as unknown,
        markCompletedInTx: expect.any(Function) as unknown,
      }),
    );
    expect(updateSets[1]).toMatchObject({
      stage: 'get_music',
      cleanupStatus: 'pending',
      progress: { detailsFetched: 120 },
      executionWorkerId: 'azure-1',
    });
    expect(updateSets.at(-1)).toMatchObject({
      status: 'completed',
      stage: 'persist',
      result: { syncId: 'sync-1', scoreCount: 321 },
      lastWorkerId: 'azure-1',
    });
    expect(updateSets.at(-1)).toHaveProperty('payload');
    expect(observability.recordJobTimelineEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        jobId: 'ms-job-1',
        toStatus: 'completed',
      }),
    );
  });
});

describe('SdgbNatsMusicScoreRunnerService cleanup guards', () => {
  it('refuses to persist scores if cleanupStatus is not succeeded', async () => {
    const { runner, updateSets, natsRpc, baseDoc } = setupRunner();
    const persister = jest.fn();
    runner.registerPersister(persister);

    natsRpc.executeGetMusicScore.mockResolvedValue({
      jobId: 'ms-job-1',
      cabinetUserId: 12345,
      musicDetails: [],
      detailsCount: 10,
      cleanupStatus: 'unconfirmed',
      cleanupErrorCode: 'LOGOUT_TIMEOUT',
      cleanupBlockedUntil: new Date(Date.now() + 60_000),
    });

    await runner.startExecution(baseDoc);

    expect(persister).not.toHaveBeenCalled();
    expect(updateSets.at(-1)).toMatchObject({
      status: 'failed',
      errorCode: 'LOGOUT_TIMEOUT',
      cleanupStatus: 'unconfirmed',
    });
    expect(updateSets.at(-1)).toHaveProperty('payload');
  });

  it('updates cleanup status on crash-recovery cleanupSession fallback', async () => {
    const { runner, updateSets, natsRpc } = setupRunner();
    natsRpc.cleanupSession.mockResolvedValue({
      jobId: 'ms-job-1',
      cleaned: true,
      verifiedLoggedOut: true,
      cleanupStatus: 'succeeded',
      cleanupErrorCode: null,
      cleanupBlockedUntil: null,
      workerMeta: {
        workerId: '101-recoverable',
        workerClass: 'recoverable',
        networkEpoch: 2,
        publicIp: '',
      },
    });

    const res = await runner.cleanupSession({
      jobId: 'ms-job-1',
      workerId: 'azure-1',
      cabinetUserId: 12345,
    });
    expect(res.cleanupStatus).toBe('succeeded');
    expect(updateSets[0]).toMatchObject({
      cleanupStatus: 'succeeded',
      lastWorkerId: '101-recoverable',
    });
  });
});

describe('SdgbNatsMusicScoreRunnerService lease & durable recovery (C2)', () => {
  it('claims with executionToken + leaseExpiresAt and catches initial claim errors cleanly', async () => {
    const { runner, db, natsRpc, baseDoc } = setupRunner();
    db.update.mockImplementationOnce(() => {
      throw new Error('pg connection reset');
    });

    await expect(runner.startExecution(baseDoc)).resolves.toBeUndefined();
    expect(natsRpc.executeGetMusicScore).not.toHaveBeenCalled();
  });

  it('recovers expired queued jobs within QR validity and fails stale queued jobs', async () => {
    const now = new Date('2026-12-10T01:00:00.000Z');
    const freshQueued = {
      id: 'q-fresh',
      status: 'queued',
      payload: { qrCode: 'SGWCMAID-FRESH', expectedCabinetUserId: 123 },
      createdAt: new Date(now.getTime() - 30_000),
      updatedAt: new Date(now.getTime() - 30_000),
      leaseExpiresAt: new Date(now.getTime() - 1_000),
    };
    const expiredQueued = {
      id: 'q-expired',
      status: 'queued',
      payload: { qrCode: 'SGWCMAID-OLD', expectedCabinetUserId: 123 },
      createdAt: new Date(now.getTime() - 5 * 60_000),
      updatedAt: new Date(now.getTime() - 5 * 60_000),
      leaseExpiresAt: new Date(now.getTime() - 1_000),
    };
    const { runner, updateSets } = setupRunner({
      selectRows: [freshQueued, expiredQueued],
    });
    const startSpy = jest
      .spyOn(runner, 'startExecution')
      .mockResolvedValue(undefined);

    const summary = await runner.recoverExpiredJobs(now);

    expect(summary).toEqual({
      recoveredQueued: 2,
      recoveredProcessing: 0,
      recoveredFailedCleanup: 0,
    });
    expect(startSpy).toHaveBeenCalledWith(freshQueued);
    expect(updateSets[0]).toMatchObject({
      status: 'failed',
      errorCode: 'QR_EXECUTION_ABANDONED',
      leaseExpiresAt: null,
      cleanupStatus: 'not_required',
    });
  });

  it('recovers expired processing jobs via session cleanup and bounded failure', async () => {
    const now = new Date('2026-12-10T01:00:00.000Z');
    const stuckProcessing = {
      id: 'proc-stuck',
      status: 'processing',
      stage: 'get_music',
      cleanupStatus: 'pending',
      cleanupErrorCode: null,
      cleanupBlockedUntil: null,
      executionWorkerId: 'azure-1',
      lastWorkerId: 'azure-1',
      payload: { expectedCabinetUserId: 12345 },
      createdAt: new Date(now.getTime() - 4 * 60_000),
      updatedAt: new Date(now.getTime() - 2 * 60_000),
      leaseExpiresAt: new Date(now.getTime() - 5_000),
    };
    const { runner, updateSets, natsRpc } = setupRunner({
      selectRows: [stuckProcessing],
      updateReturningQueue: [[stuckProcessing], [{ id: 'proc-stuck' }]],
    });
    natsRpc.cleanupSession.mockRejectedValueOnce(new Error('nats offline'));

    const summary = await runner.recoverExpiredJobs(now);

    expect(summary).toEqual({
      recoveredQueued: 0,
      recoveredProcessing: 1,
      recoveredFailedCleanup: 0,
    });
    expect(natsRpc.cleanupSession).toHaveBeenCalledWith(
      expect.objectContaining({
        jobId: 'proc-stuck',
        workerId: 'azure-1',
        cabinetUserId: 12345,
      }),
    );
    expect(updateSets[0]).toMatchObject({
      executionToken: expect.any(String) as unknown,
      stage: 'cleanup',
    });
    expect(
      new PgDialect().sqlToQuery(updateSets[0].leaseExpiresAt as never).sql,
    ).toContain("clock_timestamp() + interval '90 seconds'");
    expect(updateSets[1]).toMatchObject({
      status: 'failed',
      errorCode: 'BACKEND_EXECUTION_LOST',
      cleanupStatus: 'unconfirmed',
      cleanupErrorCode: 'RECOVERY_CLEANUP_FAILED',
      cleanupBlockedUntil: expect.any(Date) as unknown,
      leaseExpiresAt: null,
      outcomeUnknown: true,
    });
  });
});

describe('SdgbNatsMusicScoreRunnerService Round 2 hardening (C-R2-01..03, C-R2-07)', () => {
  it('resolves pending cleanup on RPC error before marking failed (C-R2-01)', async () => {
    const pendingRow = {
      id: 'ms-job-1',
      status: 'processing',
      stage: 'get_music',
      cleanupStatus: 'pending',
      cleanupErrorCode: null,
      cleanupBlockedUntil: null,
      executionWorkerId: 'azure-1',
      lastWorkerId: 'azure-1',
      payload: { expectedCabinetUserId: 12345 },
      createdAt: new Date(),
    };
    const { runner, updateSets, natsRpc, baseDoc } = setupRunner({
      selectQueue: [[pendingRow]],
    });
    natsRpc.executeGetMusicScore.mockRejectedValueOnce(
      new SdgbNatsRpcError({
        code: 'NATS_TIMEOUT',
        message: 'request timed out',
        failureClass: 'timeout',
        outcomeUnknown: true,
      }),
    );
    natsRpc.cleanupSession.mockResolvedValueOnce({
      jobId: 'ms-job-1',
      cleaned: true,
      verifiedLoggedOut: true,
      cleanupStatus: 'succeeded',
      cleanupErrorCode: null,
      cleanupBlockedUntil: null,
    });

    await runner.startExecution(baseDoc);

    expect(natsRpc.cleanupSession).toHaveBeenCalledTimes(1);
    expect(updateSets.at(-1)).toMatchObject({
      status: 'failed',
      cleanupStatus: 'succeeded',
      errorCode: 'NATS_TIMEOUT',
      leaseExpiresAt: null,
    });
  });

  it('repairs existing failed rows stuck with cleanup_status=pending and respects AbortSignal (C-R2-01, C-R2-03)', async () => {
    const failedPending = {
      id: 'failed-pending-1',
      status: 'failed',
      cleanupStatus: 'pending',
      cleanupErrorCode: null,
      cleanupBlockedUntil: null,
      executionWorkerId: 'azure-1',
      lastWorkerId: 'azure-1',
      payload: { expectedCabinetUserId: 999 },
      createdAt: new Date(),
    };
    const { runner, updateSets, natsRpc } = setupRunner({
      selectQueue: [[], [failedPending]],
    });
    natsRpc.cleanupSession.mockResolvedValueOnce({
      jobId: 'failed-pending-1',
      cleaned: true,
      verifiedLoggedOut: true,
      cleanupStatus: 'succeeded',
      cleanupErrorCode: null,
      cleanupBlockedUntil: null,
    });

    const summary = await runner.recoverExpiredJobs({
      deadlineMs: Date.now() + 60_000,
    });
    expect(summary).toEqual({
      recoveredQueued: 0,
      recoveredProcessing: 0,
      recoveredFailedCleanup: 1,
    });
    expect(updateSets[0]).toMatchObject({ cleanupStatus: 'succeeded' });

    const aborted = new AbortController();
    aborted.abort();
    await expect(
      runner.recoverExpiredJobs({ signal: aborted.signal }),
    ).resolves.toEqual({
      recoveredQueued: 0,
      recoveredProcessing: 0,
      recoveredFailedCleanup: 0,
    });
  });

  it('aborts transactional score persistence when lockExecutionInTx finds 0 rows (C-R2-02)', async () => {
    const { runner, db, natsRpc, baseDoc } = setupRunner();
    const persister = jest.fn(
      async (
        _doc: unknown,
        _data: unknown,
        ctx?: {
          lockExecutionInTx: (tx: unknown) => Promise<void>;
        },
      ) => {
        const fakeTx = {
          execute: jest.fn().mockResolvedValue({ rows: [] }),
        };
        await ctx?.lockExecutionInTx(fakeTx);
        return { syncId: 'sync-1', scoreCount: 1 };
      },
    );
    runner.registerPersister(persister as never);
    natsRpc.executeGetMusicScore.mockResolvedValueOnce({
      jobId: 'ms-job-1',
      cabinetUserId: 12345,
      musicDetails: [],
      detailsCount: 1,
      cleanupStatus: 'succeeded',
      cleanupErrorCode: null,
      cleanupBlockedUntil: null,
    });

    await runner.startExecution(baseDoc);

    // Only the initial queued->processing claim update ran; lost-token error did NOT overwrite job.
    expect(db.update).toHaveBeenCalledTimes(1);
    expect(SdgbMusicScorePersistError.name).toBe('SdgbMusicScorePersistError');
  });
});

describe('SdgbNatsMusicScoreRunnerService Round 3 hardening (C-R3-03, C-R3-06, C-R3-11)', () => {
  it('runs session cleanup on raw pre-progress SdgbNatsTimeoutError (C-R3-03)', async () => {
    const preProgressRow = {
      id: 'ms-job-1',
      status: 'processing',
      stage: 'queued',
      cleanupStatus: 'not_required',
      cleanupErrorCode: null,
      cleanupBlockedUntil: null,
      executionWorkerId: null,
      lastWorkerId: null,
      payload: { expectedCabinetUserId: 12345 },
      createdAt: new Date(),
    };
    const { runner, updateSets, natsRpc, baseDoc } = setupRunner({
      selectQueue: [[preProgressRow]],
    });
    natsRpc.executeGetMusicScore.mockRejectedValueOnce(
      new SdgbNatsTimeoutError(
        'sdgb.interactive.stable.get_music_score',
        60_000,
      ),
    );
    natsRpc.cleanupSession.mockResolvedValueOnce({
      jobId: 'ms-job-1',
      cleaned: true,
      verifiedLoggedOut: true,
      cleanupStatus: 'succeeded',
      cleanupErrorCode: null,
      cleanupBlockedUntil: null,
    });

    await runner.startExecution(baseDoc);

    expect(natsRpc.cleanupSession).toHaveBeenCalledTimes(1);
    expect(updateSets.at(-1)).toMatchObject({
      status: 'failed',
      cleanupStatus: 'succeeded',
      outcomeUnknown: true,
      failureClass: 'timeout',
    });
  });

  it('uses DB clock_timestamp() for queued claim QR cutoff and lease expiry (C-R3-11)', async () => {
    const { runner, updateSets, updateWheres, natsRpc, baseDoc } =
      setupRunner();
    natsRpc.executeGetMusicScore.mockResolvedValueOnce({
      jobId: 'ms-job-1',
      cabinetUserId: 12345,
      musicDetails: [],
      detailsCount: 0,
      cleanupStatus: 'succeeded',
      cleanupErrorCode: null,
      cleanupBlockedUntil: null,
    });
    runner.registerPersister(
      jest.fn().mockResolvedValue({ syncId: 's1', scoreCount: 0 }),
    );

    await runner.startExecution(baseDoc);

    const dialect = new PgDialect();
    const claimWhereSql = dialect.sqlToQuery(updateWheres[0] as never).sql;
    expect(claimWhereSql).toContain(
      "clock_timestamp() - interval '120 seconds'",
    );
    const claimLeaseSql = dialect.sqlToQuery(
      updateSets[0].leaseExpiresAt as never,
    ).sql;
    expect(claimLeaseSql).toContain(
      "clock_timestamp() + interval '45 seconds'",
    );
  });
});

describe('SdgbNatsMusicScoreRunnerService Round 3 abort safety (C-R3-06)', () => {
  it('preserves failed+pending cleanup row on AbortError without marking unconfirmed (C-R3-06)', async () => {
    const failedPending = {
      id: 'failed-pending-abort',
      status: 'failed',
      cleanupStatus: 'pending',
      cleanupErrorCode: null,
      cleanupBlockedUntil: null,
      executionWorkerId: 'azure-1',
      lastWorkerId: 'azure-1',
      payload: { expectedCabinetUserId: 999 },
      createdAt: new Date(),
    };
    const { runner, updateSets, natsRpc } = setupRunner({
      selectQueue: [[], [failedPending]],
    });
    const controller = new AbortController();
    natsRpc.cleanupSession.mockImplementationOnce(() => {
      controller.abort(new Error('lease lost'));
      return Promise.reject(new Error('aborted'));
    });

    await expect(
      runner.recoverExpiredJobs({ signal: controller.signal }),
    ).resolves.toEqual({
      recoveredQueued: 0,
      recoveredProcessing: 0,
      recoveredFailedCleanup: 0,
    });
    expect(updateSets).toHaveLength(0);
  });

  it('releases processing recovery claim on AbortError instead of failing as unconfirmed (C-R3-06)', async () => {
    const now = new Date('2026-12-10T01:00:00.000Z');
    const stuckProcessing = {
      id: 'proc-abort',
      status: 'processing',
      stage: 'get_music',
      cleanupStatus: 'pending',
      cleanupErrorCode: null,
      cleanupBlockedUntil: null,
      executionWorkerId: 'azure-1',
      lastWorkerId: 'azure-1',
      payload: { expectedCabinetUserId: 12345 },
      createdAt: new Date(now.getTime() - 4 * 60_000),
      updatedAt: new Date(now.getTime() - 2 * 60_000),
      leaseExpiresAt: new Date(now.getTime() - 5_000),
    };
    const { runner, updateSets, natsRpc } = setupRunner({
      selectQueue: [[stuckProcessing], []],
      updateReturningQueue: [[stuckProcessing]],
    });
    const controller = new AbortController();
    natsRpc.cleanupSession.mockImplementationOnce(() => {
      controller.abort(new Error('sweep aborted'));
      return Promise.reject(new Error('aborted'));
    });

    await expect(
      runner.recoverExpiredJobs({ now, signal: controller.signal }),
    ).resolves.toEqual({
      recoveredQueued: 0,
      recoveredProcessing: 0,
      recoveredFailedCleanup: 0,
    });
    expect(updateSets).toHaveLength(2);
    expect(updateSets[1]).toMatchObject({
      executionToken: null,
    });
    expect(updateSets[1]).not.toHaveProperty('status', 'failed');
    expect(
      new PgDialect().sqlToQuery(updateSets[1].leaseExpiresAt as never).sql,
    ).toContain('clock_timestamp()');
  });
});

describe('SdgbNatsMusicScoreRunnerService Round 4 hardening (C-R4-01, C-R4-06)', () => {
  it('atomically transitions cleanupStatus to pending on outcomeUnknown when lookup fails transiently (C-R4-01)', async () => {
    const { runner, db, updateSets, natsRpc, baseDoc } = setupRunner();
    db.select.mockImplementationOnce(() => ({
      from: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      limit: jest.fn().mockRejectedValue(new Error('transient pg error')),
    }));
    natsRpc.executeGetMusicScore.mockRejectedValueOnce(
      new SdgbNatsTimeoutError(
        'sdgb.interactive.stable.get_music_score',
        60_000,
      ),
    );

    await runner.startExecution(baseDoc);

    const failPatch = updateSets.at(-1);
    expect(failPatch).toMatchObject({
      status: 'failed',
      outcomeUnknown: true,
      failureClass: 'timeout',
    });
    const cleanupSql = new PgDialect().sqlToQuery(
      failPatch?.cleanupStatus as never,
    ).sql;
    expect(cleanupSql).toContain(
      `CASE WHEN "sdgb_jobs"."cleanup_status" = 'succeeded' THEN 'succeeded' ELSE 'pending' END`,
    );
  });

  it('uses PostgreSQL clock_timestamp() for recovery lease scans and CAS when no fixedNow is injected (C-R4-06)', async () => {
    const stuckProcessing = {
      id: 'proc-clock',
      status: 'processing',
      stage: 'get_music',
      cleanupStatus: 'pending',
      cleanupErrorCode: null,
      cleanupBlockedUntil: null,
      executionWorkerId: 'azure-1',
      lastWorkerId: 'azure-1',
      payload: { expectedCabinetUserId: 12345 },
      createdAt: new Date(Date.now() - 4 * 60_000),
      updatedAt: new Date(Date.now() - 2 * 60_000),
      leaseExpiresAt: new Date(Date.now() - 5_000),
    };
    const { runner, selectWheres, updateWheres, natsRpc } = setupRunner({
      selectQueue: [[stuckProcessing], []],
      updateReturningQueue: [[stuckProcessing], [{ id: 'proc-clock' }]],
    });
    natsRpc.cleanupSession.mockResolvedValueOnce({
      jobId: 'proc-clock',
      cleaned: true,
      verifiedLoggedOut: true,
      cleanupStatus: 'succeeded',
      cleanupErrorCode: null,
      cleanupBlockedUntil: null,
    });

    await expect(runner.recoverExpiredJobs()).resolves.toEqual({
      recoveredQueued: 0,
      recoveredProcessing: 1,
      recoveredFailedCleanup: 0,
    });

    const dialect = new PgDialect();
    const scanWhereSql = dialect.sqlToQuery(selectWheres[0] as never).sql;
    expect(scanWhereSql).toContain(
      '"sdgb_jobs"."lease_expires_at" <= clock_timestamp()',
    );
    expect(scanWhereSql).toContain(
      `"sdgb_jobs"."updated_at" <= clock_timestamp() - interval '300 seconds'`,
    );
    const claimWhereSql = dialect.sqlToQuery(updateWheres[0] as never).sql;
    expect(claimWhereSql).toContain(
      '"sdgb_jobs"."lease_expires_at" <= clock_timestamp()',
    );
  });
});

describe('SdgbNatsMusicScoreRunnerService Round 5 QR clock-skew safety (C-R5-01)', () => {
  it('branches queued QR recovery on PG clock_timestamp() validity under +15s host clock skew (C-R5-01)', async () => {
    // Host clock is +15s ahead: job is 110s old in PG (valid), but host sees 125s (> 120s).
    const skewedValidQueued = {
      id: 'q-skew-valid',
      status: 'queued',
      payload: { qrCode: 'SGWCMAID-SKEW-VALID', expectedCabinetUserId: 123 },
      createdAt: new Date(Date.now() - 125_000),
      updatedAt: new Date(Date.now() - 125_000),
      leaseExpiresAt: new Date(Date.now() - 1_000),
      qrWithinValidity: true,
    };
    // Reverse skew: host sees 105s (<= 120s), while PG clock_timestamp() reports expired.
    const skewedExpiredQueued = {
      id: 'q-skew-expired',
      status: 'queued',
      payload: { qrCode: 'SGWCMAID-SKEW-EXP', expectedCabinetUserId: 123 },
      createdAt: new Date(Date.now() - 105_000),
      updatedAt: new Date(Date.now() - 105_000),
      leaseExpiresAt: new Date(Date.now() - 1_000),
      qrWithinValidity: false,
    };
    const { runner, selectFields, updateSets, updateWheres } = setupRunner({
      selectQueue: [[skewedValidQueued, skewedExpiredQueued], []],
      updateReturningQueue: [[{ id: 'q-skew-expired' }]],
    });
    const startSpy = jest
      .spyOn(runner, 'startExecution')
      .mockResolvedValue(undefined);

    const summary = await runner.recoverExpiredJobs();

    expect(summary).toEqual({
      recoveredQueued: 2,
      recoveredProcessing: 0,
      recoveredFailedCleanup: 0,
    });
    const dialect = new PgDialect();
    const qrValiditySql = dialect.sqlToQuery(
      selectFields[0]?.qrWithinValidity as never,
    ).sql;
    expect(qrValiditySql).toContain(
      `"sdgb_jobs"."created_at" >= clock_timestamp() - interval '120 seconds'`,
    );
    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(startSpy).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'q-skew-valid' }),
    );
    expect(startSpy.mock.calls[0][0]).not.toHaveProperty('qrWithinValidity');
    expect(updateSets).toHaveLength(1);
    expect(updateSets[0]).toMatchObject({
      status: 'failed',
      errorCode: 'QR_EXECUTION_ABANDONED',
    });
    expect(dialect.sqlToQuery(updateWheres[0] as never).sql).toContain(
      `"sdgb_jobs"."created_at" < clock_timestamp() - interval '120 seconds'`,
    );
  });
});
