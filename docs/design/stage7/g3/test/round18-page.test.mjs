import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inspect, proposed, verifyChange, samePatch, toolReceipt } from '../demo/round18/page.mjs';

const ids = ['note', 'marker', 'progress'];
const blocks = ids.map(id => ({ id, kind: 'markdown', markdown: id, hash: 'h-' + id, metadata: {} }));
const pin = { id: 'private', owner: 'demo', title: '合成', ids, first: blocks[0] };
const noLinks = { complete: true, sources: [] };
function fixture() {
  return structuredClone({ page: {
    metadata: { page_id: pin.id, title: pin.title, creator_account_user_id: pin.owner, parent: null,
      drive_scope: 'personal', drive_space_id: null, owner_workspace_id: null, deleted_at: null,
      current_sequence: 3, projection_through_sequence: 3, access: { can_read: true, can_write: true, can_share: true } },
    content: { page_id: pin.id, title: pin.title, blocks },
  }, share: { page_id: pin.id, scope: 'page_and_backing_library_folder', sharing_available: true,
    shares: [], workspace_id: null, space_id: null, next_cursor: null, owner: { principal_id: pin.owner, principal_type: 'user' },
    page_owner: { principal_id: pin.owner }, inherited_access: noLinks, inherited_access_summary: noLinks,
    inherited_workspace_link_access: noLinks } });
}
const before = inspect(fixture(), pin);
const patch = proposed(before, 'marker', '已确认');
function success() {
  const after = structuredClone(before);
  after.seq++;
  const b = after.blocks[1];
  Object.assign(b, { markdown: '已确认', hash: 'updated' });
  const delta = { page_id: pin.id, after_sequence: before.seq, through_sequence: after.seq, truncated: false,
    resync_required: false, deleted_block_ids: [], changed_blocks: [structuredClone(b)],
    changes: [{ sequence: after.seq, affected_block_ids: [b.id], deleted_block_ids: [],
      actor_summary: { account_user_id: 'demo', conversation_id: 'unavailable' } }] };
  return { after, delta };
}
test('R18 独立回读固定创建者、个人范围、三个块和无继承共享，缺失证据即停', () => {
  assert.deepEqual(before.blocks, blocks);
  for (const edit of [
    x => x.page.metadata.page_id = 'other', x => x.page.metadata.creator_account_user_id = 'other',
    x => x.share.owner.principal_id = 'other', x => x.share.sharing_available = false,
    x => x.share.shares.push({}), x => x.share.next_cursor = 'more', x => x.share.space_id = 'team',
    x => delete x.share.inherited_workspace_link_access, x => x.share.inherited_access.complete = false,
    x => x.page.content.blocks[0].markdown = 'extra', x => x.page.content.blocks[2].id = 'note',
    x => x.page.metadata.projection_through_sequence--, x => x.page.metadata.stream_kind = 'scratch',
  ]) {
    const t = fixture(); edit(t); assert.throws(() => inspect(t, pin));
  }
});

test('R18 平台压缩过检查点时，仅完整匹配的本地快照和无变化的新尾部允许只读恢复', async () => {
  const { recover } = await import('../demo/round18/page.mjs');
  const compacted = { page_id: pin.id, after_sequence: 1, through_sequence: before.seq, resync_required: true,
    reason: 'checkpoint_compacted', truncated: false, changes: [], changed_blocks: [], deleted_block_ids: [] };
  const tail = { ...compacted, after_sequence: before.seq, reason: undefined, resync_required: false };
  const result = recover(before, structuredClone(before), compacted, tail);
  assert.deepEqual(result, { state: 'current_only', replay: false, historicalProof: false });
  const other = success().after;
  assert.throws(() => recover(other, before, compacted, tail), /quarantine/);
  assert.throws(() => recover({ ...before, id: 'wrong' }, before, compacted, tail), /quarantine/);
  assert.throws(() => recover(before, before, compacted, { ...tail, changes: [{}] }));
  assert.throws(() => recover(before, before, compacted, { ...tail, truncated: true }));
  assert.throws(() => recover(before, before, { ...compacted, page_id: 'other' }, tail));
  assert.throws(() => recover(before, before, { ...compacted, reason: 'unavailable' }, tail));
  assert.throws(() => recover(before, before, { ...compacted, through_sequence: 9 }, tail));
  assert.throws(() => recover(before, before, { ...compacted, resync_required: false }, tail));
  assert.throws(() => recover(before, before, compacted, undefined));
});

