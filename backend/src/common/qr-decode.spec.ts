import jsQR from 'jsqr';
import sharp from 'sharp';

import { decodeQrImage } from './qr-decode';

jest.mock('jsqr', () => ({
  __esModule: true,
  default: jest.fn(),
}));

describe('decodeQrImage', () => {
  afterEach(() => {
    jest.mocked(jsQR).mockReset();
  });

  it('downscales oversized images to at most 1200px before calling jsQR', async () => {
    const oversizedPng = await sharp({
      create: {
        width: 3000,
        height: 4000,
        channels: 3,
        background: { r: 255, g: 255, b: 255 },
      },
    })
      .png({ compressionLevel: 0 })
      .toBuffer();

    jest.mocked(jsQR).mockReturnValue({ data: 'SGWCMAID-TEST' } as never);

    await expect(decodeQrImage(oversizedPng)).resolves.toBe('SGWCMAID-TEST');
    expect(jsQR).toHaveBeenCalledTimes(1);
    const [rgba, width, height] = jest.mocked(jsQR).mock.calls[0];
    expect(width).toBe(900);
    expect(height).toBe(1200);
    expect(rgba.byteLength).toBe(900 * 1200 * 4);
  });

  it('does not enlarge smaller images and returns null when no QR is found', async () => {
    const smallPng = await sharp({
      create: {
        width: 400,
        height: 300,
        channels: 3,
        background: { r: 255, g: 255, b: 255 },
      },
    })
      .png()
      .toBuffer();

    jest.mocked(jsQR).mockReturnValue(null);

    await expect(decodeQrImage(smallPng)).resolves.toBeNull();
    expect(jsQR).toHaveBeenCalledTimes(1);
    const [, width, height] = jest.mocked(jsQR).mock.calls[0];
    expect(width).toBe(400);
    expect(height).toBe(300);
  });
});
