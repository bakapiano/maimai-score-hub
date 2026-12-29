import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';

import { createE2eHarness, type E2eHarness } from '../harness.js';

describe('command: /help', () => {
  let h: E2eHarness;

  before(async () => {
    h = await createE2eHarness();
  });
  after(async () => {
    await h.stop();
  });
  beforeEach(() => h.reset());

  it('responds to /help, 帮助 shorthand, and unknown commands', async () => {
    await h.sendC2c('/help', { msgId: 'H1' });
    await h.sendGroup('帮助', { msgId: 'H2' });
    await h.sendC2c('/unknown_cmd', { msgId: 'H3' });
    await h.waitFor(() => h.mockQq.messages.length === 3);

    const helpMd = h.mockQq.messages.filter((m) =>
      (m.body.markdown?.content ?? '').includes('指令指南'),
    );
    assert.equal(helpMd.length, 2);
    assert.ok(
      h.mockQq.messages.some((m) => (m.body.content ?? '').includes('未识别指令')),
    );
    h.assertNoProtocolErrors();
  });
});
