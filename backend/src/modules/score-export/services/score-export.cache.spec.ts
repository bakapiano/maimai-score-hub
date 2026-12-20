import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCanvas, loadImage } from '@napi-rs/canvas';

import { ScoreExportService } from './score-export.service';

jest.mock('@napi-rs/canvas', () => ({
  loadImage: jest.fn(),
  createCanvas: jest.fn(),
}));
jest.mock('../rendering/score-export.fonts', () => ({
  ensureFontsLoaded: jest.fn(),
}));
jest.mock('../rendering/score-export.assets', () => ({
  loadAsset: jest.fn().mockResolvedValue(null),
  loadDiffCards: jest.fn().mockResolvedValue([]),
}));
jest.mock('../rendering/score-export.render', () => ({
  renderBest50Image: jest.fn().mockResolvedValue(Buffer.from('rendered-b50')),
}));

type CachedImage = Awaited<ReturnType<typeof loadImage>> | null;

function setup() {
  const service = new ScoreExportService(
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  const subject = service as unknown as {
    loadRemoteImage(url: string): Promise<CachedImage>;
    loadIconImage(icon: string): Promise<CachedImage>;
    remoteImageCache: { size: number };
    iconCache: { size: number };
  };
  const image = {} as Awaited<ReturnType<typeof loadImage>>;
  jest.mocked(loadImage).mockResolvedValue(image);
  const fetchImage = jest.spyOn(globalThis, 'fetch').mockResolvedValue({
    ok: true,
    arrayBuffer: () => Promise.resolve(new ArrayBuffer(8)),
  } as Response);
  return { subject, image, fetchImage };
}

describe('ScoreExportService bounded bitmap caches', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    jest.mocked(loadImage).mockReset();
  });

  it('bounds remote bitmaps at 100 and evicts least recently used images', async () => {
    const { subject, image, fetchImage } = setup();
    for (let index = 0; index < 100; index++) {
      await subject.loadRemoteImage(`https://images.example/${index}`);
    }
    expect(subject.remoteImageCache.size).toBe(100);
    await expect(
      subject.loadRemoteImage('https://images.example/0'),
    ).resolves.toBe(image);
    expect(fetchImage).toHaveBeenCalledTimes(100);
    await subject.loadRemoteImage('https://images.example/100');
    await subject.loadRemoteImage('https://images.example/0');
    expect(fetchImage).toHaveBeenCalledTimes(101);
    await subject.loadRemoteImage('https://images.example/1');
    expect(fetchImage).toHaveBeenCalledTimes(102);
    expect(subject.remoteImageCache.size).toBe(100);
    expect(loadImage).toHaveBeenCalledTimes(102);
  });

  it('bounds icon bitmaps at 64 and refreshes access order', async () => {
    const { subject, image, fetchImage } = setup();
    for (let index = 0; index < 64; index++) {
      await subject.loadIconImage(String(index));
    }
    await expect(subject.loadIconImage('0')).resolves.toBe(image);
    expect(loadImage).toHaveBeenCalledTimes(64);
    await subject.loadIconImage('64');
    await subject.loadIconImage('0');
    expect(loadImage).toHaveBeenCalledTimes(65);
    await subject.loadIconImage('1');
    expect(loadImage).toHaveBeenCalledTimes(66);
    expect(subject.iconCache.size).toBe(64);
    expect(fetchImage).not.toHaveBeenCalled();
  });

  it('bounds negative remote cache entries and re-fetches evicted failures', async () => {
    const { subject, fetchImage } = setup();
    fetchImage.mockResolvedValue({ ok: false } as Response);
    for (let index = 0; index < 101; index++) {
      await expect(
        subject.loadRemoteImage(`https://images.example/${index}`),
      ).resolves.toBeNull();
    }
    expect(subject.remoteImageCache.size).toBe(100);
    await expect(
      subject.loadRemoteImage('https://images.example/100'),
    ).resolves.toBeNull();
    expect(fetchImage).toHaveBeenCalledTimes(101);
    await subject.loadRemoteImage('https://images.example/0');
    expect(fetchImage).toHaveBeenCalledTimes(102);
    expect(loadImage).not.toHaveBeenCalled();
  });

  it.each(['remote', 'icon'] as const)(
    'caches a failed %s decode as null',
    async (kind) => {
      const { subject } = setup();
      jest.mocked(loadImage).mockRejectedValue(new Error('invalid image'));
      const load = () =>
        kind === 'remote'
          ? subject.loadRemoteImage('https://images.example/broken')
          : subject.loadIconImage('broken');
      await expect(load()).resolves.toBeNull();
      await expect(load()).resolves.toBeNull();
      expect(loadImage).toHaveBeenCalledTimes(1);
    },
  );
});

