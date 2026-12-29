/**
 * Live-backend E2E acceptance test:
 * - Uses local MockQqServer (zero real QQ chat spam) with strict contract validation
 * - Connects to REAL production Score Hub API & MusicCatalog (with QQ_BOT_INTERNAL_SECRET)
 * - Triggers every non-destructive command and shorthand alias
 * - Runs 5 consecutive live calls to api.bot.qq.com to confirm zero ECONNRESET
 */
import assert from 'node:assert/strict';
import dns from 'node:dns';
import net from 'node:net';

import { BotRuntimeState } from '../src/commands/context.js';
import { createEventHandler } from '../src/commands/router.js';
import { loadConfig, loadDotEnv } from '../src/config.js';
import { fetchWithRetry } from '../src/platform/http.js';
import { QqClient } from '../src/platform/qq-client.js';
import type { MessageContext } from '../src/platform/types.js';
import { MusicCatalog } from '../src/scorehub/catalog.js';
import { ScoreHubClient } from '../src/scorehub/client.js';
import { MockQqServer } from '../test/mock-qq-server.js';

dns.setDefaultResultOrder('ipv4first');
net.setDefaultAutoSelectFamily(false);

const TEST_OPENID = 'LIVE_E2E_ACCEPTANCE_UNBOUND_001';

