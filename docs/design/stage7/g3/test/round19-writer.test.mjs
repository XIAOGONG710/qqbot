import test from 'node:test';
import assert from 'node:assert/strict';
import { viewLog } from '../demo/round19/journal.mjs';
import { create, preview, decide, settle, status, read } from '../demo/round19/writer.mjs';
import { fixture, initial, correction, query, withdraw, proof, location, v1, v2, v3, blank } from './round19-fixtures.mjs';

function setup(t) {
  const file = location(t), config = fixture();
  create(file, config);
  return { file, start: config.snapshot };
}
const yes = ticket => ({ ticket, decision: 'accept' });
const no = ticket => ({ ticket, decision: 'decline' });
function publish(file, page, input, expected) {
  const ticket = preview(file, input, page);
  assert.equal(ticket.after, expected);
  const patch = decide(file, yes(ticket), page);
  assert.deepEqual(patch, { page_id: 'local-demo', stream_kind: 'content', changes: [{
    block_id: 'b2', expected_hash: page.page.content.blocks[2].hash,
    replacements: [{ old: page.page.content.blocks[2].markdown, new: expected }],
  }] });
  const evidence = proof(page, expected);
  settle(file, ticket.id, evidence);
  return evidence.snapshot;
}

test('R19 初始化不信任既有展示值、非初始版本、未核实共享范围和错误归属', t => {
  for (const alter of [
    x => { x.snapshot.page.content.blocks[2].markdown = v1; },
    x => { x.snapshot.page.metadata.projection_through_sequence = x.snapshot.page.metadata.current_sequence = 1; },
    x => { x.snapshot.share.shares.push({}); },
    x => { x.pin.owner = 'other'; },
    x => { x.topic = '另一个展'; },
  ]) {
    const config = fixture(), file = location(t);
    alter(config);
    assert.throws(() => create(file, config));
    assert.throws(() => viewLog(file));
  }
});

test('R19 查询不生成候选或落原话，展示段误写即停，不能作为事实来源反向导入', t => {
  const { file, start } = setup(t);
  const first = publish(file, start, initial(), v1);
  const second = publish(file, first, correction(), v2);
  const before = viewLog(file);
  assert.equal(preview(file, query(), second), null);
  assert.deepEqual(viewLog(file), before);
  const wrong = proof(second, v1.replace('版本：1', '版本：3')).snapshot;
  assert.throws(() => read(file, wrong), /quarantine/);
  assert.throws(() => preview(file, withdraw(), wrong), /quarantine/);
  assert.throws(() => read(file, first), /quarantine/);
  assert.throws(() => read(file, proof(wrong, v2).snapshot), /quarantine/);
  assert.deepEqual(viewLog(file), before);
  assert.deepEqual(read(file, second), { revision: 2, text: v2 });
});

test('R19 正式记录、一次性派发、独立核对分离；丢失回执前后都不能重发', t => {
  const { file, start } = setup(t);
  const a = preview(file, initial(), start);
  assert.equal(a.before, blank);
  assert.equal(a.after, v1);
  assert.equal(a.title, '合成小展校样');
  assert.equal(a.pageId, 'local-demo');
  assert.equal(status(file).revision, 0);
  decide(file, yes(a), start);
  assert.equal(status(file).revision, 1);
  assert.equal(status(file).published, 0);
  assert.equal(status(file).pending, a.id);
  assert.throws(() => read(file, start), /unverified/);
  assert.throws(() => preview(file, correction(), start), /unverified/);
  assert.throws(() => decide(file, yes(a), start), /consumed/);
  const evidence = proof(start, v1);
  assert.throws(() => settle(file, a.id, { ...evidence, receipt: null }), /receipt/);
  assert.throws(() => read(file, evidence.snapshot), /unverified/);
  assert.throws(() => settle(file, 'other', evidence), /wrong_ticket/);
  settle(file, a.id, evidence);
  assert.throws(() => settle(file, a.id, evidence), /wrong_ticket/);
  assert.equal(status(file).published, 1);
  assert.equal(status(file).pending, null);
  assert.throws(() => decide(file, yes(a), evidence.snapshot), /consumed/);
});

test('R19 拒绝不依赖网络，旧话重放、换正文、换审批决定都不能二次获准', t => {
  const { file, start } = setup(t);
  const ticket = preview(file, initial(), start);
  assert.throws(() => preview(file, initial(), start), /repeated_turn/);
  assert.equal(decide(file, no(ticket)), null);
  assert.throws(() => decide(file, yes(ticket), start), /consumed/);
  const changed = initial();
  changed.message.text = changed.message.text.replace('印制', '制版');
  assert.throws(() => preview(file, changed, start), /turn_conflict/);
  assert.throws(() => preview(file, initial(), start), /repeated_turn/);
  assert.deepEqual(read(file, start), { revision: 0, text: blank });
  assert.equal(status(file).declined, 1);
});

