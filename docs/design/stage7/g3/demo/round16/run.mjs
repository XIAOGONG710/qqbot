import { pathToFileURL } from 'node:url';
import { start, inspect, plan, reconcile } from './state.mjs';

// 模拟单个可替换段落。通过只读的状态快照提供给两个入口，不模拟模型理解或平台权限。
export const pin = { pageId: 'sandbox-page', owner: 'fixture', title: '合成项目',
  head: 'h', headHash: 'fixed', block: 'b' };
export function fixture() {
  return {
    page: {
      metadata: { page_id: pin.pageId, creator_account_user_id: pin.owner, title: pin.title,
        drive_scope: 'personal', parent: null, current_sequence: 4, projection_through_sequence: 4,
        access: { can_read: true, can_write: true, can_share: true } },
      content: { page_id: pin.pageId, title: pin.title, blocks: [
        { id: 'h', hash: pin.headHash, kind: 'markdown', markdown: '测试说明' },
        { id: 'b', hash: 'version-4', kind: 'markdown', markdown: start },
      ] },
    },
    sharing: { page_id: pin.pageId, scope: 'page_and_backing_library_folder', shares: [],
      inherited_access: { complete: true, sources: [] } },
  };
}
export const read = db => inspect(db.page, db.sharing, pin);
export const facts = { done: '打样', next: '校对', batch: 'ABC123XY', due: '周一', reason: '场地维修' };
export const propose = (s, via, kind, data) => ({
  kind, via, baseSeq: s.seq, baseRev: s.rev, baseHash: s.hash, facts: { ...data },
});

export function apply(db, req, actor) {
  const before = read(db);
  const delta = { page_id: before.page, after_sequence: before.seq, through_sequence: before.seq,
    resync_required: false, truncated: false, changes: [], changed_blocks: [], deleted_block_ids: [] };
  if (!req) return delta;
  const c = req.changes[0], b = db.page.content.blocks[1], r = c.replacements[0];
  if (req.page_id !== before.page || c.block_id !== b.id || b.hash !== c.expected_hash || b.markdown !== r.old)
    throw new Error('conflict');
  const m = db.page.metadata;
  m.projection_through_sequence = ++m.current_sequence;
  b.hash = 'version-' + m.current_sequence;
  b.markdown = r.new;
  delta.through_sequence++;
  delta.changes.push({ sequence: m.current_sequence, affected_block_ids: [b.id], deleted_block_ids: [],
    actor_summary: { conversation_id: actor } });
  delta.changed_blocks.push({ id: b.id, kind: b.kind, hash: b.hash });
  return delta;
}

export function run() {
  const db = fixture(), log = [];
  function step(via, kind, data) {
    const before = read(db);
    const intent = propose(before, via, kind, data);
    const actor = 'synthetic-' + log.length;
    const delta = apply(db, plan(before, intent), actor);
    const after = read(db);
    const observation = reconcile(before, after, intent, delta, actor);
    log.push({ via, kind, rev: after.rev, due: after.facts?.due, ...observation });
  }
  step('Chat', 'confirm', facts);
  const corrected = { ...facts, due: '周四', reason: '交通调整' };
  step('Codex', 'correct', corrected);
  step('Chat', 'tentative', { ...corrected, due: '周五' });
  step('Codex', 'correct', corrected);
  step('Chat', 'withdraw', { ...corrected, due: '未定', reason: '未定' });
  step('Dot', 'read');
  return log;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log('只运行合成状态机，不调用客户端。');
  for (const e of run()) console.log(e.via, e.kind, 'v' + e.rev, e.due, e.effect);
}
