import {
  makeLxnsChartKey,
  ProberExportMapService,
  type ProberExportMap,
} from './prober-export-map.service';

type TestableMapService = {
  buildMap: () => Promise<ProberExportMap>;
};

function mapFixture(suffix = ''): ProberExportMap {
  return {
    toDivingFishId: new Map([['1', '1']]),
    toLxnsId: new Map([['1', `101${suffix}`]]),
    divingFishTitleByDbId: new Map([['1', 'test']]),
    lxnsValidCharts: new Set([makeLxnsChartKey(`101${suffix}`, 'standard', 3)]),
  };
}

const DF_CHART_FIXTURE = [
  {
    id: '17',
    title: 'Test Song',
    type: 'SD',
    ds: [5, 7, 10, 13.5],
    level: ['5', '7', '10', '13+'],
    cids: [1, 2, 3, 4],
    charts: [{ notes: [], charter: '' }],
    basic_info: {
      title: 'Test Song',
      artist: 'Artist',
      genre: '舞萌',
      bpm: 150,
      release_date: '',
      from: 'maimai',
      is_new: false,
    },
  },
  {
    id: '100017',
    title: '[宴]Test Song',
    type: 'DX',
    ds: [0],
    level: ['14?'],
    cids: [10],
    charts: [{ notes: [], charter: '' }],
    basic_info: {
      title: '[宴]Test Song',
      artist: 'Artist',
      genre: '宴会場',
      bpm: 150,
      release_date: '',
      from: 'maimai でらっくす BUDDiES',
      is_new: false,
    },
  },
];

const LXNS_CHART_FIXTURE = {
  genres: [
    { id: 1, title: '舞萌', genre: 'maimai' },
    { id: 2, title: '宴会場', genre: '宴会場' },
  ],
  versions: [{ id: 1, title: 'maimai', version: 10000 }],
  songs: [
    {
      id: 17,
      title: 'Test Song',
      artist: 'Artist',
      genre: 'maimai',
      bpm: 150,
      version: 10000,
      difficulties: {
        standard: [
          {
            type: 'standard',
            difficulty: 0,
            level: '5',
            level_value: 5,
            note_designer: '',
            version: 10000,
          },
          {
            type: 'standard',
            difficulty: 3,
            level: '13+',
            level_value: 13.5,
            note_designer: '',
            version: 10000,
          },
        ],
        dx: [
          {
            type: 'dx',
            difficulty: 4,
            level: '14',
            level_value: 14.2,
            note_designer: '',
            version: 10000,
          },
        ],
      },
    },
    {
      id: 100017,
      title: '[宴]Test Song',
      artist: 'Artist',
      genre: '宴会場',
      bpm: 150,
      version: 10000,
      difficulties: {
        standard: [],
        dx: [],
        utage: [
          {
            type: 'utage',
            difficulty: 0,
            level: '14?',
            level_value: 0,
            note_designer: '',
            version: 10000,
          },
        ],
      },
    },
  ],
};

function requestUrl(input: string | URL | Request): string {
  if (typeof input === 'string') {
    return input;
  }
  return input instanceof URL ? input.toString() : input.url;
}

