import { Injectable } from '@nestjs/common';
import { createHash, createHmac, randomBytes } from 'node:crypto';

export type OssPostUploadGrant = {
  objectKey: string;
  uploadUrl: string;
  fields: Record<string, string>;
  expiresAt: string;
};

@Injectable()
export class OssMediaService {
  private readonly bucket = (process.env.OSS_BUCKET ?? '').trim();
  private readonly endpoint = (
    process.env.OSS_ENDPOINT ?? 'oss-cn-shanghai.aliyuncs.com'
  )
    .trim()
    .replace(/^https?:\/\//, '')
    .replace(/\/+$/, '');
  private readonly accessKeyId = (process.env.OSS_ACCESS_KEY_ID ?? '').trim();
  private readonly accessKeySecret = (
    process.env.OSS_ACCESS_KEY_SECRET ?? ''
  ).trim();
  private readonly exportCdnBaseUrl = (
    process.env.EXPORT_CDN_BASE_URL ?? ''
  )
    .trim()
    .replace(/\/+$/, '');
  private readonly exportCdnAuthKey = (
    process.env.EXPORT_CDN_AUTH_KEY ?? ''
  ).trim();
  private readonly exportCdnAuthTtlSeconds = this.parsePositiveInt(
    process.env.EXPORT_CDN_AUTH_TTL_SECONDS,
    300,
  );

  private parsePositiveInt(raw: string | undefined, fallback: number): number {
    const parsed = Number.parseInt(raw ?? '', 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
  }

  getBucket(): string {
    return this.bucket;
  }

  getBucketHost(): string {
    return this.bucket && this.endpoint
      ? `${this.bucket}.${this.endpoint}`
      : '';
  }

  isOcrDirectUploadEnabled(): boolean {
    return Boolean(
      this.bucket &&
        this.endpoint &&
        this.accessKeyId &&
        this.accessKeySecret,
    );
  }

  isExportCdnEnabled(): boolean {
    return Boolean(this.exportCdnBaseUrl && this.exportCdnAuthKey);
  }

  /**
   * Sign a short-lived Aliyun CDN Type-A URL for an object under `exports/`.
   * Algorithm: auth_key = {ts}-{rand}-0-{md5(path-ts-rand-0-authKey)}
   */
  signExportCdnUrl(objectKey: string): string {
    if (!this.isExportCdnEnabled()) {
      throw new Error('Export CDN is not configured');
    }
    const cleanKey = objectKey.replace(/^\/+/, '');
    if (!cleanKey.startsWith('exports/')) {
      throw new Error(`Refusing to sign CDN URL outside exports/: ${cleanKey}`);
    }
    const pathname = `/${cleanKey}`;
    const ts = Math.floor(Date.now() / 1000);
    const rand = randomBytes(8).toString('hex');
    const uid = '0';
    const md5Hash = createHash('md5')
      .update(`${pathname}-${ts}-${rand}-${uid}-${this.exportCdnAuthKey}`)
      .digest('hex');
    return `${this.exportCdnBaseUrl}${pathname}?auth_key=${ts}-${rand}-${uid}-${md5Hash}`;
  }

  /**
   * Build a strongly constrained Aliyun OSS PostObject upload grant locked to
   * one exact objectKey, Content-Type, max byte size, and short expiration.
   */
  createOcrPostUploadGrant(input: {
    objectKey: string;
    contentType: string;
    maxBytes: number;
    expiresInSeconds?: number;
  }): OssPostUploadGrant {
    if (!this.isOcrDirectUploadEnabled()) {
      throw new Error('OSS direct upload is not configured');
    }
    const cleanKey = input.objectKey.replace(/^\/+/, '');
    if (!cleanKey.startsWith('ocr-tmp/')) {
      throw new Error(
        `Refusing to issue OCR upload grant outside ocr-tmp/: ${cleanKey}`,
      );
    }
    const ttl = Math.max(30, Math.min(300, input.expiresInSeconds ?? 90));
    const expiresAt = new Date(Date.now() + ttl * 1000).toISOString();
    const policy = {
      expiration: expiresAt,
      conditions: [
        { bucket: this.bucket },
        ['eq', '$key', cleanKey],
        ['eq', '$Content-Type', input.contentType],
        ['content-length-range', 1, Math.max(1, Math.floor(input.maxBytes))],
      ],
    };
    const policyBase64 = Buffer.from(JSON.stringify(policy), 'utf8').toString(
      'base64',
    );
    const signature = createHmac('sha1', this.accessKeySecret)
      .update(policyBase64)
      .digest('base64');

    return {
      objectKey: cleanKey,
      uploadUrl: `https://${this.getBucketHost()}/`,
      fields: {
        key: cleanKey,
        policy: policyBase64,
        OSSAccessKeyId: this.accessKeyId,
        signature,
        'Content-Type': input.contentType,
        success_action_status: '200',
      },
      expiresAt,
    };
  }

  getExportCdnAuthTtlSeconds(): number {
    return this.exportCdnAuthTtlSeconds;
  }

  computeExportCacheKey(seed: string): string {
    const hmacKey =
      this.exportCdnAuthKey || this.accessKeySecret || 'msh-score-export';
    return createHmac('sha256', hmacKey)
      .update(seed)
      .digest('hex')
      .slice(0, 32);
  }
}