function createServiceWithDiskCache(
  tempDir: string,
  overrides?: Partial<{
    syncs: unknown;
    musicService: unknown;
    scoreHistory: unknown;
  }>,
) {
  const covers = {
    getRemoteCacheDir: () => tempDir,
  };
  const service = new ScoreExportService(
    (overrides?.syncs ?? {}) as never,
    (overrides?.musicService ?? {}) as never,
    (overrides?.scoreHistory ?? {}) as never,
    covers as never,
    {} as never,
  );
  const subject = service as unknown as {
    loadRemoteImage(url: string): Promise<CachedImage>;
    loadData(
      friendCode: string,
      includeMusics?: boolean,
    ): Promise<{
      scores: unknown[];
      musics: unknown[];
    }>;
    remoteImageCache: { clear(): void; size: number };
  };
  return { service, subject };
}

describe('ScoreExportService L2 disk cache', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'score-export-remote-cache-'));
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    jest.mocked(loadImage).mockReset();
    await rm(tempDir, { recursive: true, force: true });
  });

  it('persists remote images to L2 disk cache and reloads across instances without refetching', async () => {
    const payload = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
    const imageA = { id: 'a' } as unknown as Awaited<
      ReturnType<typeof loadImage>
    >;
    const imageB = { id: 'b' } as unknown as Awaited<
      ReturnType<typeof loadImage>
    >;
    jest
      .mocked(loadImage)
      .mockResolvedValueOnce(imageA)
      .mockResolvedValueOnce(imageB);

    const fetchImage = jest.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      arrayBuffer: () => Promise.resolve(payload.buffer.slice(0)),
    } as Response);

    const url = 'https://maimai.wahlap.com/maimai-mobile/img/Icon/avatar.png';
    const first = createServiceWithDiskCache(tempDir);
    await expect(first.subject.loadRemoteImage(url)).resolves.toBe(imageA);
    expect(fetchImage).toHaveBeenCalledTimes(1);

    const files = await readdir(tempDir);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^[a-f0-9]{64}\.bin$/);

    // Simulate second replica / post-restart instance with empty L1 cache.
    const second = createServiceWithDiskCache(tempDir);
    await expect(second.subject.loadRemoteImage(url)).resolves.toBe(imageB);
    expect(fetchImage).toHaveBeenCalledTimes(1);
    expect(loadImage).toHaveBeenCalledTimes(2);
    expect(Buffer.isBuffer(jest.mocked(loadImage).mock.calls[1][0])).toBe(true);
  });

  it('recovers from corrupt L2 disk cache files by re-fetching from origin', async () => {
    const validImg = { ok: true } as unknown as Awaited<
      ReturnType<typeof loadImage>
    >;
    const fetchImage = jest.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      arrayBuffer: () =>
        Promise.resolve(Uint8Array.from([10, 20, 30, 40]).buffer),
    } as Response);

    const url = 'https://maimai.wahlap.com/maimai-mobile/img/course_01.png';
    const first = createServiceWithDiskCache(tempDir);
    jest.mocked(loadImage).mockResolvedValueOnce(validImg);
    await first.subject.loadRemoteImage(url);

    const [cacheFile] = await readdir(tempDir);
    await writeFile(join(tempDir, cacheFile), Buffer.from('corrupt'));

    // Next instance fails to decode the corrupt disk file, then succeeds on network bytes.
    jest
      .mocked(loadImage)
      .mockRejectedValueOnce(new Error('corrupt image'))
      .mockResolvedValueOnce(validImg);
    const second = createServiceWithDiskCache(tempDir);
    await expect(second.subject.loadRemoteImage(url)).resolves.toBe(validImg);
    expect(fetchImage).toHaveBeenCalledTimes(2);
  });

  it('does not write failed HTTP responses or undecodable images to L2 disk cache', async () => {
    const fetchImage = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce({ ok: false } as Response)
      .mockResolvedValueOnce({
        ok: true,
        arrayBuffer: () => Promise.resolve(Uint8Array.from([1, 2, 3]).buffer),
      } as Response);
    jest.mocked(loadImage).mockRejectedValueOnce(new Error('bad png'));

    const { subject } = createServiceWithDiskCache(tempDir);
    await expect(
      subject.loadRemoteImage('https://maimai.wahlap.com/404.png'),
    ).resolves.toBeNull();
    await expect(
      subject.loadRemoteImage('https://maimai.wahlap.com/bad.png'),
    ).resolves.toBeNull();

    expect(fetchImage).toHaveBeenCalledTimes(2);
    expect(await readdir(tempDir)).toHaveLength(0);
  });
});

