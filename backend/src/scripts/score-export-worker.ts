import { createHash, createHmac } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { gunzipSync } from 'node:zlib';
import { loadImage } from '@napi-rs/canvas';
import { connect, StringCodec, type ConnectionOptions, type Msg } from 'nats';

import { LruCache } from '../common/cache/lru-cache';
import type { CanvasDrawable } from '../modules/score-export/rendering/score-export.assets';
import {
  loadAsset,
  loadDiffCards,
} from '../modules/score-export/rendering/score-export.assets';
import { ensureFontsLoaded } from '../modules/score-export/rendering/score-export.fonts';
import {
  renderBest50Image,
  renderCustomViewImage,
  renderLevelScoresImage,
  renderScoreHistoryImage,
  renderVersionScoresImage,
} from '../modules/score-export/rendering/score-export.render';
import {
  SCORE_EXPORT_PING_SUBJECT,
  SCORE_EXPORT_QUEUE_GROUP,
  SCORE_EXPORT_RENDER_SUBJECT,
  type ScoreExportRenderRequest,
  type ScoreExportRenderResponse,
} from '../modules/score-export/score-export.nats';
import { downsampleCoverImage } from '../modules/score-export/services/score-export.cover-warmup';

const sc = StringCodec();

const WORKER_ID =
  (process.env.SCORE_EXPORT_WORKER_ID ?? '').trim() ||
  `score-export-${hostname()}`;
const NATS_URL = (process.env.NATS_URL ?? '').trim();
const NATS_TOKEN = (process.env.NATS_TOKEN ?? '').trim();
const NATS_TLS_ENABLED =
  (process.env.NATS_TLS_ENABLED ?? '').trim().toLowerCase() === 'true' ||
  NATS_URL.toLowerCase().startsWith('tls://');
const NATS_TLS_SERVERNAME = (process.env.NATS_TLS_SERVERNAME ?? '').trim();

const OSS_BUCKET = (process.env.OSS_BUCKET ?? '').trim();
const OSS_ENDPOINT = (
  process.env.OSS_ENDPOINT ?? 'oss-cn-shanghai.aliyuncs.com'
)
  .trim()
  .replace(/^https?:\/\//, '')
  .replace(/\/+$/, '');
const OSS_ACCESS_KEY_ID = (process.env.OSS_ACCESS_KEY_ID ?? '').trim();
const OSS_ACCESS_KEY_SECRET = (process.env.OSS_ACCESS_KEY_SECRET ?? '').trim();

const COVER_ORIGIN_BASE = (
  process.env.COVER_ORIGIN_BASE_URL ??
  'https://cdn.maiscorehub.bakapiano.com/api/v1/catalog/covers'
)
  .trim()
  .replace(/\/+$/, '');
const CACHE_ROOT =
  (process.env.SCORE_EXPORT_CACHE_DIR ?? '').trim() ||
  join(process.cwd(), '.score-export-cache');
const COVER_DIR = join(CACHE_ROOT, 'covers');
const REMOTE_DIR = join(CACHE_ROOT, 'remote');
const CONCURRENCY = Math.max(
  1,
  Number.parseInt(process.env.SCORE_EXPORT_CONCURRENCY ?? '2', 10) || 2,
);

const coverCache = new LruCache<string, CanvasDrawable>(2048);
const coverInFlight = new Map<string, Promise<CanvasDrawable | null>>();
const remoteCache = new LruCache<
  string,
  Awaited<ReturnType<typeof loadImage>> | null
>(256);
const remoteInFlight = new Map<
  string,
  Promise<Awaited<ReturnType<typeof loadImage>> | null>
>();

let activeJobs = 0;
let processedCount = 0;
let errorCount = 0;
const waitQueue: Array<() => void> = [];

function acquireSlot(): Promise<void> {
  if (activeJobs < CONCURRENCY) {
    activeJobs += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    waitQueue.push(() => {
      activeJobs += 1;
      resolve();
    });
  });
}

function releaseSlot(): void {
  activeJobs = Math.max(0, activeJobs - 1);
  const next = waitQueue.shift();
  if (next) {
    next();
  }
}

async function fetchWithTimeout(
  url: string,
  timeoutMs: number,
): Promise<Buffer | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'MaiScoreHub-RenderWorker/1.0',
      },
    });
    if (!res.ok) {
      return null;
    }
    const buf = Buffer.from(await res.arrayBuffer());
    return buf.length > 0 ? buf : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function atomicWriteFile(dest: string, data: Buffer): Promise<void> {
  const tmp = `${dest}.tmp-${process.pid}-${Date.now()}`;
  try {
    await writeFile(tmp, data);
    await rename(tmp, dest);
  } catch {
    await unlink(tmp).catch(() => undefined);
  }
}

