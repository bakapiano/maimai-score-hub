import { DxnetRoutingControlService } from './dxnet-routing-control.service';

function makeSelectBuilder(rows: unknown[]) {
  const builder: Record<string, jest.Mock> = {};
  builder.from = jest.fn(() => builder);
  builder.where = jest.fn(() => builder);
  builder.limit = jest.fn().mockResolvedValue(rows);
  return builder;
}

describe('DxnetRoutingControlService', () => {
  it('defaults to manual update and QR identity claim flows', async () => {
    const db = {
      select: jest.fn(() => makeSelectBuilder([])),
    };
    const service = new DxnetRoutingControlService({ db } as never);

    await expect(service.get()).resolves.toMatchObject({
      epoch: 0,
      enabledClaimFlows: ['manual_update', 'qr_identity'],
    });
  });

  it('patches the manual canary and filters a persisted legacy flow', async () => {
    const current = {
      key: 'singleton',
      epoch: 3,
      botAllowlist: null,
      enabledClaimFlows: ['auto_recent_event', 'manual_update'],
      claimCanaryByFlow: {
        manual_update: ['manual-user'],
      },
    };
    let capturedSet: Record<string, unknown> | null = null;
    const updateBuilder: {
      set: jest.Mock;
      where: jest.Mock;
      returning: jest.Mock;
    } = {
      set: jest.fn((patch: Record<string, unknown>) => {
        capturedSet = patch;
        return updateBuilder;
      }),
      where: jest.fn(() => updateBuilder),
      returning: jest.fn().mockResolvedValue([
        {
          ...current,
          epoch: 4,
          claimCanaryByFlow: {
            ...current.claimCanaryByFlow,
            manual_update: ['next-user'],
          },
        },
      ]),
    };
    const db = {
      select: jest.fn(() => makeSelectBuilder([current])),
      update: jest.fn(() => updateBuilder),
    };
    const service = new DxnetRoutingControlService({ db } as never);

    await expect(
      service.patch({
        expectedEpoch: 3,
        claimCanaryByFlow: { manual_update: ['next-user', 'next-user'] },
      }),
    ).resolves.toMatchObject({
      epoch: 4,
      enabledClaimFlows: ['manual_update'],
      claimCanaryByFlow: {
        manual_update: ['next-user'],
      },
    });

    expect(db.update).toHaveBeenCalledTimes(1);
    expect(capturedSet).toMatchObject({
      claimCanaryByFlow: { manual_update: ['next-user'] },
    });
    expect(capturedSet).toHaveProperty('epoch');
  });

  it('returns default claim flows for fresh seeded and untouched epoch-0 rows while honoring explicit empty overrides (C1)', async () => {
    const seededRow = {
      key: 'singleton',
      epoch: 0,
      botAllowlist: null,
      enabledClaimFlows: ['manual_update', 'qr_identity'],
      claimCanaryByFlow: {},
    };
    const untouchedEmptyRow = {
      key: 'singleton',
      epoch: 0,
      botAllowlist: null,
      enabledClaimFlows: [],
      claimCanaryByFlow: {},
    };
    const explicitlyDisabledRow = {
      key: 'singleton',
      epoch: 1,
      botAllowlist: null,
      enabledClaimFlows: [],
      claimCanaryByFlow: {},
    };

    const selectQueue = [
      [seededRow],
      [untouchedEmptyRow],
      [explicitlyDisabledRow],
    ];
    const db = {
      select: jest.fn(() => makeSelectBuilder(selectQueue.shift() ?? [])),
    };
    const service = new DxnetRoutingControlService({ db } as never);

    await expect(service.get()).resolves.toMatchObject({
      epoch: 0,
      enabledClaimFlows: ['manual_update', 'qr_identity'],
    });
    await expect(service.get()).resolves.toMatchObject({
      epoch: 0,
      enabledClaimFlows: ['manual_update', 'qr_identity'],
    });
    await expect(service.get()).resolves.toMatchObject({
      epoch: 1,
      enabledClaimFlows: [],
    });
  });
});

describe('DxnetRoutingControlService untouched epoch-0 patch materialization (C-R2-06)', () => {
  it('materializes default claim flows when patching an unrelated field on an untouched epoch-0 empty row (C-R2-06)', async () => {
    const untouched = {
      key: 'singleton',
      epoch: 0,
      botAllowlist: null,
      enabledClaimFlows: [],
      claimCanaryByFlow: {},
    };
    let capturedSet: Record<string, unknown> | null = null;
    const updateBuilder: {
      set: jest.Mock;
      where: jest.Mock;
      returning: jest.Mock;
    } = {
      set: jest.fn((patch: Record<string, unknown>) => {
        capturedSet = patch;
        return updateBuilder;
      }),
      where: jest.fn(() => updateBuilder),
      returning: jest.fn().mockResolvedValue([
        {
          ...untouched,
          epoch: 1,
          botAllowlist: ['bot-a'],
          enabledClaimFlows: ['manual_update', 'qr_identity'],
        },
      ]),
    };
    const db = {
      select: jest.fn(() => makeSelectBuilder([untouched])),
      update: jest.fn(() => updateBuilder),
    };
    const service = new DxnetRoutingControlService({ db } as never);

    await expect(
      service.patch({ expectedEpoch: 0, botAllowlist: ['bot-a'] }),
    ).resolves.toMatchObject({
      epoch: 1,
      botAllowlist: ['bot-a'],
      enabledClaimFlows: ['manual_update', 'qr_identity'],
    });
    expect(capturedSet).toMatchObject({
      botAllowlist: ['bot-a'],
      enabledClaimFlows: ['manual_update', 'qr_identity'],
    });
  });
});
