import {
  BadGatewayException,
  GatewayTimeoutException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { StringCodec, type Msg } from 'nats';

import {
  OCR_RECOGNIZE_SUBJECT,
  OCR_RESULT_ITEM_SUBJECT,
  OCR_WORKER_HEARTBEAT_SUBJECT,
} from '../ocr.queue';
import { OcrService } from './ocr.service';

const sc = StringCodec();

const validItem = {
  index: 0,
  filename: 'metatron.jpg',
  status: 'ok' as const,
  candidates: [
    {
      title: 'METATRON',
      confidence: 0.99,
      sources: ['cover' as const, 'title' as const],
    },
  ],
  achievement: 100.8039,
  dxScore: 2575,
  difficulty: 'master' as const,
  level: '14',
  isDx: false,
  fc: null,
  fs: null,
  error: null,
};

const validPayload = {
  results: [validItem],
};

function file(originalname = 'metatron.jpg'): Express.Multer.File {
  return {
    fieldname: 'images',
    originalname,
    encoding: '7bit',
    mimetype: 'image/jpeg',
    size: 3,
    buffer: Buffer.from('jpg'),
    destination: '',
    filename: '',
    path: '',
    stream: undefined as never,
  };
}

class InMemoryRedis {
  readonly kv = new Map<string, string>();
  readonly hashes = new Map<string, Record<string, string>>();

  key(name: string): string {
    return `test:${name}`;
  }

  keys(pattern: string): Promise<string[]> {
    const prefix = pattern.replace(/\*$/, '');
    return Promise.resolve(
      [...this.kv.keys()].filter((k) => k.startsWith(prefix)),
    );
  }

  setJson(key: string, value: unknown): Promise<void> {
    this.kv.set(key, JSON.stringify(value));
    return Promise.resolve();
  }

  hSet(key: string, field: string, value: string): Promise<number> {
    const hash = this.hashes.get(key) ?? {};
    hash[field] = value;
    this.hashes.set(key, hash);
    return Promise.resolve(1);
  }

  hGetAll(key: string): Promise<Record<string, string>> {
    return Promise.resolve({ ...(this.hashes.get(key) ?? {}) });
  }

  expire(): Promise<boolean> {
    return Promise.resolve(true);
  }

  evalScript<T = unknown>(
    script: string,
    keys: string[],
    args: string[],
  ): Promise<T> {
    const key = keys[0];
    const hash = this.hashes.get(key);
    if (!hash?.meta) {
      return Promise.resolve(['missing', ''] as T);
    }
    if (script.includes('item:')) {
      const [index, itemJson, workerId, nowIso, totalStr] = args;
      hash[`item:${index}`] = itemJson;
      hash.workerId = workerId;
      hash.updatedAt = nowIso;
      const total = Number(totalStr);
      let done = 0;
      for (let i = 0; i < total; i += 1) {
        if (`item:${i}` in hash) {
          done += 1;
        }
      }
      if (done >= total && !('finalized' in hash)) {
        hash.finalized = '1';
        hash.completedAt = nowIso;
        return Promise.resolve(['completed', hash.meta] as T);
      }
      return Promise.resolve(['progress', hash.meta] as T);
    }
    if ('finalized' in hash) {
      return Promise.resolve(['already', hash.meta] as T);
    }
    const [errorText, nowIso] = args;
    hash.finalized = '1';
    hash.error = errorText;
    hash.updatedAt = nowIso;
    hash.completedAt = nowIso;
    return Promise.resolve(['failed', hash.meta] as T);
  }
}

function createFakeNats() {
  const objects = new Map<string, Uint8Array>();
  const published: Array<{ subject: string; data: unknown; msgID?: string }> =
    [];
  const handlers = new Map<string, (msg: Msg) => Promise<Uint8Array | void>>();

  const os = {
    putBlob: jest.fn((meta: { name: string }, data: Uint8Array) => {
      objects.set(meta.name, data);
      return Promise.resolve({ name: meta.name });
    }),
    delete: jest.fn((name: string) => {
      objects.delete(name);
      return Promise.resolve({ purged: 1, success: true });
    }),
  };

  const js = {
    publish: jest.fn(
      (subject: string, data: Uint8Array, opts?: { msgID?: string }) => {
        published.push({
          subject,
          data: JSON.parse(sc.decode(data)),
          msgID: opts?.msgID,
        });
        return Promise.resolve();
      },
    ),
    views: {
      os: jest.fn(() => Promise.resolve(os)),
    },
  };

  const jsm = {
    streams: {
      info: jest.fn(() => Promise.resolve({})),
      add: jest.fn(() => Promise.resolve({})),
    },
  };

  const nc = {
    jetstream: jest.fn(() => js),
    jetstreamManager: jest.fn(() => Promise.resolve(jsm)),
  };

  const client = {
    isConnected: jest.fn(() => true),
    getConnection: jest.fn(() => Promise.resolve(nc)),
    request: jest.fn(),
    queueSubscribe: jest.fn(
      (
        subject: string,
        _queue: string,
        handler: (msg: Msg) => Promise<Uint8Array | void>,
      ) => {
        handlers.set(subject, handler);
        return null;
      },
    ),
  };

  return { client, os, js, jsm, objects, published, handlers };
}

describe('OcrService (HTTP fallback)', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('forwards images and validates the OCR response', async () => {
    global.fetch = jest.fn().mockResolvedValue(
      new Response(JSON.stringify(validPayload), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const config = new ConfigService({
      OCR_API_URL: 'http://127.0.0.1:19100',
      OCR_API_TOKEN: 'secret',
    });
    const service = new OcrService(config);

    await expect(service.recognize([file()])).resolves.toEqual(validPayload);
    expect(global.fetch).toHaveBeenCalledWith(
      'http://127.0.0.1:19100/v1/recognize',
      expect.objectContaining({
        method: 'POST',
        headers: { Authorization: 'Bearer secret' },
      }),
    );
    const fetchMock = global.fetch as jest.MockedFunction<typeof fetch>;
    expect(fetchMock.mock.calls[0]?.[1]?.body).toBeInstanceOf(FormData);
  });

  it('rejects an invalid upstream response', async () => {
    global.fetch = jest.fn().mockResolvedValue(
      new Response(JSON.stringify({ results: [{ status: 'ok' }] }), {
        status: 200,
      }),
    );
    const service = new OcrService(new ConfigService());
    await expect(service.recognize([file()])).rejects.toBeInstanceOf(
      BadGatewayException,
    );
  });

  it('maps an aborted upstream call to a gateway timeout', async () => {
    jest.useFakeTimers();
    global.fetch = jest.fn(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(new Error('aborted')),
          );
        }),
    ) as typeof fetch;
    const service = new OcrService(
      new ConfigService({ OCR_API_TIMEOUT_MS: '10' }),
    );
    const pending = service.recognize([file()]);
    const expectation = expect(pending).rejects.toBeInstanceOf(
      GatewayTimeoutException,
    );
    await jest.advanceTimersByTimeAsync(11);
    await expectation;
    jest.useRealTimers();
  });
});

