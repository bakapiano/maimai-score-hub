import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';

import { createE2eHarness, type E2eHarness } from '../harness.js';

describe('command: /card', () => {
  let h: E2eHarness;

  before(async () => {
    h = await createE2eHarness();
  });
  after(async () => {
    await h.stop();
  });
  beforeEach(() => h.reset());

  it('renders player card for /card and 我的 shorthand', async () => {
    await h.sendC2c('/card', { userOpenId: 'CARD_USER', msgId: 'C1' });
    await h.sendGroup('我的', { userOpenId: 'CARD_USER', msgId: 'C2' });
    await h.waitFor(() => h.mockQq.messages.length === 2);
    assert.ok(
      h.mockQq.messages.every((m) =>
        (m.body.markdown?.content ?? '').includes('TestPlayer'),
      ),
    );
    assert.ok(
      h.mockQq.messages.every((m) =>
        (m.body.markdown?.content ?? '').includes('15230'),
      ),
    );
    h.assertNoProtocolErrors();
  });

  it('shows unbound guide when unbound', async () => {
    h.hub.userBound = false;
    await h.sendC2c('/card', { userOpenId: 'CARD_UNB', msgId: 'C3' });
    await h.waitFor(() => h.mockQq.messages.length === 1);
    assert.ok((h.mockQq.messages[0].body.markdown?.content ?? '').includes('尚未绑定'));
    h.assertNoProtocolErrors();
  });
});
