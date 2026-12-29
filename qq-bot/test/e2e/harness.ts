import assert from 'node:assert/strict';
import http from 'node:http';

import { BotRuntimeState } from '../../src/commands/context.js';
import { createEventHandler } from '../../src/commands/router.js';
import { QqClient } from '../../src/platform/qq-client.js';
import {
  WebhookTransport,
  signWebhookBody,
} from '../../src/platform/webhook-transport.js';
import { MusicCatalog } from '../../src/scorehub/catalog.js';
import { ScoreHubClient } from '../../src/scorehub/client.js';
import { MockQqServer } from '../mock-qq-server.js';

export const TEST_APP_ID = '1906852436';
export const TEST_SECRET = 'test-bot-secret-32-chars-minimum-x';

export const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

export type HubState = {
  userBound: boolean;
  hasCabinet: boolean;
  autoUpdate: boolean;
  hasDfToken: boolean;
  hasLxnsToken: boolean;
  activeCabinetJob: Record<string, unknown> | null;
  activeDxnetJob: Record<string, unknown> | null;
  exportBinaryMode: boolean;
  cabinetJobPolls: number;
  dxnetVerified: boolean;
  dxnetCreatedBodies: unknown[];
  loginRequestVerified: boolean;
  unboundCalls: number;
  lastExportPaths: string[];
  patchedProfiles: Array<Record<string, unknown>>;
  proberExportCalls: string[];
};

function defaultHubState(): HubState {
  return {
    userBound: true,
    hasCabinet: true,
    autoUpdate: false,
    hasDfToken: false,
    hasLxnsToken: false,
    activeCabinetJob: null,
    activeDxnetJob: null,
    exportBinaryMode: false,
    cabinetJobPolls: 0,
    dxnetVerified: false,
    dxnetCreatedBodies: [],
    loginRequestVerified: false,
    unboundCalls: 0,
    lastExportPaths: [],
    patchedProfiles: [],
    proberExportCalls: [],
  };
}

function handleAuthRoutes(
  state: HubState,
  pathname: string,
  send: (code: number, data: unknown) => void,
): boolean {
  if (pathname === '/api/v1/internal/qq-bot/session') {
    if (!state.userBound) {
      send(404, { code: 'QQ_BOT_NOT_BOUND', message: '尚未绑定 Score Hub 账号' });
    } else {
      send(200, {
        token: 'mock-qq-bot-jwt',
        expiresInSeconds: 300,
        user: {
          id: 'u1',
          friendCode: '123456789012345',
          displayName: 'TestPlayer',
          hasCabinetUserId: state.hasCabinet,
          autoUpdate: state.autoUpdate,
          hasDivingFishImportToken: state.hasDfToken,
          hasLxnsImportToken: state.hasLxnsToken,
        },
      });
    }
    return true;
  }
  if (pathname === '/api/v1/internal/qq-bot/bind-ticket') {
    send(200, { ticket: 'TICKET_12345678', expiresInSeconds: 900 });
    return true;
  }
  if (pathname === '/api/v1/internal/qq-bot/bind-by-token') {
    state.userBound = true;
    send(200, {
      binding: { id: 'b1', botAppId: TEST_APP_ID, externalIdMasked: 'USER****1' },
      user: {
        id: 'u1',
        friendCode: '123456789012345',
        displayName: 'TestPlayer',
        hasCabinetUserId: state.hasCabinet,
        autoUpdate: state.autoUpdate,
      },
    });
    return true;
  }
  if (pathname === '/api/v1/internal/qq-bot/unbind') {
    state.unboundCalls += 1;
    state.userBound = false;
    send(200, { ok: true, unbound: true });
    return true;
  }
  if (pathname === '/api/v1/auth/qr-login') {
    send(200, { kind: 'fast', token: 'temp-user-jwt' });
    return true;
  }
  if (pathname === '/api/v1/auth/login-requests') {
    send(201, { job: { id: 'lr-1', botUserFriendCode: '555666777888999' } });
    return true;
  }
  if (pathname === '/api/v1/auth/login-requests/lr-1/verify') {
    state.loginRequestVerified = true;
    send(200, { ok: true });
    return true;
  }
  if (pathname === '/api/v1/auth/login-requests/lr-1') {
    send(200, { status: 'completed', token: 'temp-login-req-jwt' });
    return true;
  }
  return false;
}

