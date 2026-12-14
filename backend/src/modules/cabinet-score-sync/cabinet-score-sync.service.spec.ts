import { ConflictException } from '@nestjs/common';

import type { SdgbJobEntity } from '../sdgb-worker/sdgb-job.types';
import { SdgbMusicScorePersistError } from '../sdgb-worker/services/sdgb-nats-music-score-runner.service';
import { CabinetScoreSyncService } from './cabinet-score-sync.service';

function setup() {
  const redis = {
    key: jest.fn((k: string) => `maimai:${k}`),
    setNx: jest.fn().mockResolvedValue(true),
    compareAndDelete: jest.fn().mockResolvedValue(true),
  };
  const sdgbJobs = {
    registerMusicScorePersister: jest.fn(),
    getActiveOwned: jest.fn().mockResolvedValue(null),
    enqueue: jest.fn().mockResolvedValue({
      id: 'job-1',
      status: 'queued',
      stage: 'queued',
      cleanupStatus: 'not_required',
      progress: null,
      result: null,
      error: null,
      errorCode: null,
      cleanupBlockedUntil: null,
      createdAt: '2026-12-06T00:00:00.000Z',
      updatedAt: '2026-12-06T00:00:00.000Z',
    }),
  };
  const users = {
    getById: jest.fn().mockResolvedValue({
      friendCode: '123456789012345',
      cabinetUserId: 123,
    }),
  };
  const syncs = {
    createFromUserMusic: jest.fn().mockResolvedValue({
      id: 'sync-1',
      scores: [{ musicId: '834' }],
      changedChartCount: 1,
    }),
  };
  const proberExports = {
    ensureAutoExportWake: jest.fn().mockResolvedValue(undefined),
  };
  const service = new CabinetScoreSyncService(
    redis as never,
    sdgbJobs as never,
    users as never,
    syncs as never,
    proberExports as never,
  );
  return { service, redis, sdgbJobs, users, syncs, proberExports };
}

describe('CabinetScoreSyncService', () => {
  it('registers NATS music score persister on module init', () => {
    const { service, sdgbJobs } = setup();
    service.onModuleInit();
    expect(sdgbJobs.registerMusicScorePersister).toHaveBeenCalledWith(
      expect.any(Function),
    );
  });

  it('persists cabinet scores and wakes auto-export on changed charts', async () => {
    const { service, syncs, proberExports } = setup();
    const job = {
      id: 'job-1',
      ownerUserId: 'owner-1',
      ownerFriendCode: '123456789012345',
      payload: { expectedCabinetUserId: 123 },
    } as unknown as SdgbJobEntity;

    await expect(
      service.persistNatsMusicScoreResult(job, {
        cabinetUserId: 123,
        musicDetails: [],
      }),
    ).resolves.toEqual({ syncId: 'sync-1', scoreCount: 1 });
    expect(syncs.createFromUserMusic).toHaveBeenCalledWith({
      friendCode: '123456789012345',
      sourceId: 'job-1',
      musicDetails: [],
      ownerUserId: 'owner-1',
    });
    expect(proberExports.ensureAutoExportWake).toHaveBeenCalledWith(
      '123456789012345',
    );
  });

  it('rejects persistence on cabinetUserId mismatch', async () => {
    const { service, syncs } = setup();
    const job = {
      id: 'job-1',
      ownerUserId: 'owner-1',
      ownerFriendCode: '123456789012345',
      payload: { expectedCabinetUserId: 123 },
    } as unknown as SdgbJobEntity;

    await expect(
      service.persistNatsMusicScoreResult(job, {
        cabinetUserId: 999,
        musicDetails: [],
      }),
    ).rejects.toMatchObject({
      name: SdgbMusicScorePersistError.name,
      code: 'CABINET_USER_MISMATCH',
    });
    expect(syncs.createFromUserMusic).not.toHaveBeenCalled();
  });

  it('blocks new creation when an active or pending-cleanup session exists', async () => {
    const { service, sdgbJobs } = setup();
    sdgbJobs.getActiveOwned.mockResolvedValue({
      id: 'old-job',
      cleanupStatus: 'pending',
      cleanupBlockedUntil: '2026-12-06T00:05:00.000Z',
    });

    await expect(service.create('owner-1', 'SGWCMAID-QR')).rejects.toThrow(
      ConflictException,
    );
    expect(sdgbJobs.enqueue).not.toHaveBeenCalled();
  });
});