describe('OcrService (NATS async jobs)', () => {
  it('dispatches async jobs over NATS Object Store + JetStream and aggregates item results', async () => {
    const redis = new InMemoryRedis();
    const nats = createFakeNats();
    const metrics = { recordJobTerminal: jest.fn() };
    const service = new OcrService(
      new ConfigService({ OCR_TRANSPORT: 'nats' }),
      nats.client as never,
      redis as never,
      metrics as never,
    );
    await service.onModuleInit();

    const heartbeatHandler = nats.handlers.get(OCR_WORKER_HEARTBEAT_SUBJECT);
    expect(heartbeatHandler).toBeDefined();
    await heartbeatHandler!({
      data: sc.encode(JSON.stringify({ workerId: 'ocr-worker-101' })),
    } as Msg);

    const created = await service.createJob('user-1', [
      file('a.jpg'),
      file('b.jpg'),
    ]);
    expect(created.status).toBe('queued');
    expect(created.totalImages).toBe(2);
    expect(created.completedImages).toBe(0);
    expect(nats.objects.size).toBe(2);
    expect(nats.published).toHaveLength(2);
    expect(nats.published[0]?.subject).toBe(OCR_RECOGNIZE_SUBJECT);
    expect(nats.published[0]?.msgID).toBe(`${created.jobId}:0`);

    await expect(service.getJob('other-user', created.jobId)).rejects.toThrow(
      NotFoundException,
    );

    const resultHandler = nats.handlers.get(OCR_RESULT_ITEM_SUBJECT)!;
    const ack1 = await resultHandler({
      data: sc.encode(
        JSON.stringify({
          jobId: created.jobId,
          index: 1,
          totalImages: 2,
          workerId: 'ocr-worker-101',
          item: { ...validItem, index: 1, filename: 'b.jpg' },
        }),
      ),
    } as Msg);
    expect(JSON.parse(sc.decode(ack1!))).toEqual({ ok: true });

    const mid = await service.getJob('user-1', created.jobId);
    expect(mid.status).toBe('processing');
    expect(mid.completedImages).toBe(1);
    expect(metrics.recordJobTerminal).not.toHaveBeenCalled();

    const ack2 = await resultHandler({
      data: sc.encode(
        JSON.stringify({
          jobId: created.jobId,
          index: 0,
          totalImages: 2,
          workerId: 'ocr-worker-101',
          item: { ...validItem, index: 0, filename: 'a.jpg' },
        }),
      ),
    } as Msg);
    expect(JSON.parse(sc.decode(ack2!))).toEqual({ ok: true });

    const done = await service.getJob('user-1', created.jobId);
    expect(done.status).toBe('completed');
    expect(done.completedImages).toBe(2);
    expect(done.workerId).toBe('ocr-worker-101');
    expect(done.results.map((r) => r.index)).toEqual([0, 1]);
    expect(metrics.recordJobTerminal).toHaveBeenCalledTimes(1);
    expect(metrics.recordJobTerminal).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'ocr',
        type: 'recognize',
        status: 'completed',
      }),
    );
  });

  it('fails fast with 503 when OCR_TRANSPORT=nats and no worker is online', async () => {
    const redis = new InMemoryRedis();
    const nats = createFakeNats();
    nats.client.request.mockRejectedValue(new Error('no responders'));
    const service = new OcrService(
      new ConfigService({ OCR_TRANSPORT: 'nats' }),
      nats.client as never,
      redis as never,
    );

    await expect(service.createJob('user-1', [file()])).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });
});