function handleJobRoutes(
  state: HubState,
  method: string | undefined,
  pathname: string,
  body: Record<string, unknown>,
  send: (code: number, data: unknown) => void,
): boolean {
  if (pathname === '/api/v1/me/cabinet-score-jobs' && method === 'POST') {
    state.cabinetJobPolls = 0;
    send(202, { id: 'cab-1', status: 'pending', stage: 'queued' });
    return true;
  }
  if (pathname === '/api/v1/me/cabinet-score-jobs/active') {
    send(200, { job: state.activeCabinetJob });
    return true;
  }
  if (pathname === '/api/v1/me/cabinet-score-jobs/cab-1') {
    state.cabinetJobPolls += 1;
    send(
      200,
      state.cabinetJobPolls === 1
        ? { id: 'cab-1', status: 'running', stage: 'fetching_music' }
        : { id: 'cab-1', status: 'completed', stage: 'done' },
    );
    return true;
  }
  if (pathname === '/api/v1/me/dxnet-jobs' && method === 'POST') {
    state.dxnetCreatedBodies.push(body);
    state.dxnetVerified = false;
    send(201, {
      id: 'dx-1',
      status: 'waiting_friend',
      stage: 'waiting_friend',
      botFriendCode: '999888777666555',
    });
    return true;
  }
  if (pathname === '/api/v1/me/dxnet-jobs/active') {
    send(200, { job: state.activeDxnetJob });
    return true;
  }
  if (pathname === '/api/v1/me/dxnet-jobs/dx-1/verify') {
    state.dxnetVerified = true;
    send(200, { job: { id: 'dx-1', status: 'running', stage: 'scraping' } });
    return true;
  }
  if (pathname === '/api/v1/me/dxnet-jobs/dx-1') {
    send(
      200,
      state.dxnetVerified
        ? { id: 'dx-1', status: 'completed', stage: 'done' }
        : {
            id: 'dx-1',
            status: 'waiting_friend',
            stage: 'waiting_friend',
            botFriendCode: '999888777666555',
          },
    );
    return true;
  }
  return false;
}

function handleMeRoutes(
  state: HubState,
  hubUrl: string,
  method: string | undefined,
  u: URL,
  body: Record<string, unknown>,
  res: http.ServerResponse,
  send: (code: number, data: unknown) => void,
): boolean {
  if (u.pathname === '/api/v1/me' && method === 'GET') {
    send(200, {
      id: 'u1',
      friendCode: '123456789012345',
      username: 'TestPlayer',
      hasCabinetUserId: state.hasCabinet,
      autoUpdate: state.autoUpdate,
      hasDivingFishImportToken: state.hasDfToken,
      hasLxnsImportToken: state.hasLxnsToken,
      profile: { userName: 'TestPlayer', rating: 15230, trophyName: '真将' },
    });
    return true;
  }
  if (u.pathname === '/api/v1/me' && method === 'PATCH') {
    state.patchedProfiles.push(body);
    if (typeof body.autoUpdate === 'boolean') {
      state.autoUpdate = body.autoUpdate;
    }
    if (typeof body.divingFishImportToken === 'string') {
      state.hasDfToken = true;
    }
    if (typeof body.lxnsImportToken === 'string') {
      state.hasLxnsToken = true;
    }
    send(200, { id: 'u1', friendCode: '123456789012345', autoUpdate: state.autoUpdate });
    return true;
  }
  if (u.pathname === '/api/v1/me/cabinet' && method === 'PUT') {
    state.hasCabinet = true;
    send(200, { ok: true });
    return true;
  }
  if (u.pathname.startsWith('/api/v1/me/sync/latest/exports/')) {
    state.proberExportCalls.push(u.pathname.split('/').pop() ?? '');
    send(202, { exportJobId: 'exp-1', status: 'pending' });
    return true;
  }
  if (u.pathname === '/api/v1/me/sync/prober-export-jobs/exp-1') {
    send(200, { id: 'exp-1', status: 'completed' });
    return true;
  }
  if (u.pathname === '/api/v1/me/sync/latest') {
    send(200, {
      updatedAt: '2026-12-29T12:00:00Z',
      scores: [
        { musicId: '11820', chartIndex: 3, score: '100.2500%', rating: 325, fc: 'fc' },
        { musicId: '11821', chartIndex: 3, score: '99.8000%', rating: 300 },
      ],
    });
    return true;
  }
  if (u.pathname.startsWith('/api/v1/me/score-exports/')) {
    state.lastExportPaths.push(`${u.pathname}${u.search}`);
    if (state.exportBinaryMode) {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(TINY_PNG);
    } else {
      send(200, { url: `${hubUrl}/mock-export.jpg`, filename: 'export.jpg' });
    }
    return true;
  }
  return handleJobRoutes(state, method, u.pathname, body, send);
}