describe('CabinetScoreSyncService atomic persistence hooks (C-R2-02)', () => {
  it('wires txHooks into SyncService.createFromUserMusic when persist context is provided (C-R2-02)', async () => {
    const { service, syncs } = setup();
    const fakeTx = { tag: 'tx-1' } as never;
    const lockExecutionInTx = jest.fn().mockResolvedValue(undefined);
    const markCompletedInTx = jest.fn().mockResolvedValue(true);
    syncs.createFromUserMusic.mockImplementation(
      async (input: {
        txHooks?: {
          beforeCommit?: (tx: unknown) => Promise<void>;
          afterCommitInTx?: (
            tx: unknown,
            res: {
              sync: { id: string; scores: unknown[] } | null;
              commitOutcome: string;
              changedChartCount: number;
              hasUnresolvedCharts?: boolean;
            },
          ) => Promise<void>;
        };
      }) => {
        await input.txHooks?.beforeCommit?.(fakeTx);
        const sync = {
          id: 'sync-atomic',
          scores: [{ musicId: '834' }],
          changedChartCount: 1,
          hasUnresolvedCharts: true,
        };
        await input.txHooks?.afterCommitInTx?.(fakeTx, {
          sync,
          commitOutcome: 'updated',
          changedChartCount: 1,
          hasUnresolvedCharts: true,
        });
        return sync;
      },
    );

    const job = {
      id: 'job-atomic',
      ownerUserId: 'owner-1',
      ownerFriendCode: '123456789012345',
      payload: { expectedCabinetUserId: 123 },
    } as unknown as SdgbJobEntity;

    await expect(
      service.persistNatsMusicScoreResult(
        job,
        { cabinetUserId: 123, musicDetails: [] },
        {
          executionToken: 'tok-1',
          lockExecutionInTx,
          markCompletedInTx,
        },
      ),
    ).resolves.toEqual({
      syncId: 'sync-atomic',
      scoreCount: 1,
      hasUnresolvedCharts: true,
    });
    expect(lockExecutionInTx).toHaveBeenCalledWith(fakeTx);
    expect(markCompletedInTx).toHaveBeenCalledWith(fakeTx, {
      syncId: 'sync-atomic',
      scoreCount: 1,
      hasUnresolvedCharts: true,
    });
  });

  it('throws EXECUTION_TOKEN_LOST inside afterCommitInTx when markCompletedInTx returns false (C-R2-02)', async () => {
    const { service, syncs, proberExports } = setup();
    const fakeTx = { tag: 'tx-2' } as never;
    const lockExecutionInTx = jest.fn().mockResolvedValue(undefined);
    const markCompletedInTx = jest.fn().mockResolvedValue(false);
    syncs.createFromUserMusic.mockImplementation(
      async (input: {
        txHooks?: {
          beforeCommit?: (tx: unknown) => Promise<void>;
          afterCommitInTx?: (
            tx: unknown,
            res: {
              sync: { id: string; scores: unknown[] } | null;
              commitOutcome: string;
              changedChartCount: number;
            },
          ) => Promise<void>;
        };
      }) => {
        await input.txHooks?.beforeCommit?.(fakeTx);
        await input.txHooks?.afterCommitInTx?.(fakeTx, {
          sync: { id: 'sync-aborted', scores: [{ musicId: '834' }] },
          commitOutcome: 'updated',
          changedChartCount: 1,
        });
        return { id: 'sync-aborted', scores: [], changedChartCount: 1 };
      },
    );

    const job = {
      id: 'job-lost-token',
      ownerUserId: 'owner-1',
      ownerFriendCode: '123456789012345',
      payload: { expectedCabinetUserId: 123 },
    } as unknown as SdgbJobEntity;

    await expect(
      service.persistNatsMusicScoreResult(
        job,
        { cabinetUserId: 123, musicDetails: [] },
        {
          executionToken: 'tok-stale',
          lockExecutionInTx,
          markCompletedInTx,
        },
      ),
    ).rejects.toMatchObject({
      name: SdgbMusicScorePersistError.name,
      code: 'EXECUTION_TOKEN_LOST',
    });
    expect(proberExports.ensureAutoExportWake).not.toHaveBeenCalled();
  });
});