async function loadCoverImage(musicId: string): Promise<CanvasDrawable | null> {
  const cached = coverCache.get(musicId);
  if (cached !== undefined) {
    return cached;
  }
  const existing = coverInFlight.get(musicId);
  if (existing) {
    return existing;
  }

  const task = (async () => {
    const safeId = musicId.replace(/[^a-zA-Z0-9_-]/g, '');
    if (!safeId) {
      return null;
    }
    const diskPath = join(COVER_DIR, `${safeId}.bin`);
    if (existsSync(diskPath)) {
      try {
        const img = await loadImage(await readFile(diskPath));
        const down = downsampleCoverImage(img);
        coverCache.set(musicId, down);
        return down;
      } catch {
        await unlink(diskPath).catch(() => undefined);
      }
    }

    const url = `${COVER_ORIGIN_BASE}/${encodeURIComponent(safeId)}?v=4&format=webp&size=thumb`;
    const buf = await fetchWithTimeout(url, 8_000);
    if (!buf) {
      return null;
    }
    try {
      const img = await loadImage(buf);
      const down = downsampleCoverImage(img);
      coverCache.set(musicId, down);
      void atomicWriteFile(diskPath, buf);
      return down;
    } catch {
      return null;
    }
  })().finally(() => {
    if (coverInFlight.get(musicId) === task) {
      coverInFlight.delete(musicId);
    }
  });

  coverInFlight.set(musicId, task);
  return task;
}

async function loadRemoteImage(
  url: string,
): Promise<Awaited<ReturnType<typeof loadImage>> | null> {
  const cached = remoteCache.get(url);
  if (cached !== undefined) {
    return cached;
  }
  const existing = remoteInFlight.get(url);
  if (existing) {
    return existing;
  }

  const task = (async () => {
    const hash = createHash('sha256').update(url).digest('hex');
    const diskPath = join(REMOTE_DIR, `${hash}.bin`);
    if (existsSync(diskPath)) {
      try {
        const img = await loadImage(await readFile(diskPath));
        remoteCache.set(url, img);
        return img;
      } catch {
        await unlink(diskPath).catch(() => undefined);
      }
    }

    const buf = await fetchWithTimeout(url, 4_000);
    if (!buf) {
      remoteCache.set(url, null);
      return null;
    }
    try {
      const img = await loadImage(buf);
      remoteCache.set(url, img);
      void atomicWriteFile(diskPath, buf);
      return img;
    } catch {
      remoteCache.set(url, null);
      return null;
    }
  })().finally(() => {
    if (remoteInFlight.get(url) === task) {
      remoteInFlight.delete(url);
    }
  });

  remoteInFlight.set(url, task);
  return task;
}

