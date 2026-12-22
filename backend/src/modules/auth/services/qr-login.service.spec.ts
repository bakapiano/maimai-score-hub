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

type GuardUserRecord = {
  _id: string;
  friendCode: string;
  cabinetUserId: number | null;
  profile: Record<string, unknown> | null;
};

function makeGuardAttempt(overrides: Record<string, unknown> = {}) {
  const now = new Date();
  return {
    id: 'attempt-guard-1',
    status: 'waiting_snapshot',
    purpose: 'login',
    ownerUserId: null,
    expectedFriendCode: null,
    cabinetUserId: 999_999,
    rivalName: 'VICTIM',
    computedRating: 15_000,
    botUserFriendCode: 'bot-1',
    dxnetJobId: 'job-guard-1',
    resolvedFriendCode: null,
    token: null,
    refreshToken: null,
    error: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeGuardFixture(input: {
  user: GuardUserRecord;
  bindResult?: boolean;
  resolvedFriendCode?: string;
}) {
  const { pg, updateSetMock } = makePgMock();
  const updateCalls: Array<[string, Record<string, unknown>]> = [];
  const users = {
    findOrCreateByFriendCode: jest.fn().mockResolvedValue({
      user: input.user,
      created: false,
    }),
    bindCabinetUserIdIfUnbound: jest
      .fn()
      .mockResolvedValue(input.bindResult ?? true),
    update: jest.fn((id: string, patch: Record<string, unknown>) => {
      updateCalls.push([id, patch]);
      return Promise.resolve({
        ...input.user,
        cabinetUserId: input.user.cabinetUserId ?? 999_999,
        ...patch,
      });
    }),
    updateLastActiveAt: jest.fn().mockResolvedValue(undefined),
  };
  const auth = {
    issueTokenForUser: jest.fn().mockResolvedValue({
      token: 'tok-unbound',
      refreshToken: 'ref-unbound',
      user: { id: input.user._id },
    }),
  };
  const metrics = {
    recordAuthLogin: jest.fn(),
    recordAuthRegister: jest.fn(),
  };
  const identityMatcher = input.resolvedFriendCode
    ? {
        resolveFriendCode: jest
          .fn()
          .mockResolvedValue(input.resolvedFriendCode),
      }
    : {};
  const service = new QrLoginService(
    {} as never,
    users as never,
    identityMatcher as never,
    auth as never,
    pg as never,
    {} as never,
    {} as never,
    metrics as never,
  );
  return { service, users, auth, metrics, updateSetMock, updateCalls };
}

describe('QrLoginService slow-path cabinetUserId overwrite guard', () => {
  it('refuses login and does not overwrite when resolved friendCode is already bound to a different cabinetUserId', async () => {
    const { service, users, auth, metrics, updateSetMock } = makeGuardFixture({
      user: {
        _id: '507f1f77bcf86cd799439011',
        friendCode: '123456789012345',
        cabinetUserId: 100_001,
        profile: { username: 'VICTIM' },
      },
    });

    await (
      service as unknown as {
        completeResolvedClaim(
          attempt: Record<string, unknown>,
          friendCode: string,
        ): Promise<void>;
      }
    ).completeResolvedClaim(makeGuardAttempt(), '123456789012345');

    expect(users.bindCabinetUserIdIfUnbound).not.toHaveBeenCalled();
    expect(users.update).not.toHaveBeenCalled();
    expect(auth.issueTokenForUser).not.toHaveBeenCalled();
    expect(updateSetMock).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'failed',
        error: expect.stringContaining('已绑定其他机台二维码') as string,
      }),
    );
    expect(metrics.recordAuthRegister).toHaveBeenCalledWith(
      'cabinet_qr',
      'failed',
      'cabinet_user_mismatch',
    );
  });

  it('binds atomically when existing user has no cabinetUserId yet', async () => {
    const { service, users, auth, metrics, updateSetMock, updateCalls } =
      makeGuardFixture({
        user: {
          _id: '507f1f77bcf86cd799439012',
          friendCode: '123456789012346',
          cabinetUserId: null,
          profile: null,
        },
        bindResult: true,
      });

    await (
      service as unknown as {
        completeResolvedClaim(
          attempt: Record<string, unknown>,
          friendCode: string,
        ): Promise<void>;
      }
    ).completeResolvedClaim(
      makeGuardAttempt({ rivalName: 'NEWBIE' }),
      '123456789012346',
    );

    expect(users.bindCabinetUserIdIfUnbound).toHaveBeenCalledWith(
      '507f1f77bcf86cd799439012',
      999_999,
    );
    expect(updateCalls).toHaveLength(1);
    expect(updateCalls[0][1]).not.toHaveProperty('cabinetUserId');
    expect(auth.issueTokenForUser).toHaveBeenCalledTimes(1);
    expect(updateSetMock).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'matched',
        resolvedFriendCode: '123456789012346',
        token: 'tok-unbound',
        refreshToken: 'ref-unbound',
      }),
    );
    expect(metrics.recordAuthRegister).toHaveBeenCalledWith(
      'cabinet_qr',
      'success',
    );
  });

  it('refuses login when atomic bind loses a race to another cabinetUserId', async () => {
    const { service, users, auth, metrics, updateSetMock } = makeGuardFixture({
      user: {
        _id: '507f1f77bcf86cd799439013',
        friendCode: '123456789012347',
        cabinetUserId: null,
        profile: { username: 'RACED' },
      },
      bindResult: false,
    });

    await (
      service as unknown as {
        completeResolvedClaim(
          attempt: Record<string, unknown>,
          friendCode: string,
        ): Promise<void>;
      }
    ).completeResolvedClaim(
      makeGuardAttempt({ rivalName: 'RACED' }),
      '123456789012347',
    );

    expect(users.update).not.toHaveBeenCalled();
    expect(auth.issueTokenForUser).not.toHaveBeenCalled();
    expect(updateSetMock).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'failed' }),
    );
    expect(metrics.recordAuthRegister).toHaveBeenCalledWith(
      'cabinet_qr',
      'failed',
      'cabinet_user_mismatch',
    );
  });
});

describe('QrLoginService legacy runSlowPath overwrite guard', () => {
  it('blocks overwrite on the legacy runSlowPath fallback', async () => {
    const { service, users, auth, metrics, updateSetMock } = makeGuardFixture({
      user: {
        _id: '507f1f77bcf86cd799439014',
        friendCode: '123456789012348',
        cabinetUserId: 100_002,
        profile: { username: 'LEGACY_VICTIM' },
      },
      resolvedFriendCode: '123456789012348',
    });

    await (
      service as unknown as {
        runSlowPath(
          attemptId: string,
          identity: {
            cabinetUserId: number;
            rivalName: string;
            rating: number;
            bot: { friendCode: string };
          },
        ): Promise<void>;
      }
    ).runSlowPath('attempt-legacy-1', {
      cabinetUserId: 888_888,
      rivalName: 'LEGACY_VICTIM',
      rating: 15_000,
      bot: { friendCode: 'bot-1' },
    });

    expect(users.bindCabinetUserIdIfUnbound).not.toHaveBeenCalled();
    expect(users.update).not.toHaveBeenCalled();
    expect(auth.issueTokenForUser).not.toHaveBeenCalled();
    expect(updateSetMock).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'failed',
        error: expect.stringContaining('已绑定其他机台二维码') as string,
      }),
    );
    expect(metrics.recordAuthRegister).toHaveBeenCalledWith(
      'cabinet_qr',
      'failed',
      'cabinet_user_mismatch',
    );
  });
});
