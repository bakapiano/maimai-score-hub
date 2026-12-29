import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';

import { createE2eHarness, type E2eHarness } from '../harness.js';

describe('command: /line', () => {
  let h: E2eHarness;

  before(async () => {
    h = await createE2eHarness();
  });
  after(async () => {
    await h.stop();
  });
  beforeEach(() => h.reset());

  it('calculates scoreline for Chinese diff prefix and preserves English title starting with mas', async () => {
    await h.sendC2c('/line 紫11820 100.5', { userOpenId: 'LN_USER', msgId: 'LN1' });
    await h.sendC2c('分数线 masterpiece 100.0', { userOpenId: 'LN_USER', msgId: 'LN2' });
    await h.sendC2c('/line unknown_song_xyz 100.5', { userOpenId: 'LN_USER', msgId: 'LN3' });
    await h.waitFor(() => h.mockQq.messages.length === 3);

    assert.ok(
      h.mockQq.messages.some((m) => (m.body.markdown?.content ?? '').includes('Xaleid◆scopiX')),
    );
    assert.ok(
      h.mockQq.messages.some((m) => (m.body.markdown?.content ?? '').includes('masterpiece')),
    );
    assert.ok(
      h.mockQq.messages.some((m) => (m.body.content ?? '').includes('未找到')),
    );
    h.assertNoProtocolErrors();
  });
});