async function uploadToOss(input: {
  objectKey: string;
  body: Buffer;
  contentType: string;
  filename: string;
}): Promise<void> {
  const cleanKey = input.objectKey.replace(/^\/+/, '');
  if (!cleanKey.startsWith('exports/')) {
    throw new Error(`Refusing to upload outside exports/: ${cleanKey}`);
  }
  const dateStr = new Date().toUTCString();
  const contentMd5 = createHash('md5').update(input.body).digest('base64');
  const canonRes = `/${OSS_BUCKET}/${cleanKey}`;
  const stringToSign = `PUT\n${contentMd5}\n${input.contentType}\n${dateStr}\n${canonRes}`;
  const signature = createHmac('sha1', OSS_ACCESS_KEY_SECRET)
    .update(stringToSign)
    .digest('base64');

  const safeFilename = input.filename.replace(/[^a-zA-Z0-9._-]+/g, '_');
  const url = `https://${OSS_BUCKET}.${OSS_ENDPOINT}/${cleanKey}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    const res = await fetch(url, {
      method: 'PUT',
      headers: {
        Date: dateStr,
        'Content-MD5': contentMd5,
        'Content-Type': input.contentType,
        'Content-Disposition': `attachment; filename="${safeFilename}"`,
        'Cache-Control': 'public, max-age=86400',
        Authorization: `OSS ${OSS_ACCESS_KEY_ID}:${signature}`,
      },
      body: new Uint8Array(input.body),
      signal: controller.signal,
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(
        `OSS PUT failed HTTP ${res.status}: ${errText.slice(0, 300)}`,
      );
    }
  } finally {
    clearTimeout(timer);
  }
}

async function renderRequest(req: ScoreExportRenderRequest): Promise<Buffer> {
  switch (req.kind) {
    case 'best50':
      return renderBest50Image(
        req.payload,
        loadCoverImage,
        loadRemoteImage,
        req.format,
      );
    case 'level':
      return renderLevelScoresImage(
        req.payload.bucket,
        req.payload.levelKey,
        req.payload.profile,
        req.payload.rating,
        loadCoverImage,
        loadRemoteImage,
        req.format,
      );
    case 'version':
      return renderVersionScoresImage(
        req.payload.bucket,
        req.payload.versionKey,
        req.payload.profile,
        req.payload.rating,
        req.payload.plan,
        loadCoverImage,
        loadRemoteImage,
        req.format,
      );
    case 'history':
      return renderScoreHistoryImage(
        {
          ...req.payload,
          cards: req.payload.cards.map((c) => ({
            ...c,
            observedAt: new Date(c.observedAt),
          })),
        },
        loadCoverImage,
        loadRemoteImage,
        req.format,
      );
    case 'customView':
      return renderCustomViewImage(
        req.payload,
        loadCoverImage,
        loadRemoteImage,
        req.format,
      );
  }
}

async function handleRenderMessage(msg: Msg): Promise<void> {
  const reply = (payload: ScoreExportRenderResponse) => {
    if (msg.reply) {
      msg.respond(sc.encode(JSON.stringify(payload)));
    }
  };

  let req: ScoreExportRenderRequest;
  try {
    const raw =
      msg.data.length >= 2 && msg.data[0] === 0x1f && msg.data[1] === 0x8b
        ? gunzipSync(msg.data).toString('utf8')
        : sc.decode(msg.data);
    req = JSON.parse(raw) as ScoreExportRenderRequest;
  } catch (err) {
    reply({
      ok: false,
      error: `Invalid render JSON: ${err instanceof Error ? err.message : String(err)}`,
      workerId: WORKER_ID,
    });
    return;
  }

  await acquireSlot();
  try {
    const tRender = performance.now();
    const buf = await renderRequest(req);
    const renderMs = Math.round(performance.now() - tRender);

    const tUpload = performance.now();
    const contentType = req.format === 'png' ? 'image/png' : 'image/jpeg';
    await uploadToOss({
      objectKey: req.objectKey,
      body: buf,
      contentType,
      filename: req.filename,
    });
    const uploadMs = Math.round(performance.now() - tUpload);
    processedCount += 1;

    console.log(
      `[score-export-worker] ok kind=${req.kind} key=${req.objectKey} bytes=${buf.length} renderMs=${renderMs} uploadMs=${uploadMs}`,
    );
    reply({
      ok: true,
      objectKey: req.objectKey,
      sizeBytes: buf.length,
      renderMs,
      uploadMs,
      workerId: WORKER_ID,
    });
  } catch (err) {
    errorCount += 1;
    const message = err instanceof Error ? err.message : String(err);
    console.error(
      `[score-export-worker] failed kind=${req.kind} key=${req.objectKey}: ${message}`,
    );
    reply({ ok: false, error: message, workerId: WORKER_ID });
  } finally {
    releaseSlot();
  }
}

async function main() {
  if (!NATS_URL) {
    throw new Error('NATS_URL is required');
  }
  if (!OSS_BUCKET || !OSS_ACCESS_KEY_ID || !OSS_ACCESS_KEY_SECRET) {
    throw new Error(
      'OSS_BUCKET, OSS_ACCESS_KEY_ID, and OSS_ACCESS_KEY_SECRET are required',
    );
  }

  await mkdir(COVER_DIR, { recursive: true });
  await mkdir(REMOTE_DIR, { recursive: true });

  ensureFontsLoaded();
  await Promise.all([
    loadDiffCards(),
    loadAsset('b50_bg.png'),
    loadAsset('logo.png'),
    loadAsset('design.png'),
  ]);
  console.log(
    `[score-export-worker] assets loaded workerId=${WORKER_ID} concurrency=${CONCURRENCY} cacheDir=${CACHE_ROOT}`,
  );

  const servers = NATS_URL.split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const opts: ConnectionOptions = {
    servers,
    name: WORKER_ID,
    reconnect: true,
    maxReconnectAttempts: -1,
    reconnectTimeWait: 2_000,
    pingInterval: 10_000,
    maxPingOut: 2,
    ...(NATS_TOKEN ? { token: NATS_TOKEN } : {}),
    ...(NATS_TLS_ENABLED || NATS_TLS_SERVERNAME
      ? {
          tls: {
            ...(NATS_TLS_SERVERNAME ? { servername: NATS_TLS_SERVERNAME } : {}),
          } as unknown as ConnectionOptions['tls'],
        }
      : {}),
  };

  const nc = await connect(opts);
  console.log(
    `[score-export-worker] connected to NATS ${nc.getServer()} (subject=${SCORE_EXPORT_RENDER_SUBJECT} queue=${SCORE_EXPORT_QUEUE_GROUP})`,
  );

  const renderSub = nc.subscribe(SCORE_EXPORT_RENDER_SUBJECT, {
    queue: SCORE_EXPORT_QUEUE_GROUP,
  });
  const pingSub = nc.subscribe(SCORE_EXPORT_PING_SUBJECT);

  void (async () => {
    for await (const msg of pingSub) {
      if (msg.reply) {
        msg.respond(
          sc.encode(
            JSON.stringify({
              ok: true,
              workerId: WORKER_ID,
              activeJobs,
              concurrency: CONCURRENCY,
              processedCount,
              errorCount,
              coverCacheSize: coverCache.size,
              timestamp: new Date().toISOString(),
            }),
          ),
        );
      }
    }
  })();

  void (async () => {
    for await (const msg of renderSub) {
      void handleRenderMessage(msg);
    }
  })();

  const shutdown = async (signal: string) => {
    console.log(`[score-export-worker] received ${signal}, draining...`);
    await nc.drain();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  for await (const status of nc.status()) {
    console.log(
      `[score-export-worker] NATS status: ${status.type} ${JSON.stringify(status.data ?? '')}`,
    );
  }
}

void main().catch((err) => {
  console.error('[score-export-worker] fatal:', err);
  process.exit(1);
});
