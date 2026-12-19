// 只处理本次合成项目的一条当前进度。没有网络、凭证、会话创建或自动发布能力。
function requireValue(ok, reason) {
  if (!ok) throw new Error(reason);
}
const valid = s => typeof s === 'string' && s.length > 0 && s.trim() === s;
const empty = items => Array.isArray(items) && items.length === 0;
const int = n => Number.isSafeInteger(n) && n >= 0;
const fields = ['done', 'next', 'due', 'reason', 'batch'];
const same = (a, b) => fields.every(k => a[k] === b[k]);
const exact = (obj, keys) => obj && Object.keys(obj).length === keys.length && keys.every(k => Object.hasOwn(obj, k));

export const start = '当前进度｜0｜未记录';

function verifyFacts(f) {
  requireValue(exact(f, fields) && fields.every(k => valid(f[k]) && /^[\p{Script=Han}A-Za-z0-9-]{1,28}$/u.test(f[k]))
    && f.done !== f.next && /^(?:周[一二三四五六日]|未定)$/u.test(f.due)
    && (f.due === '未定') === (f.reason === '未定') && /^[A-Z0-9]{8}$/u.test(f.batch), 'invalid_facts');
}

export function encode({ rev, via, facts }) {
  requireValue(int(rev) && rev > 0 && ['Chat', 'Codex'].includes(via), 'invalid_source');
  verifyFacts(facts);
  return ['当前进度', rev, via, ...fields.map(k => facts[k])].join('｜');
}

export function decode(markdown) {
  if (markdown === start) return { rev: 0, via: null, facts: null };
  requireValue(valid(markdown), 'missing_state');
  const parts = markdown.split('｜');
  const value = { rev: Number(parts[1]), via: parts[2], facts: Object.fromEntries(fields.map((k, i) => [k, parts[i + 3]])) };
  requireValue(encode(value) === markdown, 'noncanonical_state');
  return value;
}

// 实测旧行必须能原样复核。下一次实验对读者展示自带字段名的一行，不依赖窗口里的列顺序说明。
export function labelled(markdown) {
  const { rev, via, facts } = decode(markdown);
  if (!rev) return '当前进度｜版号：0｜状态：未记录';
  return ['当前进度', '版号：' + rev, '来源：' + via, '已完成：' + facts.done, '下一步：' + facts.next,
    '交期：' + facts.due, '原因：' + facts.reason, '批次号：' + facts.batch].join('｜');
}

// pin 在创建后固定。说明块与状态块分离，拒绝同名换页、共享不明和投影落后。
export function inspect(page, sharing, pin) {
  const meta = page?.metadata, c = page?.content, blocks = c?.blocks;
  requireValue(['pageId', 'owner', 'title', 'head', 'headHash', 'block'].every(k => valid(pin?.[k]))
    && pin.head !== pin.block && meta?.page_id === pin.pageId && c?.page_id === pin.pageId
    && meta.title === pin.title && c.title === pin.title && meta.creator_account_user_id === pin.owner
    && meta.drive_scope === 'personal' && !meta.drive_space_id && meta.parent === null && !meta.deleted_at
    && !meta.coordinator_dot_id && (meta.stream_kind === undefined || meta.stream_kind === 'content')
    && meta.access?.can_read === true && meta.access.can_write === true && meta.access.can_share === true,
  'wrong_page');
  requireValue(sharing?.page_id === pin.pageId && sharing.scope === 'page_and_backing_library_folder'
    && !sharing.next_cursor && empty(sharing.shares) && sharing.inherited_access?.complete === true
    && empty(sharing.inherited_access.sources), 'sharing_uncertain');
  requireValue(int(meta.current_sequence) && meta.current_sequence === meta.projection_through_sequence, 'view_behind');
  requireValue(Array.isArray(blocks) && blocks.length === 2 && blocks[0]?.id === pin.head
    && blocks[0].hash === pin.headHash && blocks[1]?.id === pin.block
    && blocks.every(b => b.kind === 'markdown' && valid(b.hash)), 'wrong_blocks');
  const state = decode(blocks[1].markdown);
  return { page: c.page_id, block: blocks[1].id, seq: meta.current_sequence, hash: blocks[1].hash, ...state };
}

// 只接收调用方已分类、经用户明确确认的当前进度。缺少分类时没有写权限。
export function plan(base, intent) {
  if (['read', 'tentative', 'private', 'quoted', 'opt_out'].includes(intent?.kind)) return null;
  const { kind, via, baseSeq, baseRev, baseHash, facts } = intent ?? {};
  requireValue(exact(intent, ['kind', 'via', 'baseSeq', 'baseRev', 'baseHash', 'facts'])
    && ['confirm', 'correct', 'withdraw'].includes(kind), 'not_authorized');
  requireValue(base.seq === baseSeq && base.rev === baseRev && base.hash === baseHash, 'stale');
  verifyFacts(facts);
  if (kind === 'withdraw') {
    requireValue(base.facts && facts.due === '未定' && same(facts, { ...base.facts, due: '未定', reason: '未定' }),
      'withdrawal_scope');
  } else if (kind === 'correct') {
    requireValue(base.facts && facts.batch === base.facts.batch && facts.due !== '未定', 'correction_scope');
  }
  if (base.facts && same(base.facts, facts)) return null;
  const old = base.rev === 0 ? start : encode(base);
  const next = encode({ rev: base.rev + 1, via, facts });
  return { page_id: base.page, stream_kind: 'content', changes: [
    { block_id: base.block, expected_hash: base.hash, replacements: [{ old, new: next }] },
  ] };
}

// 检查读回的状态与页面变更流，不依赖回答里自称的写入结果。缺失历史时不自动重发。
export function reconcile(before, after, intent, delta, observedThread) {
  const expected = plan(before, intent);
  requireValue(before.page === after.page && before.block === after.block, 'other_target');
  requireValue(delta?.page_id === before.page && delta.after_sequence === before.seq
    && delta.through_sequence === after.seq && delta.resync_required === false && delta.truncated === false
    && empty(delta.deleted_block_ids) && Array.isArray(delta.changes) && Array.isArray(delta.changed_blocks), 'history_gap');
  const unchanged = after.seq === before.seq && after.hash === before.hash && after.rev === before.rev
    && after.via === before.via && (before.facts ? same(before.facts, after.facts) : after.facts === null);
  if (unchanged && empty(delta.changes) && empty(delta.changed_blocks)) {
    return { effect: expected ? 'not_observed' : 'unchanged', attributed: false };
  }
  requireValue(expected && after.seq === before.seq + 1 && before.hash !== after.hash
    && after.rev === before.rev + 1 && encode(after) === expected.changes[0].replacements[0].new, 'unexpected_change');
  const change = delta.changes[0], block = delta.changed_blocks[0];
  requireValue(delta.changes.length === 1 && change.sequence === after.seq && empty(change.deleted_block_ids)
    && change.affected_block_ids?.length === 1 && change.affected_block_ids[0] === after.block
    && delta.changed_blocks.length === 1 && block.id === after.block && block.kind === 'markdown'
    && block.hash === after.hash, 'ambiguous_write');
  // 个人页可能只返回占位符，不能拿它作为会话来源证明。
  const raw = change.actor_summary?.conversation_id;
  const actor = raw === 'unavailable' ? null : raw;
  requireValue(!actor || !observedThread || actor === observedThread, 'other_actor');
  return { effect: 'confirmed', attributed: valid(actor) && actor === observedThread };
}