test('R19 不能换目标、改预览或借用另一份审批，决定必须精确且可追溯', t => {
  const { file, start } = setup(t);
  const other = setup(t);
  const ticket = preview(file, initial(), start);
  const otherTicket = preview(other.file, initial(), other.start);
  assert.throws(() => decide(file, yes(otherTicket), start));
  for (const x of [{ after: v2 }, { before: v1 }, { pageId: 'other' }, { sequence: 4 }, { via: 'Dot' },
    { id: 'borrowed' }, { expires: Date.now() + 999999 }, { role: 'user' }]) {
    assert.throws(() => decide(file, yes({ ...ticket, ...x }), start));
  }
  for (const item of [undefined, true, { decision: 'yes', ticket }, { ...yes(ticket), auto: true }]) {
    assert.throws(() => decide(file, item, start));
  }
  assert.equal(status(file).revision, 0);
  assert.equal(status(file).pending, null);
});

test('R19 确认前重查权限、序号和整页，发现不同后当次许可失效', t => {
  for (const change of [
    s => { s.share.inherited_access.complete = false; },
    s => { s.page.content.blocks[1].markdown += '多一行'; },
    s => { s.page.content.blocks[2].hash = 'changed'; },
    s => { s.page.metadata.projection_through_sequence = ++s.page.metadata.current_sequence; },
    s => { s.page.metadata.title = '别的页'; },
  ]) {
    const { file, start } = setup(t);
    const ticket = preview(file, initial(), start);
    const altered = structuredClone(start);
    change(altered);
    assert.throws(() => decide(file, yes(ticket), altered));
    assert.throws(() => decide(file, yes(ticket), start), /consumed/);
    assert.equal(status(file).revision, 0);
  }
});

test('R19 变化前后同一用户陈述不重复审批，撤回只隐藏目标两项，旧更正不得复活', t => {
  const { file, start } = setup(t);
  const first = publish(file, start, initial(), v1);
  const repeated = initial();
  repeated.scope.turn = repeated.message.turn = 'new';
  assert.equal(preview(file, repeated, first), null);
  const second = publish(file, first, correction(), v2);
  const last = publish(file, second, withdraw(), v3);
  const restored = correction();
  restored.scope.turn = restored.message.turn = 'fresh';
  assert.throws(() => preview(file, restored, last), /withdrawn/);
  assert.deepEqual(read(file, last), { revision: 3, text: v3 });
  assert.doesNotMatch(JSON.stringify(read(file, last)), /周五|材料晚到|周三|板材缺货/);
  assert.ok(JSON.stringify(viewLog(file)).includes('板材缺货'));
  assert.equal(status(file).published, 3);
});

test('R19 当时无变化的更正，后到副本不能在新版本上变成恢复旧值的提议', t => {
  const { file, start } = setup(t);
  const first = publish(file, start, initial(), v1);
  const same = correction();
  same.scope.turn = same.message.turn = 'early-delivery';
  same.message.text = same.message.text.replace('周五', '周三').replace('材料晚到', '板材缺货');
  assert.equal(preview(file, same, first), null);
  assert.equal(status(file).revision, 1);
  const second = publish(file, first, correction(), v2);
  const log = viewLog(file);
  assert.throws(() => preview(file, same, second), /repeated_turn/);
  same.message.text = same.message.text.replace('周三', '周一');
  assert.throws(() => preview(file, same, second), /turn_conflict/);
  assert.deepEqual(viewLog(file), log);
  assert.equal(read(file, second).text, v2);
  assert.doesNotMatch(JSON.stringify(log.find(e => e.type === 'unchanged')), /板材缺货|周三|early-delivery/);
});

test('R19 同版本竞争时先获准者生效，另一份决定在新版本被消耗且不可补发', t => {
  const { file, start } = setup(t);
  const one = preview(file, initial(), start);
  const other = initial();
  other.scope.turn = other.message.turn = 'other';
  other.message.text = other.message.text.replace('周三', '周四');
  const two = preview(file, other, start);
  decide(file, yes(one), start);
  const evidence = proof(start, v1);
  settle(file, one.id, evidence);
  assert.throws(() => decide(file, yes(two), evidence.snapshot), /stale/);
  assert.throws(() => decide(file, yes(two), start), /consumed/);
  assert.deepEqual(read(file, evidence.snapshot), { revision: 1, text: v1 });
});
