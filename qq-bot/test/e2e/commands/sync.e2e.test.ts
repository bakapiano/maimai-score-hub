import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';

import { createE2eHarness, type E2eHarness } from '../harness.js';

describe('command: /sync', () => {
  let h: E2eHarness;

  before(async () => {
    h = await createE2eHarness();
  });
  after(async () => {
    await h.stop();
  });
  beforeEach(() => h.reset());

  it('rejects /sync in group chat and shows unbound guide when unbound', async () => {
    await h.sendGroup('/sync', { userOpenId: 'SYNC_GRP', msgId: 'SG1' });
    await h.waitFor(() => h.mockQq.messages.length === 1);
    assert.ok((h.mockQq.messages[0].body.content ?? '').includes('私聊'));

    h.hub.userBound = false;
    await h.sendC2c('/sync', { userOpenId: 'SYNC_UNB', msgId: 'SU1' });
    await h.waitFor(() => h.mockQq.messages.length === 2);
    assert.ok((h.mockQq.messages[1].body.markdown?.content ?? '').includes('尚未绑定'));
    h.assertNoProtocolErrors();
  });

  it('renders idle panel, active cabinet job, and active DXNet waiting_friend states', async () => {
    await h.sendC2c('/sync', { userOpenId: 'SYNC_S', msgId: 'S1' });
    await h.waitFor(() =>
      h.mockQq.messages.some((m) => (m.body.markdown?.content ?? '').includes('成绩同步与导分面板')),
    );

    h.hub.activeCabinetJob = { id: 'cab-act', status: 'running', stage: 'fetching_music' };
    await h.sendC2c('/sync', { userOpenId: 'SYNC_S', msgId: 'S2' });
    await h.waitFor(() =>
      h.mockQq.messages.some((m) => (m.body.markdown?.content ?? '').includes('进行中的机台同步任务')),
    );
    h.hub.activeCabinetJob = null;

    h.hub.activeDxnetJob = {
      id: 'dx-act',
      status: 'waiting_friend',
      stage: 'waiting_friend',
      botFriendCode: '999888777666555',
    };
    await h.sendC2c('/sync', { userOpenId: 'SYNC_S', msgId: 'S3' });
    await h.waitFor(() =>
      h.mockQq.messages.some((m) => (m.body.markdown?.content ?? '').includes('进行中的 DXNet 更新任务')),
    );
    h.assertNoProtocolErrors();
  });

  it('runs DXNet full {} update, handles waiting_friend verify, and runs prober exports', async () => {
    await h.clickButton('dxnet_start', { userOpenId: 'SYNC_DX', msgId: 'DX1' });
    await h.waitFor(
      () =>
        h.mockQq.streams.some((s) => s.body.input_state === 10) &&
        h.mockQq.messages.length === 1,
    );
    assert.deepEqual(h.hub.dxnetCreatedBodies, [{}]);
    const verifyBtn = (
      h.mockQq.messages[0].body.keyboard?.content.rows[0].buttons[0] as {
        action: { data: string };
      }
    ).action.data;
    assert.equal(verifyBtn, 'dxnet_verify:dx-1');

    await h.clickButton(verifyBtn, { userOpenId: 'SYNC_DX', msgId: 'DX2' });
    await h.waitFor(() =>
      h.mockQq.streams.some(
        (s) => s.body.input_state === 10 && s.body.content_raw.includes('全量更新完成'),
      ),
    );
    await h.waitFor(() =>
      h.mockQq.messages.some((m) => (m.body.markdown?.content ?? '').includes('快捷查看')),
    );
    assert.equal(h.hub.dxnetVerified, true);

    await h.clickButton('export_prober:diving-fish', { userOpenId: 'SYNC_EXP', msgId: 'EX0' });
    await h.waitFor(() =>
      h.mockQq.messages.some((m) => (m.body.markdown?.content ?? '').includes('尚未配置水鱼')),
    );

    h.hub.hasDfToken = true;
    h.hub.hasLxnsToken = true;
    await h.clickButton('export_prober:diving-fish', { userOpenId: 'SYNC_EXP', msgId: 'EX1' });
    await h.clickButton('export_prober:lxns', { userOpenId: 'SYNC_EXP', msgId: 'EX2' });
    await h.waitFor(
      () =>
        h.hub.proberExportCalls.includes('diving-fish') &&
        h.hub.proberExportCalls.includes('lxns') &&
        h.mockQq.streams.filter(
          (s) => s.body.input_state === 10 && s.body.content_raw.includes('已成功导分'),
        ).length === 2,
    );
    h.assertNoProtocolErrors();
  });
});
