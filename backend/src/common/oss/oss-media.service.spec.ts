import { createHash, createHmac } from 'node:crypto';

import { OssMediaService } from './oss-media.service';

describe('OssMediaService', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('reports disabled when env vars are missing', () => {
    delete process.env.OSS_BUCKET;
    delete process.env.OSS_ACCESS_KEY_ID;
    delete process.env.OSS_ACCESS_KEY_SECRET;
    delete process.env.EXPORT_CDN_BASE_URL;
    delete process.env.EXPORT_CDN_AUTH_KEY;

    const svc = new OssMediaService();
    expect(svc.isOcrDirectUploadEnabled()).toBe(false);
    expect(svc.isExportCdnEnabled()).toBe(false);
  });

  it('signs Aliyun CDN Type-A URLs strictly under exports/', () => {
    process.env.EXPORT_CDN_BASE_URL = 'https://export-cdn.example.com/';
    process.env.EXPORT_CDN_AUTH_KEY = 'secret-auth-key-123';

    const svc = new OssMediaService();
    expect(svc.isExportCdnEnabled()).toBe(true);

    const signed = svc.signExportCdnUrl('exports/20261221/abc123.jpg');
    const url = new URL(signed);
    expect(url.origin).toBe('https://export-cdn.example.com');
    expect(url.pathname).toBe('/exports/20261221/abc123.jpg');

    const authKey = url.searchParams.get('auth_key') ?? '';
    const [ts, rand, uid, md5Hash] = authKey.split('-');
    expect(uid).toBe('0');
    const expected = createHash('md5')
      .update(`/exports/20261221/abc123.jpg-${ts}-${rand}-0-secret-auth-key-123`)
      .digest('hex');
    expect(md5Hash).toBe(expected);

    expect(() => svc.signExportCdnUrl('ocr-tmp/secret.jpg')).toThrow(
      /outside exports\//,
    );
  });

  it('issues tightly constrained PostObject upload grants strictly under ocr-tmp/', () => {
    process.env.OSS_BUCKET = 'maiscorehub-media-sh';
    process.env.OSS_ENDPOINT = 'oss-cn-shanghai.aliyuncs.com';
    process.env.OSS_ACCESS_KEY_ID = 'ak-test';
    process.env.OSS_ACCESS_KEY_SECRET = 'sk-test';

    const svc = new OssMediaService();
    expect(svc.isOcrDirectUploadEnabled()).toBe(true);

    const grant = svc.createOcrPostUploadGrant({
      objectKey: 'ocr-tmp/user1/job1/0.jpg',
      contentType: 'image/jpeg',
      maxBytes: 4 * 1024 * 1024,
      expiresInSeconds: 90,
    });

    expect(grant.uploadUrl).toBe(
      'https://maiscorehub-media-sh.oss-cn-shanghai.aliyuncs.com/',
    );
    expect(grant.fields.key).toBe('ocr-tmp/user1/job1/0.jpg');
    expect(grant.fields.OSSAccessKeyId).toBe('ak-test');
    expect(grant.fields['Content-Type']).toBe('image/jpeg');
    expect(grant.fields.success_action_status).toBe('200');

    const policy = JSON.parse(
      Buffer.from(grant.fields.policy, 'base64').toString('utf8'),
    ) as { conditions: unknown[] };
    expect(policy.conditions).toEqual([
      { bucket: 'maiscorehub-media-sh' },
      ['eq', '$key', 'ocr-tmp/user1/job1/0.jpg'],
      ['eq', '$Content-Type', 'image/jpeg'],
      ['content-length-range', 1, 4 * 1024 * 1024],
    ]);
    const expectedSig = createHmac('sha1', 'sk-test')
      .update(grant.fields.policy)
      .digest('base64');
    expect(grant.fields.signature).toBe(expectedSig);

    expect(() =>
      svc.createOcrPostUploadGrant({
        objectKey: 'exports/bad.jpg',
        contentType: 'image/jpeg',
        maxBytes: 1024,
      }),
    ).toThrow(/outside ocr-tmp\//);
  });

  it('reports export direct upload enabled only when both OSS and CDN env vars are set', () => {
    delete process.env.OSS_BUCKET;
    delete process.env.OSS_ACCESS_KEY_ID;
    delete process.env.OSS_ACCESS_KEY_SECRET;
    delete process.env.EXPORT_CDN_BASE_URL;
    delete process.env.EXPORT_CDN_AUTH_KEY;
    expect(new OssMediaService().isExportDirectUploadEnabled()).toBe(false);

    process.env.OSS_BUCKET = 'maiscorehub-media-sh';
    process.env.OSS_ENDPOINT = 'oss-cn-shanghai.aliyuncs.com';
    process.env.OSS_ACCESS_KEY_ID = 'ak-test';
    process.env.OSS_ACCESS_KEY_SECRET = 'sk-test';
    expect(new OssMediaService().isExportDirectUploadEnabled()).toBe(false);

    process.env.EXPORT_CDN_BASE_URL = 'https://export-cdn.example.com';
    process.env.EXPORT_CDN_AUTH_KEY = 'secret-auth-key-123';
    expect(new OssMediaService().isExportDirectUploadEnabled()).toBe(true);
  });

  it('uploads export objects directly to OSS exports/ with exact HMAC-SHA1 signature and guards path/status', async () => {
    process.env.OSS_BUCKET = 'maiscorehub-media-sh';
    process.env.OSS_ENDPOINT = 'oss-cn-shanghai.aliyuncs.com';
    process.env.OSS_ACCESS_KEY_ID = 'ak-test';
    process.env.OSS_ACCESS_KEY_SECRET = 'sk-test';
    process.env.EXPORT_CDN_BASE_URL = 'https://export-cdn.example.com';
    process.env.EXPORT_CDN_AUTH_KEY = 'secret-auth-key-123';

    const svc = new OssMediaService();
    const body = Buffer.from('fake-jpeg-bytes');
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      text: () => Promise.resolve(''),
    } as Response);

    try {
      await svc.uploadExportObject({
        objectKey: '/exports/20261230/abc123.jpg',
        body,
        contentType: 'image/jpeg',
        filename: 'level 13?.jpg',
      });

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [url, init] = fetchSpy.mock.calls[0] as [
        string,
        { method: string; headers: Record<string, string>; body: Uint8Array },
      ];
      expect(url).toBe(
        'https://maiscorehub-media-sh.oss-cn-shanghai.aliyuncs.com/exports/20261230/abc123.jpg',
      );
      expect(init.method).toBe('PUT');
      const expectedMd5 = createHash('md5').update(body).digest('base64');
      expect(init.headers['Content-MD5']).toBe(expectedMd5);
      expect(init.headers['Content-Type']).toBe('image/jpeg');
      expect(init.headers['Content-Disposition']).toBe(
        'attachment; filename="level_13_.jpg"',
      );
      expect(init.headers['Cache-Control']).toBe('public, max-age=86400');
      const stringToSign = `PUT\n${expectedMd5}\nimage/jpeg\n${init.headers.Date}\n/maiscorehub-media-sh/exports/20261230/abc123.jpg`;
      const expectedSig = createHmac('sha1', 'sk-test')
        .update(stringToSign)
        .digest('base64');
      expect(init.headers.Authorization).toBe(`OSS ak-test:${expectedSig}`);

      await expect(
        svc.uploadExportObject({
          objectKey: 'ocr-tmp/bad.jpg',
          body,
          contentType: 'image/jpeg',
          filename: 'bad.jpg',
        }),
      ).rejects.toThrow(/outside exports\//);

      fetchSpy.mockResolvedValueOnce({
        ok: false,
        status: 403,
        text: () => Promise.resolve('<Error>AccessDenied</Error>'),
      } as Response);
      await expect(
        svc.uploadExportObject({
          objectKey: 'exports/20261230/fail.jpg',
          body,
          contentType: 'image/jpeg',
          filename: 'fail.jpg',
        }),
      ).rejects.toThrow(/OSS PUT failed HTTP 403: <Error>AccessDenied/);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
