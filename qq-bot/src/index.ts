import dns from 'node:dns';
import net from 'node:net';

import { BotRuntimeState } from './commands/context.js';
import { createEventHandler } from './commands/router.js';
import { loadConfig, loadDotEnv } from './config.js';
import { QqClient } from './platform/qq-client.js';
import type { BotTransport } from './platform/types.js';
import { WebhookTransport } from './platform/webhook-transport.js';
import { WsTransport } from './platform/ws-transport.js';
import { MusicCatalog } from './scorehub/catalog.js';
import { ScoreHubClient } from './scorehub/client.js';

// Windows TUN / dual-stack safety: prefer IPv4 and disable Happy Eyeballs
// to avoid TLS handshake ECONNRESET against api.bot.qq.com.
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
    recordFixtures: config.recordFixtures,
    fixturesDir: config.fixturesDir,
  });

  const scoreHub = new ScoreHubClient({
    apiBase: config.scoreHubApiBase,
    webBase: config.scoreHubWebBase,
    cdnBase: config.scoreHubCdnBase,
    botAppId: config.appId,
    internalSecret: config.internalSecret,
  });

  const catalog = new MusicCatalog(config.scoreHubApiBase);
  const state = new BotRuntimeState();

  const handler = createEventHandler({ qq, scoreHub, catalog, state });

  const transport: BotTransport =
    config.mode === 'webhook'
      ? new WebhookTransport(
          {
            botSecret: config.appSecret,
            port: config.webhookPort,
            webhookPath: config.webhookPath,
            onRecord: (name, payload) => qq.record(name, payload),
          },
          handler,
        )
      : new WsTransport(qq, handler);

  console.log(
    `[BOOT] MaiScoreHub QQ Bot | mode=${config.mode} | appId=${config.appId} | api=${config.scoreHubApiBase}`,
  );
  await transport.start();

  // Warm catalog in background without delaying startup/ACK readiness
  void catalog.ensureLoaded().catch((err) => {
    console.warn('[BOOT] catalog prewarm failed:', err instanceof Error ? err.message : String(err));
  });

  const shutdown = async () => {
    console.log('[BOOT] shutting down...');
    await transport.stop();
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
}

main().catch((err) => {
  console.error('[FATAL]', err);
  process.exit(1);
});
