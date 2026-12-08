#!/usr/bin/env node
/**
 * Read-only ClickHouse (+ optional MongoDB user/sync fallback) ->
 *   1. MongoDB `daily_product_metrics` upsert (matching backend DauService schema)
 *   2. VictoriaMetrics `/api/v1/import/prometheus` historical time-series import
 *
 * Strictly READ-ONLY against ClickHouse (never deletes/alters legacy tables).
 * Idempotent: safe to re-run with `--from` / `--to` or `--dry-run`.
 *
 * Usage:
 *   node scripts/observability/backfill-clickhouse-history.mjs [options]
 *
 * Options:
 *   --from YYYY-MM-DD       Inclusive start date in Asia/Shanghai (default: 2026-07-01)
 *   --to YYYY-MM-DD         Inclusive end date in Asia/Shanghai (default: today CST)
 *   --env prod|dev          ClickHouse environment filter (default: prod)
 *   --dry-run               Compute and print summary without writing Mongo/VM
 *   --skip-clickhouse       Skip ClickHouse queries (use MongoDB jobs/syncs/users only)
 *   --skip-mongo-write      Do not upsert into MongoDB daily_product_metrics
 *   --skip-vm-write         Do not import into VictoriaMetrics
 *   --vm-url URL            VictoriaMetrics base URL (default: http://127.0.0.1:8428)
 *
 * Environment variables:
 *   CLICKHOUSE_URL          (default: http://127.0.0.1:8123)
 *   CLICKHOUSE_DATABASE     (default: maimai_observability)
 *   CLICKHOUSE_USER         (default: maimai_dev_writer)
 *   CLICKHOUSE_PASSWORD
 *   MONGO_URI               (optional; otherwise built from MONGO_HOST/PORT/DB/USER/PASSWORD)
 *   VM_URL                  (default: http://127.0.0.1:8428)
 */

import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');

function parseArgs(argv) {
  const opts = {
    from: '2026-07-01',
    to: formatCstDate(new Date()),
    env: process.env.OBSERVABILITY_ENV || 'prod',
    dryRun: false,
    skipClickhouse: false,
    skipMongoWrite: false,
    skipVmWrite: false,
    vmUrl: process.env.VM_URL || 'http://127.0.0.1:8428',
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--skip-clickhouse') opts.skipClickhouse = true;
    else if (arg === '--skip-mongo-write') opts.skipMongoWrite = true;
    else if (arg === '--skip-vm-write') opts.skipVmWrite = true;
    else if (arg === '--from' && argv[i + 1]) opts.from = argv[++i];
    else if (arg === '--to' && argv[i + 1]) opts.to = argv[++i];
    else if (arg === '--env' && argv[i + 1]) opts.env = argv[++i];
    else if (arg === '--vm-url' && argv[i + 1]) opts.vmUrl = argv[++i];
    else if (arg === '-h' || arg === '--help') {
      console.log('See header comment in scripts/observability/backfill-clickhouse-history.mjs');
      process.exit(0);
    }
  }
  return opts;
}

function formatCstDate(date) {
  const cst = new Date(date.getTime() + 8 * 3600 * 1000);
  return cst.toISOString().slice(0, 10);
}

function listDates(from, to) {
  const out = [];
  let cur = new Date(`${from}T00:00:00+08:00`);
  const end = new Date(`${to}T00:00:00+08:00`);
  while (cur.getTime() <= end.getTime()) {
    out.push(formatCstDate(cur));
    cur = new Date(cur.getTime() + 24 * 3600 * 1000);
  }
  return out;
}

function cstEndOfDayUnixMs(dateStr) {
  // 23:55:00+08:00 so Grafana daily buckets align cleanly within Asia/Shanghai day
  return new Date(`${dateStr}T23:55:00+08:00`).getTime();
}

