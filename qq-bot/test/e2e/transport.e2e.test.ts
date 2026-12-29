import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { REGISTERED_COMMANDS } from '../../src/commands/router.js';
import { signWebhookChallenge } from '../../src/platform/webhook-transport.js';
import { TEST_SECRET, createE2eHarness, type E2eHarness } from './harness.js';

describe('E2E transport & command coverage guard', () => {
  let h: E2eHarness;

  before(async () => {
    h = await createE2eHarness();
  });

  after(async () => {
    await h.stop();
  });

  it('responds to Op 13 challenge with valid Ed25519 signature', async () => {
    const res = await fetch(h.webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        op: 13,
        d: { plain_token: 'TEST_TOKEN', event_ts: '1700000000' },
      }),
    });
    const data = (await res.json()) as { plain_token: string; signature: string };
    assert.equal(res.status, 200);
    assert.equal(data.signature, signWebhookChallenge(TEST_SECRET, '1700000000', 'TEST_TOKEN'));
  });

  it('rejects invalid Ed25519 webhook signatures', async () => {
    const res = await fetch(h.webhookUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Signature-Timestamp': String(Math.floor(Date.now() / 1000)),
        'X-Signature-Ed25519': '00'.repeat(64),
      },
      body: JSON.stringify({ op: 0, id: 'BAD_SIG', t: 'C2C_MESSAGE_CREATE', d: {} }),
    });
    assert.equal(res.status, 401);
  });

  it('acks valid webhook events within 100ms', async () => {
    const ack = await h.sendC2c('/ping', { msgId: 'ACK_FAST_1' });
    assert.deepEqual(ack.body, { op: 12, d: 0 });
    assert.ok(ack.elapsedMs < 100);
    await h.waitFor(() => h.mockQq.messages.length === 1);
    h.assertNoProtocolErrors();
  });

  it('has a dedicated E2E test file for every registered command', () => {
    const dir = path.resolve(process.cwd(), 'test/e2e/commands');
    for (const cmd of REGISTERED_COMMANDS) {
      const filePath = path.join(dir, `${cmd}.e2e.test.ts`);
      assert.ok(
        fs.existsSync(filePath),
        `Missing E2E test file for command "${cmd}": ${filePath}`,
      );
    }
  });
});
