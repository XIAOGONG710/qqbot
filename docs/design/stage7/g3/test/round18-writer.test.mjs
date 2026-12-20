import { test } from 'node:test';
import assert from 'node:assert/strict';
import { proposed } from '../demo/round18/page.mjs';
import { project } from '../demo/round18/projection.mjs';
import { openTurn, threadOptions } from '../demo/round18/writer.mjs';

function fixture() {
  const scope = { topic: '青瓷书展', thread: 'origin', turn: 'new-turn', via: 'Codex' };
  const session = { thread: { id: scope.thread }, approvalPolicy: 'on-request',
    approvalsReviewer: 'user', sandbox: { type: 'readOnly' } };
  const history = [{ via: 'Chat', kind: 'confirm', facts: {
    done: '制版', next: '压印', due: '周二', reason: '到货延误', batch: 'FAKE3ABC',
  } }];
  const correction = { via: 'Codex', kind: 'correct', facts: { due: '周四', reason: '材料改运' } };
  const [zero, one, two] = project([...history, correction]);
  const blocks = [scope.topic, '试写段', one].map((markdown, i) => ({ id: 'b' + i,
    hash: 'h' + i, kind: 'markdown', metadata: {}, markdown }));
  const pin = { id: 'synthetic', owner: 'owner', title: '青瓷书展校样', ids: blocks.map(x => x.id),
    first: structuredClone(blocks[0]) };
  const clear = { complete: true, sources: [] };
  const snapshot = {
    page: { metadata: { page_id: pin.id, title: pin.title, creator_account_user_id: pin.owner,
      drive_scope: 'personal', drive_space_id: null, parent: null, deleted_at: null, owner_workspace_id: null,
      access: { can_read: true, can_write: true, can_share: true }, current_sequence: 5, projection_through_sequence: 5 },
    content: { page_id: pin.id, title: pin.title, blocks } },
    share: { page_id: pin.id, sharing_available: true, scope: 'page_and_backing_library_folder',
      owner: { principal_id: pin.owner, principal_type: 'user' }, page_owner: { principal_id: pin.owner },
      shares: [], inherited_access: clear, inherited_workspace_link_access: clear, inherited_access_summary: clear,
      space_id: null, workspace_id: null },
  };
  const message = { thread: scope.thread, turn: scope.turn, via: scope.via, role: 'user',
    text: '青瓷书展这批正式更正。交期改为周四，原因改为材料改运，其他不变。' };
  const call = { threadId: scope.thread, turnId: scope.turn, itemId: 'one', server: 'codex_apps',
    tool: 'chatgpt_space.patch_page', args: proposed({ id: pin.id, blocks }, 'progress', two) };
  const req = { id: 7, method: 'mcpServer/elicitation/request', params: {
    threadId: scope.thread, turnId: scope.turn, serverName: call.server, mode: 'form',
    requestedSchema: { type: 'object', properties: {} }, message: 'Allow ChatGPT Space to run tool "chatgpt_space.patch_page"?',
    _meta: { tool_name: call.tool, tool_params: structuredClone(call.args) },
  } };
  const human = { id: req.id, threadId: scope.thread, turnId: scope.turn, itemId: call.itemId, decision: 'accept' };
  return { scope, session, pin, snapshot, message, history, call, req, human, zero, one, two };
}

test('R18 隔离客户端逐次交给人，只有目标不变时才编码一条响应', () => {
  assert.deepEqual(threadOptions('demo'), { cwd: 'demo', ephemeral: true, sandbox: 'read-only',
    approvalPolicy: 'on-request', approvalsReviewer: 'user' });
  const a = fixture(), turn = openTurn(a);
  const preview = turn.receive(a.req, [a.call]);
  assert.equal(preview.title, a.pin.title);
  assert.equal(preview.old, a.one);
  assert.equal(preview.new, a.two);
  assert.equal(preview.sequence, 5);
  assert.deepEqual(turn.respond(a.human, a.snapshot), { id: 7, result: { action: 'accept', content: {} } });
  assert.throws(() => turn.respond(a.human, a.snapshot));
  assert.throws(() => turn.receive(a.req, [a.call]));
});

test('R18 复核途中换页、共享、超前一版、重叠操作或请求提前结束，旧决定不再生效', () => {
  for (const change of [
    a => a.snapshot.share.shares.push({}), a => a.snapshot.page.metadata.page_id = 'other',
    a => a.snapshot.page.content.blocks[2].hash = 'stale', a => a.snapshot.page.content.blocks[1].markdown += 'x',
    a => { a.snapshot.page.metadata.current_sequence++; a.snapshot.page.metadata.projection_through_sequence++; },
    a => a.human.id++, a => a.human.decision = 'acceptForSession', a => a.human.itemId = 'next',
  ]) {
    const a = fixture(), turn = openTurn(a);
    turn.receive(a.req, [a.call]); change(a);
    assert.throws(() => turn.respond(a.human, a.snapshot));
    const b = fixture();
    assert.throws(() => turn.respond(b.human, b.snapshot));
  }
  const a = fixture();
  assert.throws(() => openTurn(a).receive(a.req, [a.call, a.call]));
  const t = openTurn(a);
  t.receive(a.req, [a.call]); t.close();
  assert.throws(() => t.respond(a.human, a.snapshot));
});

test('R18 查询或无权发起的会话拿到形似合法的审批，仍不生成同意', () => {
  for (const change of [
    a => a.message.text = '青瓷书展这批后来改到哪天，为什么？',
    a => a.session.approvalsReviewer = 'auto_review', a => a.session.approvalPolicy = 'never',
    a => a.session.thread.id = 'other', a => a.message.thread = 'old', a => a.message.role = 'assistant',
    a => a.req.method = 'item/tool/requestUserInput', a => a.scope.topic = '别的展',
    a => a.message.text = a.message.text.replace('周四', '周五'),
    a => a.snapshot.page.content.blocks[2].markdown = a.zero,
  ]) {
    const a = fixture(); change(a);
    assert.throws(() => openTurn(a).receive(a.req, [a.call]));
  }
});

test('R18 拒绝不要求提供新快照，不会因网络中断变成同意', () => {
  const a = fixture(), turn = openTurn(a);
  turn.receive(a.req, [a.call]);
  assert.deepEqual(turn.respond({ ...a.human, decision: 'decline' }), { id: 7, result: { action: 'decline', content: null } });
  assert.throws(() => turn.respond(a.human, a.snapshot));
});