describe('ScoreExportService in-flight dedup and MusicService reuse', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'score-export-remote-dedup-'));
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    jest.mocked(loadImage).mockReset();
    await rm(tempDir, { recursive: true, force: true });
  });

  it('deduplicates concurrent in-flight remote image requests for the same URL', async () => {
    const image = { dedup: true } as unknown as Awaited<
      ReturnType<typeof loadImage>
    >;
    let releaseFetch!: () => void;
    const fetchGate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    const fetchImage = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => {
        await fetchGate;
        return {
          ok: true,
          arrayBuffer: () =>
            Promise.resolve(Uint8Array.from([1, 2, 3, 4]).buffer),
        } as Response;
      });
    jest.mocked(loadImage).mockResolvedValue(image);

    const { subject } = createServiceWithDiskCache(tempDir);
    const url = 'https://maimai.wahlap.com/maimai-mobile/img/class_05.png';
    const pending = Promise.all([
      subject.loadRemoteImage(url),
      subject.loadRemoteImage(url),
      subject.loadRemoteImage(url),
    ]);
    await new Promise((resolve) => setImmediate(resolve));
    releaseFetch();

    await expect(pending).resolves.toEqual([image, image, image]);
    expect(fetchImage).toHaveBeenCalledTimes(1);
    expect(loadImage).toHaveBeenCalledTimes(1);
  });

  it('reuses MusicService.findAll() and SyncService.getLatestWithScores() in loadData', async () => {
    const syncs = {
      getLatestWithScores: jest.fn().mockResolvedValue({
        scores: [{ musicId: '100', chartIndex: 3, type: 'dx' }],
      }),
    };
    const musicService = {
      findAll: jest
        .fn()
        .mockResolvedValue([{ id: '100', title: 'Cached Song', charts: [] }]),
    };

    const { subject } = createServiceWithDiskCache(tempDir, {
      syncs,
      musicService,
    });
    const result = await subject.loadData('123456', true);
    expect(syncs.getLatestWithScores).toHaveBeenCalledWith('123456');
    expect(musicService.findAll).toHaveBeenCalledTimes(1);
    expect(result.musics).toHaveLength(1);
  });
});

describe('ScoreExportService cover LRU cache, downsampling, and warmup', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    jest.mocked(loadImage).mockReset();
    jest.mocked(createCanvas).mockReset();
  });

  it('caches downsampled 100x100 covers, deduplicates concurrent loads, and does not cache missing files', async () => {
    const drawImage = jest.fn();
    const fakeCanvas = {
      width: 100,
      height: 100,
      getContext: () => ({ drawImage }),
    };
    jest.mocked(createCanvas).mockReturnValue(fakeCanvas as never);

    let releaseDecode!: () => void;
    const decodeGate = new Promise<void>((resolve) => {
      releaseDecode = resolve;
    });
    const decoded400 = { width: 400, height: 400 } as Awaited<
      ReturnType<typeof loadImage>
    >;
    jest.mocked(loadImage).mockImplementation(async () => {
      await decodeGate;
      return decoded400;
    });

    const getLocalPathIfExists = jest.fn((id: string) =>
      Promise.resolve(id === 'missing' ? null : `/covers/${id}.png`),
    );
    const service = new ScoreExportService(
      {} as never,
      {} as never,
      {} as never,
      { getLocalPathIfExists } as never,
      {} as never,
    );
    const subject = service as unknown as {
      loadCoverImage(musicId: string): Promise<unknown>;
      coverCache: { size: number };
    };

    const pending = Promise.all([
      subject.loadCoverImage('1001'),
      subject.loadCoverImage('1001'),
    ]);
    await new Promise((resolve) => setImmediate(resolve));
    releaseDecode();

    const [first, second] = await pending;
    expect(first).toBe(fakeCanvas);
    expect(second).toBe(fakeCanvas);
    expect(loadImage).toHaveBeenCalledTimes(1);
    expect(createCanvas).toHaveBeenCalledWith(100, 100);
    expect(drawImage).toHaveBeenCalledWith(decoded400, 0, 0, 100, 100);
    expect(subject.coverCache.size).toBe(1);

    // Subsequent call hits LRU without disk check or decode.
    await expect(subject.loadCoverImage('1001')).resolves.toBe(fakeCanvas);
    expect(getLocalPathIfExists).toHaveBeenCalledTimes(1);

    // Missing cover is NOT cached so later downloads are picked up.
    await expect(subject.loadCoverImage('missing')).resolves.toBeNull();
    await expect(subject.loadCoverImage('missing')).resolves.toBeNull();
    expect(getLocalPathIfExists).toHaveBeenCalledTimes(3);
    expect(subject.coverCache.size).toBe(1);
  });

  it('warms up hot cover cache from PG query results', async () => {
    const decodedSmall = { width: 96, height: 96 } as Awaited<
      ReturnType<typeof loadImage>
    >;
    jest.mocked(loadImage).mockResolvedValue(decodedSmall);
    const pg = {
      query: jest
        .fn()
        .mockResolvedValue([{ music_id: '101' }, { music_id: '102' }]),
    };
    const covers = {
      getLocalPathIfExists: jest.fn((id: string) =>
        Promise.resolve(`/covers/${id}.png`),
      ),
    };
    const service = new ScoreExportService(
      {} as never,
      {} as never,
      {} as never,
      covers as never,
      {} as never,
      pg as never,
    );

    const summary = await service.warmUpCaches();
    expect(pg.query).toHaveBeenCalledTimes(1);
    expect(summary.target).toBe(2);
    expect(summary.loaded).toBe(2);
    expect(summary.cacheSize).toBe(2);
    expect(createCanvas).not.toHaveBeenCalled();
  });
});
