/* eslint-disable @typescript-eslint/no-unsafe-assignment */
import { AutoUpdateMetricsService } from './auto-update-metrics.service';

describe('AutoUpdateMetricsService', () => {
  it('records one structured observability pressure row per auto-update project', async () => {
    const pg = {
      query: jest
        .fn()
        .mockResolvedValueOnce([{ count: 259 }])
        .mockResolvedValueOnce([
          { pending: 92, queue_percentiles_ms: [1_066_267, 2_266_477] },
        ])
        .mockResolvedValueOnce([
          { pending: 4, queue_percentiles_ms: [60_000, 90_000] },
        ])
        .mockResolvedValueOnce([
          { pending: 3, queue_percentiles_ms: [30_000, 45_000] },
        ])
        .mockResolvedValueOnce([
          { type: 'fcfs_enrichment', count: 117 },
          { type: 'settled_full_update', count: 15 },
          { type: 'daily_full_update', count: 3 },
        ])
        .mockResolvedValueOnce([{ type: 'settled_full_update', count: 1 }]),
    };
    const observability = { recordStructuredLogs: jest.fn() };
    const service = new AutoUpdateMetricsService(
      pg as never,
      observability as never,
      {} as never,
    );

    await service.recordSnapshot(new Date('2026-08-27T12:15:00.000Z'));

    expect(observability.recordStructuredLogs).toHaveBeenCalledWith({
      service: 'backend',
      workerKind: 'backend',
      entries: [
        expect.objectContaining({
          eventName: 'auto_update_pressure_snapshot',
          attrs: expect.objectContaining({
            project: 'fcfs',
            enabledUsers: 259,
            pending: 92,
            queueP50Ms: 1_066_267,
            queueP95Ms: 2_266_477,
            completePerMinute: 7.8,
            drainEtaMinutes: 11.8,
          }),
        }),
        expect.objectContaining({
          attrs: expect.objectContaining({
            project: 'settled',
            pending: 4,
            completePerMinute: 1,
            drainEtaMinutes: 4,
            recentFailures: 1,
          }),
        }),
        expect.objectContaining({
          attrs: expect.objectContaining({
            project: 'daily',
            pending: 3,
            completePerMinute: 0.2,
            drainEtaMinutes: 15,
          }),
        }),
      ],
    });
  });

  it('uses a minute Redis fence across backend replicas', async () => {
    const query = jest.fn();
    const redis = {
      key: jest.fn((key: string) => `maimai:${key}`),
      setNx: jest.fn().mockResolvedValue(false),
    };
    const service = new AutoUpdateMetricsService(
      { query } as never,
      {} as never,
      redis as never,
    );

    await (
      service as unknown as { recordSnapshotOnce(): Promise<void> }
    ).recordSnapshotOnce();

    expect(redis.key).toHaveBeenCalledWith(
      expect.stringMatching(/^observability:auto-update-pressure:/),
    );
    expect(redis.setNx).toHaveBeenCalledWith(
      expect.stringMatching(/^maimai:observability:auto-update-pressure:/),
      '1',
      120_000,
    );
    expect(query).not.toHaveBeenCalled();
  });
});
