import {
  autoUpdateProbeStates,
  jobs,
  sdgbJobs,
} from '../../../common/pg/schema';
import { ObservabilityQueryService } from './observability-query.service';

function makeQueryService(overrides?: {
  queryLogs?: jest.Mock;
  ping?: jest.Mock;
  getStatus?: jest.Mock;
  jobRow?: Record<string, unknown> | null;
  sdgbJobRow?: Record<string, unknown> | null;
  autoUpdateEnabledCount?: number;
}) {
  const vlg = {
    queryLogs: overrides?.queryLogs ?? jest.fn().mockResolvedValue([]),
    ping: overrides?.ping ?? jest.fn().mockResolvedValue({ ok: true }),
    getStatus:
      overrides?.getStatus ??
      jest.fn().mockReturnValue({
        enabled: true,
        urlConfigured: true,
        buffered: 0,
        sent: 10,
        dropped: 0,
        lastFlushAt: null,
        lastError: null,
      }),
  };

  const select = jest.fn(() => ({
    from: jest.fn((table: unknown) => {
      if (table === jobs) {
        return {
          where: jest.fn(() => ({
            limit: jest
              .fn()
              .mockResolvedValue(overrides?.jobRow ? [overrides.jobRow] : []),
          })),
        };
      }
      if (table === sdgbJobs) {
        return {
          where: jest.fn(() => ({
            limit: jest
              .fn()
              .mockResolvedValue(
                overrides?.sdgbJobRow ? [overrides.sdgbJobRow] : [],
              ),
          })),
        };
      }
      if (table === autoUpdateProbeStates) {
        return {
          where: jest
            .fn()
            .mockResolvedValue([
              { count: overrides?.autoUpdateEnabledCount ?? 259 },
            ]),
        };
      }
      return {
        where: jest.fn().mockResolvedValue([]),
      };
    }),
  }));

  const pg = {
    db: { select },
    query: jest.fn().mockResolvedValue([]),
  };

  const service = new ObservabilityQueryService(
    vlg as never,
    pg as never,
    {} as never,
  );
  return { service, vlg, pg };
}

describe('ObservabilityQueryService VictoriaLogs queries', () => {
  it('queries VictoriaLogs for structured logs and maps rows for WorkerLogsPage', async () => {
    const queryLogs = jest.fn().mockResolvedValue([
      {
        _time: '2026-12-08T14:00:00.000Z',
        _msg: 'job claimed',
        service: 'dxnet-worker',
        workerKind: 'dxnet',
        workerId: 'dxnet-worker-aliyun-bot12',
        level: 'info',
        jobId: 'job-1',
        event: 'claim',
      },
    ]);
    const { service } = makeQueryService({ queryLogs });

    const rows = await service.getStructuredLogs({
      environment: 'prod',
      service: 'dxnet-worker',
      workerKind: 'dxnet',
      level: 'info',
      q: 'claimed',
      sinceMinutes: 30,
      limit: 100,
    });

    expect(queryLogs).toHaveBeenCalledWith(
      expect.stringContaining('stream:="structured_logs"'),
      100,
    );
    expect(queryLogs).toHaveBeenCalledWith(
      expect.stringContaining('service:="dxnet-worker"'),
      100,
    );
    expect(rows).toEqual([
      expect.objectContaining({
        ts: '2026-12-08T14:00:00.000Z',
        service: 'dxnet-worker',
        workerKind: 'dxnet',
        workerId: 'dxnet-worker-aliyun-bot12',
        instance: 'dxnet-worker-aliyun-bot12',
        level: 'info',
        message: 'job claimed',
        jobId: 'job-1',
        eventName: 'claim',
      }),
    ]);
  });

  it('queries VictoriaLogs for active log workers', async () => {
    const queryLogs = jest.fn().mockResolvedValue([
      {
        workerId: 'dxnet-worker-aliyun-bot12',
        workerKind: 'dxnet',
        lastSeenAt: '2026-12-08T14:10:00.000Z',
      },
    ]);
    const { service } = makeQueryService({ queryLogs });

    const workers = await service.getStructuredLogWorkers({
      sinceMinutes: 60,
    });

    expect(queryLogs).toHaveBeenCalledWith(
      expect.stringContaining('stats by (workerId, workerKind)'),
      1000,
    );
    expect(workers).toEqual([
      {
        workerId: 'dxnet-worker-aliyun-bot12',
        workerKind: 'dxnet',
        lastSeenAt: '2026-12-08T14:10:00.000Z',
      },
    ]);
  });

  it('queries PostgreSQL + VictoriaLogs for JobDebugPage and extracts artifact keys', async () => {
    const queryLogs = jest
      .fn()
      .mockResolvedValueOnce([
        {
          _time: '2026-12-08T14:01:00.000Z',
          jobId: 'job-42',
          workerKind: 'dxnet',
          event: 'update_score',
          toStatus: 'completed',
          durationMs: 1200,
          _msg: 'done',
        },
      ])
      .mockResolvedValueOnce([
        {
          _time: '2026-12-08T14:00:30.000Z',
          jobId: 'job-42',
          workerKind: 'dxnet',
          event: 'friend_vs',
          errorCode: '567',
          artifactKey: 'dxnet/job-42/err.html',
          _msg: 'dxnet GET friend_vs status=567',
        },
      ])
      .mockResolvedValueOnce([
        {
          _time: '2026-12-08T14:00:31.000Z',
          jobId: 'job-42',
          service: 'dxnet-worker',
          level: 'warn',
          _msg: 'retrying after 567',
        },
      ]);
    const { service } = makeQueryService({
      queryLogs,
      jobRow: { id: 'job-42', status: 'completed' },
    });

    const debug = await service.getJobDebug('job-42', 'prod');

    expect(debug.job).toEqual({ id: 'job-42', status: 'completed' });
    expect(debug.timeline).toHaveLength(1);
    expect(debug.externalApiCalls).toHaveLength(1);
    expect(debug.logs).toHaveLength(1);
    expect(debug.artifacts).toEqual(['dxnet/job-42/err.html']);
  });
});

describe('ObservabilityQueryService operational overviews & legacy history stubs', () => {
  it('returns PostgreSQL enabledUsers for auto-update overview and empty arrays for retired history endpoints', async () => {
    const { service, pg } = makeQueryService();

    const overview = await service.getAutoUpdateOverview('prod', '6h');

    expect(pg.db.select).toHaveBeenCalledTimes(1);
    expect(overview.enabledUsers).toBe(259);
    expect(overview.projects).toHaveLength(3);
    expect(overview.trend).toEqual([]);
    expect(service.getApiHistory()).toEqual([]);
    expect(service.getRumHistory()).toEqual([]);
    expect(service.getAnalyticsHistory()).toEqual([]);
    expect(service.getWorkersHistory()).toEqual([]);
  });

  it('reports VictoriaLogs status and ping health', async () => {
    const { service } = makeQueryService();
    const status = await service.getStatus();
    expect(status.victorialogs.enabled).toBe(true);
    expect(status.victorialogs.ping).toEqual({ ok: true });
  });
});
