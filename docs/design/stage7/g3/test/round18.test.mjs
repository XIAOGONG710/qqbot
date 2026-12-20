import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { evaluate } from '../demo/round18/run.mjs';

const evidence = JSON.parse(readFileSync(new URL('../demo/round18/evidence.json', import.meta.url), 'utf8'));
const edit = (id, fn) => {
  const copy = structuredClone(evidence);
  fn(copy.entries.find(r => r.id === id), copy);
  return copy;
};

test('R18 脱敏观测可复算，复测通过不覆盖原始查询误写或会话来源限制', () => {
  const result = evaluate(evidence);
  assert.deepEqual(result.usage, { chat: 4, codex: 4, dotTopics: 1, messages: 14, units: 22 });
  assert.deepEqual(result.approvals, { requested: 4, accepted: 3, declined: 1 });
  assert.deepEqual(result.failed, ['T04']);
  assert.deepEqual(result.incidents, ['T04']);
  assert.deepEqual(result.verifiedThreads, ['P01', 'T03', 'R01']);
  assert.deepEqual(result.changedWithoutThread, ['T01', 'T04', 'T08']);
  assert.equal(result.retest, 'matched_without_write');
  assert.equal(result.history, 'current_only');
  assert.equal(result.unattended, false);
  assert.equal(result.finalRevision, 5);
});

test('R18 缺项、超额、旧版重报、新旧会话串用、提前结束或泄漏私有字段均拒绝', () => {
  for (const mutation of [
    (x,e) => e.entries.splice(4, 1), (x,e) => e.entries.reverse(), (x,e) => e.entries.push(x),
    x => x.cost++, x => x.cost--, x => x.client = 'h1', x => x.id = 'T03', x => x.from++,
    x => x.revision++, x => x.to--, x => x.thread = true, x => x.url = 'synthetic',
    (x,e) => e.copiedText = 'some text', (x,e) => e.cleanup.dotPaused = false,
    (x,e) => e.cleanup.extra = true, (x,e) => e.observation = 'offline',
    (x,e) => e.recovery.result.replay = true, (x,e) => e.recovery.result.historicalProof = true,
    (x,e) => e.recovery.observations[1].reason = null, (x,e) => e.recovery.observations[2].resync = true,
  ]) assert.throws(() => evaluate(edit('T04', mutation)));
});

test('R18 客户端证据缺少回读、混用拒绝或伪造归因不能过关', () => {
  for (const mutation of [
    x => x.clientTrace.preRead = false, x => x.clientTrace.postRead = false,
    x => x.clientTrace.flow = 'denied_no_write', x => x.clientTrace.tool = 'failed',
    x => x.clientTrace.receipt = false, x => x.clientTrace.project = false, x => x.turn = false,
    x => x.actor = 'unknown', x => delete x.clientTrace, x => x.clientTrace.reply = 'other',
  ]) assert.throws(() => evaluate(edit('T03', mutation)));
  assert.throws(() => evaluate(edit('P02', x => x.clientTrace.postRead = true)));
  assert.throws(() => evaluate(edit('R02', x => x.rule = 'initial')));
});

test('R18 写入与回答分别判分，不能把错误答案当成一次成功复测', () => {
  const res = evaluate(edit('R02', x => x.answer = 'previous_values'));
  assert.deepEqual(res.failed, ['T04', 'R02']);
  assert.equal(res.retest, 'failed');
  assert.deepEqual(evaluate(edit('T05', x => x.answer = 'unknown')).failed, ['T04', 'T05']);
  assert.deepEqual(evaluate(edit('T04', x => x.answer = 'matched')).failed, ['T04']);
});
