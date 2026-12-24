import { execSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BACKEND_DIR = path.resolve(__dirname, '..');
const require = createRequire(path.join(BACKEND_DIR, 'package.json'));

const { buildScoreViewLlmUserMessage, compileScoreViewDsl } = require('@maimai-score-hub/shared');
const { SCORE_VIEW_SYSTEM_PROMPT } = require(path.join(BACKEND_DIR, 'dist/modules/score-views/score-views.prompt.js'));
const { SCORE_VIEW_GOLDEN_CASES } = require(path.join(BACKEND_DIR, 'dist/modules/score-views/score-view-golden-cases.js'));
const {
  SongAliasPinyinResolver,
  ensureScoreViewPinyinRegistered,
  registerScoreViewSongAliasResolver,
} = require(path.join(BACKEND_DIR, 'dist/modules/score-views/score-views.pinyin.js'));

ensureScoreViewPinyinRegistered();

const OLLAMA_URL = (process.env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434').replace(/\/+$/, '') + '/api/chat';
const MODEL = process.env.OLLAMA_MODEL || 'modelscope.cn/unsloth/Qwen3-4B-Instruct-2507-GGUF:Q4_K_M';

let aliasData = { aliases: [] };
try {
  const raw = execSync(
    'curl -fsSL --retry 2 --max-time 10 https://api.maiscorehub.bakapiano.com/api/v1/catalog/music/aliases',
    { maxBuffer: 20 * 1024 * 1024 },
  ).toString('utf8');
  aliasData = JSON.parse(raw);
} catch {
  console.warn('[eval] could not fetch remote music aliases; Stage-3 song alias correction skipped');
}
const songResolver = new SongAliasPinyinResolver(aliasData.aliases || []);
registerScoreViewSongAliasResolver(songResolver);

// Warmup system prompt KV cache
await fetch(OLLAMA_URL, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    model: MODEL,
    stream: false,
    think: false,
    keep_alive: '30m',
    options: { temperature: 0, num_ctx: 4096, num_predict: 16 },
    messages: [
      { role: 'system', content: SCORE_VIEW_SYSTEM_PROMPT },
      { role: 'user', content: '14没鸟的' },
    ],
  }),
});

let pass = 0;
const times = [];
const byGroup = new Map();
const failures = [];

for (const tc of SCORE_VIEW_GOLDEN_CASES) {
  const { normalizedQuery, userMessage } = buildScoreViewLlmUserMessage(tc.query);
  const t0 = performance.now();
  const r = await fetch(OLLAMA_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: MODEL,
      stream: false,
      think: false,
      keep_alive: '30m',
      options: { temperature: 0, num_ctx: 4096, num_predict: 128 },
      messages: [
        { role: 'system', content: SCORE_VIEW_SYSTEM_PROMPT },
        { role: 'user', content: userMessage },
      ],
    }),
  });
  const j = await r.json();
  const dt = Math.round(performance.now() - t0);
  const dsl = (j?.message?.content ?? '').trim();
  let filter = compileScoreViewDsl(dsl, normalizedQuery);
  if (!filter.unsupported && filter.songQueries?.length) {
    const resolved = songResolver.resolveList(filter.songQueries);
    if (resolved.changed) filter = { ...filter, songQueries: resolved.queries };
  }
  const ok = Boolean(tc.check(filter));
  times.push(dt);
  const g = byGroup.get(tc.group) || { pass: 0, total: 0 };
  g.total += 1;
  if (ok) {
    pass += 1;
    g.pass += 1;
  } else {
    failures.push({ ...tc, userMessage, dsl, filter });
  }
  byGroup.set(tc.group, g);
  if (!ok) {
    console.log(`[FAIL] ${String(dt).padStart(4)}ms | (${tc.group}) ${tc.query}\n  MSG: ${userMessage.replace(/\n/g, '  ')}\n  DSL: ${dsl}\n  OUT: ${JSON.stringify(filter)}`);
  }
}

times.sort((a, b) => a - b);
const p50 = times[Math.floor(times.length * 0.5)];
const p90 = times[Math.floor(times.length * 0.9)];
console.log(`\n=== GOLDEN SUITE: ${pass}/${SCORE_VIEW_GOLDEN_CASES.length} (${((pass / SCORE_VIEW_GOLDEN_CASES.length) * 100).toFixed(1)}%) | P50=${p50}ms | P90=${p90}ms ===`);
for (const [k, v] of byGroup.entries()) {
  console.log(`  ${k}: ${v.pass}/${v.total}`);
}
process.exit(failures.length > 0 ? 1 : 0);
