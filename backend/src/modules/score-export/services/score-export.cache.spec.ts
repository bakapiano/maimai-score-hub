import { loadImage } from '@napi-rs/canvas';

import { ScoreExportService } from './score-export.service';

jest.mock('@napi-rs/canvas', () => ({ loadImage: jest.fn() }));
jest.mock('../rendering/score-export.fonts', () => ({
  ensureFontsLoaded: jest.fn(),
}));
jest.mock('../rendering/score-export.render', () => ({}));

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
