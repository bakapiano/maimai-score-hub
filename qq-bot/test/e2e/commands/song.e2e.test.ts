import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';

import { createE2eHarness, type E2eHarness } from '../harness.js';

describe('command: /song', () => {
  let h: E2eHarness;

  before(async () => {
    h = await createE2eHarness();
  });
  after(async () => {
    await h.stop();
  });
  beforeEach(() => h.reset());

  it('returns 3-in-1 song card with personal score and buttons for /song, id, and alias shorthands', async () => {
    await h.sendC2c('/song 11820', { userOpenId: 'SG_USER', msgId: 'SG1' });
    await h.waitFor(() => h.mockQq.messages.length === 1);
    const md = h.mockQq.messages[0].body.markdown?.content ?? '';
    assert.ok(md.includes('Xaleid◆scopiX'));
    assert.ok(md.includes('100.2500%'));
    assert.ok(h.mockQq.messages[0].body.keyboard);

    await h.sendC2c('id11820', { userOpenId: 'SG_USER', msgId: 'SG2' });
    await h.sendC2c('0010是什么歌', { userOpenId: 'SG_USER', msgId: 'SG3' });
    await h.waitFor(() => h.mockQq.messages.length === 3);
    assert.ok(
      h.mockQq.messages.every((m) =>
        (m.body.markdown?.content ?? '').includes('[11820]'),
      ),
    );
    h.assertNoProtocolErrors();
  });

  it('handles empty query and unknown song gracefully', async () => {
    await h.sendC2c('/song', { userOpenId: 'SG_USER', msgId: 'SG4' });
    await h.sendC2c('/song nonexistent_xyz', { userOpenId: 'SG_USER', msgId: 'SG5' });
    await h.waitFor(() => h.mockQq.messages.length === 2);
    assert.ok(h.mockQq.messages.some((m) => (m.body.content ?? '').includes('用法')));
    assert.ok(
      h.mockQq.messages.some((m) => (m.body.markdown?.content ?? '').includes('查无结果')),
    );
    h.assertNoProtocolErrors();
  });
});
