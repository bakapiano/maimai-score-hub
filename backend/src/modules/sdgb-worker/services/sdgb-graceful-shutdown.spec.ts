import { ServiceUnavailableException } from '@nestjs/common';

import { AppController } from '../../../app.controller';
import {
  isProcessDraining,
  markProcessDraining,
  resetProcessDrainingForTests,
} from '../../../common/lifecycle/shutdown-state';
import type { SdgbJobEntity } from '../sdgb-job.types';
import { SdgbJobService } from './sdgb-job.service';
import { SdgbNatsMusicScoreRunnerService } from './sdgb-nats-music-score-runner.service';

function setupDrainFixture(selectRows: unknown[] = []) {
  const updateSets: Array<Record<string, unknown>> = [];
  const selectQueue = [selectRows];
  const db = {
    select: jest.fn(() => {
      const builder: Record<string, jest.Mock> = {
        from: jest.fn(() => builder),
        where: jest.fn(() => builder),
        orderBy: jest.fn(() => builder),
        limit: jest.fn(() => Promise.resolve(selectQueue.shift() ?? [])),
      };
      return builder;
    }),
    update: jest.fn(() => {
      const builder: Record<string, unknown> = {
        set: jest.fn((patch: Record<string, unknown>) => {
          updateSets.push(patch);
          return builder;
        }),
        where: jest.fn(() => builder),
        returning: jest.fn(() => Promise.resolve([{ id: 'ms-job-1' }])),
        catch: jest.fn(() => Promise.resolve([])),
        then: (
          onfulfilled?: ((value: unknown[]) => unknown) | null,
          onrejected?: ((reason: unknown) => unknown) | null,
        ) => Promise.resolve<unknown[]>([]).then(onfulfilled, onrejected),
      };
      return builder;
    }),
  };
  const natsRpc = {
    isEnabled: jest.fn().mockReturnValue(true),
    executeGetMusicScore: jest.fn(),
    cleanupSession: jest.fn(),
  };
  const observability = { recordJobTimelineEvent: jest.fn() };
  const runner = new SdgbNatsMusicScoreRunnerService(
    { db } as never,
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
  return { runner, natsRpc, updateSets, baseDoc };
}

describe('SDGB graceful shutdown drain & startup logout recovery', () => {
  afterEach(() => {
    resetProcessDrainingForTests();
    delete process.env.SDGB_SHUTDOWN_DRAIN_TIMEOUT_MS;
  });

  it('triggers immediate recovery on onModuleInit to safely logout interrupted sessions', async () => {
    const { runner } = setupDrainFixture();
    const recoverSpy = jest
      .spyOn(runner, 'recoverExpiredJobs')
      .mockResolvedValue({
        recoveredQueued: 0,
        recoveredProcessing: 1,
        recoveredFailedCleanup: 0,
      });

    runner.onModuleInit();
    await new Promise((resolve) => setImmediate(resolve));
    await runner.onModuleDestroy();

    expect(recoverSpy).toHaveBeenCalledTimes(1);
  });

  it('waits for in-flight get_music_score job to finish logout + persist atomically', async () => {
    const { runner, natsRpc, baseDoc } = setupDrainFixture();
    const persister = jest
      .fn()
      .mockResolvedValue({ syncId: 'sync-drain', scoreCount: 10 });
    runner.registerPersister(persister);

    let resolveRpc!: (value: unknown) => void;
    natsRpc.executeGetMusicScore.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRpc = resolve;
        }),
    );

    const execPromise = runner.startExecution(baseDoc);
    await new Promise((resolve) => setImmediate(resolve));
    expect(runner.getInFlightCount()).toBe(1);

    let destroyFinished = false;
    const destroyPromise = runner.onModuleDestroy().then(() => {
      destroyFinished = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(destroyFinished).toBe(false);
    expect(isProcessDraining()).toBe(true);
    expect(runner.isShuttingDown()).toBe(true);

    resolveRpc({
      jobId: 'ms-job-1',
      cabinetUserId: 12345,
      musicDetails: [],
      detailsCount: 0,
      cleanupStatus: 'succeeded',
      cleanupErrorCode: null,
      cleanupBlockedUntil: null,
      workerMeta: { workerId: 'azure-1' },
      err: null,
    });
    await Promise.all([execPromise, destroyPromise]);

    expect(destroyFinished).toBe(true);
    expect(runner.getInFlightCount()).toBe(0);
    expect(persister).toHaveBeenCalledTimes(1);
    expect(natsRpc.cleanupSession).not.toHaveBeenCalled();
  });
});

describe('SDGB emergency logout & HTTP 503 failover while draining', () => {
  afterEach(() => {
    resetProcessDrainingForTests();
    delete process.env.SDGB_SHUTDOWN_DRAIN_TIMEOUT_MS;
  });

  it('runs emergency cleanupSession logout if drain times out on a logged-in job', async () => {
    process.env.SDGB_SHUTDOWN_DRAIN_TIMEOUT_MS = '25';
    const stuckRow = {
      id: 'ms-job-1',
      status: 'processing',
      stage: 'get_music',
      cleanupStatus: 'pending',
      executionWorkerId: 'sdgb-worker-azure-3',
      payload: { expectedCabinetUserId: 12345 },
    };
    const { runner, natsRpc, updateSets, baseDoc } = setupDrainFixture([
      stuckRow,
    ]);
    let releaseRpc!: () => void;
    natsRpc.executeGetMusicScore.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          releaseRpc = () => reject(new Error('shutdown-aborted'));
        }),
    );
    natsRpc.cleanupSession.mockResolvedValue({
      jobId: 'ms-job-1',
      cleaned: true,
      verifiedLoggedOut: true,
      cleanupStatus: 'succeeded',
      cleanupErrorCode: null,
      cleanupBlockedUntil: null,
      workerMeta: { workerId: 'sdgb-worker-azure-3' },
    });

    const execPromise = runner.startExecution(baseDoc);
    await new Promise((resolve) => setImmediate(resolve));

    await runner.onModuleDestroy();

    expect(natsRpc.cleanupSession).toHaveBeenCalledWith(
      expect.objectContaining({
        jobId: 'ms-job-1',
        workerId: 'sdgb-worker-azure-3',
        cabinetUserId: 12345,
      }),
    );
    expect(
      updateSets.some((patch) => patch.cleanupStatus === 'succeeded'),
    ).toBe(true);

    releaseRpc();
    await execPromise.catch(() => undefined);
  });

  it('returns 503 on /health and SdgbJobService.enqueue while draining', async () => {
    const appController = new AppController();
    expect(appController.getHealth()).toEqual({ status: 'ok' });

    const { runner } = setupDrainFixture();
    const sdgbJobsSvc = new SdgbJobService(
      {} as never,
      {} as never,
      runner as never,
    );

    markProcessDraining();
    expect(() => appController.getHealth()).toThrow(
      ServiceUnavailableException,
    );
    await expect(
      sdgbJobsSvc.enqueue({
        jobType: 'get_music_score',
        payload: { qrCode: 'SGWCMAID-1' },
      }),
    ).rejects.toThrow(ServiceUnavailableException);
  });
});
