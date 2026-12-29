import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';

import { createE2eHarness, type E2eHarness } from '../harness.js';

describe('command: /token', () => {
  let h: E2eHarness;

  before(async () => {
    h = await createE2eHarness();
  });
  after(async () => {
    await h.stop();
  });
  beforeEach(() => h.reset());

  it('warns to recall tokens leaked in group chat and guards unbound state', async () => {
    await h.sendGroup('/token df secret-token', { userOpenId: 'TK_GRP', msgId: 'TG1' });
    await h.waitFor(() => h.mockQq.messages.length === 1);
    assert.ok((h.mockQq.messages[0].body.content ?? '').includes('私聊'));

    h.hub.userBound = false;
    await h.sendC2c('/token df secret-token', { userOpenId: 'TK_UNB', msgId: 'TU1' });
    await h.waitFor(() => h.mockQq.messages.length === 2);
    assert.ok((h.mockQq.messages[1].body.markdown?.content ?? '').includes('尚未绑定'));
    h.assertNoProtocolErrors();
  });

  it('validates syntax and patches Diving-Fish and LXNS import tokens', async () => {
    await h.sendC2c('/token bad', { userOpenId: 'TK_USER', msgId: 'T0' });
    await h.waitFor(() => h.mockQq.messages.length === 1);
    assert.ok((h.mockQq.messages[0].body.markdown?.content ?? '').includes('用法'));

    await h.sendC2c('/token df my-df-token', { userOpenId: 'TK_USER', msgId: 'T1' });
    await h.sendC2c('/token lxns my-lxns-token', { userOpenId: 'TK_USER', msgId: 'T2' });
    await h.waitFor(
      () =>
        h.hub.hasDfToken &&
        h.hub.hasLxnsToken &&
        h.mockQq.messages.length === 3,
    );
    assert.equal(h.hub.patchedProfiles.length, 2);
    h.assertNoProtocolErrors();
  });
});
