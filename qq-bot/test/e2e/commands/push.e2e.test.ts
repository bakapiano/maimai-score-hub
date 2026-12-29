import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';

import { createE2eHarness, type E2eHarness } from '../harness.js';

describe('command: /push', () => {
  let h: E2eHarness;

  before(async () => {
    h = await createE2eHarness();
  });
  after(async () => {
    await h.stop();
  });
  beforeEach(() => h.reset());

  it('returns push recommendations for bound users via /push and 推分 shorthand', async () => {
    await h.sendC2c('/push', { userOpenId: 'PUSH_USER', msgId: 'PU1' });
    await h.sendC2c('推分', { userOpenId: 'PUSH_USER', msgId: 'PU2' });
    await h.waitFor(() => h.mockQq.messages.length === 2);
    assert.ok(
      h.mockQq.messages.every((m) => {
        const md = m.body.markdown?.content ?? '';
        return md.includes('推分') || md.includes('上分');
      }),
    );
    h.assertNoProtocolErrors();
  });

  it('shows unbound guide when unbound', async () => {
    h.hub.userBound = false;
    await h.sendC2c('/push', { userOpenId: 'PUSH_UNB', msgId: 'PU3' });
    await h.waitFor(() => h.mockQq.messages.length === 1);
    assert.ok((h.mockQq.messages[0].body.markdown?.content ?? '').includes('尚未绑定'));
    h.assertNoProtocolErrors();
  });
});
