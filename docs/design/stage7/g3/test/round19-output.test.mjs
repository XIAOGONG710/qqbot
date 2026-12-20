import test from 'node:test';
import assert from 'node:assert/strict';
import { create, currentFields, decide, preview, settle } from '../demo/round19/writer.mjs';
import { finishAnswer } from '../demo/round19/output.mjs';
import { location, initial, correction, fixture, proof, v1, v2, v3, withdraw } from './round19-fixtures.mjs';

function setup(t) {
  const file = location(t), config = fixture();
  config.snapshot.page.content.blocks[1].markdown = '取件柜号：未知';
  create(file, config);
  const views = [config.snapshot];
  function apply(input, text) {
    const before = views.at(-1);
    const ticket = preview(file, input, before);
    decide(file, { ticket, decision: 'accept' }, before);
    const evidence = proof(before, text);
    settle(file, ticket.id, evidence);
    views.push(evidence.snapshot);
  }
  return { file, apply, views };
}

test('R19 答复按字段状态取值，未确认和已撤回字段均不向出口提供 value', t => {
  const { file, apply, views } = setup(t);
  const current = () => currentFields(file, views.at(-1));
  assert.deepEqual(current().facts.due, { status: 'unknown' });
  apply(initial(), v1);
  apply(correction(), v2);
  assert.deepEqual(current().facts.due, { status: 'confirmed', value: '周五', origin: 'Codex-2' });
  apply(withdraw(), v3);
  const now = current();
  assert.deepEqual(now.facts.reason, { status: 'withdrawn', origin: 'Chat-3' });
  assert.deepEqual(now.facts.due, { status: 'withdrawn', origin: 'Chat-3' });
  assert.deepEqual(now.facts.done, { status: 'confirmed', value: '印制', origin: 'Chat-1' });
  assert.doesNotMatch(JSON.stringify(now), /材料晚到|周五|周三|板材缺货/);
  assert.throws(() => currentFields(file, views[2]), /quarantine/);
});

test('R19 复现已知撤回却复述旧值，出口只用当前字段，绝不拼入模型原句', async t => {
  const { file, apply, views } = setup(t);
  apply(initial(), v1);
  apply(correction(), v2);
  apply(withdraw(), v3);
  const draft = '原定周五交付和材料晚到已经撤回，之前周三和板材缺货也都不算。';
  const r = await finishAnswer(file, 3, async () => views.at(-1), draft);
  assert.doesNotMatch(JSON.stringify(r), /周五|材料晚到|周三|板材缺货/);
  assert.match(r.text, /交期和原因已撤回/);
  assert.match(r.text, /取件柜号未知/);
  for (const word of ['印制', '装裱', 'DEMO9090', '第 3 版', 'Chat-3']) assert.ok(r.text.includes(word));
  assert.equal(r.revision, 3);
});

test('R19 生成期间发生撤回，发送前最后一次读取代替旧答案；旧页面停答', async t => {
  const { file, apply, views } = setup(t);
  apply(initial(), v1);
  apply(correction(), v2);
  const current = await finishAnswer(file, 2, () => views[2]);
  assert.match(current.text, /周五/);
  assert.match(current.text, /材料晚到/);
  const changed = await finishAnswer(file, 2, () => {
    apply(withdraw(), v3);
    return views[3];
  });
  assert.equal(changed.revision, 3);
  assert.equal(changed.refreshed, true);
  assert.doesNotMatch(changed.text, /材料晚到|周五/);
  await assert.rejects(finishAnswer(file, 2, () => views[2]), /quarantine/);
  await assert.rejects(finishAnswer(file, 4, () => views[3]), /older_than_question/);
});

test('R19 无进度、未核实和未知区分，不借用上一轮草稿兜底', async t => {
  const { file, views } = setup(t);
  const current = await finishAnswer(file, 0, () => views[0]);
  assert.match(current.text, /尚无已确认的进度/);
  assert.doesNotMatch(current.text, /撤回|已完成/);
  const ticket = preview(file, initial(), views[0]);
  decide(file, { ticket, decision: 'accept' }, views[0]);
  await assert.rejects(finishAnswer(file, 0, () => views[0]), /unverified/);
  await assert.rejects(finishAnswer(file, 0, () => { throw new Error('offline'); }), /offline/);
});
