import test from 'node:test';
import assert from 'node:assert/strict';
import { syncProgress } from '../demo/round20/relay.mjs';
import { laboratory } from './round20-fixture.mjs';

test('R20 首次只在原尾段之后新建，之后只按旧摘要更新那个段落，三次写后和重复执行都复核', async t => {
  const { bind, io, sends, blocks, state } = laboratory(t);
  const original = structuredClone(blocks);
  for (const n of [1, 2, 3]) {
    io.version = n;
    const last = structuredClone(blocks.at(-1));
    const outcome = await syncProgress(bind, io);
    assert.equal(outcome.action, 'verified');
    assert.equal(outcome.revision, n);
    assert.equal(state().revision, n);
    assert.deepEqual(blocks.slice(0, -1), original);
    assert.equal(blocks.length, 4);
    const { type, payload } = sends.at(-1);
    const markdown = blocks.at(-1).markdown;
    assert.match(markdown, /第二十轮/);
    assert.equal(type, n === 1 ? 'append' : 'replace');
    assert.deepEqual(payload, { page_id: bind.id, stream_kind: 'content', ...(n === 1
      ? { operations: [{ op: 'insert_markdown', markdown,
        at: { kind: 'between_blocks', preceding_block_id: last.id, following_block_id: null } }] }
      : { changes: [{ block_id: last.id, expected_hash: last.hash,
        replacements: [{ old: last.markdown, new: markdown }] }] }) });
    assert.deepEqual(await syncProgress(bind, io), { action: 'unchanged', revision: n });
    assert.equal(sends.length, n);
  }
});

test('R20 读写身份、所有权、继承权限、原手记与目标位置有一项存疑就不派发', async t => {
  for (const alter of [
    x => { x.bind.id = 'another'; }, x => { x.bind.owner = 'other'; },
    x => { x.snapshot.share.shares.push({}); }, x => { x.snapshot.share.inherited_access.complete = false; },
    x => { x.snapshot.share.next_cursor = 'more'; }, x => { x.snapshot.page.metadata.parent = {}; },
    x => { x.snapshot.page.metadata.drive_scope = 'space'; }, x => { x.snapshot.page.metadata.access.can_write = false; },
    x => { x.snapshot.page.metadata.current_sequence++; }, x => { x.snapshot.page.content.title = '另一份'; },
    x => { x.blocks[0].hash = 'different'; }, x => { x.blocks.at(-1).markdown = '第二十轮外部更新'; },
    x => { x.blocks.push({ ...x.blocks[0], id: 'extra' }); },
  ]) {
    const x = laboratory(t);
    alter(x);
    await assert.rejects(syncProgress(x.bind, x.io));
    assert.equal(x.sends.length, 0);
    assert.equal(x.state().revision, 0);
  }
});

test('R20 验收过程中的并发变更会终止这一次操作，绝不拿更新后的原文重新拼接', async t => {
  const x = laboratory(t);
  const claim = x.io.claim;
  x.io.claim = async key => {
    const v = await claim(key);
    x.blocks[1].markdown += '同时修改';
    return v;
  };
  await assert.rejects(syncProgress(x.bind, x.io));
  assert.equal(x.sends.length, 0);
  assert.equal(x.state().revision, 0);
});

test('R20 断线、回执不全、范围变化或多改一段，拒绝报成功，重试不再派发', async t => {
  for (const mutate of [
    () => { throw new Error('timeout'); },
    x => { x.snapshot.share.shares.push({}); },
    x => { x.blocks[1].markdown = '同时修改'; }, x => { x.blocks.at(-1).markdown = '错误结果'; },
    (x, r) => { r.commit_status = 'unknown'; }, (x, r) => { r.through_sequence++; },
    (x, r) => { r.operation_results[0].affected_blocks[0].hash = 'other'; },
    (x, r) => { r.operation_results[0].created_block_ids = []; },
    (x, r) => { r.operation_results[0].ignored_reason = 'block_deleted'; },
    (x, r) => { r.operation_results.push({}); },
  ]) {
    const x = laboratory(t), send = x.io.send;
    x.io.send = async (...args) => { const r = await send(...args); mutate(x, r); return r; };
    await assert.rejects(syncProgress(x.bind, x.io));
    assert.equal(x.reads(), 3);
    assert.ok(x.state().pending);
    await assert.rejects(syncProgress(x.bind, x.io));
    assert.equal(x.sends.length, 1);
    assert.equal(x.state().revision, 0);
  }
});

test('R20 检查明示的序号，绝不把元数据序号冒充可用的写入前置条件', async t => {
  const x = laboratory(t);
  x.snapshot.page.content.through_sequence = 0;
  const send = x.io.send;
  x.io.send = async (...args) => {
    const result = await send(...args);
    x.snapshot.page.content.through_sequence = result.new_sequence;
    return result;
  };
  await syncProgress(x.bind, x.io);
  assert.equal(x.sends[0].payload.base_sequence, 0);
  x.io.version = 2;
  await syncProgress(x.bind, x.io);
  assert.deepEqual(Object.keys(x.sends[1].payload).sort(), ['changes', 'page_id', 'stream_kind']);
  x.snapshot.page.content.through_sequence = 0;
  await assert.rejects(syncProgress(x.bind, x.io));
  assert.equal(x.sends.length, 2);
});
