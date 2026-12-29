/**
 * L3a automated outbound smoke probe against the real QQ Bot gateway (api.bot.qq.com)
 * using Dev Bot credentials.
 *
 * Usage:
 *   npm run smoke:dev-bot
 */
import dns from 'node:dns';
import net from 'node:net';

import { loadConfig, loadDotEnv } from '../src/config.js';
import { QqClient } from '../src/platform/qq-client.js';
import { buildKeyboard, linkButton } from '../src/platform/ui.js';

dns.setDefaultResultOrder('ipv4first');
net.setDefaultAutoSelectFamily(false);

async function main(): Promise<void> {
  loadDotEnv();
  const config = loadConfig();
  const qq = new QqClient({
    appId: config.appId,
    appSecret: config.appSecret,
    apiBase: config.qqApiBase,
    authUrl: config.qqAuthUrl,
  });

  console.log(`[SMOKE] Testing Dev Bot appId=${config.appId} against ${config.qqApiBase}`);

  // 1. Access token
  const token = await qq.getAccessToken(true);
  console.log(`[PASS] getAppAccessToken (${token.slice(0, 8)}...)`);

  // 2. Gateway URL
  const gwUrl = await qq.getGatewayUrl();
  console.log(`[PASS] GET /gateway -> ${gwUrl}`);

  // 3 & 4. Optional DM probe when QQ_ADMIN_OPENID is set for this bot AppID
  if (!config.adminOpenId) {
    console.log(
      '[SKIP] QQ_ADMIN_OPENID is empty (openid is AppID-isolated; send 1 message to this Dev Bot to obtain it).',
    );
    return;
  }

  const coverUrl = `${config.scoreHubCdnBase}/api/v1/catalog/covers/11820?format=png&size=thumb`;
  const uploadRes = await qq.request<{ file_info?: string }>(
    'POST',
    `/v2/users/${config.adminOpenId}/files`,
    { file_type: 1, url: coverUrl, srv_send_msg: false },
  );
  console.log(`[PASS] /files CDN cover pull -> file_info=${uploadRes.file_info ? 'ok' : 'missing'}`);

  await qq.request('POST', `/v2/users/${config.adminOpenId}/messages`, {
    msg_type: 2,
    markdown: {
      content: `### ✅ Dev Bot 出站冒烟通过\n> AppID: \`${config.appId}\` · CDN 拉图与外链按钮正常`,
    },
    keyboard: buildKeyboard([
      [
        linkButton(
          'smoke_link',
          '🌐 打开 Score Hub',
          `${config.scoreHubWebBase}/app/about`,
          1,
        ),
      ],
    ]),
  });
  console.log('[PASS] Markdown + Keyboard link card delivered to QQ_ADMIN_OPENID');
}

main().catch((err) => {
  console.error('[FAIL]', err);
  process.exit(1);
});
