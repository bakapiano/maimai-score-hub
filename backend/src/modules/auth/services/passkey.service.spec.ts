import { ConflictException, NotFoundException } from '@nestjs/common';
import * as SimpleWebAuthn from '@simplewebauthn/server';
import { PasskeyService } from './passkey.service';

jest.mock('@simplewebauthn/server', () => ({
  generateAuthenticationOptions: jest.fn(),
  generateRegistrationOptions: jest.fn(),
  verifyAuthenticationResponse: jest.fn(),
  verifyRegistrationResponse: jest.fn(),
}));

const USER_ID = '507f1f77bcf86cd799439011';
const CRED_ROW_ID = '507f1f77bcf86cd799439022';

function makeHarness(overrides?: {
  selectRows?: unknown[][];
  insertReturning?: unknown[];
  insertError?: Error;
  updateReturning?: unknown[];
  deleteReturning?: unknown[];
}) {
  let selectIdx = 0;

  const insertValues = jest.fn(() => ({
    returning: jest.fn(() =>
      overrides?.insertError
        ? Promise.reject(overrides.insertError)
        : Promise.resolve(overrides?.insertReturning ?? []),
    ),
  }));
  const updateSet = jest.fn(() => ({
    where: jest.fn(() =>
      Object.assign(Promise.resolve(undefined), {
        returning: jest.fn(() =>
          Promise.resolve(overrides?.updateReturning ?? []),
        ),
      }),
    ),
  }));
  const select = jest.fn(() => {
    const rows = overrides?.selectRows?.[selectIdx++] ?? [];
    const chain = {
      from: jest.fn(),
      where: jest.fn(),
      orderBy: jest.fn(() => Promise.resolve(rows)),
      limit: jest.fn(() => Promise.resolve(rows)),
      then: (
        onFulfilled?: (value: unknown[]) => unknown,
        onRejected?: (reason: unknown) => unknown,
      ) => Promise.resolve(rows).then(onFulfilled, onRejected),
    };
    chain.from.mockReturnValue(chain);
    chain.where.mockReturnValue(chain);
    return chain;
  });
  const del = jest.fn(() => ({
    where: jest.fn(() => ({
      returning: jest.fn(() =>
        Promise.resolve(overrides?.deleteReturning ?? []),
      ),
    })),
  }));

  const pg = {
    db: {
      select,
      insert: jest.fn(() => ({ values: insertValues })),
      update: jest.fn(() => ({ set: updateSet })),
      delete: del,
    },
  };
  const users = {
    getById: jest.fn().mockResolvedValue({
      id: USER_ID,
      _id: USER_ID,
      friendCode: '123456789012345',
      passwordUpdatedAt: null,
    }),
    verifyAccountPassword: jest.fn().mockResolvedValue({
      hasPassword: true,
      valid: true,
      passwordUpdatedAt: null,
    }),
  };
  const auth = {
    updateLastActiveAt: jest.fn(),
    issueTokenForUser: jest.fn().mockResolvedValue({
      token: 'jwt-1',
      refreshToken: 'rt-1',
      user: { id: USER_ID, friendCode: '123456789012345' },
    }),
  };
  const redis = {
    key: jest.fn((k: string) => `test:${k}`),
    getJson: jest.fn().mockResolvedValue(null),
    setJson: jest.fn().mockResolvedValue(undefined),
    getDelJson: jest.fn().mockResolvedValue(null),
    incrementWithExpiry: jest.fn().mockResolvedValue(1),
    del: jest.fn().mockResolvedValue(undefined),
  };
  const config = {
    get: jest.fn((_k: string, fallback?: string) => fallback),
  };

  const service = new PasskeyService(
    pg as never,
    users as never,
    auth as never,
    redis as never,
    config as never,
  );
  return { service, pg, insertValues, updateSet, users, auth, redis };
}

describe('PasskeyService (PG)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('maps PG unique violation (23505) on registration to ConflictException', async () => {
    const { service, redis } = makeHarness({
      selectRows: [[{ count: 0 }]],
      insertError: Object.assign(new Error('duplicate key'), { code: '23505' }),
    });
    redis.getDelJson.mockResolvedValue({
      type: 'registration',
      challenge: 'chal-1',
      userId: USER_ID,
      passwordUpdatedAt: null,
    });
    jest.mocked(SimpleWebAuthn.verifyRegistrationResponse).mockResolvedValue({
      verified: true,
      registrationInfo: {
        userVerified: true,
        credentialDeviceType: 'multiDevice',
        credentialBackedUp: true,
        credential: {
          id: 'cred-dup',
          publicKey: new Uint8Array([1, 2, 3]),
          counter: 0,
          transports: ['internal'],
        },
      },
    } as never);

    await expect(
      service.verifyRegistration(USER_ID, 'cer-1', 'My Mac', {
        response: {},
      }),
    ).rejects.toThrow(ConflictException);
  });

  it('updates counter via GREATEST on successful authentication', async () => {
    const now = new Date();
    const { service, redis, updateSet, auth } = makeHarness({
      selectRows: [
        [
          {
            id: CRED_ROW_ID,
            userId: USER_ID,
            credentialId: 'cred-1',
            publicKey: Buffer.from([1, 2, 3]),
            counter: 5,
            transports: ['internal'],
            deviceType: 'multiDevice',
            backedUp: true,
            name: 'Mac',
            lastUsedAt: null,
            createdAt: now,
            updatedAt: now,
          },
        ],
      ],
    });
    redis.getDelJson.mockResolvedValue({
      type: 'authentication',
      challenge: 'chal-2',
    });
    jest.mocked(SimpleWebAuthn.verifyAuthenticationResponse).mockResolvedValue({
      verified: true,
      authenticationInfo: {
        userVerified: true,
        newCounter: 6,
        credentialBackedUp: true,
        credentialDeviceType: 'multiDevice',
      },
    } as never);

    const res = await service.verifyAuthentication('127.0.0.1', 'cer-2', {
      id: 'cred-1',
      response: {},
    });
    expect(res.token).toBe('jwt-1');
    expect(updateSet).toHaveBeenCalledWith(
      expect.objectContaining({
        backedUp: true,
        deviceType: 'multiDevice',
      }),
    );
    expect(auth.issueTokenForUser).toHaveBeenCalledTimes(1);
  });

  it('renames and returns PasskeySummary with string id', async () => {
    const now = new Date('2026-10-01T00:00:00.000Z');
    const { service } = makeHarness({
      updateReturning: [
        {
          id: CRED_ROW_ID,
          name: 'Work Laptop',
          transports: ['internal'],
          deviceType: 'multiDevice',
          backedUp: true,
          createdAt: now,
          lastUsedAt: null,
        },
      ],
    });

    const summary = await service.rename(USER_ID, CRED_ROW_ID, ' Work Laptop ');
    expect(summary).toEqual({
      id: CRED_ROW_ID,
      name: 'Work Laptop',
      transports: ['internal'],
      deviceType: 'multiDevice',
      backedUp: true,
      createdAt: now.toISOString(),
      lastUsedAt: null,
    });
  });

  it('rejects non-entity-id passkey delete with NotFoundException', async () => {
    const { service } = makeHarness();
    await expect(
      service.delete(USER_ID, 'not-a-hex-id', 'secret'),
    ).rejects.toThrow(NotFoundException);
  });
});