async function main(): Promise<void> {
  loadDotEnv();
  const config = loadConfig();
  assert.ok(config.internalSecret, 'QQ_BOT_INTERNAL_SECRET must be set in .env');

  const mockQq = new MockQqServer();
  const qqBase = await mockQq.start();

  try {
    const mockClient = new QqClient({
      appId: config.appId,
      appSecret: config.appSecret,
      apiBase: qqBase,
      authUrl: `${qqBase}/app/getAppAccessToken`,
    });
    const scoreHub = new ScoreHubClient({
      apiBase: config.scoreHubApiBase,
      webBase: config.scoreHubWebBase,
      cdnBase: config.scoreHubCdnBase,
      botAppId: config.appId,
      internalSecret: config.internalSecret,
    });
    const catalog = new MusicCatalog(config.scoreHubApiBase);
    await catalog.ensureLoaded();
    console.log(`[PASS] live catalog loaded (${catalog.getAll().length} songs)`);

    const handler = createEventHandler({
      qq: mockClient,
      scoreHub,
      catalog,
      state: new BotRuntimeState(),
      exportCooldownMs: 0,
    });

    const cases: Array<{
      label: string;
      scene: 'c2c' | 'group';
      content: string;
      check: (msgs: typeof mockQq.messages) => void;
    }> = [
      {
        label: '/help',
        scene: 'c2c',
        content: '/help',
        check: (m) => assert.ok((m[0]?.body.markdown?.content ?? '').includes('指令指南')),
      },
      {
        label: '/ping',
        scene: 'c2c',
        content: '/ping',
        check: (m) => assert.ok((m[0]?.body.content ?? '').includes('pong!')),
      },
      {
        label: '/bind (real live ticket)',
        scene: 'c2c',
        content: '/bind',
        check: (m) => {
          const btn = m[0]?.body.keyboard?.content.rows[0]?.buttons[0] as
            | { action?: { type?: number; data?: string } }
            | undefined;
          assert.equal(btn?.action?.type, 0, 'expected web link button');
          assert.ok(
            btn?.action?.data?.includes('/app/qq-bind?ticket='),
            'expected live qq-bind ticket URL',
          );
        },
      },
      {
        label: '/song 潘多拉',
        scene: 'c2c',
        content: '/song 潘多拉',
        check: (m) => assert.ok((m[0]?.body.markdown?.content ?? '').includes('![cover')),
      },
      {
        label: '/song 11820',
        scene: 'c2c',
        content: '/song 11820',
        check: (m) => assert.ok((m[0]?.body.markdown?.content ?? '').includes('[11820]')),
      },
      {
        label: '/line 紫11820 100.5',
        scene: 'c2c',
        content: '/line 紫11820 100.5',
        check: (m) => assert.ok((m[0]?.body.markdown?.content ?? '').includes('分数线')),
      },
      {
        label: '/ds 14.4',
        scene: 'c2c',
        content: '/ds 14.4',
        check: (m) => assert.ok((m[0]?.body.markdown?.content ?? '').includes('定数查询')),
      },
      {
        label: '/rand 14+',
        scene: 'c2c',
        content: '/rand 14+',
        check: (m) => assert.ok((m[0]?.body.markdown?.content ?? '').includes('![cover')),
      },
      {
        label: '/b50 (unbound guide)',
        scene: 'group',
        content: '/b50',
        check: (m) => assert.ok((m[0]?.body.markdown?.content ?? '').includes('尚未绑定')),
      },
      {
        label: '/level 14 (unbound guide)',
        scene: 'c2c',
        content: '/level 14',
        check: (m) => assert.ok((m[0]?.body.markdown?.content ?? '').includes('尚未绑定')),
      },
      {
        label: '/plate 真极 (unbound guide)',
        scene: 'c2c',
        content: '/plate 真极',
        check: (m) => assert.ok((m[0]?.body.markdown?.content ?? '').includes('尚未绑定')),
      },
      {
        label: '/history (unbound guide)',
        scene: 'c2c',
        content: '/history',
        check: (m) => assert.ok((m[0]?.body.markdown?.content ?? '').includes('尚未绑定')),
      },
      {
        label: '/card (unbound guide)',
        scene: 'c2c',
        content: '/card',
        check: (m) => assert.ok((m[0]?.body.markdown?.content ?? '').includes('尚未绑定')),
      },
      {
        label: '/sync (unbound guide)',
        scene: 'c2c',
        content: '/sync',
        check: (m) => assert.ok((m[0]?.body.markdown?.content ?? '').includes('尚未绑定')),
      },
      {
        label: '/settings (unbound guide)',
        scene: 'c2c',
        content: '/settings',
        check: (m) => assert.ok((m[0]?.body.markdown?.content ?? '').includes('尚未绑定')),
      },
      {
        label: '/push (unbound guide)',
        scene: 'c2c',
        content: '/push',
        check: (m) => assert.ok((m[0]?.body.markdown?.content ?? '').includes('尚未绑定')),
      },
      {
        label: '/unbind (unbound message)',
        scene: 'c2c',
        content: '/unbind',
        check: (m) => assert.ok((m[0]?.body.content ?? '').includes('尚未绑定')),
      },
      {
        label: 'group QR guard',
        scene: 'group',
        content: 'SGWCMAIDTESTGUARD',
        check: (m) => assert.ok((m[0]?.body.content ?? '').includes('撤回')),
      },
      {
        label: 'group /sync guard',
        scene: 'group',
        content: '/sync',
        check: (m) => assert.ok((m[0]?.body.content ?? '').includes('私聊')),
      },
      {
        label: 'group /token guard',
        scene: 'group',
        content: '/token df secret',
        check: (m) => assert.ok((m[0]?.body.content ?? '').includes('撤回')),
      },
    ];

    for (let i = 0; i < cases.length; i++) {
      const c = cases[i];
      mockQq.reset();
      const ctx: MessageContext = {
        scene: c.scene,
        groupOpenId: c.scene === 'group' ? 'LIVE_GRP_1' : '',
        userOpenId: TEST_OPENID,
        msgId: `LIVE_MSG_${i + 1}`,
        content: c.content,
        attachments: [],
      };
      await handler.onMessage(ctx);
      assert.equal(mockQq.validationErrors.length, 0, `${c.label} contract errors: ${mockQq.validationErrors.join('; ')}`);
      c.check(mockQq.messages);
      console.log(`[PASS] ${c.label}`);
    }

    // 1x authenticated /gateway + 5x consecutive unauthenticated TLS probes
    // against api.bot.qq.com (avoids QQ code 100017 per-app /gateway rate limit).
    const realQq = new QqClient({
      appId: config.appId,
      appSecret: config.appSecret,
      apiBase: config.qqApiBase,
      authUrl: config.qqAuthUrl,
    });
    const gw = await realQq.getGatewayUrl();
    assert.ok(gw.startsWith('wss://'), `unexpected gateway url: ${gw}`);
    console.log(`[PASS] live QQ GET /gateway -> ${gw}`);
    for (let i = 1; i <= 5; i++) {
      const r = await fetchWithRetry(`${config.qqApiBase}/gateway`, {}, 5, 8_000);
      assert.equal(r.status, 401, `expected 401 on unauth /gateway probe #${i}`);
      console.log(`[PASS] live QQ TLS probe #${i} -> HTTP ${r.status}`);
    }

    console.log(`\nALL ${cases.length} live-backend E2E cases + 5x QQ TLS probes PASSED.`);
  } finally {
    await mockQq.stop();
  }
}

main().catch((err) => {
  console.error('[FAIL]', err);
  process.exit(1);
});
