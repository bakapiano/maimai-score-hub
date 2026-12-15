import { uploadRecords as uploadDivingFishRecords } from './diving-fish/api';
import { uploadLxnsScores } from './lxns/client';
import { ProberExportSupersededError } from './prober-export.errors';

describe('Prober upload beforeRequest revalidation (C-R3-02)', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    global.fetch = originalFetch;
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('aborts LXNS retry after 503 backoff when beforeRequest throws ProberExportSupersededError', async () => {
    const fetchMock = jest.fn().mockResolvedValue({
      ok: false,
      status: 503,
      text: () => Promise.resolve('service unavailable'),
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const beforeRequest = jest
      .fn<Promise<void>, []>()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new ProberExportSupersededError());

    const promise = uploadLxnsScores(
      [
        {
          id: 17,
          type: 'standard',
          level_index: 3,
          achievements: 100.5,
          dx_score: 1500,
          fc: 'app',
          fs: 'fdxp',
        },
      ],
      'lxns-token-1',
      undefined,
      { beforeRequest },
    );
    const settled = promise.catch((err: unknown) => err);

    await jest.advanceTimersByTimeAsync(15_000);
    const caught = await settled;

    expect(caught).toBeInstanceOf(ProberExportSupersededError);
    expect(beforeRequest).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('aborts Diving-Fish retry after 503 backoff when beforeRequest throws ProberExportSupersededError', async () => {
    const fetchMock = jest.fn().mockResolvedValue({
      ok: false,
      status: 503,
      text: () => Promise.resolve('service unavailable'),
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const beforeRequest = jest
      .fn<Promise<void>, []>()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new ProberExportSupersededError());

    const promise = uploadDivingFishRecords(
      [
        {
          achievements: 100.5,
          dxScore: 1500,
          fc: 'app',
          fs: 'fdxp',
          level_index: 3,
          title: 'test-17',
          type: 'SD',
        },
      ],
      'df-token-1',
      undefined,
      { beforeRequest },
    );
    const settled = promise.catch((err: unknown) => err);

    await jest.advanceTimersByTimeAsync(15_000);
    const caught = await settled;

    expect(caught).toBeInstanceOf(ProberExportSupersededError);
    expect(beforeRequest).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('skips HTTP completely when beforeRequest fails on attempt 0', async () => {
    const fetchMock = jest.fn();
    global.fetch = fetchMock as unknown as typeof fetch;

    const beforeRequest = jest
      .fn<Promise<void>, []>()
      .mockRejectedValue(new ProberExportSupersededError('token changed'));

    await expect(
      uploadLxnsScores([], 'lxns-token-1', undefined, { beforeRequest }),
    ).rejects.toBeInstanceOf(ProberExportSupersededError);
    await expect(
      uploadDivingFishRecords([], 'df-token-1', undefined, { beforeRequest }),
    ).rejects.toBeInstanceOf(ProberExportSupersededError);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
