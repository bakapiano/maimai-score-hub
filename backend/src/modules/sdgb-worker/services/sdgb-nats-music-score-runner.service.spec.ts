import type { SdgbJobEntity } from '../sdgb-job.types';
import { SdgbNatsMusicScoreRunnerService } from './sdgb-nats-music-score-runner.service';

function setupRunner() {
  const updateSets: Array<Record<string, unknown>> = [];
  const db = {
    update: jest.fn(() => {
      const builder: { set: jest.Mock; where: jest.Mock } = {
        set: jest.fn((patch: Record<string, unknown>) => {
          updateSets.push(patch);
          return builder;
        }),
        where: jest.fn().mockResolvedValue(undefined),
      };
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
  return { runner, db, updateSets, natsRpc, observability, baseDoc };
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

    expect(persister).toHaveBeenCalledWith(baseDoc, {
      cabinetUserId: 12345,
      musicDetails: [],
    });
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
