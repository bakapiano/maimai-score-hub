import type { SdgbJobEntity } from '../schemas/sdgb-job.schema';
import { SdgbNatsMusicScoreRunnerService } from './sdgb-nats-music-score-runner.service';

function setupRunner() {
  const model = {
    updateOne: jest.fn().mockResolvedValue({ acknowledged: true }),
  };
  const natsRpc = {
    isEnabled: jest.fn().mockReturnValue(true),
    executeGetMusicScore: jest.fn(),
    cleanupSession: jest.fn(),
  };
  const observability = {
    recordJobTimelineEvent: jest.fn(),
  };
  const runner = new SdgbNatsMusicScoreRunnerService(
    model as never,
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
  return { runner, model, natsRpc, observability, baseDoc };
}

describe('SdgbNatsMusicScoreRunnerService execution', () => {
  it('tracks progress events, persists scores after cleanup succeeds, and clears qrCode', async () => {
    const { runner, model, natsRpc, observability, baseDoc } = setupRunner();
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
    expect(model.updateOne).toHaveBeenCalledWith(
      { id: 'ms-job-1', status: { $in: ['queued', 'processing'] } },
      expect.objectContaining({
        $set: expect.objectContaining({
          stage: 'get_music',
          cleanupStatus: 'pending',
          progress: { detailsFetched: 120 },
          executionWorkerId: 'azure-1',
        }) as unknown,
      }),
    );
    expect(model.updateOne).toHaveBeenLastCalledWith(
      { id: 'ms-job-1' },
      expect.objectContaining({
        $set: expect.objectContaining({
          status: 'completed',
          stage: 'persist',
          result: { syncId: 'sync-1', scoreCount: 321 },
          lastWorkerId: 'azure-1',
        }) as unknown,
        $unset: { 'payload.qrCode': 1 },
      }),
    );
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
    const { runner, model, natsRpc, baseDoc } = setupRunner();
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
    expect(model.updateOne).toHaveBeenLastCalledWith(
      { id: 'ms-job-1' },
      expect.objectContaining({
        $set: expect.objectContaining({
          status: 'failed',
          errorCode: 'LOGOUT_TIMEOUT',
          cleanupStatus: 'unconfirmed',
        }) as unknown,
        $unset: { 'payload.qrCode': 1 },
      }),
    );
  });

  it('updates cleanup status on crash-recovery cleanupSession fallback', async () => {
    const { runner, model, natsRpc } = setupRunner();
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
    expect(model.updateOne).toHaveBeenCalledWith(
      { id: 'ms-job-1' },
      expect.objectContaining({
        $set: expect.objectContaining({
          cleanupStatus: 'succeeded',
          lastWorkerId: '101-recoverable',
        }) as unknown,
      }),
    );
  });
});
