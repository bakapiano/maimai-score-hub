import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';

import { createE2eHarness, type E2eHarness } from '../harness.js';

describe('command: /bind', () => {
  let h: E2eHarness;

  before(async () => {
    h = await createE2eHarness();
  });
  after(async () => {
    await h.stop();
  });
  beforeEach(() => h.reset());

  it('returns Way C web auto-bind ticket link on bare /bind', async () => {
    h.hub.userBound = false;
    await h.sendC2c('/bind', { userOpenId: 'BIND_C', msgId: 'BC1' });
    await h.waitFor(() => h.mockQq.messages.length === 1);
    const btn = h.mockQq.messages[0].body.keyboard?.content.rows[0].buttons[0] as {
      action: { type: number; data: string };
    };
    assert.equal(btn.action.type, 0);
    assert.ok(btn.action.data.includes('/app/qq-bind?ticket=TICKET_12345678'));
    h.assertNoProtocolErrors();
  });

  it('handles Way A /bind SGWCMAID confirm -> stream bind and invalid arg hint', async () => {
    h.hub.userBound = false;
    await h.sendC2c('/bind bad_arg', { userOpenId: 'BIND_BAD', msgId: 'BB1' });
    await h.waitFor(() => h.mockQq.messages.length === 1);
    assert.ok((h.mockQq.messages[0].body.markdown?.content ?? '').includes('无法识别的绑定参数'));

    await h.sendC2c('/bind SGWCMAIDRAW123', { userOpenId: 'BIND_QR', msgId: 'BQ1' });
    await h.waitFor(() => h.mockQq.messages.length === 2);
    const confirmBtn = (
      h.mockQq.messages[1].body.keyboard?.content.rows[0].buttons[0] as {
        action: { data: string };
      }
    ).action.data;
    await h.clickButton(confirmBtn, { userOpenId: 'BIND_QR', msgId: 'BQ1' });
    await h.waitFor(() =>
      h.mockQq.streams.some(
        (s) => s.body.input_state === 10 && s.body.content_raw.includes('绑定成功'),
      ),
    );
    await h.waitFor(() =>
      h.mockQq.messages.some((m) => (m.body.markdown?.content ?? '').includes('快捷操作')),
    );
    h.assertNoProtocolErrors();
  });

  it('handles Way B /bind <15-digit friendCode> + group guard + auth_verify callback', async () => {
    await h.sendGroup('/bind 123456789012345', { userOpenId: 'BIND_FC', msgId: 'BG1' });
    await h.waitFor(() => h.mockQq.messages.length === 1);
    assert.ok((h.mockQq.messages[0].body.content ?? '').includes('私聊'));

    await h.sendC2c('/bind 123456789012345', { userOpenId: 'BIND_FC', msgId: 'BF1' });
    await h.waitFor(() => h.mockQq.messages.length === 2);
    await h.clickButton('auth_verify:lr-1', { userOpenId: 'BIND_FC', msgId: 'BF1' });
    await h.waitFor(
      () =>
        h.hub.loginRequestVerified &&
        h.mockQq.streams.some(
          (s) => s.body.input_state === 10 && s.body.content_raw.includes('好友验证绑定成功'),
        ),
    );
    h.assertNoProtocolErrors();
  });
});
