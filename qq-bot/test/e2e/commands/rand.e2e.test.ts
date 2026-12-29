import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';

import { createE2eHarness, type E2eHarness } from '../harness.js';

describe('command: /rand', () => {
  let h: E2eHarness;

  before(async () => {
    h = await createE2eHarness();
  });
  after(async () => {
    await h.stop();
  });
  beforeEach(() => h.reset());

  it('picks random songs for /rand, 随个 14+, and reports no match', async () => {
    await h.sendC2c('/rand', { userOpenId: 'R_USER', msgId: 'R1' });
    await h.sendC2c('随个 14+', { userOpenId: 'R_USER', msgId: 'R2' });
    await h.sendC2c('/rand 99+', { userOpenId: 'R_USER', msgId: 'R3' });
    await h.waitFor(() => h.mockQq.messages.length === 3);

    assert.equal(
      h.mockQq.messages.filter((m) => (m.body.markdown?.content ?? '').includes('![cover')).length,
      2,
    );
    assert.ok(h.mockQq.messages.some((m) => (m.body.content ?? '').includes('未找到')));
    h.assertNoProtocolErrors();
  });
});
