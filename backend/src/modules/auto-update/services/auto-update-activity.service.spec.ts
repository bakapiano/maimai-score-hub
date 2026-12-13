/* eslint-disable @typescript-eslint/no-unsafe-argument */
import { AutoUpdateActivityService } from './auto-update-activity.service';

describe('AutoUpdateActivityService', () => {
  it('records activity by scheduling a settled full update', async () => {
    let capturedSet: Record<string, unknown> | null = null;
    const updateBuilder: { set: jest.Mock; where: jest.Mock } = {
      set: jest.fn((patch: Record<string, unknown>) => {
        capturedSet = patch;
        return updateBuilder;
      }),
      where: jest.fn().mockResolvedValue(undefined),
    };
    const pg = {
      db: {
        update: jest.fn(() => updateBuilder),
      },
    };
    const service = new AutoUpdateActivityService(
      pg as any,
      {
        settledFullUpdateDelayMs: 45 * 60 * 1000,
      } as any,
    );
    const at = new Date('2026-07-05T06:00:00.000Z');

    await service.recordActivitySignal({
      friendCode: '634142510810999',
      at,
    });

    expect(pg.db.update).toHaveBeenCalledTimes(1);
    expect(capturedSet).toEqual({
      lastAutoUpdateActivityAt: at,
      pendingFullUpdateAt: new Date('2026-07-05T06:45:00.000Z'),
      schedulerVersion: 'rival-first-v1',
    });
  });
});
