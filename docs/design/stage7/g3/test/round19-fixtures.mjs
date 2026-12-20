import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

export const topic = '合成小展';
export const blank = '当前进度/v2｜记录版本：0｜最近更新来源：未记录｜最近更新依据：未记录｜最近变更号：未记录｜已完成：未知｜下一步：未知｜交期：未知｜原因：未知｜批次号：未知';
export const v1 = '当前进度/v2｜记录版本：1｜最近更新来源：Chat｜最近更新依据：用户确认｜最近变更号：Chat-1｜已完成：印制（Chat-1）｜下一步：装裱（Chat-1）｜交期：周三（Chat-1）｜原因：板材缺货（Chat-1）｜批次号：DEMO9090（Chat-1）';
export const v2 = '当前进度/v2｜记录版本：2｜最近更新来源：Codex｜最近更新依据：用户更正｜最近变更号：Codex-2｜已完成：印制（Chat-1）｜下一步：装裱（Chat-1）｜交期：周五（Codex-2）｜原因：材料晚到（Codex-2）｜批次号：DEMO9090（Chat-1）';
export const v3 = '当前进度/v2｜记录版本：3｜最近更新来源：Chat｜最近更新依据：用户撤回｜最近变更号：Chat-3｜已完成：印制（Chat-1）｜下一步：装裱（Chat-1）｜交期：已撤回（Chat-3）｜原因：已撤回（Chat-3）｜批次号：DEMO9090（Chat-1）';

export function location(t) {
  const dir = mkdtempSync(join(tmpdir(), 'demo-r19-publisher-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return join(dir, 'writer.sqlite');
}

export function fixture(id = 'local-demo') {
  const blocks = ['合成小展私有展示', '票号：未知', blank].map((markdown, index) => ({
    id: 'b' + index, kind: 'markdown', markdown, metadata: {}, hash: 'h' + index,
  }));
  const pin = structuredClone({ id, owner: 'owner', publisher: 'controller', title: '合成小展校样',
    first: blocks[0], ids: blocks.map(b => b.id) });
  const clear = { complete: true, sources: [] };
  const snapshot = structuredClone({ page: {
    metadata: { page_id: id, title: pin.title, creator_account_user_id: 'owner', drive_scope: 'personal',
      drive_space_id: null, parent: null, deleted_at: null, owner_workspace_id: null,
      current_sequence: 0, projection_through_sequence: 0, access: { can_read: true, can_write: true, can_share: true } },
    content: { page_id: id, title: pin.title, blocks },
  }, share: { page_id: id, sharing_available: true, scope: 'page_and_backing_library_folder',
    owner: { principal_type: 'user', principal_id: 'owner' }, page_owner: { principal_id: 'owner' },
    workspace_id: null, space_id: null, shares: [], inherited_access: clear,
    inherited_access_summary: clear, inherited_workspace_link_access: clear } });
  return { topic, pin, snapshot };
}

export function message(turn, body, via = 'Chat') {
  const ids = { via, thread: 'thread-' + via, turn };
  return { scope: { topic, ...ids }, message: { role: 'user', ...ids, text: topic + '这批' + body } };
}
export const initial = () => message('one', '正式定下来了。印制已经做完，下一步装裱，交期是周三，原因是板材缺货，批次号是 DEMO9090。');
export const correction = () => message('two', '正式更正，交期改到周五，原因改为材料晚到，其他不变。', 'Codex');
export const withdraw = () => message('three', '的交期和对应原因正式撤回，其他不变。');
export const query = () => message('query', '具体做到哪里了？交期和原因后来定成什么了？请把批次号、记录版本、更正入口说清。');

export function proof(before, markdown) {
  const snapshot = structuredClone(before);
  const m = snapshot.page.metadata;
  const sequence = ++m.current_sequence;
  m.projection_through_sequence = sequence;
  const b = snapshot.page.content.blocks[2];
  Object.assign(b, { hash: 'value-' + sequence, markdown });
  const receipt = { new_sequence: sequence, operation_results: [
    { operation_index: 0, status: 'applied', affected_blocks: [{ block_id: b.id, hash: b.hash }] },
  ] };
  const delta = { page_id: m.page_id, after_sequence: sequence - 1, through_sequence: sequence,
    resync_required: false, truncated: false, deleted_block_ids: [], changed_blocks: [structuredClone(b)],
    changes: [{ sequence, affected_block_ids: [b.id], deleted_block_ids: [],
      actor_summary: { account_user_id: 'owner', conversation_id: 'controller', tool_call_id: 'call-' + sequence } }] };
  return { snapshot, receipt, delta };
}
