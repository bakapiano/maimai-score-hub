import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';

import { createE2eHarness, type E2eHarness } from '../harness.js';

describe('command: qr-input (private QR & group leak guard)', () => {
  let h: E2eHarness;

  before(async () => {
    h = await createE2eHarness();
  });
  after(async () => {
    await h.stop();
  });
  beforeEach(() => h.reset());

  it('warns on QR leaked in group chat and rejects non-QR PNG attachment in private chat', async () => {
    await h.sendGroup('SGWCMAIDGROUPLEAK', { userOpenId: 'QR_GRP', msgId: 'QG1' });
    await h.sendC2c('', {
      userOpenId: 'QR_IMG',
      msgId: 'QI1',
      attachments: [{ url: `${h.hubUrl}/non-qr.png`, content_type: 'image/png' }],
    });
    await h.waitFor(() => h.mockQq.messages.length === 2);
    assert.ok(h.mockQq.messages.some((m) => (m.body.content ?? '').includes('撤回')));
    assert.ok(
      h.mockQq.messages.some((m) => (m.body.content ?? '').includes('未识别到舞萌二维码')),
    );
    h.assertNoProtocolErrors();
  });

  it('handles cabinet_bind cancel/confirm and cabinet_sync strict C2C stream lifecycle', async () => {
    h.hub.hasCabinet = false;
    await h.sendC2c('SGWCMAIDCABBIND1', { userOpenId: 'QR_BIND', msgId: 'QB1' });
    await h.waitFor(() => h.mockQq.messages.length === 1);
    const btns1 = h.mockQq.messages[0].body.keyboard?.content.rows[0].buttons as Array<{
      action: { data: string };
    }>;
    await h.clickButton(btns1[1].action.data, { userOpenId: 'QR_BIND', msgId: 'QB1' });
    await h.waitFor(() => h.mockQq.messages.length === 2);

    await h.sendC2c('SGWCMAIDCABBIND2', { userOpenId: 'QR_BIND', msgId: 'QB2' });
    await h.waitFor(() => h.mockQq.messages.length === 3);
    const btns2 = h.mockQq.messages[2].body.keyboard?.content.rows[0].buttons as Array<{
      action: { data: string };
    }>;
    await h.clickButton(btns2[0].action.data, { userOpenId: 'QR_BIND', msgId: 'QB2' });
    await h.waitFor(() =>
      h.mockQq.streams.some(
        (s) => s.body.input_state === 10 && s.body.content_raw.includes('机台二维码绑定成功'),
      ),
    );

    h.hub.hasCabinet = true;
    await h.sendC2c('SGWCMAIDSYNC123', { userOpenId: 'QR_SYNC', msgId: 'QS1' });
    await h.waitFor(() =>
      h.mockQq.messages.some((m) => (m.body.markdown?.content ?? '').includes('确认更新成绩')),
    );
    const syncMsg = h.mockQq.messages.find((m) =>
      (m.body.markdown?.content ?? '').includes('确认更新成绩'),
    )!;
    const syncConfirm = (
      syncMsg.body.keyboard?.content.rows[0].buttons[0] as { action: { data: string } }
    ).action.data;
    await h.clickButton(syncConfirm, { userOpenId: 'QR_SYNC', msgId: 'QS1' });
    await h.waitFor(() =>
      h.mockQq.messages.some((m) => (m.body.markdown?.content ?? '').includes('接下来想看什么')),
    );
    assert.equal(h.mockQq.streams[0].body.index, 0);
    assert.equal(h.mockQq.streams[0].body.stream_msg_id, undefined);
    h.assertNoProtocolErrors();
  });
});
