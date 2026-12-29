import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, beforeEach, describe, it } from 'node:test';

import { BotRuntimeState } from '../src/commands/context.js';
import { createEventHandler } from '../src/commands/router.js';
import { QqClient } from '../src/platform/qq-client.js';
import {
  WebhookTransport,
  signWebhookBody,
  signWebhookChallenge,
} from '../src/platform/webhook-transport.js';
import { MusicCatalog } from '../src/scorehub/catalog.js';
import { ScoreHubClient } from '../src/scorehub/client.js';
import { MockQqServer } from './mock-qq-server.js';

const SECRET = 'e2e-mock-secret-value-1234567890';
const APP_ID = '1906852436';

// Tiny valid 1x1 PNG buffer for mock export image fallback downloads
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

async function waitFor(fn: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) {return;}
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('Timed out waiting for condition');
}

describe('L2 headless Mock QQ + Mock Score Hub E2E', () => {
  let mockQq: MockQqServer;
  let mockHub: http.Server;
  let mockHubUrl = '';
  let webhook: WebhookTransport;
  let webhookUrl = '';

  let cabinetJobPolls = 0;
  let dxnetVerified = false;
  let dxnetCreatedBodies: unknown[] = [];
  let userBound = true;
  let autoUpdate = false;
  let lastExportPaths: string[] = [];

  before(async () => {
    mockQq = new MockQqServer();
    const qqBase = await mockQq.start();

    mockHub = http.createServer((req, res) => {
      const u = new URL(req.url ?? '/', mockHubUrl);
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};

        if (u.pathname === '/mock-export.jpg') {
          res.writeHead(200, { 'Content-Type': 'image/png' });
          res.end(TINY_PNG);
          return;
        }
        if (u.pathname === '/api/v1/internal/qq-bot/session') {
          if (!userBound) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ code: 'QQ_BOT_NOT_BOUND', message: 'unbound' }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              token: 'mock-bot-jwt',
              expiresInSeconds: 300,
              binding: {
                id: 'bind-1',
                botAppId: APP_ID,
                idType: 'openid',
                externalIdMasked: 'B7C6****1682',
                notifyEnabled: false,
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
              },
              user: {
                id: 'u-1',
                friendCode: '123456789012345',
                displayName: 'TestPlayer',
                hasCabinetUserId: true,
                autoUpdate,
                hasDivingFishImportToken: true,
                hasLxnsImportToken: false,
              },
            }),
          );
          return;
        }
        if (u.pathname === '/api/v1/internal/qq-bot/bind-ticket') {
          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ticket: 'TICKET_12345678', expiresInSeconds: 900 }));
          return;
        }
        if (u.pathname === '/api/v1/me') {
          if (req.method === 'PATCH') {
            if (typeof body.autoUpdate === 'boolean') {autoUpdate = body.autoUpdate;}
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              id: 'u-1',
              friendCode: '123456789012345',
              username: 'TestPlayer',
              hasCabinetUserId: true,
              autoUpdate,
              hasDivingFishImportToken: true,
              hasLxnsImportToken: false,
              profile: { userName: 'TestPlayer', rating: 15420 },
            }),
          );
          return;
        }
        if (u.pathname === '/api/v1/me/sync/latest') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              updatedAt: '2026-12-29T12:00:00Z',
              scores: [
                {
                  musicId: '11820',
                  chartIndex: 3,
                  score: '100.2500%',
                  rating: 325,
                  fc: 'fc',
                },
              ],
            }),
          );
          return;
        }
        if (u.pathname.startsWith('/api/v1/me/score-exports/')) {
          lastExportPaths.push(`${u.pathname}${u.search}`);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              url: `${mockHubUrl}/mock-export.jpg`,
              filename: 'export.jpg',
            }),
          );
          return;
        }
        if (u.pathname === '/api/v1/me/cabinet-score-jobs' && req.method === 'POST') {
          cabinetJobPolls = 0;
          res.writeHead(202, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ id: 'cab-1', status: 'pending', stage: 'queued' }));
          return;
        }
        if (u.pathname === '/api/v1/me/cabinet-score-jobs/cab-1') {
          cabinetJobPolls += 1;
          const payload =
            cabinetJobPolls === 1
              ? { id: 'cab-1', status: 'running', stage: 'fetching_music' }
              : { id: 'cab-1', status: 'completed', stage: 'done' };
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(payload));
          return;
        }
        if (u.pathname === '/api/v1/me/dxnet-jobs' && req.method === 'POST') {
          dxnetCreatedBodies.push(body);
          dxnetVerified = false;
          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              id: 'dx-1',
              status: 'waiting_friend',
              stage: 'waiting_friend',
              botFriendCode: '999888777666555',
            }),
          );
          return;
        }
        if (u.pathname === '/api/v1/me/dxnet-jobs/dx-1/verify') {
          dxnetVerified = true;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              job: { id: 'dx-1', status: 'running', stage: 'scraping' },
            }),
          );
          return;
        }
        if (u.pathname === '/api/v1/me/dxnet-jobs/dx-1') {
          const payload = dxnetVerified
            ? { id: 'dx-1', status: 'completed', stage: 'done' }
            : {
                id: 'dx-1',
                status: 'waiting_friend',
                stage: 'waiting_friend',
                botFriendCode: '999888777666555',
              };
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(payload));
          return;
        }
        res.writeHead(404);
        res.end('not found');
      });
    });

    await new Promise<void>((resolve) =>
      mockHub.listen(0, '127.0.0.1', () => resolve()),
    );
    const addr = mockHub.address();
    if (!addr || typeof addr === 'string') {throw new Error('mockHub bind failed');}
    mockHubUrl = `http://127.0.0.1:${addr.port}`;

    const qq = new QqClient({
      appId: APP_ID,
      appSecret: SECRET,
      apiBase: qqBase,
      authUrl: `${qqBase}/app/getAppAccessToken`,
    });
    const scoreHub = new ScoreHubClient({
      apiBase: mockHubUrl,
      webBase: 'https://maiscorehub.bakapiano.com',
      cdnBase: 'https://cdn.maiscorehub.bakapiano.com',
      botAppId: APP_ID,
      internalSecret: 'internal-secret',
    });
    const catalog = new MusicCatalog(mockHubUrl);
    catalog.loadStatic(
      [
        {
          id: '11820',
          title: 'Xaleid◆scopiX',
          type: 'dx',
          artist: 'xi',
          bpm: 180,
          category: '舞萌',
          version: '舞萌DX 2026',
          charts: [
            { level: '7+', detailLevel: 7.9, notes: { notes: [100, 10, 10, 10, 5] } },
            { level: '11', detailLevel: 11.0, notes: { notes: [150, 10, 10, 10, 5] } },
            { level: '13+', detailLevel: 13.7, notes: { notes: [250, 20, 20, 20, 10] } },
            { level: '14+', detailLevel: 14.9, notes: { notes: [400, 30, 30, 20, 10] } },
            { level: '15', detailLevel: 15.0, notes: { notes: [500, 40, 40, 30, 12] } },
          ],
        },
      ],
      [{ musicId: '11820', aliases: ['0010'] }],
    );

    const handler = createEventHandler({
      qq,
      scoreHub,
      catalog,
      state: new BotRuntimeState(),
      pollIntervalMs: 10,
      cabinetMaxWaitMs: 3000,
      dxnetMaxWaitMs: 3000,
      exportCooldownMs: 0,
    });

    webhook = new WebhookTransport(
      { botSecret: SECRET, port: 0, webhookPath: '/qq/webhook', host: '127.0.0.1' },
      handler,
    );
    await webhook.start();
    webhookUrl = `http://127.0.0.1:${webhook.getPort()}/qq/webhook`;
  });

  after(async () => {
    await webhook.stop();
    await mockQq.stop();
    await new Promise<void>((resolve) => mockHub.close(() => resolve()));
  });

  beforeEach(() => {
    mockQq.reset();
    userBound = true;
    lastExportPaths = [];
    dxnetCreatedBodies = [];
    dxnetVerified = false;
  });

  async function postWebhook(payload: unknown): Promise<{ status: number; body: unknown; elapsedMs: number }> {
    const raw = Buffer.from(JSON.stringify(payload), 'utf8');
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = signWebhookBody(SECRET, ts, raw);
    const t0 = Date.now();
    const res = await fetch(webhookUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Signature-Timestamp': ts,
        'X-Signature-Ed25519': sig,
      },
      body: raw,
    });
    const elapsedMs = Date.now() - t0;
    const body = await res.json();
    return { status: res.status, body, elapsedMs };
  }

  it('responds to Op 13 challenge with valid Ed25519 signature', async () => {
    const res = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        op: 13,
        d: { plain_token: 'TEST_TOKEN', event_ts: '1700000000' },
      }),
    });
    const data = (await res.json()) as { plain_token: string; signature: string };
    assert.equal(res.status, 200);
    assert.equal(
      data.signature,
      signWebhookChallenge(SECRET, '1700000000', 'TEST_TOKEN'),
    );
  });

  it('handles QR confirmation -> strict C2C stream lifecycle', async () => {
    const ack = await postWebhook({
      op: 0,
      id: 'EVT_QR_1',
      t: 'C2C_MESSAGE_CREATE',
      d: {
        id: 'MSG_QR_1',
        content: 'SGWCMAIDTESTQRCODE12345',
        author: { user_openid: 'USER_OPENID_1' },
      },
    });
    assert.equal(ack.status, 200);
    assert.deepEqual(ack.body, { op: 12, d: 0 });
    assert.ok(ack.elapsedMs < 100);

    await waitFor(() => mockQq.messages.length === 1);
    const confirmBtn = (
      mockQq.messages[0].body.keyboard?.content.rows[0].buttons[0] as {
        action: { data: string };
      }
    ).action.data;
    assert.ok(confirmBtn.startsWith('qr_confirm:'));

    // Click confirm button -> triggers cabinet sync stream
    await postWebhook({
      op: 0,
      id: 'EVT_QR_IX_1',
      t: 'INTERACTION_CREATE',
      d: {
        id: 'IX_QR_1',
        chat_type: 2,
        user_openid: 'USER_OPENID_1',
        data: {
          resolved: {
            button_id: 'btn_qr_confirm',
            button_data: confirmBtn,
            message_id: 'MSG_QR_1',
          },
        },
      },
    });

    await waitFor(
      () =>
        mockQq.ackedInteractions.includes('IX_QR_1') &&
        mockQq.streams.some((s) => s.body.input_state === 10),
    );
    assert.equal(mockQq.validationErrors.length, 0);
    // Verify stream started without stream_msg_id and subsequent chunks carried the returned id
    assert.equal(mockQq.streams[0].body.index, 0);
    assert.equal(mockQq.streams[0].body.stream_msg_id, undefined);
    if (mockQq.streams.length > 1) {
      assert.ok(mockQq.streams[1].body.stream_msg_id);
      assert.equal(mockQq.streams[1].body.msg_seq, mockQq.streams[0].body.msg_seq);
    }
    assert.equal(mockQq.streams[mockQq.streams.length - 1].body.input_state, 10);
  });

  it('rejects sensitive actions in group chat (QR, /sync, /token)', async () => {
    await postWebhook({
      op: 0,
      id: 'EVT_GRP_QR',
      t: 'GROUP_AT_MESSAGE_CREATE',
      d: {
        id: 'MSG_GRP_QR',
        group_openid: 'GRP_1',
        content: 'SGWCMAIDGROUPLEAK',
        author: { member_openid: 'USER_OPENID_1' },
      },
    });
    await postWebhook({
      op: 0,
      id: 'EVT_GRP_SYNC',
      t: 'GROUP_AT_MESSAGE_CREATE',
      d: {
        id: 'MSG_GRP_SYNC',
        group_openid: 'GRP_1',
        content: '/sync',
        author: { member_openid: 'USER_OPENID_1' },
      },
    });
    await postWebhook({
      op: 0,
      id: 'EVT_GRP_TOK',
      t: 'GROUP_AT_MESSAGE_CREATE',
      d: {
        id: 'MSG_GRP_TOK',
        group_openid: 'GRP_1',
        content: '/token df secret-token',
        author: { member_openid: 'USER_OPENID_1' },
      },
    });

    await waitFor(() => mockQq.messages.length === 3);
    assert.ok(mockQq.messages.every((m) => m.scene === 'group'));
    assert.ok(mockQq.messages.every((m) => (m.body.content ?? '').includes('私聊')));
    assert.equal(mockQq.validationErrors.length, 0);
  });

  it('runs DXNet full {} update, handles waiting_friend button, and calls verify', async () => {
    await postWebhook({
      op: 0,
      id: 'EVT_DX_START',
      t: 'INTERACTION_CREATE',
      d: {
        id: 'IX_DX_START',
        chat_type: 2,
        user_openid: 'USER_OPENID_1',
        data: {
          resolved: {
            button_id: 'btn_dx_start',
            button_data: 'dxnet_start',
            message_id: 'MSG_DX_1',
          },
        },
      },
    });

    await waitFor(
      () =>
        mockQq.streams.some((s) => s.body.input_state === 10) &&
        mockQq.messages.length === 1,
    );
    assert.deepEqual(dxnetCreatedBodies, [{}]);
    const verifyBtn = (
      mockQq.messages[0].body.keyboard?.content.rows[0].buttons[0] as {
        action: { data: string };
      }
    ).action.data;
    assert.equal(verifyBtn, 'dxnet_verify:dx-1');

    await postWebhook({
      op: 0,
      id: 'EVT_DX_VERIFY',
      t: 'INTERACTION_CREATE',
      d: {
        id: 'IX_DX_VERIFY',
        chat_type: 2,
        user_openid: 'USER_OPENID_1',
        data: {
          resolved: {
            button_id: 'btn_dx_verify_now',
            button_data: verifyBtn,
            message_id: 'MSG_DX_2',
          },
        },
      },
    });

    await waitFor(() =>
      mockQq.streams.some(
        (s) => s.body.input_state === 10 && s.body.content_raw.includes('全量更新完成'),
      ),
    );
    assert.equal(dxnetVerified, true);
    assert.equal(mockQq.validationErrors.length, 0);
  });

  it('falls back to base64 file_data on 850027 URL timeout and exports clean single image', async () => {
    mockQq.failNextUrlUploadWith850027 = true;
    await postWebhook({
      op: 0,
      id: 'EVT_B50_1',
      t: 'GROUP_AT_MESSAGE_CREATE',
      d: {
        id: 'MSG_B50_1',
        group_openid: 'GRP_1',
        content: ' b50',
        author: { member_openid: 'USER_OPENID_1' },
      },
    });

    await waitFor(() => mockQq.messages.length === 1);
    assert.equal(mockQq.uploads.length, 2);
    assert.ok(mockQq.uploads[0].body.url);
    assert.ok(mockQq.uploads[1].body.file_data);
    assert.equal(mockQq.messages[0].body.msg_type, 7);
    assert.equal(mockQq.validationErrors.length, 0);

    await postWebhook({
      op: 0,
      id: 'EVT_HIST_1',
      t: 'C2C_MESSAGE_CREATE',
      d: {
        id: 'MSG_HIST_1',
        content: '/history',
        author: { user_openid: 'USER_OPENID_1' },
      },
    });
    await waitFor(() =>
      lastExportPaths.some((p) => p.startsWith('/api/v1/me/score-exports/history?date=')),
    );
  });

  it('returns /song card with personal score and scoreline buttons, and /bind web ticket link', async () => {
    await postWebhook({
      op: 0,
      id: 'EVT_SONG_1',
      t: 'C2C_MESSAGE_CREATE',
      d: {
        id: 'MSG_SONG_1',
        content: '/song 11820',
        author: { user_openid: 'USER_OPENID_1' },
      },
    });
    await waitFor(() => mockQq.messages.length === 1);
    const md = mockQq.messages[0].body.markdown?.content ?? '';
    assert.ok(md.includes('Xaleid◆scopiX'));
    assert.ok(md.includes('100.2500%'));
    assert.ok(mockQq.messages[0].body.keyboard);

    userBound = false;
    await postWebhook({
      op: 0,
      id: 'EVT_BIND_1',
      t: 'C2C_MESSAGE_CREATE',
      d: {
        id: 'MSG_BIND_1',
        content: '/bind',
        author: { user_openid: 'UNBOUND_USER_9' },
      },
    });
    await waitFor(() => mockQq.messages.length === 2);
    const btn = mockQq.messages[1].body.keyboard?.content.rows[0].buttons[0] as {
      action: { type: number; data: string };
    };
    assert.equal(btn.action.type, 0);
    assert.ok(btn.action.data.includes('/app/qq-bind?ticket=TICKET_12345678'));
    assert.equal(mockQq.validationErrors.length, 0);
  });
});
