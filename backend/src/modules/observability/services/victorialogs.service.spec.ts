import type { ConfigService } from '@nestjs/config';

import { VictoriaLogsService, shouldDropNoise } from './victorialogs.service';

function makeConfig(values: Record<string, string | undefined>): ConfigService {
  return {
    get: jest.fn((key: string, fallback?: unknown) =>
      values[key] !== undefined ? values[key] : fallback,
    ),
  } as unknown as ConfigService;
}

describe('VictoriaLogsService', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('drops routine noise records via shouldDropNoise', () => {
    expect(
      shouldDropNoise({
        _msg: 'ok',
        stream: 'structured_logs',
        service: 'backend',
        level: 'info',
        route: '/api/v1/health',
      }),
    ).toBe(true);

    expect(
      shouldDropNoise({
        _msg: 'metrics',
        stream: 'structured_logs',
        service: 'backend',
        level: 'info',
        route: '/api/v1/internal/metrics',
      }),
    ).toBe(true);

    expect(
      shouldDropNoise({
        _msg: 'probe ok',
        stream: 'job_timeline',
        service: 'backend',
        level: 'info',
        event: 'get_rival_hash',
      }),
    ).toBe(true);

    expect(
      shouldDropNoise({
        _msg: 'probe failed',
        stream: 'job_timeline',
        service: 'backend',
        level: 'warn',
        event: 'get_rival_hash',
        errorCode: 'TIMEOUT',
      }),
    ).toBe(false);

    expect(
      shouldDropNoise({
        _msg: 'verbose',
        stream: 'structured_logs',
        service: 'backend',
        level: 'debug',
      }),
    ).toBe(true);
  });
});

describe('VictoriaLogsService batching & shipping', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('batches and ships JSONLine payloads with stream fields and Bearer auth', async () => {
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: jest.fn().mockResolvedValue(''),
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const service = new VictoriaLogsService(
      makeConfig({
        OBSERVABILITY_VLG_ENABLED: 'true',
        VLG_LOGS_URL: 'http://victorialogs:9428/insert/jsonline',
        VLG_LOGS_TOKEN: 'secret-token',
      }),
    );

    service.push({
      _msg: 'Cannot read properties of undefined',
      stream: 'frontend_js_error',
      service: 'frontend',
      level: 'error',
      route: '/scores',
      errorName: 'TypeError',
      errorMessage: 'Cannot read properties of undefined',
      traceId: 'trace-123',
    });
    service.push({
      _msg: 'ignored debug',
      stream: 'structured_logs',
      service: 'backend',
      level: 'debug',
    });

    await service.flush();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain('_stream_fields=stream%2Cservice%2Clevel');
    expect(url).toContain('_time_field=_time');
    expect(url).toContain('_msg_field=_msg');
    expect((init.headers as Record<string, string>).authorization).toBe(
      'Bearer secret-token',
    );
    const bodyText = typeof init.body === 'string' ? init.body : '';
    const lines = bodyText.trim().split('\n');
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]) as Record<string, unknown>;
    expect(parsed.stream).toBe('frontend_js_error');
    expect(parsed.traceId).toBe('trace-123');
    expect(service.getStatus().sent).toBe(1);
    expect(service.getStatus().dropped).toBe(0);
  });

  it('tolerates transport errors silently and records dropped count', async () => {
    global.fetch = jest
      .fn()
      .mockRejectedValue(new Error('ECONNREFUSED')) as unknown as typeof fetch;

    const service = new VictoriaLogsService(
      makeConfig({
        VLG_LOGS_URL: 'http://127.0.0.1:9428/insert/jsonline',
      }),
    );
    service.push({
      _msg: 'boom',
      stream: 'structured_logs',
      service: 'backend',
      level: 'error',
    });

    await expect(service.flush()).resolves.toBeUndefined();
    expect(service.getStatus().dropped).toBe(1);
    expect(service.getStatus().lastError).toContain('ECONNREFUSED');
  });

  it('queries NDJSON rows via /select/logsql/query and pings /health', async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: jest
          .fn()
          .mockResolvedValue(
            '{"_time":"2026-12-08T14:00:00Z","_msg":"hello","service":"backend"}\n{"_time":"2026-12-08T14:01:00Z","_msg":"world","service":"dxnet-worker"}\n',
          ),
      })
      .mockResolvedValueOnce({ ok: true, status: 200 });
    global.fetch = fetchMock as unknown as typeof fetch;

    const service = new VictoriaLogsService(
      makeConfig({
        VLG_LOGS_URL: 'http://victorialogs:9428/insert/jsonline',
        VLG_LOGS_TOKEN: 'tok-1',
      }),
    );

    const rows = await service.queryLogs('stream:="structured_logs"', 50);
    expect(rows).toHaveLength(2);
    expect(rows[0]._msg).toBe('hello');
    const [queryUrl] = fetchMock.mock.calls[0] as [string];
    expect(queryUrl).toBe('http://victorialogs:9428/select/logsql/query');

    await expect(service.ping()).resolves.toEqual({ ok: true });
  });
});
