import { QrLoginService } from './qr-login.service';

function makePgMock(selectResults: unknown[][] = []) {
  let selectIdx = 0;
  const updateSetCalls: Record<string, unknown>[] = [];
  const updateWhereMock = jest.fn().mockResolvedValue(undefined);
  const updateSetMock = jest.fn((values: Record<string, unknown>) => {
    updateSetCalls.push(values);
    return { where: updateWhereMock };
  });
  const selectMock = jest.fn(() => {
    const rows = selectResults[selectIdx++] ?? [];
    const chain = {
      from: jest.fn(),
      where: jest.fn(),
      orderBy: jest.fn(),
      limit: jest.fn(() => Promise.resolve(rows)),
      then: (
        onFulfilled?: (value: unknown[]) => unknown,
        onRejected?: (reason: unknown) => unknown,
      ) => Promise.resolve(rows).then(onFulfilled, onRejected),
    };
    chain.from.mockReturnValue(chain);
    chain.where.mockReturnValue(chain);
    chain.orderBy.mockReturnValue(chain);
    return chain;
  });
  const insertValuesMock = jest.fn().mockResolvedValue(undefined);
  const pg = {
    db: {
      select: selectMock,
      insert: jest.fn(() => ({ values: insertValuesMock })),
      update: jest.fn(() => ({ set: updateSetMock })),
    },
  };
  return {
    pg,
    updateSetMock,
    updateSetCalls,
    updateWhereMock,
    insertValuesMock,
  };
}

describe('QrLoginService claim reconciliation', () => {
  it('finishes a completed login attempt without a frontend poll', async () => {
    const now = new Date();
    const attempt = {
      id: 'attempt-1',
      status: 'waiting_snapshot',
      purpose: 'login',
      ownerUserId: null,
      expectedFriendCode: null,
      cabinetUserId: 42,
      rivalName: 'TARGET',
      computedRating: 15_000,
      botUserFriendCode: 'bot-1',
      dxnetJobId: 'job-1',
      resolvedFriendCode: null,
      token: null,
      refreshToken: null,
      error: null,
      createdAt: now,
      updatedAt: now,
    };
    const { pg, updateSetMock } = makePgMock([[attempt], [attempt]]);
    const users = {
      findOrCreateByFriendCode: jest.fn().mockResolvedValue({
        user: {
          _id: '507f1f77bcf86cd799439011',
          friendCode: '123456789012345',
          cabinetUserId: 42,
          profile: { username: 'TARGET' },
        },
        created: false,
      }),
      updateLastActiveAt: jest.fn().mockResolvedValue(undefined),
    };
    const service = new QrLoginService(
      {} as never,
      users as never,
      {
        resolveAttemptSnapshot: jest.fn().mockResolvedValue({
          kind: 'found',
          friendCode: '123456789012345',
          botFriendCode: 'bot-1',
        }),
      } as never,
      {
        issueTokenForUser: jest.fn().mockResolvedValue({
          token: 'token-1',
          refreshToken: 'refresh-1',
          user: { id: '507f1f77bcf86cd799439011' },
        }),
      } as never,
      pg as never,
      {
        getWorker: jest.fn().mockResolvedValue({
          id: 'job-1',
          status: 'completed',
          botUserFriendCode: 'bot-1',
          cabinetFriendshipStatus: 'ready',
          result: { friendsUpdatedAt: now.toISOString() },
          updatedAt: now.toISOString(),
        }),
      } as never,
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
    );

    await (
      service as unknown as { runClaimAttemptReconcile(): Promise<void> }
    ).runClaimAttemptReconcile();

    expect(updateSetMock).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'matched',
        resolvedFriendCode: '123456789012345',
        token: 'token-1',
        refreshToken: 'refresh-1',
      }),
    );
  });
});

describe('QrLoginService cabinet binding fencing', () => {
  it('does not let an old binding attempt overwrite a newer binding', async () => {
    const { pg, updateSetMock } = makePgMock();
    const service = new QrLoginService(
      {} as never,
      {
        bindCabinetUserIdIfUnbound: jest.fn().mockResolvedValue(false),
      } as never,
      {} as never,
      {} as never,
      pg as never,
      {} as never,
      {} as never,
    );

    await (
      service as unknown as {
        completeCabinetBindingClaim(
          attempt: Record<string, unknown>,
          friendCode: string,
        ): Promise<void>;
      }
    ).completeCabinetBindingClaim(
      {
        id: 'attempt-2',
        status: 'waiting_snapshot',
        purpose: 'cabinet_binding',
        ownerUserId: '507f1f77bcf86cd799439011',
        expectedFriendCode: '123456789012345',
        cabinetUserId: 42,
      },
      '123456789012345',
    );

    expect(updateSetMock).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'failed',
        error: expect.stringContaining('未覆盖') as string,
      }),
    );
  });
});