describe('ProberExportMapService', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('shares one cold build across concurrent callers and caches it', async () => {
    const service = new ProberExportMapService();
    const fixture = mapFixture();
    let resolveBuild: (value: ProberExportMap) => void = () => undefined;
    const pending = new Promise<ProberExportMap>((resolve) => {
      resolveBuild = resolve;
    });
    const build = jest
      .spyOn(service as unknown as TestableMapService, 'buildMap')
      .mockReturnValue(pending);

    const requests = Array.from({ length: 64 }, () => service.getMap());
    await Promise.resolve();
    expect(build).toHaveBeenCalledTimes(1);

    resolveBuild(fixture);
    const results = await Promise.all(requests);
    expect(results.every((result) => result === fixture)).toBe(true);
    await expect(service.getMap()).resolves.toBe(fixture);
    expect(build).toHaveBeenCalledTimes(1);
  });

  it('clears a failed cold build so a later request can retry', async () => {
    const service = new ProberExportMapService();
    const fixture = mapFixture();
    const build = jest
      .spyOn(service as unknown as TestableMapService, 'buildMap')
      .mockRejectedValueOnce(new Error('catalog unavailable'))
      .mockResolvedValueOnce(fixture);

    await expect(service.getMap()).rejects.toThrow('catalog unavailable');
    await expect(service.getMap()).resolves.toBe(fixture);
    expect(build).toHaveBeenCalledTimes(2);
  });

  it('builds chart-level lxnsValidCharts across standard, dx, and utage difficulties', async () => {
    global.fetch = jest.fn((input: string | URL | Request) => {
      const body = requestUrl(input).includes('diving-fish')
        ? DF_CHART_FIXTURE
        : LXNS_CHART_FIXTURE;
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve(body),
      } as Response);
    }) as unknown as typeof fetch;

    const service = new ProberExportMapService();
    const map = await service.getMap();

    expect(map.lxnsValidCharts.has('17:standard:0')).toBe(true);
    expect(map.lxnsValidCharts.has('17:standard:3')).toBe(true);
    expect(map.lxnsValidCharts.has('17:standard:4')).toBe(false);
    expect(map.lxnsValidCharts.has('17:dx:4')).toBe(true);
    expect(map.lxnsValidCharts.has('100017:utage:0')).toBe(true);
  });
});

describe('ProberExportMapService.refreshIfStale', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('debounces refreshIfStale within cooldown and refreshes after cooldown expires', async () => {
    let now = 1_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);

    const service = new ProberExportMapService();
    const initial = mapFixture('a');
    const refreshed = mapFixture('b');
    const build = jest
      .spyOn(service as unknown as TestableMapService, 'buildMap')
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce(refreshed);

    await expect(service.getMap()).resolves.toBe(initial);

    now += 30_000;
    await expect(
      service.refreshIfStale({ knownMap: initial, minIntervalMs: 60_000 }),
    ).resolves.toBe(initial);
    expect(build).toHaveBeenCalledTimes(1);

    now += 30_000;
    await expect(
      service.refreshIfStale({ knownMap: initial, minIntervalMs: 60_000 }),
    ).resolves.toBe(refreshed);
    expect(build).toHaveBeenCalledTimes(2);
    await expect(service.getMap()).resolves.toBe(refreshed);
  });

  it('reuses an already-refreshed map when another caller passes an older knownMap', async () => {
    let now = 2_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);

    const service = new ProberExportMapService();
    const stale = mapFixture('a');
    const fresh = mapFixture('b');
    const build = jest
      .spyOn(service as unknown as TestableMapService, 'buildMap')
      .mockResolvedValueOnce(stale)
      .mockResolvedValueOnce(fresh);

    await service.getMap();
    now += 120_000;

    await expect(
      service.refreshIfStale({ knownMap: stale, minIntervalMs: 60_000 }),
    ).resolves.toBe(fresh);
    now += 1_000;
    await expect(
      service.refreshIfStale({ knownMap: stale, minIntervalMs: 60_000 }),
    ).resolves.toBe(fresh);
    expect(build).toHaveBeenCalledTimes(2);
  });

  it('preserves existing cache and enforces cooldown when refreshIfStale fails', async () => {
    let now = 3_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);

    const service = new ProberExportMapService();
    const initial = mapFixture('a');
    const build = jest
      .spyOn(service as unknown as TestableMapService, 'buildMap')
      .mockResolvedValueOnce(initial)
      .mockRejectedValueOnce(new Error('lxns 502'));

    await expect(service.getMap()).resolves.toBe(initial);

    now += 120_000;
    await expect(
      service.refreshIfStale({ knownMap: initial, minIntervalMs: 60_000 }),
    ).rejects.toThrow('lxns 502');

    await expect(service.getMap()).resolves.toBe(initial);
    now += 10_000;
    await expect(
      service.refreshIfStale({ knownMap: initial, minIntervalMs: 60_000 }),
    ).resolves.toBe(initial);
    expect(build).toHaveBeenCalledTimes(2);
  });
});