export async function createE2eHarness() {
  const mockQq = new MockQqServer();
  const qqBase = await mockQq.start();
  const hub: HubState = defaultHubState();
  let hubUrl = '';

  const mockHub = http.createServer((req, res) => {
    const u = new URL(req.url ?? '/', hubUrl);
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      const send = (code: number, data: unknown) => {
        res.writeHead(code, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(data));
      };
      if (u.pathname === '/non-qr.png' || u.pathname === '/mock-export.jpg') {
        res.writeHead(200, { 'Content-Type': 'image/png' });
        res.end(TINY_PNG);
        return;
      }
      if (handleAuthRoutes(hub, u.pathname, send)) {
        return;
      }
      if (handleMeRoutes(hub, hubUrl, req.method, u, body, res, send)) {
        return;
      }
      send(404, { message: `unhandled ${req.method} ${u.pathname}` });
    });
  });

  await new Promise<void>((resolve) => mockHub.listen(0, '127.0.0.1', () => resolve()));
  const addr = mockHub.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('mockHub bind failed');
  }
  hubUrl = `http://127.0.0.1:${addr.port}`;

  const qq = new QqClient({
    appId: TEST_APP_ID,
    appSecret: TEST_SECRET,
    apiBase: qqBase,
    authUrl: `${qqBase}/app/getAppAccessToken`,
  });
  const scoreHub = new ScoreHubClient({
    apiBase: hubUrl,
    webBase: 'https://maiscorehub.bakapiano.com',
    cdnBase: 'https://cdn.maiscorehub.bakapiano.com',
    botAppId: TEST_APP_ID,
    internalSecret: 'internal-secret',
  });
  const catalog = new MusicCatalog(hubUrl);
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
        isNew: false,
        charts: [
          { level: '7+', detailLevel: 7.9, notes: { notes: [100, 10, 10, 10, 5] } },
          { level: '11', detailLevel: 11.0, notes: { notes: [150, 10, 10, 10, 5] } },
          { level: '13+', detailLevel: 13.7, notes: { notes: [250, 20, 20, 20, 10] } },
          { level: '14+', detailLevel: 14.9, notes: { notes: [400, 30, 30, 20, 10] } },
          { level: '15', detailLevel: 15.0, notes: { notes: [500, 40, 40, 30, 12] } },
        ],
      },
      {
        id: '11821',
        title: 'masterpiece',
        type: 'dx',
        artist: 'test',
        bpm: 140,
        isNew: true,
        charts: [
          { level: '6', detailLevel: 6.0, notes: { notes: [80, 10, 5, 5, 2] } },
          { level: '9', detailLevel: 9.0, notes: { notes: [120, 10, 8, 8, 3] } },
          { level: '12', detailLevel: 12.0, notes: { notes: [200, 15, 10, 10, 4] } },
          { level: '14', detailLevel: 14.2, notes: { notes: [350, 25, 20, 15, 8] } },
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

  const webhook = new WebhookTransport(
    { botSecret: TEST_SECRET, port: 0, webhookPath: '/qq/webhook', host: '127.0.0.1' },
    handler,
  );
  await webhook.start();
  const webhookUrl = `http://127.0.0.1:${webhook.getPort()}/qq/webhook`;

  let seq = 1;
  async function postRaw(payload: unknown): Promise<{ status: number; body: unknown; elapsedMs: number }> {
    const raw = Buffer.from(JSON.stringify(payload), 'utf8');
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = signWebhookBody(TEST_SECRET, ts, raw);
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
    return { status: res.status, body: await res.json(), elapsedMs: Date.now() - t0 };
  }

  async function sendC2c(
    content: string,
    opts: { userOpenId?: string; msgId?: string; attachments?: unknown[] } = {},
  ) {
    const id = `EVT_${seq++}`;
    const res = await postRaw({
      op: 0,
      id,
      t: 'C2C_MESSAGE_CREATE',
      d: {
        id: opts.msgId ?? `M_${id}`,
        content,
        author: { user_openid: opts.userOpenId ?? 'USER_A' },
        attachments: opts.attachments ?? [],
      },
    });
    assert.equal(res.status, 200);
    return res;
  }

  async function sendGroup(
    content: string,
    opts: { groupOpenId?: string; userOpenId?: string; msgId?: string } = {},
  ) {
    const id = `EVT_${seq++}`;
    const res = await postRaw({
      op: 0,
      id,
      t: 'GROUP_AT_MESSAGE_CREATE',
      d: {
        id: opts.msgId ?? `G_${id}`,
        group_openid: opts.groupOpenId ?? 'GRP_A',
        content,
        author: { member_openid: opts.userOpenId ?? 'USER_A' },
      },
    });
    assert.equal(res.status, 200);
    return res;
  }

  async function clickButton(
    buttonData: string,
    opts: { userOpenId?: string; msgId?: string; chatType?: number } = {},
  ) {
    const id = `EVT_${seq++}`;
    const res = await postRaw({
      op: 0,
      id,
      t: 'INTERACTION_CREATE',
      d: {
        id: `IX_${id}`,
        chat_type: opts.chatType ?? 2,
        user_openid: opts.userOpenId ?? 'USER_A',
        data: {
          resolved: {
            button_id: 'btn',
            button_data: buttonData,
            message_id: opts.msgId ?? `M_${id}`,
          },
        },
      },
    });
    assert.equal(res.status, 200);
    return res;
  }

  async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (predicate()) {
        return;
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error('Timed out waiting for E2E condition');
  }

  return {
    mockQq,
    hub,
    hubUrl,
    webhookUrl,
    postRaw,
    sendC2c,
    sendGroup,
    clickButton,
    waitFor,
    assertNoProtocolErrors: () => {
      assert.deepEqual(mockQq.validationErrors, []);
    },
    reset: () => {
      mockQq.reset();
      Object.assign(hub, defaultHubState());
    },
    stop: async () => {
      await webhook.stop();
      await mockQq.stop();
      await new Promise<void>((resolve) => mockHub.close(() => resolve()));
    },
  };
}

export type E2eHarness = Awaited<ReturnType<typeof createE2eHarness>>;
