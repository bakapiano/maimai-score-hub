import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';

import { createE2eHarness, type E2eHarness } from '../harness.js';

describe('command: /history', () => {
  let h: E2eHarness;

  before(async () => {
    h = await createE2eHarness();
  });
  after(async () => {
    await h.stop();
  });
  beforeEach(() => h.reset());

  it('exports default today (今日成绩) and explicit date via binary fallback', async () => {
    await h.sendC2c('今日成绩', { userOpenId: 'HIS_USER', msgId: 'H1' });
    await h.waitFor(
      () =>
        h.hub.lastExportPaths.some((p) => p.includes('/history?date=')) &&
        h.mockQq.messages.filter((m) => m.body.msg_type === 7).length === 1,
    );

    h.hub.exportBinaryMode = true;
    await h.sendC2c('/history 2026-12-28', { userOpenId: 'HIS_USER', msgId: 'H2' });
    await h.waitFor(
      () =>
        h.hub.lastExportPaths.some((p) => p.includes('date=2026-12-28')) &&
        h.mockQq.messages.filter((m) => m.body.msg_type === 7).length === 2,
    );
    assert.ok(h.mockQq.uploads.some((u) => Boolean(u.body.file_data)));
    h.assertNoProtocolErrors();
  });

  it('shows unbound guide when unbound', async () => {
    h.hub.userBound = false;
    await h.sendC2c('/history', { userOpenId: 'HIS_UNB', msgId: 'H3' });
    await h.waitFor(() => h.mockQq.messages.length === 1);
    assert.ok((h.mockQq.messages[0].body.markdown?.content ?? '').includes('尚未绑定'));
    h.assertNoProtocolErrors();
  });
});
