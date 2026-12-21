import type { Logger } from '@nestjs/common';

import { CabinetIdentityMatcherService } from './cabinet-identity-matcher.service';

const REFRESHED_AT = new Date('2026-12-21T00:00:00.000Z');

function makePreviewMatcher(input: {
  friends: Array<{
    friendCode: string;
    userName: string | null;
    rating: number | null;
    awakeningCount?: number | null;
  }>;
  boundToOther?: string[];
}) {
  const pg = {
    db: {
      select: jest.fn(() => ({
        from: jest.fn(() => ({
          where: jest.fn().mockResolvedValue(
            (input.boundToOther ?? []).map((friendCode) => ({
              friendCode,
            })),
          ),
        })),
      })),
    },
  };
  const service = new CabinetIdentityMatcherService(
    {} as never,
    {} as never,
    {
      get: jest.fn().mockResolvedValue({
        updatedAt: REFRESHED_AT,
        friends: input.friends,
      }),
    } as never,
    {} as never,
    pg as never,
    {} as never,
  );
  const logger = (service as unknown as { logger: Logger }).logger;
  const logSpy = jest.spyOn(logger, 'log').mockImplementation(() => undefined);
  const warnSpy = jest
    .spyOn(logger, 'warn')
    .mockImplementation(() => undefined);
  return { service, pg, logSpy, warnSpy };
}

function makePreviewAttempt(
  rivalName: string,
  rating: number,
  overrides: Record<string, unknown> = {},
) {
  return {
    id: 'attempt-preview',
    status: 'waiting_snapshot',
    purpose: 'login',
    cabinetUserId: 1001,
    rivalName,
    computedRating: rating,
    expectedAwakeningCount: null,
    ratingSource: 'preview',
    beforeFriendCodes: null,
    botUserFriendCode: '999999999999999',
    createdAt: REFRESHED_AT,
    updatedAt: REFRESHED_AT,
    ...overrides,
  };
}

describe('CabinetIdentityMatcherService preview prepareIdentity', () => {
  it('uses native playerRating/totalAwake directly without querying musics (including 0-rating beginners)', async () => {
    const selectMock = jest.fn();
    const service = new CabinetIdentityMatcherService(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { db: { select: selectMock } } as never,
      {} as never,
    );
    const logger = (service as unknown as { logger: Logger }).logger;
    const logSpy = jest
      .spyOn(logger, 'log')
      .mockImplementation(() => undefined);

    const veteran = await service.prepareIdentity({
      cabinetUserId: 10001,
      rivalName: 'ｍａｉｍａｉ',
      hash: '',
      music: [],
      playerRating: 16_322,
      totalAwake: 893,
      lastRomVersion: '1.60.00',
      lastDataVersion: '1.60.01',
    });
    expect(veteran).toEqual({
      cabinetUserId: 10001,
      rivalName: 'ｍａｉｍａｉ',
      rating: 16_322,
      totalAwake: 893,
      ratingSource: 'preview',
      lastRomVersion: '1.60.00',
      lastDataVersion: '1.60.01',
    });
    expect(selectMock).not.toHaveBeenCalled();
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('lastRomVersion=1.60.00'),
    );

    const beginner = await service.prepareIdentity({
      cabinetUserId: 10002,
      rivalName: 'NEWBIE',
      hash: '',
      music: [],
      playerRating: 0,
      totalAwake: 0,
    });
    expect(beginner).toEqual({
      cabinetUserId: 10002,
      rivalName: 'NEWBIE',
      rating: 0,
      totalAwake: 0,
      ratingSource: 'preview',
    });
    expect(selectMock).not.toHaveBeenCalled();
  });
});

describe('CabinetIdentityMatcherService preview matching & hardening', () => {
  it('requires exact rating (no ±50 tolerance) and matching awakeningCount in preview mode', async () => {
    const { service, warnSpy } = makePreviewMatcher({
      friends: [
        {
          friendCode: '111111111111111',
          userName: 'PLAYER',
          rating: 16_323,
          awakeningCount: 893,
        },
        {
          friendCode: '222222222222222',
          userName: 'PLAYER',
          rating: 16_322,
          awakeningCount: 500,
        },
      ],
    });

    const res = await service.resolveAttemptSnapshot(
      makePreviewAttempt('PLAYER', 16_322, {
        expectedAwakeningCount: 893,
      }) as never,
      REFRESHED_AT,
    );
    expect(res.kind).toBe('failed');
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('reason=awakening_mismatch'),
    );
  });

  it('excludes friendCodes already bound to a different cabinetUserId', async () => {
    const { service } = makePreviewMatcher({
      friends: [
        {
          friendCode: '111111111111111',
          userName: 'PLAYER',
          rating: 15_000,
          awakeningCount: 200,
        },
        {
          friendCode: '222222222222222',
          userName: 'PLAYER',
          rating: 15_000,
          awakeningCount: 200,
        },
      ],
      boundToOther: ['111111111111111'],
    });

    await expect(
      service.resolveAttemptSnapshot(
        makePreviewAttempt('PLAYER', 15_000, {
          expectedAwakeningCount: 200,
        }) as never,
        REFRESHED_AT,
      ),
    ).resolves.toEqual({
      kind: 'found',
      friendCode: '222222222222222',
      botFriendCode: '999999999999999',
    });
  });
});

describe('CabinetIdentityMatcherService preview delta & zero-activity', () => {
  it('uses pre-addRival delta to disambiguate identical non-zero preview candidates', async () => {
    const { service } = makePreviewMatcher({
      friends: [
        {
          friendCode: '111111111111111',
          userName: 'TWIN',
          rating: 15_000,
          awakeningCount: 200,
        },
        {
          friendCode: '222222222222222',
          userName: 'TWIN',
          rating: 15_000,
          awakeningCount: 200,
        },
      ],
    });

    await expect(
      service.resolveAttemptSnapshot(
        makePreviewAttempt('TWIN', 15_000, {
          expectedAwakeningCount: 200,
          beforeFriendCodes: ['111111111111111'],
        }) as never,
        REFRESHED_AT,
      ),
    ).resolves.toEqual({
      kind: 'found',
      friendCode: '222222222222222',
      botFriendCode: '999999999999999',
    });
  });

  it('fails closed for ambiguous zero-activity accounts even when delta has one new friend', async () => {
    const { service, warnSpy } = makePreviewMatcher({
      friends: [
        {
          friendCode: '111111111111111',
          userName: 'ｍａｉｍａｉ',
          rating: 0,
          awakeningCount: 0,
        },
        {
          friendCode: '222222222222222',
          userName: 'ｍａｉｍａｉ',
          rating: 0,
          awakeningCount: 0,
        },
      ],
    });

    const result = await service.resolveAttemptSnapshot(
      makePreviewAttempt('ｍａｉｍａｉ', 0, {
        expectedAwakeningCount: 0,
        beforeFriendCodes: ['111111111111111'],
      }) as never,
      REFRESHED_AT,
    );
    expect(result.kind).toBe('failed');
    if (result.kind === 'failed') {
      expect(result.error).toContain('friendCode');
    }
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('reason=ambiguous_zero_activity'),
    );
  });
});
