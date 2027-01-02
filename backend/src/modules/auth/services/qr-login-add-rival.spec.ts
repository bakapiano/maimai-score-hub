/* eslint-disable max-lines-per-function */
import { QrLoginService } from './qr-login.service';

const NOW = new Date();

function makePgMock(selectResults: unknown[][] = []) {
  let selectIdx = 0;
  const updateSetMock = jest.fn(() => ({
    where: jest.fn().mockResolvedValue(undefined),
  }));
  const selectMock = jest.fn(() => {
    const rows = selectResults[selectIdx++] ?? [];
    const chain = {
      from: jest.fn(),
      where: jest.fn(),
      orderBy: jest.fn(),
      limit: jest.fn(() => Promise.resolve(rows)),
    };
    chain.from.mockReturnValue(chain);
    chain.where.mockReturnValue(chain);
    chain.orderBy.mockReturnValue(chain);
    return chain;
  });
  return {
    pg: {
      db: {
        select: selectMock,
        update: jest.fn(() => ({ set: updateSetMock })),
      },
    },
    updateSetMock,
  };
}

function makeAttempt(overrides: Record<string, unknown> = {}) {
  return {
    id: 'attempt-1',
    status: 'waiting_snapshot',
    purpose: 'login',
    ownerUserId: null,
    expectedFriendCode: null,
    cabinetUserId: 123456,
    rivalName: 'PLAYER',
    computedRating: 15_000,
    botUserFriendCode: '336560109012350',
    dxnetJobId: 'job-1',
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function makeReconcileHarness(input: {
  attempt: Record<string, unknown>;
  job: Record<string, unknown>;
  extraSelects?: unknown[][];
  resolved?: Record<string, unknown>;
}) {
  const { pg, updateSetMock } = makePgMock([
    [input.attempt],
    ...(input.extraSelects ?? []),
  ]);
  const metrics = {
    recordCabinetBind: jest.fn(),
    recordAuthRegister: jest.fn(),
  };
  const service = new QrLoginService(
    {} as never,
    { bindCabinetUserIdIfUnbound: jest.fn().mockResolvedValue(true) } as never,
    {
      resolveAttemptSnapshot: jest.fn().mockResolvedValue(input.resolved),
    } as never,
    {} as never,
    pg as never,
    { getWorker: jest.fn().mockResolvedValue(input.job) } as never,
    {
      run: jest
        .fn()
        .mockImplementation(
          (
            _options: unknown,
            task: (ctx: {
              signal: AbortSignal;
              assertActive: jest.Mock;
            }) => Promise<unknown>,
          ) =>
            task({
              signal: new AbortController().signal,
              assertActive: jest.fn(),
            }).then((value: unknown) => ({ acquired: true, value })),
        ),
    } as never,
    metrics as never,
  );
  return { service, metrics, updateSetMock };
}

describe('QrLoginService addRival (0, 0) already-friend vs 100-friend-limit', () => {
  it('succeeds when addRival returned (0, 0) uncertain for an existing friend', async () => {
    const attempt = makeAttempt({
      id: 'attempt-already-friend',
      purpose: 'cabinet_binding',
      ownerUserId: '507f1f77bcf86cd799439011',
      expectedFriendCode: '223692109830390',
      dxnetJobId: 'job-already-friend',
    });
    const { service, metrics, updateSetMock } = makeReconcileHarness({
      attempt,
      extraSelects: [[attempt]],
      resolved: {
        kind: 'found',
        friendCode: '223692109830390',
        botFriendCode: '336560109012350',
      },
      job: {
        id: 'job-already-friend',
        status: 'completed',
        botUserFriendCode: '336560109012350',
        cabinetFriendshipStatus: 'uncertain',
        result: { friendsUpdatedAt: NOW.toISOString() },
        updatedAt: NOW.toISOString(),
      },
    });

    await (
      service as unknown as { runClaimAttemptReconcile(): Promise<void> }
    ).runClaimAttemptReconcile();

    expect(updateSetMock).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'matched',
        resolvedFriendCode: '223692109830390',
      }),
    );
    expect(metrics.recordCabinetBind).toHaveBeenCalledWith('success');
  });

  it('reports cabinet_friend_limit_reached when (0, 0) uncertain and user is absent', async () => {
    const attempt = makeAttempt({
      id: 'attempt-limit-full',
      dxnetJobId: 'job-limit-full',
    });
    const { service, metrics, updateSetMock } = makeReconcileHarness({
      attempt,
      extraSelects: [
        [attempt],
        [
          {
            cf: { status: 'uncertain', returnCode1: 0, returnCode2: 0 },
          },
        ],
      ],
      resolved: {
        kind: 'failed',
        error: 'bot 好友列表里未找到 name=PLAYER rating=15000 的记录',
      },
      job: {
        id: 'job-limit-full',
        status: 'completed',
        botUserFriendCode: '336560109012350',
        cabinetFriendshipStatus: 'uncertain',
        result: { friendsUpdatedAt: NOW.toISOString() },
        updatedAt: NOW.toISOString(),
      },
    });

    await (
      service as unknown as { runClaimAttemptReconcile(): Promise<void> }
    ).runClaimAttemptReconcile();

    expect(updateSetMock).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'failed',
        error: '你的舞萌好友可能已满 100 人，请删除 1 位好友后重试',
      }),
    );
    expect(metrics.recordAuthRegister).toHaveBeenCalledWith(
      'cabinet_qr',
      'failed',
      'cabinet_friend_limit_reached',
    );
  });

  it('propagates cabinet_friend_limit_reached when dxnet job failed with that errorCode', async () => {
    const attempt = makeAttempt({
      id: 'attempt-job-limit',
      status: 'adding_rival',
      dxnetJobId: 'job-failed-limit',
    });
    const { service, metrics, updateSetMock } = makeReconcileHarness({
      attempt,
      job: {
        id: 'job-failed-limit',
        status: 'failed',
        errorCode: 'cabinet_friend_limit_reached',
        error: '你的舞萌好友可能已满 100 人，请删除 1 位好友后重试',
        botUserFriendCode: '336560109012350',
        cabinetFriendshipStatus: 'failed',
        result: null,
        updatedAt: NOW.toISOString(),
      },
    });

    await (
      service as unknown as { runClaimAttemptReconcile(): Promise<void> }
    ).runClaimAttemptReconcile();

    expect(updateSetMock).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'failed',
        error: '你的舞萌好友可能已满 100 人，请删除 1 位好友后重试',
      }),
    );
    expect(metrics.recordAuthRegister).toHaveBeenCalledWith(
      'cabinet_qr',
      'failed',
      'cabinet_friend_limit_reached',
    );
  });

  it('matches directly from job.result.friends even when global snapshot is stale (partial-scrape fix)', async () => {
    const attempt = makeAttempt({
      id: 'attempt-result-friends',
      purpose: 'cabinet_binding',
      ownerUserId: '507f1f77bcf86cd799439011',
      expectedFriendCode: '223692109830390',
      dxnetJobId: 'job-result-friends',
      createdAt: new Date('2027-01-02T08:47:37.000Z'),
    });
    const stalePreScanTs = new Date('2027-01-02T08:46:36.000Z');
    const resolveAttemptFromFriends = jest.fn(() =>
      Promise.resolve({
        kind: 'found' as const,
        friendCode: '223692109830390',
        botFriendCode: '336560109012350',
      }),
    );
    const resolveAttemptSnapshot = jest.fn(() =>
      Promise.resolve({
        kind: 'failed' as const,
        error: 'should not be called when result.friends matches',
      }),
    );
    const { pg, updateSetMock } = makePgMock([[attempt], [attempt]]);
    const metrics = {
      recordCabinetBind: jest.fn(),
      recordAuthRegister: jest.fn(),
    };
    const service = new QrLoginService(
      {} as never,
      {
        bindCabinetUserIdIfUnbound: jest.fn(() => Promise.resolve(true)),
      } as never,
      {
        resolveAttemptFromFriends,
        resolveAttemptSnapshot,
      } as never,
      {} as never,
      pg as never,
      {
        getWorker: jest.fn(() =>
          Promise.resolve({
            id: 'job-result-friends',
            status: 'completed',
            botUserFriendCode: '336560109012350',
            cabinetFriendshipStatus: 'ready',
            result: {
              friendCount: 53,
              isComplete: false,
              friendsUpdatedAt: stalePreScanTs.toISOString(),
              friends: [
                {
                  friendCode: '223692109830390',
                  userName: 'PLAYER',
                  rating: 15000,
                  awakeningCount: 100,
                },
              ],
            },
            updatedAt: new Date('2027-01-02T08:47:49.000Z').toISOString(),
          }),
        ),
      } as never,
      {
        run: jest.fn(
          (
            _opts: unknown,
            fn: (ctx: {
              signal: AbortSignal;
              assertActive: jest.Mock;
            }) => Promise<unknown>,
          ) =>
            fn({
              signal: new AbortController().signal,
              assertActive: jest.fn(),
            }).then((value: unknown) => ({ acquired: true, value })),
        ),
      } as never,
      metrics as never,
    );

    await (
      service as unknown as { runClaimAttemptReconcile(): Promise<void> }
    ).runClaimAttemptReconcile();

    expect(resolveAttemptFromFriends).toHaveBeenCalledWith(attempt, [
      {
        friendCode: '223692109830390',
        userName: 'PLAYER',
        rating: 15000,
        awakeningCount: 100,
      },
    ]);
    expect(resolveAttemptSnapshot).not.toHaveBeenCalled();
    expect(updateSetMock).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'matched',
        resolvedFriendCode: '223692109830390',
      }),
    );
    expect(metrics.recordCabinetBind).toHaveBeenCalledWith('success');
  });

  it('clamps claimSnapshotFreshAfter so pre-scan timestamps can never satisfy matching', () => {
    const { service } = makeReconcileHarness({
      attempt: makeAttempt(),
      job: {},
    });
    const attemptCreatedAt = new Date('2027-01-02T08:47:37.000Z');
    const preScanTs = new Date('2027-01-02T08:46:36.000Z');
    const clamped = (
      service as unknown as {
        claimSnapshotFreshAfter(
          job: Record<string, unknown>,
          attemptCreatedAt: Date,
        ): Date;
      }
    ).claimSnapshotFreshAfter(
      {
        result: { friendsUpdatedAt: preScanTs.toISOString() },
        updatedAt: '2027-01-02T08:47:49.000Z',
      },
      attemptCreatedAt,
    );
    expect(clamped.getTime()).toBe(attemptCreatedAt.getTime());
  });
});
