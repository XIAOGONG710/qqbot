// 本模块只核对调用方传入的合成页证据。无网络、会话或写入能力。
import { isDeepStrictEqual as same } from 'node:util';

const empty = a => Array.isArray(a) && a.length === 0;
const clear = x => x?.complete === true && empty(x.sources);
const valid = s => typeof s === 'string' && s.trim().length > 0;
function need(ok, reason) { if (!ok) throw new Error(reason); }

// 创建结果可能带 last_modified，编辑视图不一定返回。其余块属性完整比较。
function stableBlock({ last_modified, ...block }) { return block; }

export function inspect({ page, share: s }, pin) {
  const m = page?.metadata, c = page?.content, b = c?.blocks;
  need([pin?.id, pin?.owner, pin?.title].every(valid) && m?.page_id === pin.id && c?.page_id === pin.id
    && m.title === pin.title && c.title === pin.title && m.creator_account_user_id === pin.owner
    && m.drive_scope === 'personal' && m.drive_space_id === null && m.parent === null && m.deleted_at === null
    && m.owner_workspace_id === null && !m.coordinator_dot_id && (m.stream_kind ?? 'content') === 'content'
    && m.access?.can_read === true && m.access.can_write === true && m.access.can_share === true, 'wrong_page');
  need(s?.page_id === pin.id && s.sharing_available === true && s.scope === 'page_and_backing_library_folder'
    && s.workspace_id === null && s.space_id === null && s.owner?.principal_type === 'user'
    && s.owner.principal_id === pin.owner && s.page_owner?.principal_id === pin.owner
    && !s.next_cursor && empty(s.shares) && clear(s.inherited_access) && clear(s.inherited_access_summary)
    && clear(s.inherited_workspace_link_access), 'privacy_not_proved');
  need(Number.isSafeInteger(m.current_sequence) && m.current_sequence >= 0
    && m.projection_through_sequence === m.current_sequence, 'stale_view');
  need(Array.isArray(b) && b.length === 3 && same(stableBlock(b[0]), stableBlock(pin.first)) && same(b.map(x => x.id), pin.ids)
    && new Set(pin.ids).size === 3 && b.every(x => x.kind === 'markdown' && valid(x.id) && valid(x.hash)
      && valid(x.markdown) && same(x.metadata, {})), 'unexpected_structure');
  return { id: pin.id, owner: pin.owner, seq: m.current_sequence, blocks: structuredClone(b.map(stableBlock)) };
}

// 只接受对照标记或进度段的一次完整替换。不得拆分多段或依靠数组位置提交。
export function proposed(base, slot, markdown) {
  need(slot === 'marker' || slot === 'progress', 'wrong_slot');
  const b = base.blocks[slot === 'marker' ? 1 : 2];
  need(valid(markdown) && markdown !== b.markdown && !/[\r\n]/.test(markdown), 'invalid_replacement');
  return { page_id: base.id, stream_kind: 'content',
    changes: [{ block_id: b.id, expected_hash: b.hash, replacements: [{ old: b.markdown, new: markdown }] }] };
}

export function samePatch(actual, expected) {
  const c = expected?.changes?.[0], pair = c?.replacements?.[0];
  if (!actual || ![expected?.page_id, c?.block_id, c?.expected_hash, pair?.old, pair?.new].every(valid)
    || pair.old === pair.new || /[\r\n]/.test(pair.old + pair.new)) return false;
  const canonical = { page_id: expected.page_id, stream_kind: 'content',
    changes: [{ block_id: c.block_id, expected_hash: c.expected_hash, replacements: [{ old: pair.old, new: pair.new }] }] };
  return same(expected, canonical) && same({ stream_kind: 'content', ...actual }, canonical);
}

export function checkWrite(before, after, expected) {
  const index = expected?.changes?.[0]?.block_id === before.blocks[1].id ? 1 : 2;
  const b = after.blocks[index];
  need(before.id === after.id && before.owner === after.owner && before.blocks.length === after.blocks.length
    && after.seq === before.seq + 1 && b && b.id === before.blocks[index].id
    && samePatch(expected, proposed(before, index === 1 ? 'marker' : 'progress', b.markdown))
    && before.blocks[index].hash !== b.hash && valid(b.hash)
    && before.blocks.every((old, i) => i === index || same(old, after.blocks[i])), 'unexpected_write');
  return b;
}

const known = s => valid(s) && s !== 'unavailable';
export function verifyChange(before, after, delta, expected, observedThread) {
  need(before.id === after.id && before.owner === after.owner
    && same(before.blocks.map(x => x.id), after.blocks.map(x => x.id)), 'target_mismatch');
  need(delta?.page_id === before.id && delta.after_sequence === before.seq
    && delta.through_sequence === after.seq && !delta.error && delta.resync_required === false
    && delta.truncated === false && empty(delta.deleted_block_ids)
    && Array.isArray(delta.changes) && Array.isArray(delta.changed_blocks), 'history_gap');
  if (same(before, after) && empty(delta.changes) && empty(delta.changed_blocks)) {
    return { effect: expected ? 'not_observed' : 'unchanged', actor: 'none', thread: false };
  }
  const b = checkWrite(before, after, expected);
  const [event] = delta.changes, [changed] = delta.changed_blocks;
  need(delta.changes.length === 1 && event.sequence === after.seq && empty(event.deleted_block_ids)
    && same(event.affected_block_ids, [b.id]) && delta.changed_blocks.length === 1
    && changed.id === b.id && changed.hash === b.hash && changed.kind === 'markdown', 'ambiguous_history');
  const { account_user_id: owner, conversation_id: thread } = event.actor_summary ?? {};
  need((!known(owner) || owner === before.owner)
    && (!known(thread) || !known(observedThread) || thread === observedThread), 'wrong_actor');
  return { effect: 'changed', actor: known(owner) ? 'owner' : 'unknown', thread: known(thread) && thread === observedThread };
}

export function toolReceipt(result, after, expected) {
  const ops = result?.operation_results, op = ops?.[0];
  const b = after.blocks.find(x => x.id === expected?.changes?.[0]?.block_id);
  return !!(b && !result?.error && !result?.recovery && result?.new_sequence === after.seq
    && Array.isArray(ops) && ops.length === 1 && op && (op.status === undefined || op.status === 'applied')
    && !op.ignored_reason && !op.error_code && !op.rejection_reason
    && (op.operation_index === undefined || op.operation_index === 0)
    && (op.created_block_ids === undefined || empty(op.created_block_ids))
    && same(op.affected_blocks, [{ block_id: b.id, hash: b.hash }]));
}

// 原始变更已压缩时，仅核对两个独立 inspect 的结果。不得用最新内容补签曾经的写入。
export function recover(lastAccepted, latest, gap, tail) {
  need(same(lastAccepted, latest), 'quarantine');
  need(gap?.page_id === latest.id && gap.reason === 'checkpoint_compacted' && gap.resync_required === true
    && gap.truncated === false && Number.isSafeInteger(gap.after_sequence) && gap.after_sequence >= 0
    && gap.after_sequence < latest.seq && gap.through_sequence === latest.seq
    && empty(gap.changes) && empty(gap.changed_blocks) && empty(gap.deleted_block_ids), 'unusable_checkpoint');
  verifyChange(lastAccepted, latest, tail, null);
  return { state: 'current_only', replay: false, historicalProof: false };
}
