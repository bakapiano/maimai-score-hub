import { NotFoundException } from '@nestjs/common';

import { SdgbJobService } from './sdgb-job.service';

describe('SdgbJobService (durable get_music_score sessions)', () => {
  function setup() {
    const now = new Date();
    const model = {
      create: jest
        .fn()
        .mockImplementation((values: Record<string, unknown>) => {
          const doc = { ...values, createdAt: now, updatedAt: now };
          return Promise.resolve({ ...doc, toObject: () => doc });
        }),
      findOne: jest.fn(),
    };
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
      model as never,
      observability as never,
      natsMusicScore as never,
    );
    return { service, model, observability, natsMusicScore };
  }

  it('persists durable get_music_score job and starts NATS execution', async () => {
    const { service, model, observability, natsMusicScore } = setup();
    const view = await service.enqueue({
      jobType: 'get_music_score',
      payload: { qrCode: 'SGWCMAID-1', expectedCabinetUserId: 12345 },
      ownerUserId: 'user-1',
      ownerFriendCode: '123456789012345',
      requesterTag: 'cabinet-score:123456789012345',
    });

    expect(model.create).toHaveBeenCalledWith(
      expect.objectContaining({
        jobType: 'get_music_score',
        lane: 'interactive',
        status: 'queued',
        stage: 'queued',
        cleanupStatus: 'not_required',
        ownerUserId: 'user-1',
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
    const { service, model } = setup();
    model.findOne.mockReturnValue({ lean: jest.fn().mockResolvedValue(null) });
    await expect(service.getOwned('missing', 'user-1')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});
