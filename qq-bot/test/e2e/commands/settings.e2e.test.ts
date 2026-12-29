import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';

import { createE2eHarness, type E2eHarness } from '../harness.js';

describe('command: /settings', () => {
  let h: E2eHarness;

  before(async () => {
    h = await createE2eHarness();
  });
  after(async () => {
    await h.stop();
  });
  beforeEach(() => h.reset());

  it('rejects group chat and shows unbound guide when unbound', async () => {
    await h.sendGroup('/settings', { userOpenId: 'ST_GRP', msgId: 'STG' });
    await h.waitFor(() => h.mockQq.messages.length === 1);
    assert.ok((h.mockQq.messages[0].body.content ?? '').includes('私聊'));

    h.hub.userBound = false;
    await h.sendC2c('/settings', { userOpenId: 'ST_UNB', msgId: 'STU' });
    await h.waitFor(() => h.mockQq.messages.length === 2);
    assert.ok((h.mockQq.messages[1].body.markdown?.content ?? '').includes('尚未绑定'));
    h.assertNoProtocolErrors();
  });

  it('renders panel, toggles autoUpdate callbacks, and opens unbind confirmation', async () => {
    await h.sendC2c('/settings', { userOpenId: 'ST_USER', msgId: 'ST1' });
    await h.waitFor(() => h.mockQq.messages.length === 1);
    assert.ok((h.mockQq.messages[0].body.markdown?.content ?? '').includes('个人轻设置'));

    await h.clickButton('settings_auto:1', { userOpenId: 'ST_USER', msgId: 'ST2' });
    await h.waitFor(() => h.hub.autoUpdate === true);
    await h.clickButton('settings_auto:0', { userOpenId: 'ST_USER', msgId: 'ST3' });
    await h.waitFor(() => h.hub.autoUpdate === false);

    await h.clickButton('settings_unbind', { userOpenId: 'ST_USER', msgId: 'ST4' });
    await h.waitFor(() =>
      h.mockQq.messages.some((m) => (m.body.markdown?.content ?? '').includes('确认解除绑定')),
    );
    h.assertNoProtocolErrors();
  });
});
