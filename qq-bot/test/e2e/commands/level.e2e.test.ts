import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';

import { createE2eHarness, type E2eHarness } from '../harness.js';

describe('command: /level', () => {
  let h: E2eHarness;

  before(async () => {
    h = await createE2eHarness();
  });
  after(async () => {
    await h.stop();
  });
  beforeEach(() => h.reset());

  it('shows selector card on bare /level and exports level image via shorthand', async () => {
    await h.sendC2c('/level', { userOpenId: 'LV_USER', msgId: 'L0' });
    await h.waitFor(() => h.mockQq.messages.length === 1);
    assert.ok((h.mockQq.messages[0].body.markdown?.content ?? '').includes('等级完成表'));
    assert.ok(h.mockQq.messages[0].body.keyboard);

    await h.sendC2c('14+完成表', { userOpenId: 'LV_USER', msgId: 'L1' });
    await h.waitFor(
      () =>
        h.hub.lastExportPaths.some((p) => p.includes('level=14%2B')) &&
        h.mockQq.messages.some((m) => m.body.msg_type === 7),
    );
    h.assertNoProtocolErrors();
  });

  it('shows unbound guide when unbound', async () => {
    h.hub.userBound = false;
    await h.sendC2c('/level 14', { userOpenId: 'LV_UNB', msgId: 'L2' });
    await h.waitFor(() => h.mockQq.messages.length === 1);
    assert.ok((h.mockQq.messages[0].body.markdown?.content ?? '').includes('尚未绑定'));
    h.assertNoProtocolErrors();
  });
});
