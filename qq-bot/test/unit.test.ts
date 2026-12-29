import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { BotRuntimeState } from '../src/commands/context.js';
import { parseCommand } from '../src/commands/router.js';
import {
  EventDedupCache,
  signWebhookBody,
  signWebhookChallenge,
  verifyWebhookSignature,
} from '../src/platform/webhook-transport.js';
import {
  computeChartRating,
  computePushRecommendations,
  computeScoreLine,
} from '../src/scorehub/calculator.js';
import { MusicCatalog, parsePlateQuery } from '../src/scorehub/catalog.js';
import { normalizeMaimaiQr } from '../src/scorehub/qr-decoder.js';

describe('L1 unit tests', () => {
  it('signs and verifies Ed25519 webhook challenges and bodies', () => {
    const secret = 'DG5g3B4j9X2KOErG';
    const ts = '1725442341';
    const plainToken = 'Arq0D5A61EgUu4OxUvOp';
    const sig = signWebhookChallenge(secret, ts, plainToken);
    assert.equal(
      verifyWebhookSignature(secret, ts, Buffer.from(plainToken, 'utf8'), sig),
      true,
    );
    assert.equal(
      verifyWebhookSignature(secret, ts, Buffer.from('tampered', 'utf8'), sig),
      false,
    );

    const body = Buffer.from('{"op":0,"t":"C2C_MESSAGE_CREATE"}', 'utf8');
    const bodySig = signWebhookBody(secret, ts, body);
    assert.equal(verifyWebhookSignature(secret, ts, body, bodySig), true);
  });

  it('deduplicates repeated webhook event IDs within TTL', () => {
    const cache = new EventDedupCache(1000, 3);
    assert.equal(cache.claim('e1', 100), true);
    assert.equal(cache.claim('e1', 500), false);
    assert.equal(cache.claim('e1', 1500), true);
  });

  it('parses slash commands and Chinese community shorthands', () => {
    assert.deepEqual(parseCommand('/b50'), { name: 'b50', arg: '' });
    assert.deepEqual(parseCommand('b50'), { name: 'b50', arg: '' });
    assert.deepEqual(parseCommand('14+完成表'), { name: 'level', arg: '14+' });
    assert.deepEqual(parseCommand('13进度'), { name: 'level', arg: '13' });
    assert.deepEqual(parseCommand('真极'), { name: 'plate', arg: '真极' });
    assert.deepEqual(parseCommand('霸者'), { name: 'plate', arg: '霸者' });
    assert.deepEqual(parseCommand('id11820'), { name: 'song', arg: '11820' });
    assert.deepEqual(parseCommand('潘是什么歌'), { name: 'song', arg: '潘' });
    assert.deepEqual(parseCommand('分数线 紫11820 100.5'), {
      name: 'line',
      arg: '紫11820 100.5',
    });
    assert.deepEqual(parseCommand('随个 14+'), { name: 'rand', arg: '14+' });
    assert.deepEqual(parseCommand('今日成绩'), { name: 'history', arg: '' });
    assert.deepEqual(parseCommand('推分'), { name: 'push', arg: '' });
  });

  it('maps Chinese plate names to backend version & plan keys', () => {
    assert.deepEqual(parsePlateQuery('真极'), {
      version: 'maimai',
      plan: 'ji',
      label: '真极',
    });
    assert.deepEqual(parsePlateQuery('霸者'), {
      version: '__mai__',
      plan: 'jiang',
      label: '霸者',
    });
    assert.deepEqual(parsePlateQuery('煌舞舞'), {
      version: '舞萌DX 2021',
      plan: 'wuwu',
      label: '煌舞舞',
    });
    assert.deepEqual(parsePlateQuery('祝神'), {
      version: '舞萌DX 2023',
      plan: 'shen',
      label: '祝神',
    });
    assert.equal(parsePlateQuery(''), null);
  });

  it('calculates exact score-line breakdown and tolerance', () => {
    const line = computeScoreLine(
      { notes: { notes: [400, 50, 40, 20, 10] } },
      100.5,
    );
    assert.ok(line);
    // base weight = 400 + 20 + 100 + 120 + 50 = 690
    assert.equal(line.baseWeightSum, 690);
    assert.ok(line.allowedLossPercent > 0.499 && line.allowedLossPercent < 0.501);
    assert.ok(line.maxTapGreatEquivalent > 17 && line.maxTapGreatEquivalent < 18);
    assert.ok(line.break50Loss > 0.024 && line.break50Loss < 0.026);
    assert.ok(line.break100Loss > 0.049 && line.break100Loss < 0.051);
  });

  it('computes push recommendations respecting B35 and B15 floors', () => {
    const catalog = [
      {
        id: '100',
        title: 'Old Song',
        type: 'standard',
        isNew: false,
        charts: [{ level: '14', detailLevel: 14.0 }],
      },
      {
        id: '200',
        title: 'New Song',
        type: 'dx',
        isNew: true,
        charts: [{ level: '14+', detailLevel: 14.6 }],
      },
    ];
    const map = new Map(catalog.map((m) => [m.id, m]));
    const rec = computePushRecommendations(
      [
        { musicId: '100', chartIndex: 0, score: '100.2000%' },
        { musicId: '200', chartIndex: 0, score: '99.8000%' },
      ],
      map,
      5,
    );
    assert.equal(rec.b35Candidates.length, 1);
    assert.equal(rec.b15Candidates.length, 1);
    assert.equal(rec.b35Candidates[0].targetAchv, 100.5);
    assert.equal(rec.b15Candidates[0].targetAchv, 100.0);
    assert.ok(
      rec.b35Candidates[0].ratingGain > 0 &&
        computeChartRating(14.0, 100.5) > computeChartRating(14.0, 100.2),
    );
  });

  it('enforces catalog search, constant range, QR normalization, and cooldowns', () => {
    const catalog = new MusicCatalog('http://invalid');
    catalog.loadStatic(
      [
        {
          id: '834',
          title: 'PANDORA PARADOXXX',
          type: 'standard',
          charts: [
            { level: '7', detailLevel: 7.7 },
            { level: '11', detailLevel: 11.5 },
            { level: '13+', detailLevel: 13.9 },
            { level: '14+', detailLevel: 14.9 },
            { level: '15', detailLevel: 15.0 },
          ],
        },
      ],
      [{ musicId: '834', aliases: ['潘多拉', '潘'] }],
    );
    assert.equal(catalog.search('潘多拉')[0]?.id, '834');
    assert.equal(catalog.findByConstantRange(14.9, 15.0).length, 2);

    assert.equal(normalizeMaimaiQr('  SGWCMAID12345  '), 'SGWCMAID12345');
    assert.equal(normalizeMaimaiQr('https://example.com'), null);

    const state = new BotRuntimeState();
    assert.equal(state.checkAndMarkExportCooldown('u1', 5000, 1000), 0);
    assert.equal(state.checkAndMarkExportCooldown('u1', 5000, 2500), 3500);
    assert.equal(state.checkAndMarkExportCooldown('u1', 5000, 6500), 0);
  });
});