function escapePromLabel(val) {
  return String(val ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/\n/g, '\\n')
    .replace(/"/g, '\\"');
}

function buildMongoUri() {
  if (process.env.MONGO_URI) return process.env.MONGO_URI;
  const host = process.env.MONGO_HOST || '127.0.0.1';
  const port = process.env.MONGO_PORT || '27017';
  const db = process.env.MONGO_DB || 'maimai_web';
  const user = process.env.MONGO_USER || '';
  const pass = process.env.MONGO_PASSWORD || '';
  const authSource = process.env.MONGO_AUTH_SOURCE || 'admin';
  if (user && pass) {
    return `mongodb://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@${host}:${port}/${db}?authSource=${encodeURIComponent(authSource)}`;
  }
  return `mongodb://${host}:${port}/${db}`;
}

async function loadMongoClient() {
  const candidates = [
    path.join(REPO_ROOT, 'backend', 'package.json'),
    path.join(REPO_ROOT, 'package.json'),
    '/app/backend/package.json',
  ];
  for (const pkgPath of candidates) {
    try {
      const req = createRequire(pkgPath);
      const mod = req('mongodb');
      if (mod?.MongoClient) return mod.MongoClient;
    } catch {
      // try next
    }
  }
  throw new Error('Could not resolve "mongodb" package (run from repo root with backend/node_modules installed)');
}

async function queryClickhouseJson(sql) {
  const baseUrl = (process.env.CLICKHOUSE_URL || 'http://127.0.0.1:8123').replace(/\/$/, '');
  const db = process.env.CLICKHOUSE_DATABASE || 'maimai_observability';
  const user = process.env.CLICKHOUSE_USER || 'maimai_dev_writer';
  const pass = process.env.CLICKHOUSE_PASSWORD || '';
  const headers = { 'Content-Type': 'text/plain; charset=utf-8' };
  if (user) {
    headers.Authorization = `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
  }
  const res = await fetch(`${baseUrl}/?database=${encodeURIComponent(db)}`, {
    method: 'POST',
    headers,
    body: `${sql.trim()}\nFORMAT JSONEachRow`,
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`ClickHouse HTTP ${res.status}: ${body.slice(0, 300)}`);
  }
  const text = await res.text();
  if (!text.trim()) return [];
  return text
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function getOrCreateDay(map, date) {
  if (!map.has(date)) {
    map.set(date, {
      siteUsers: new Set(),
      syncUsers: new Set(),
      loginUsers: new Set(),
      autoUpdateUsers: new Set(),
      pageDau: new Map(),
      featureDau: new Map(),
      pageViews: new Map(),
      productEvents: new Map(),
    });
  }
  return map.get(date);
}

function addCount(map, key, delta) {
  if (!key) return;
  map.set(key, (map.get(key) || 0) + Number(delta || 0));
}

function addMax(map, key, val) {
  if (!key) return;
  const n = Number(val || 0);
  if (n > (map.get(key) || 0)) map.set(key, n);
}

function mapToPlainObject(map, maxKeys = 50) {
  const entries = [...map.entries()]
    .filter(([, v]) => Number.isFinite(v) && v > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, maxKeys);
  const obj = {};
  for (const [k, v] of entries) {
    // Sanitize MongoDB dot/dollar characters in map keys if any
    const safeKey = String(k).replace(/\$/g, '_');
    obj[safeKey] = Math.round(v);
  }
  return obj;
}

async function collectFromClickhouse(daysMap, opts) {
  const envEsc = opts.env.replace(/'/g, "\\'");
  const fromEsc = opts.from.replace(/'/g, "\\'");
  const toEsc = opts.to.replace(/'/g, "\\'");
  const dateFilter = `environment = '${envEsc}' AND toDate(ts, 'Asia/Shanghai') >= toDate('${fromEsc}') AND toDate(ts, 'Asia/Shanghai') <= toDate('${toEsc}')`;

  console.log(`[backfill] Querying ClickHouse (env=${opts.env}, ${opts.from}..${opts.to})...`);

  // 1. Daily distinct friendCodes by category from analytics_events + http_requests
  const siteRows = await queryClickhouseJson(`
    SELECT day, friendCode FROM (
      SELECT toString(toDate(ts, 'Asia/Shanghai')) AS day, friendCode
      FROM analytics_events
      WHERE ${dateFilter} AND friendCode != ''
      UNION DISTINCT
      SELECT toString(toDate(ts, 'Asia/Shanghai')) AS day, friendCode
      FROM http_requests
      WHERE ${dateFilter} AND friendCode != ''
        AND routeTemplate NOT LIKE '/api/v1/admin%'
        AND routeTemplate NOT LIKE '/api/v1/workers%'
        AND routeTemplate NOT LIKE '/api/v1/internal%'
    )
  `);
  for (const row of siteRows) {
    getOrCreateDay(daysMap, row.day).siteUsers.add(row.friendCode);
  }

  const loginRows = await queryClickhouseJson(`
    SELECT DISTINCT toString(toDate(ts, 'Asia/Shanghai')) AS day, friendCode
    FROM analytics_events
    WHERE ${dateFilter} AND friendCode != ''
      AND eventName IN ('login', 'login_success', 'auth_login', 'passkey_login', 'qr_login')
  `);
  for (const row of loginRows) {
    getOrCreateDay(daysMap, row.day).loginUsers.add(row.friendCode);
  }

  const syncRows = await queryClickhouseJson(`
    SELECT DISTINCT toString(toDate(ts, 'Asia/Shanghai')) AS day, friendCode
    FROM analytics_events
    WHERE ${dateFilter} AND friendCode != ''
      AND eventName IN ('sync_start', 'sync_complete', 'sync_dxnet', 'sync_cabinet_qr', 'score_sync', 'manual_sync')
  `);
  for (const row of syncRows) {
    getOrCreateDay(daysMap, row.day).syncUsers.add(row.friendCode);
  }

  // 2. Per-page DAU & PV
  const pageRows = await queryClickhouseJson(`
    SELECT
      toString(toDate(ts, 'Asia/Shanghai')) AS day,
      routeTemplate AS route,
      count() AS pv,
      uniqExactIf(friendCode, friendCode != '') AS uv
    FROM analytics_events
    WHERE ${dateFilter} AND eventName = 'page_view' AND routeTemplate != ''
    GROUP BY day, route
  `);
  for (const row of pageRows) {
    const d = getOrCreateDay(daysMap, row.day);
    addCount(d.pageViews, row.route, row.pv);
    addMax(d.pageDau, row.route, row.uv);
  }

  // 3. Per-feature DAU & event counts
  const eventRows = await queryClickhouseJson(`
    SELECT
      toString(toDate(ts, 'Asia/Shanghai')) AS day,
      eventName AS event,
      count() AS cnt,
      uniqExactIf(friendCode, friendCode != '') AS uv
    FROM analytics_events
    WHERE ${dateFilter} AND eventName != '' AND eventName != 'page_view'
    GROUP BY day, event
  `);
  for (const row of eventRows) {
    const d = getOrCreateDay(daysMap, row.day);
    addCount(d.productEvents, row.event, row.cnt);
    addMax(d.featureDau, row.event, row.uv);
  }

  console.log(
    `[backfill] ClickHouse read complete: siteRows=${siteRows.length}, pageRows=${pageRows.length}, eventRows=${eventRows.length}`,
  );
}

async function collectFromMongo(db, daysMap, opts) {
  console.log(`[backfill] Supplementing sync/auto_update/user-base history from MongoDB (${opts.from}..${opts.to})...`);
  const fromDate = new Date(`${opts.from}T00:00:00+08:00`);
  const toDate = new Date(`${opts.to}T23:59:59.999+08:00`);

  // Distinct daily sync users from `syncs` collection (historical ground truth even when ClickHouse was paused)
  const collections = (await db.listCollections().toArray()).map((c) => c.name);
  const syncColName = collections.includes('syncs')
    ? 'syncs'
    : collections.includes('syncentities')
      ? 'syncentities'
      : null;

  if (syncColName) {
    const syncAgg = await db
      .collection(syncColName)
      .aggregate([
        { $match: { createdAt: { $gte: fromDate, $lte: toDate }, friendCode: { $type: 'string', $ne: '' } } },
        {
          $project: {
            day: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: '+08:00' } },
            friendCode: 1,
            source: '$source',
            trigger: '$trigger',
          },
        },
        {
          $group: {
            _id: { day: '$day', friendCode: '$friendCode' },
            hasAuto: {
              $max: {
                $cond: [
                  { $or: [{ $eq: ['$source', 'auto_update'] }, { $eq: ['$trigger', 'auto'] }] },
                  1,
                  0,
                ],
              },
            },
          },
        },
      ])
      .toArray();

    for (const row of syncAgg) {
      const d = getOrCreateDay(daysMap, row._id.day);
      d.syncUsers.add(row._id.friendCode);
      d.siteUsers.add(row._id.friendCode);
      if (row.hasAuto) {
        d.autoUpdateUsers.add(row._id.friendCode);
      }
    }
    console.log(`[backfill] MongoDB ${syncColName} supplemented ${syncAgg.length} user-day records.`);
  }

  // Current user base snapshot (for cumulative totals by registration date)
  const usersColName = collections.includes('users')
    ? 'users'
    : collections.includes('userentities')
      ? 'userentities'
      : null;
  const userTotalsByDay = new Map();
  let currentTotals = {
    usersTotal: 0,
    usersCabinetBound: 0,
    usersAutoUpdateEnabled: 0,
    usersProberConfigured: 0,
  };

  if (usersColName) {
    const usersCol = db.collection(usersColName);
    const [total, bound, autoUpd, prober] = await Promise.all([
      usersCol.countDocuments({}),
      usersCol.countDocuments({ cabinetUserId: { $ne: null } }),
      usersCol.countDocuments({ 'autoUpdate.enabled': true }),
      usersCol.countDocuments({
        $or: [
          { divingFishImportToken: { $type: 'string', $ne: '' } },
          { lxnsApiKey: { $type: 'string', $ne: '' } },
          { 'proberAccounts.0': { $exists: true } },
        ],
      }),
    ]);
    currentTotals = {
      usersTotal: total,
      usersCabinetBound: bound,
      usersAutoUpdateEnabled: autoUpd,
      usersProberConfigured: prober,
    };

    const regAgg = await usersCol
      .aggregate([
        { $match: { createdAt: { $type: 'date' } } },
        {
          $group: {
            _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: '+08:00' } },
            added: { $sum: 1 },
          },
        },
        { $sort: { _id: 1 } },
      ])
      .toArray();
    let running = 0;
    for (const r of regAgg) {
      running += r.added;
      userTotalsByDay.set(r._id, running);
    }
  }

  return { userTotalsByDay, currentTotals };
}

function unionSize(daysMap, dates, endIdx, windowDays, field) {
  const startIdx = Math.max(0, endIdx - windowDays + 1);
  const acc = new Set();
  for (let i = startIdx; i <= endIdx; i++) {
    const entry = daysMap.get(dates[i]);
    if (!entry) continue;
    for (const fc of entry[field]) acc.add(fc);
  }
  return acc.size;
}

async function importToVictoriaMetrics(vmUrl, lines) {
  if (lines.length === 0) return;
  const endpoint = `${vmUrl.replace(/\/$/, '')}/api/v1/import/prometheus`;
  const chunkSize = 2000;
  for (let i = 0; i < lines.length; i += chunkSize) {
    const body = `${lines.slice(i, i + chunkSize).join('\n')}\n`;
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      body,
    });
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`VictoriaMetrics import HTTP ${res.status}: ${errText.slice(0, 300)}`);
    }
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const dates = listDates(opts.from, opts.to);
  if (dates.length === 0) {
    throw new Error(`Invalid date range: ${opts.from}..${opts.to}`);
  }

  const daysMap = new Map();
  if (!opts.skipClickhouse) {
    try {
      await collectFromClickhouse(daysMap, opts);
    } catch (err) {
      console.warn(`[backfill] ClickHouse query failed (${err.message}); continuing with MongoDB fallback.`);
    }
  }

  const MongoClient = await loadMongoClient();
  const mongoClient = new MongoClient(buildMongoUri());
  await mongoClient.connect();
  const db = mongoClient.db();

  try {
    const { userTotalsByDay, currentTotals } = await collectFromMongo(db, daysMap, opts);
    const todayStr = formatCstDate(new Date());

    // Resolve cumulative usersTotal for every date in range
    const sortedRegDays = [...userTotalsByDay.keys()].sort();
    let regCursor = 0;
    let lastKnownUsersTotal = 0;

    const docs = [];
    const promLines = [];

    for (let i = 0; i < dates.length; i++) {
      const date = dates[i];
      while (regCursor < sortedRegDays.length && sortedRegDays[regCursor] <= date) {
        lastKnownUsersTotal = userTotalsByDay.get(sortedRegDays[regCursor]);
        regCursor++;
      }

      const d = daysMap.get(date);
      const dauSite = d ? d.siteUsers.size : 0;
      const dauSync = d ? d.syncUsers.size : 0;
      const dauLogin = d ? d.loginUsers.size : 0;
      const dauAutoUpdate = d ? d.autoUpdateUsers.size : 0;

      const wauSite = unionSize(daysMap, dates, i, 7, 'siteUsers');
      const wauSync = unionSize(daysMap, dates, i, 7, 'syncUsers');
      const wauLogin = unionSize(daysMap, dates, i, 7, 'loginUsers');
      const wauAutoUpdate = unionSize(daysMap, dates, i, 7, 'autoUpdateUsers');

      const mauSite = unionSize(daysMap, dates, i, 30, 'siteUsers');
      const mauSync = unionSize(daysMap, dates, i, 30, 'syncUsers');
      const mauLogin = unionSize(daysMap, dates, i, 30, 'loginUsers');
      const mauAutoUpdate = unionSize(daysMap, dates, i, 30, 'autoUpdateUsers');

      const pageDau = d ? mapToPlainObject(d.pageDau) : {};
      const featureDau = d ? mapToPlainObject(d.featureDau) : {};
      const pageViews = d ? mapToPlainObject(d.pageViews) : {};
      const productEvents = d ? mapToPlainObject(d.productEvents) : {};

      const isToday = date === todayStr;
      const usersTotal = lastKnownUsersTotal || (isToday ? currentTotals.usersTotal : 0);

      const doc = {
        date,
        dauSite,
        dauSync,
        dauLogin,
        dauAutoUpdate,
        wauSite,
        wauSync,
        wauLogin,
        wauAutoUpdate,
        mauSite,
        mauSync,
        mauLogin,
        mauAutoUpdate,
        pageDau,
        featureDau,
        pageViews,
        productEvents,
        usersTotal,
        usersCabinetBound: isToday ? currentTotals.usersCabinetBound : 0,
        usersAutoUpdateEnabled: isToday ? currentTotals.usersAutoUpdateEnabled : 0,
        usersProberConfigured: isToday ? currentTotals.usersProberConfigured : 0,
        finalized: !isToday,
        source: 'backfill',
      };
      docs.push(doc);

      // Skip emitting completely empty days before the first active day
      if (dauSite === 0 && mauSite === 0 && usersTotal === 0) continue;

      const tsMs = cstEndOfDayUnixMs(date);
      promLines.push(`msh_dau_users{type="site"} ${dauSite} ${tsMs}`);
      promLines.push(`msh_dau_users{type="sync"} ${dauSync} ${tsMs}`);
      promLines.push(`msh_dau_users{type="login"} ${dauLogin} ${tsMs}`);
      promLines.push(`msh_dau_users{type="auto_update"} ${dauAutoUpdate} ${tsMs}`);
      promLines.push(`msh_wau_users{type="site"} ${wauSite} ${tsMs}`);
      promLines.push(`msh_wau_users{type="sync"} ${wauSync} ${tsMs}`);
      promLines.push(`msh_wau_users{type="login"} ${wauLogin} ${tsMs}`);
      promLines.push(`msh_wau_users{type="auto_update"} ${wauAutoUpdate} ${tsMs}`);
      promLines.push(`msh_mau_users{type="site"} ${mauSite} ${tsMs}`);
      promLines.push(`msh_mau_users{type="sync"} ${mauSync} ${tsMs}`);
      promLines.push(`msh_mau_users{type="login"} ${mauLogin} ${tsMs}`);
      promLines.push(`msh_mau_users{type="auto_update"} ${mauAutoUpdate} ${tsMs}`);

      if (usersTotal > 0) {
        promLines.push(`msh_users_total ${usersTotal} ${tsMs}`);
      }
      if (isToday) {
        promLines.push(`msh_users_cabinet_bound_total ${currentTotals.usersCabinetBound} ${tsMs}`);
        promLines.push(`msh_users_auto_update_enabled_total ${currentTotals.usersAutoUpdateEnabled} ${tsMs}`);
        promLines.push(`msh_users_prober_configured_total ${currentTotals.usersProberConfigured} ${tsMs}`);
      }
      for (const [route, uv] of Object.entries(pageDau)) {
        promLines.push(`msh_page_dau_users{route="${escapePromLabel(route)}"} ${uv} ${tsMs}`);
      }
      for (const [feature, uv] of Object.entries(featureDau)) {
        promLines.push(`msh_feature_dau_users{feature="${escapePromLabel(feature)}"} ${uv} ${tsMs}`);
      }
    }

    const activeDays = docs.filter((x) => x.dauSite > 0 || x.dauSync > 0).length;
    console.log(
      `[backfill] Computed ${docs.length} days (${activeDays} active), ${promLines.length} Prometheus samples.`,
    );

    if (opts.dryRun) {
      const sample = docs.filter((x) => x.dauSite > 0).slice(-5);
      console.log('[backfill] DRY-RUN last 5 active days:', JSON.stringify(sample, null, 2));
      return;
    }

    if (!opts.skipMongoWrite) {
      const col = db.collection('daily_product_metrics');
      await col.createIndex({ date: 1 }, { unique: true });
      const now = new Date();
      let upserted = 0;
      for (const doc of docs) {
        if (doc.dauSite === 0 && doc.mauSite === 0 && doc.usersTotal === 0) continue;
        // Preserve already-finalized live documents; backfill fills missing or backfill-sourced days.
        const existing = await col.findOne({ date: doc.date }, { projection: { source: 1, finalized: 1 } });
        if (existing && existing.source === 'live' && existing.finalized) {
          continue;
        }
        await col.updateOne(
          { date: doc.date },
          { $set: { ...doc, updatedAt: now }, $setOnInsert: { createdAt: now } },
          { upsert: true },
        );
        upserted++;
      }
      console.log(`[backfill] MongoDB daily_product_metrics upserted ${upserted} documents.`);
    }

    if (!opts.skipVmWrite) {
      await importToVictoriaMetrics(opts.vmUrl, promLines);
      console.log(`[backfill] VictoriaMetrics imported ${promLines.length} samples to ${opts.vmUrl}.`);
    }
  } finally {
    await mongoClient.close();
  }
}

main().catch((err) => {
  console.error('[backfill] FATAL:', err);
  process.exit(1);
});
