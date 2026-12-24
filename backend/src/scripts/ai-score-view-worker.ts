import { hostname } from 'node:os';
import { performance } from 'node:perf_hooks';
import { connect, StringCodec, type ConnectionOptions, type Msg } from 'nats';

import {
  AI_SCORE_VIEW_PARSE_SUBJECT,
  AI_SCORE_VIEW_PING_SUBJECT,
  AI_SCORE_VIEW_QUEUE_GROUP,
  type AiScoreViewParseNatsRequest,
  type AiScoreViewParseNatsResponse,
  type AiScoreViewPingResponse,
} from '../modules/score-views/score-views.nats';

const sc = StringCodec();

const WORKER_ID =
  (process.env.AI_SCORE_VIEW_WORKER_ID ?? '').trim() ||
  `ai-score-view-${hostname()}`;
const NATS_URL = (process.env.NATS_URL ?? '').trim();
const NATS_TOKEN = (process.env.NATS_TOKEN ?? '').trim();
const NATS_TLS_ENABLED =
  (process.env.NATS_TLS_ENABLED ?? '').trim().toLowerCase() === 'true' ||
  NATS_URL.toLowerCase().startsWith('tls://');
const NATS_TLS_SERVERNAME = (process.env.NATS_TLS_SERVERNAME ?? '').trim();

const OLLAMA_BASE = (process.env.OLLAMA_BASE_URL ?? 'http://127.0.0.1:11434')
  .trim()
  .replace(/\/+$/, '');
const OLLAMA_MODEL =
  (process.env.OLLAMA_MODEL ?? '').trim() ||
  'modelscope.cn/unsloth/Qwen3-4B-Instruct-2507-GGUF:Q4_K_M';
const CONCURRENCY = Math.max(
  1,
  Number.parseInt(process.env.AI_SCORE_VIEW_CONCURRENCY ?? '2', 10) || 2,
);
const MAX_QUEUE = Math.max(
  1,
  Number.parseInt(process.env.AI_SCORE_VIEW_MAX_QUEUE ?? '8', 10) || 8,
);
const OLLAMA_TIMEOUT_MS = Math.max(
  2_000,
  Number.parseInt(process.env.AI_SCORE_VIEW_OLLAMA_TIMEOUT_MS ?? '12000', 10) ||
    12_000,
);
const OLLAMA_KEEP_ALIVE: string | number = (() => {
  const raw = (process.env.AI_SCORE_VIEW_OLLAMA_KEEP_ALIVE ?? '').trim();
  if (!raw) {
    return -1;
  }
  const asNum = Number(raw);
  return Number.isFinite(asNum) ? asNum : raw;
})();

let activeJobs = 0;
let processedCount = 0;
let errorCount = 0;
const waitQueue: Array<() => void> = [];

