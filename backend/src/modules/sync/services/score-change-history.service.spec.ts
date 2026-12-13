import type { ScoreChangeRow } from '../../../common/pg/schema';
import { ScoreChangeHistoryService } from './score-change-history.service';

function makeSelectChain<T>(rows: T[]) {
  const chain = {
    from: jest.fn(),
    where: jest.fn(),
    orderBy: jest.fn(),
    limit: jest.fn(),
    then: (
      onFulfilled?: (value: T[]) => unknown,
      onRejected?: (reason: unknown) => unknown,
    ) => Promise.resolve(rows).then(onFulfilled, onRejected),
  };
  chain.from.mockReturnValue(chain);
  chain.where.mockReturnValue(chain);
  chain.orderBy.mockReturnValue(chain);
  chain.limit.mockReturnValue(chain);
  return chain;
}

function makeChangeRow(
  overrides: Partial<ScoreChangeRow> = {},
): ScoreChangeRow {
  return {
    id: 'chg-1',
    changeSetId: 'set-1',
    friendCode: '123456789012345',
    ownerUserId: null,
    observedAt: new Date('2026-08-18T02:00:00.000Z'),
    sourceType: 'cabinet_qr_update',
    sourceId: 'src-1',
    syncId: 'sync-1',
    beforeScoreVersion: 0,
    afterScoreVersion: 1,
    musicId: '17',
    chartIndex: 3,
    type: 'standard',
    before: { score: '99.0000%', dxScore: '900', rating: 100 },
    after: { score: '100.0000%', dxScore: '1000', rating: 200 },
    changedFields: ['score', 'dxScore', 'rating'],
    achievementDelta: 1,
    dxScoreDelta: 100,
    ratingDelta: 100,
    fcRankDelta: null,
    fsRankDelta: null,
    createdAt: new Date('2026-08-18T02:00:00.000Z'),
    ...overrides,
  };
}

// eslint-disable-next-line max-lines-per-function
describe('ScoreChangeHistoryService', () => {
  it('groups score/dxScore changes into chart-specific cids', async () => {
    const chain = makeSelectChain([
      { friendCode: 'friend-a', musicId: '17', chartIndex: 3 },
      { friendCode: 'friend-a', musicId: '100018', chartIndex: 10 },
      { friendCode: 'friend-b', musicId: '18', chartIndex: 4 },
    ]);
    const pg = {
      db: { selectDistinct: jest.fn().mockReturnValue(chain) },
    };
    const service = new ScoreChangeHistoryService(pg as never);
    const start = new Date('2026-08-18T02:00:00.000Z');
    const end = new Date('2026-08-18T02:30:00.000Z');

    await expect(
      service.changedScoreChartsByFriendBetween(start, end),
    ).resolves.toEqual([
      { friendCode: 'friend-a', musicIds: ['17_3', '100018_0'] },
      { friendCode: 'friend-b', musicIds: ['18_4'] },
    ]);
    expect(pg.db.selectDistinct).toHaveBeenCalledTimes(1);
    expect(chain.where).toHaveBeenCalledTimes(1);
    expect(chain.orderBy).toHaveBeenCalledTimes(1);
  });

  it('lists distinct friend codes observed in a window', async () => {
    const chain = makeSelectChain([
      { friendCode: '111111111111111' },
      { friendCode: '222222222222222' },
    ]);
    const pg = {
      db: { selectDistinct: jest.fn().mockReturnValue(chain) },
    };
    const service = new ScoreChangeHistoryService(pg as never);

    await expect(
      service.distinctFriendCodesObservedBetween(
        new Date('2026-08-18T00:00:00.000Z'),
        new Date('2026-08-19T00:00:00.000Z'),
      ),
    ).resolves.toEqual(['111111111111111', '222222222222222']);
  });

  it('paginates chart history with base64url (observedAt, id) cursor and rejects malformed cursors', async () => {
    const row1 = makeChangeRow({
      id: 'chg-2',
      observedAt: new Date('2026-08-18T03:00:00.000Z'),
    });
    const row2 = makeChangeRow({
      id: 'chg-1',
      observedAt: new Date('2026-08-18T02:00:00.000Z'),
    });
    const page1Chain = makeSelectChain([row1, row2]);
    const page2Chain = makeSelectChain([row2]);
    const select = jest
      .fn()
      .mockReturnValueOnce(page1Chain)
      .mockReturnValueOnce(page2Chain);
    const service = new ScoreChangeHistoryService({
      db: { select },
    } as never);

    const first = await service.listForUser('123456789012345', {
      musicId: '17',
      chartIndex: 3,
      type: 'standard',
      limit: 1,
    });
    expect(first.items).toHaveLength(1);
    expect(first.items[0].id).toBe('chg-2');
    expect(first.nextCursor).toBeTruthy();

    const second = await service.listForUser('123456789012345', {
      musicId: '17',
      chartIndex: 3,
      type: 'standard',
      limit: 1,
      cursor: first.nextCursor!,
    });
    expect(second.items).toHaveLength(1);
    expect(second.items[0].id).toBe('chg-1');
    expect(second.nextCursor).toBeNull();

    await expect(
      service.listForUser('123456789012345', {
        musicId: '17',
        chartIndex: 3,
        type: 'standard',
        limit: 10,
        cursor: 'not-valid-json',
      }),
    ).rejects.toMatchObject({
      status: 400,
      response: { code: 'INVALID_SCORE_CHANGE_CURSOR' },
    });
  });

  it('returns calendar day buckets using timezone-aware SQL and detects earlier history', async () => {
    const query = jest.fn().mockResolvedValue([
      { day: '2026-08-18', count: 5 },
      { day: '2026-08-17', count: 2 },
    ]);
    const earlierChain = makeSelectChain([{ id: 'older-1' }]);
    const service = new ScoreChangeHistoryService({
      query,
      db: { select: jest.fn().mockReturnValue(earlierChain) },
    } as never);

    const from = Date.parse('2026-08-01T00:00:00.000Z');
    const to = Date.parse('2026-08-31T00:00:00.000Z');
    const result = await service.getCalendarForUser('123456789012345', {
      from,
      to,
      timeZone: 'Asia/Shanghai',
      dayStartHour: 6,
    });

    expect(result).toEqual({
      days: [
        { day: '2026-08-18', count: 5 },
        { day: '2026-08-17', count: 2 },
      ],
      hasEarlier: true,
    });
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('AT TIME ZONE'),
      ['123456789012345', new Date(from), new Date(to), 'Asia/Shanghai', 6],
    );

    await expect(
      service.getCalendarForUser('123456789012345', {
        from,
        to,
        timeZone: 'Mars/Olympus',
        dayStartHour: 6,
      }),
    ).rejects.toMatchObject({
      status: 400,
      response: { code: 'INVALID_TIME_ZONE' },
    });
  });
});
