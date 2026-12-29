import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';

import { createE2eHarness, type E2eHarness } from '../harness.js';

describe('command: /ping', () => {
  let h: E2eHarness;

  before(async () => {
    h = await createE2eHarness();
  });
  after(async () => {
    await h.stop();
  });
  beforeEach(() => h.reset());

  it('echoes scene and openid in both C2C and group chat', async () => {
    await h.sendC2c('/ping', { userOpenId: 'PING_C2C', msgId: 'P1' });
    await h.sendGroup('/ping', {
      groupOpenId: 'GRP_PING',
      userOpenId: 'PING_GRP',
      msgId: 'P2',
    });
    await h.waitFor(() => h.mockQq.messages.length === 2);

    const c2c = h.mockQq.messages.find((m) => m.scene === 'c2c');
    const grp = h.mockQq.messages.find((m) => m.scene === 'group');
    assert.ok((c2c?.body.content ?? '').includes('openid=PING_C2C'));
    assert.ok((grp?.body.content ?? '').includes('group=GRP_PING'));
    h.assertNoProtocolErrors();
  });
});
