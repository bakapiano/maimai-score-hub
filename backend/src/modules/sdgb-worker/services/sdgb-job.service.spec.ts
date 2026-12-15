import { NotFoundException } from '@nestjs/common';

import { SdgbJobService } from './sdgb-job.service';

function makeSelectBuilder(rows: unknown[]) {
  const builder: Record<string, jest.Mock> = {};
  builder.from = jest.fn(() => builder);
  builder.where = jest.fn(() => builder);
  builder.orderBy = jest.fn(() => builder);
  builder.limit = jest.fn().mockResolvedValue(rows);
  return builder;
}

describe('SdgbJobService (durable get_music_score sessions)', () => {
  function setup() {
    const now = new Date();
    const selectQueue: unknown[][] = [];
    let insertedValues: Record<string, unknown> | null = null;
    const insertBuilder: { values: jest.Mock; returning: jest.Mock } = {
      values: jest.fn((values: Record<string, unknown>) => {
        insertedValues = values;
        return insertBuilder;
      }),
      returning: jest.fn(() =>
        Promise.resolve([
          { ...insertedValues, createdAt: now, updatedAt: now },
        ]),
      ),
    };
    const db = {
      insert: jest.fn(() => insertBuilder),
      select: jest.fn(() => makeSelectBuilder(selectQueue.shift() ?? [])),
    };
    const pg = { db };
    const observability = {
      recordJobTimelineEvent: jest.fn(),
    };
    const natsMusicScore = {
      registerPersister: jest.fn(),
      startExecution: jest.fn().mockResolvedValue(undefined),
      cleanupSession: jest.fn().mockResolvedValue({
        jobId: 'job-1',
        cleaned: true,
        verifiedLoggedOut: true,
        cleanupStatus: 'succeeded',
        cleanupErrorCode: null,
        cleanupBlockedUntil: null,
      }),
    };
    const service = new SdgbJobService(
      pg as never,
      observability as never,
      natsMusicScore as never,
    );
    return {
      service,
      db,
      insertBuilder,
      selectQueue,
      observability,
      natsMusicScore,
    };
  }

  it('persists durable get_music_score job and starts NATS execution', async () => {
    const { service, insertBuilder, observability, natsMusicScore } = setup();
    const view = await service.enqueue({
      jobType: 'get_music_score',
      payload: { qrCode: 'SGWCMAID-1', expectedCabinetUserId: 12345 },
      ownerUserId: 'user-1',
      ownerFriendCode: '123456789012345',
      requesterTag: 'cabinet-score:123456789012345',
    });

    expect(insertBuilder.values).toHaveBeenCalledWith(
      expect.objectContaining({
        jobType: 'get_music_score',
        lane: 'interactive',
        status: 'queued',
        stage: 'queued',
        cleanupStatus: 'not_required',
        ownerUserId: 'user-1',
        leaseExpiresAt: expect.any(Date) as unknown,
      }),
    );
    expect(natsMusicScore.startExecution).toHaveBeenCalledWith(
      expect.objectContaining({ id: view.id, jobType: 'get_music_score' }),
    );
    expect(observability.recordJobTimelineEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        jobId: view.id,
        jobKind: 'sdgb',
        jobType: 'get_music_score',
        toStatus: 'queued',
      }),
    );
    expect(view.status).toBe('queued');
    expect(view.stage).toBe('queued');
  });

  it('delegates persister registration and crash-recovery cleanupSession', async () => {
    const { service, natsMusicScore } = setup();
    const persister = jest.fn();
    service.registerMusicScorePersister(persister);
    expect(natsMusicScore.registerPersister).toHaveBeenCalledWith(persister);

    const cleanup = await service.cleanupMusicScoreSession({
      jobId: 'job-1',
      workerId: 'azure-1',
      cabinetUserId: 12345,
    });
    expect(cleanup.cleanupStatus).toBe('succeeded');
    expect(natsMusicScore.cleanupSession).toHaveBeenCalledWith({
      jobId: 'job-1',
      workerId: 'azure-1',
      cabinetUserId: 12345,
    });
  });

  it('throws NotFoundException when getOwned cannot find the job', async () => {
    const { service, selectQueue } = setup();
    selectQueue.push([]);
    await expect(service.getOwned('missing', 'user-1')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});

describe('SdgbJobService fire-and-forget rejection guard (C2)', () => {
  it('catches rejected fire-and-forget startExecution without unhandled rejection (C2)', async () => {
    const now = new Date();
    const insertBuilder = {
      values: jest.fn().mockReturnThis(),
      returning: jest.fn().mockResolvedValue([
        {
          id: 'job-reject',
          jobType: 'get_music_score',
          lane: 'interactive',
          routingVersion: 2,
          priority: 0,
          status: 'queued',
          stage: 'queued',
          cleanupStatus: 'not_required',
          payload: {},
          createdAt: now,
          updatedAt: now,
        },
      ]),
    };
    const natsMusicScore = {
      startExecution: jest.fn().mockRejectedValueOnce(new Error('runner boom')),
    };
    const service = new SdgbJobService(
      { db: { insert: jest.fn(() => insertBuilder) } } as never,
      { recordJobTimelineEvent: jest.fn() } as never,
      natsMusicScore as never,
    );

    const view = await service.enqueue({
      jobType: 'get_music_score',
      payload: { qrCode: 'SGWCMAID-2', expectedCabinetUserId: 12345 },
      ownerUserId: 'user-1',
    });

    await new Promise((resolve) => setImmediate(resolve));
    expect(view.status).toBe('queued');
  });
});
