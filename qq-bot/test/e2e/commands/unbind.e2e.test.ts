import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';

import { createE2eHarness, type E2eHarness } from '../harness.js';

describe('command: /unbind', () => {
  let h: E2eHarness;

  before(async () => {
    h = await createE2eHarness();
  });
  after(async () => {
    await h.stop();
  });
  beforeEach(() => h.reset());

  it('reports unbound state cleanly', async () => {
    h.hub.userBound = false;
    await h.sendC2c('/unbind', { userOpenId: 'UNB_NONE', msgId: 'U0' });
    await h.waitFor(() => h.mockQq.messages.length === 1);
    assert.ok((h.mockQq.messages[0].body.content ?? '').includes('尚未绑定'));
    h.assertNoProtocolErrors();
  });

  it('requires 2-step confirmation and supports cancel and confirm', async () => {
    await h.sendC2c('/unbind', { userOpenId: 'UNB_USER', msgId: 'U1' });
    await h.waitFor(() => h.mockQq.messages.length === 1);
    const buttons1 = h.mockQq.messages[0].body.keyboard?.content.rows[0].buttons as Array<{
      action: { data: string };
    }>;
    await h.clickButton(buttons1[1].action.data, { userOpenId: 'UNB_USER', msgId: 'U1' });
    await h.waitFor(() => h.mockQq.messages.length === 2);
    assert.ok((h.mockQq.messages[1].body.content ?? '').includes('已取消'));
    assert.equal(h.hub.unboundCalls, 0);

    await h.sendC2c('/unbind', { userOpenId: 'UNB_USER', msgId: 'U2' });
    await h.waitFor(() => h.mockQq.messages.length === 3);
    const buttons2 = h.mockQq.messages[2].body.keyboard?.content.rows[0].buttons as Array<{
      action: { data: string };
    }>;
    await h.clickButton(buttons2[0].action.data, { userOpenId: 'UNB_USER', msgId: 'U2' });
    await h.waitFor(() => h.hub.unboundCalls === 1);
    await h.waitFor(() =>
      h.mockQq.messages.some((m) => (m.body.content ?? '').includes('已解除')),
    );
    h.assertNoProtocolErrors();
  });
});
