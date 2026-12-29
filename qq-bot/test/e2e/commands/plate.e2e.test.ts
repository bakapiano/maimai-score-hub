import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';

import { createE2eHarness, type E2eHarness } from '../harness.js';

describe('command: /plate', () => {
  let h: E2eHarness;

  before(async () => {
    h = await createE2eHarness();
  });
  after(async () => {
    await h.stop();
  });
  beforeEach(() => h.reset());

  it('shows selector card and exports 真极 and 霸者 shorthands', async () => {
    await h.sendC2c('/plate', { userOpenId: 'PL_USER', msgId: 'P0' });
    await h.waitFor(() => h.mockQq.messages.length === 1);
    assert.ok((h.mockQq.messages[0].body.markdown?.content ?? '').includes('牌子 / 版本完成表'));

    await h.sendC2c('真极', { userOpenId: 'PL_USER', msgId: 'P1' });
    await h.waitFor(
      () =>
        h.hub.lastExportPaths.some((p) => p.includes('version=maimai&plan=ji')) &&
        h.mockQq.messages.filter((m) => m.body.msg_type === 7).length === 1,
    );

    await h.sendC2c('霸者', { userOpenId: 'PL_USER', msgId: 'P2' });
    await h.waitFor(
      () =>
        h.hub.lastExportPaths.some((p) => p.includes('version=__mai__&plan=jiang')) &&
        h.mockQq.messages.filter((m) => m.body.msg_type === 7).length === 2,
    );
    h.assertNoProtocolErrors();
  });

  it('shows unbound guide when unbound', async () => {
    h.hub.userBound = false;
    await h.sendC2c('/plate 真极', { userOpenId: 'PL_UNB', msgId: 'P3' });
    await h.waitFor(() => h.mockQq.messages.length === 1);
    assert.ok((h.mockQq.messages[0].body.markdown?.content ?? '').includes('尚未绑定'));
    h.assertNoProtocolErrors();
  });
});