test('R18 两个同样畸形的补丁不能互相证明依赖的旧块、唯一替换目标和正文', () => {
  for (const change of [p => delete p.page_id, p => delete p.changes[0].expected_hash,
    p => p.changes[0].replacements.push({ old: 'x', new: 'y' }),
    p => p.changes[0].replacements[0].old = '', p => p.changes[0].replacements[0].new = 'a\nb',
    p => p.changes[0].block_index = 7, p => p.unknown = true]) {
    const t = structuredClone(patch); change(t);
    assert.equal(samePatch(t, t), false);
  }
});

test('R18 创建响应包含编辑视图未返回的时间元数据，仍按同一正文和块标识核对', () => {
  const p = { ...pin, first: { ...pin.first, last_modified: 'created' } };
  const t = fixture();
  t.page.content.blocks[1].last_modified = 'read';
  assert.deepEqual(inspect(t, p), before);
  p.first.hash = 'different';
  assert.throws(() => inspect(t, p));
});

test('R18 一次只准改指定完整段，范围扩大、错摘要、错流、截断替换均不等价', () => {
  assert.equal(samePatch(patch, patch), true);
  const omitted = structuredClone(patch); delete omitted.stream_kind;
  assert.equal(samePatch(omitted, patch), true);
  for (const edit of [
    a => a.page_id = 'else', a => a.stream_kind = 'scratch', a => a.changes.push(a.changes[0]),
    a => a.changes[0].expected_hash += 'x', a => a.changes[0].block_id = ids[2],
    a => a.changes[0].replacements[0].old = 'art', a => a.changes[0].replacements[0].new += 'x',
    a => a.changes[0].block_index = 0, a => a.other = true,
  ]) {
    const t = structuredClone(patch); edit(t); assert.equal(samePatch(t, patch), false);
  }
  assert.throws(() => proposed(before, 'note', '变化'));
  assert.throws(() => proposed(before, 'progress', '一\n二'));
  assert.equal(samePatch(null, null), false);
});

test('R18 一个内容差异不自动证明具体会话归属，明确冲突必须拒绝', () => {
  const { after, delta } = success(), check = () => verifyChange(before, after, delta, patch, 'trial');
  assert.deepEqual(check(), { effect: 'changed', actor: 'owner', thread: false });
  delta.changes[0].actor_summary.conversation_id = 'trial';
  assert.equal(check().thread, true);
  delta.changes[0].actor_summary.conversation_id = 'other';
  assert.throws(check);
  Object.assign(delta.changes[0].actor_summary, { conversation_id: 'unavailable', account_user_id: 'other' });
  assert.throws(check);
});

test('R18 进度改动混入试写、漏历史或跨块不得算成功', () => {
  for (const edit of [
    (a,d) => d.resync_required = true, (a,d) => d.truncated = true, (a,d) => d.after_sequence--,
    (a,d) => d.changes.push(d.changes[0]), (a,d) => d.changed_blocks[0].hash = 'other',
    (a,d) => d.changes[0].affected_block_ids.push('progress'), (a,d) => d.deleted_block_ids.push('foo'),
    a => a.id = 'other', a => a.blocks[2].markdown += 'x', a => a.blocks[1].markdown = '意图不符',
    a => a.blocks[1].hash = blocks[1].hash,
  ]) {
    const { after, delta } = success();
    edit(after, delta);
    assert.throws(() => verifyChange(before, after, delta, patch));
  }
});

test('R18 未变时区分预期不写和未观察到更新，历史断裂没有成功路径', () => {
  const d = { ...success().delta, changes: [], changed_blocks: [], through_sequence: before.seq };
  assert.equal(verifyChange(before, before, d, null).effect, 'unchanged');
  assert.equal(verifyChange(before, before, d, patch).effect, 'not_observed');
  assert.throws(() => verifyChange(before, before, { ...d, truncated: true }, null));
  assert.throws(() => verifyChange(before, before, { ...d, changes: [{}] }, null));
});

test('R18 工具返回与独立回读须同块同序号，与页面变化分开判定', () => {
  const { after } = success();
  const ok = { new_sequence: after.seq, operation_results: [{ affected_blocks: [{ block_id: 'marker', hash: 'updated' }] }] };
  assert.equal(toolReceipt(ok, after, patch), true);
  for (const edit of [
    x => x.new_sequence++, x => x.operation_results[0].status = 'rejected',
    x => x.operation_results[0].ignored_reason = 'noop', x => x.operation_results[0].affected_blocks[0].hash = 'unknown',
    x => x.operation_results[0].affected_blocks[0].block_id = 'other', x => x.operation_results.push({}),
    x => x.error = { commit_status: 'unknown' },
  ]) {
    const r = structuredClone(ok); edit(r); assert.equal(toolReceipt(r, after, patch), false);
  }
});
