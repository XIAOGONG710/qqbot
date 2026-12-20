import test from 'node:test';
import assert from 'node:assert/strict';
import { create, preview, status } from '../demo/round19/writer.mjs';
import { publishOnce } from '../demo/round19/publish.mjs';
import { finishAnswer } from '../demo/round19/output.mjs';
import { allowRead } from '../demo/round19/reader.mjs';
import { bindTurn } from '../demo/round19/bind.mjs';
import { fixture, initial, correction, query, withdraw, proof, location, v1, v2, v3 } from './round19-fixtures.mjs';

test('R19 离线串联三次批准、两次新窗口只读与生成中撤回，整轮只有三份单段补丁', async t => {
  const file = location(t), config = fixture();
  config.snapshot.page.content.blocks[1].markdown = '取件柜号：未知';
  create(file, config);
  const snapshots = [config.snapshot], receipts = [];
  const latest = () => snapshots.at(-1);
  const io = {
    observe(seq) {
      if (seq === receipts.length - 1) return receipts[seq];
      assert.equal(seq, receipts.length);
      return { snapshot: latest(), delta: { page_id: config.pin.id, after_sequence: seq, through_sequence: seq,
        resync_required: false, truncated: false, changes: [], deleted_block_ids: [], changed_blocks: [] } };
    },
    send(patch) {
      const b = latest().page.content.blocks[2];
      const next = [v1, v2, v3][receipts.length];
      assert.deepEqual(patch, { page_id: config.pin.id, stream_kind: 'content', changes: [
        { block_id: b.id, expected_hash: b.hash, replacements: [{ old: b.markdown, new: next }] },
      ] });
      const result = proof(latest(), next);
      receipts.push(result);
      snapshots.push(result.snapshot);
      return result.receipt;
    },
  };
  async function approve(ticket, expected) {
    assert.equal(ticket.after, expected);
    assert.equal(ticket.before, latest().page.content.blocks[2].markdown);
    const view = await publishOnce(file, { decision: 'accept', ticket }, io);
    assert.deepEqual(view, { revision: receipts.length, text: expected });
  }
  async function ask(threadId) {
    const binding = { threadId, turnId: 'read' };
    const handle = allowRead(binding, () => ({ file, snapshot: latest() }));
    const call = { id: 1, method: 'item/tool/call', params: {
      ...binding, callId: 'read-' + threadId, tool: 'read_exhibit_progress', arguments: {},
    } };
    return (await handle(call)).result.contentItems[0].text;
  }

  await approve(preview(file, initial(), latest()), v1);
  assert.equal(await ask('new-a'), '取件柜号：未知\n' + v1);
  const { scope, message } = correction();
  const input = bindTurn(scope, [{ threadId: scope.thread, turnId: scope.turn, item: {
    id: 'user-change', type: 'userMessage', content: [{ type: 'text', text: message.text }],
  } }], message.text);
  await approve(preview(file, input, latest()), v2);
  assert.equal(preview(file, query(), latest()), null);
  const withdrawal = preview(file, withdraw(), latest());
  const before = await finishAnswer(file, 2, latest);
  assert.match(before.text, /周五/);
  const answer = await finishAnswer(file, before.revision, async () => {
    await approve(withdrawal, v3);
    return latest();
  });
  assert.equal(answer.refreshed, true);
  const later = await ask('new-b');
  assert.equal(later, '取件柜号：未知\n' + v3);
  assert.doesNotMatch(answer.text + later, /周三|周五|板材缺货|材料晚到/);
  assert.equal(receipts.length, 3);
  assert.deepEqual(status(file), { revision: 3, published: 3, pending: null, declined: 0, cancelled: 0 });
});