function tryAcquireSlot(): Promise<boolean> {
  if (activeJobs < CONCURRENCY) {
    activeJobs += 1;
    return Promise.resolve(true);
  }
  if (waitQueue.length >= MAX_QUEUE) {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    waitQueue.push(() => {
      activeJobs += 1;
      resolve(true);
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

async function callOllama(req: AiScoreViewParseNatsRequest): Promise<{
  rawText: string;
  rawJson?: Record<string, unknown>;
  wallMs: number;
  promptMs: number;
  evalMs: number;
  evalTok: number;
}> {
  const t0 = performance.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), OLLAMA_TIMEOUT_MS);
  const wantJson = req.responseFormat === 'json';
  try {
    const res = await fetch(`${OLLAMA_BASE}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        model: OLLAMA_MODEL,
        stream: false,
        think: false,
        ...(wantJson ? { format: 'json' } : {}),
        keep_alive: OLLAMA_KEEP_ALIVE,
        options: {
          temperature: 0,
          num_predict: wantJson ? 200 : 128,
          num_ctx: 4096,
        },
        messages: [
          { role: 'system', content: req.systemPrompt },
          { role: 'user', content: req.query },
        ],
      }),
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`Ollama HTTP ${res.status}: ${txt.slice(0, 160)}`);
    }
    const data = (await res.json()) as {
      message?: { content?: string };
      prompt_eval_duration?: number;
      eval_duration?: number;
      eval_count?: number;
    };
    const content = (data?.message?.content ?? '').trim();
    let rawJson: Record<string, unknown> | undefined;
    if (wantJson) {
      try {
        rawJson = JSON.parse(content || '{}') as Record<string, unknown>;
      } catch {
        const err = new Error(
          `Invalid JSON from model: ${content.slice(0, 120)}`,
        );
        (err as Error & { code?: string }).code = 'invalid_json';
        throw err;
      }
    }
    return {
      rawText: content,
      ...(rawJson ? { rawJson } : {}),
      wallMs: Math.round(performance.now() - t0),
      promptMs: Math.round((data.prompt_eval_duration ?? 0) / 1e6),
      evalMs: Math.round((data.eval_duration ?? 0) / 1e6),
      evalTok: data.eval_count ?? 0,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function handleParseMessage(msg: Msg): Promise<void> {
  const reply = (payload: AiScoreViewParseNatsResponse) => {
    if (msg.reply) {
      msg.respond(sc.encode(JSON.stringify(payload)));
    }
  };

  let req: AiScoreViewParseNatsRequest;
  try {
    req = JSON.parse(sc.decode(msg.data)) as AiScoreViewParseNatsRequest;
    if (!req?.query || !req?.systemPrompt) {
      throw new Error('Missing query or systemPrompt');
    }
  } catch (err) {
    reply({
      ok: false,
      code: 'bad_request',
      error: err instanceof Error ? err.message : String(err),
      workerId: WORKER_ID,
    });
    return;
  }

  const acquired = await tryAcquireSlot();
  if (!acquired) {
    reply({
      ok: false,
      code: 'busy',
      error: `Worker queue full (active=${activeJobs}, queued=${waitQueue.length})`,
      workerId: WORKER_ID,
    });
    return;
  }

  try {
    const out = await callOllama(req);
    processedCount += 1;
    console.log(
      `[ai-score-view-worker] ok fmt=${req.responseFormat ?? 'text'} wallMs=${out.wallMs} ppMs=${out.promptMs} evalTok=${out.evalTok} out=${JSON.stringify(out.rawText.slice(0, 120))}`,
    );
    reply({
      ok: true,
      rawText: out.rawText,
      ...(out.rawJson ? { rawJson: out.rawJson } : {}),
      model: OLLAMA_MODEL,
      workerId: WORKER_ID,
      wallMs: out.wallMs,
      promptMs: out.promptMs,
      evalMs: out.evalMs,
      evalTok: out.evalTok,
    });
  } catch (err) {
    errorCount += 1;
    const code =
      (err as Error & { code?: string }).code === 'invalid_json'
        ? 'invalid_json'
        : 'ollama_error';
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[ai-score-view-worker] failed code=${code}: ${message}`);
    reply({ ok: false, code, error: message, workerId: WORKER_ID });
  } finally {
    releaseSlot();
  }
}

async function warmUpOllamaModel(): Promise<void> {
  const t0 = performance.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  try {
    const res = await fetch(`${OLLAMA_BASE}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        model: OLLAMA_MODEL,
        stream: false,
        think: false,
        keep_alive: OLLAMA_KEEP_ALIVE,
        options: { temperature: 0, num_predict: 1, num_ctx: 4096 },
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    console.log(
      `[ai-score-view-worker] model warmed up (model=${OLLAMA_MODEL} keep_alive=${OLLAMA_KEEP_ALIVE} wallMs=${Math.round(performance.now() - t0)})`,
    );
  } catch (err) {
    console.warn(
      `[ai-score-view-worker] warmup skipped: ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  if (!NATS_URL) {
    throw new Error('NATS_URL is required');
  }

  const servers = NATS_URL.split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const opts: ConnectionOptions = {
    servers,
    name: WORKER_ID,
    reconnect: true,
    maxReconnectAttempts: -1,
    reconnectTimeWait: 2_000,
    pingInterval: 5_000,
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
    `[ai-score-view-worker] connected to NATS ${nc.getServer()} (model=${OLLAMA_MODEL} keep_alive=${OLLAMA_KEEP_ALIVE} concurrency=${CONCURRENCY} maxQueue=${MAX_QUEUE})`,
  );
  void warmUpOllamaModel();

  const parseSub = nc.subscribe(AI_SCORE_VIEW_PARSE_SUBJECT, {
    queue: AI_SCORE_VIEW_QUEUE_GROUP,
  });
  const pingSub = nc.subscribe(AI_SCORE_VIEW_PING_SUBJECT);

  void (async () => {
    for await (const msg of pingSub) {
      if (msg.reply) {
        const pong: AiScoreViewPingResponse = {
          ok: true,
          workerId: WORKER_ID,
          model: OLLAMA_MODEL,
          activeJobs,
          queuedJobs: waitQueue.length,
          concurrency: CONCURRENCY,
          maxQueue: MAX_QUEUE,
          processedCount,
          errorCount,
          timestamp: new Date().toISOString(),
        };
        msg.respond(sc.encode(JSON.stringify(pong)));
      }
    }
  })();

  void (async () => {
    for await (const msg of parseSub) {
      void handleParseMessage(msg);
    }
  })();

  const shutdown = async (signal: string) => {
    console.log(`[ai-score-view-worker] received ${signal}, draining...`);
    await nc.drain();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  for await (const status of nc.status()) {
    console.log(
      `[ai-score-view-worker] NATS status: ${status.type} ${JSON.stringify(status.data ?? '')}`,
    );
  }
}

void main().catch((err) => {
  console.error('[ai-score-view-worker] fatal:', err);
  process.exit(1);
});
