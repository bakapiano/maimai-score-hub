import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';

import { createE2eHarness, type E2eHarness } from '../harness.js';

describe('command: /b50', () => {
  let h: E2eHarness;

  before(async () => {
    h = await createE2eHarness();
  });
  after(async () => {
    await h.stop();
  });
  beforeEach(() => h.reset());

  it('exports clean single image and falls back to base64 on 850027 URL timeout', async () => {
    h.mockQq.failNextUrlUploadWith850027 = true;
    await h.sendGroup('b50', { userOpenId: 'B50_USER', msgId: 'B50_1' });
    await h.waitFor(() => h.mockQq.messages.length === 1);
    assert.equal(h.mockQq.uploads.length, 2);
    assert.ok(h.mockQq.uploads[0].body.url);
    assert.ok(h.mockQq.uploads[1].body.file_data);
    assert.equal(h.mockQq.messages[0].body.msg_type, 7);
    assert.equal(h.mockQq.messages[0].body.keyboard, undefined);
    h.assertNoProtocolErrors();
  });

  it('shows unbound guide when unbound', async () => {
    h.hub.userBound = false;
    await h.sendC2c('/b50', { userOpenId: 'B50_UNB', msgId: 'B50_2' });
    await h.waitFor(() => h.mockQq.messages.length === 1);
    assert.ok((h.mockQq.messages[0].body.markdown?.content ?? '').includes('尚未绑定'));
    h.assertNoProtocolErrors();
  });
});
