import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';

import { createE2eHarness, type E2eHarness } from '../harness.js';

describe('command: /ds', () => {
  let h: E2eHarness;

  before(async () => {
    h = await createE2eHarness();
  });
  after(async () => {
    await h.stop();
  });
  beforeEach(() => h.reset());

  it('queries single constant, range, empty usage, and no match', async () => {
    await h.sendC2c('/ds', { userOpenId: 'DS_USER', msgId: 'DS0' });
    await h.sendC2c('/ds 14.9', { userOpenId: 'DS_USER', msgId: 'DS1' });
    await h.sendC2c('定数查歌 14.0 15.0', { userOpenId: 'DS_USER', msgId: 'DS2' });
    await h.sendC2c('/ds 99.9', { userOpenId: 'DS_USER', msgId: 'DS3' });
    await h.waitFor(() => h.mockQq.messages.length === 4);

    assert.ok(h.mockQq.messages.some((m) => (m.body.content ?? '').includes('用法')));
    assert.ok(
      h.mockQq.messages.some((m) => (m.body.markdown?.content ?? '').includes('定数查询 14.9')),
    );
    assert.ok(
      h.mockQq.messages.some((m) => (m.body.markdown?.content ?? '').includes('14.0 ~ 15.0')),
    );
    assert.ok(h.mockQq.messages.some((m) => (m.body.content ?? '').includes('未找到')));
    h.assertNoProtocolErrors();
  });
});
