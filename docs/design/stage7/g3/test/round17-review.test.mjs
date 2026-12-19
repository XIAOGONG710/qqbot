import { test } from 'node:test';
import assert from 'node:assert/strict';
import { activeValue, changeRecord, formatRecord, parseRecord, upgradeLegacy } from '../demo/round17/record.mjs';
import { assertWritten, fixture, readPage, submit, factsV1, factsV2 } from '../demo/round17/run.mjs';

function edit(page, kind, changeId, data, via = 'Codex') {
  return {
    kind, via, changeId, basis: '合成确认' + changeId, baseSeq: page.seq,
    baseHash: page.hash, baseRev: readPage(page).record.rev,
    ...(kind === 'withdraw' ? { fields: data } : { facts: data }),
  };
}

function seed() {
  const p = fixture();
  return submit(p, edit(p, 'confirm', 'a', factsV1, 'Chat')).page;
}

test('R17 更正交期不会重写原批次的来源与依据', () => {
  const p = seed();
  const r = submit(p, edit(p, 'correct', 'b', factsV2));
  assert.deepEqual(r.after.record.facts.batch, {
    value: 'ABC123XY', source: 'Chat', basis: '合成确认a', status: 'confirmed',
  });
  assert.equal(r.after.record.facts.due.source, 'Codex');
});

test('R17 撤回后携带旧全量值修改工序，不会重新激活交期', () => {
  const p = seed();
  const w = submit(p, edit(p, 'withdraw', 'b', ['due', 'reason'])).page;
  const v = submit(w, edit(w, 'correct', 'c', { ...factsV1, next: '覆膜' }));
  assert.equal(v.after.record.facts.next.value, '覆膜');
  for (const f of ['due', 'reason']) {
    assert.equal(v.after.record.facts[f].status, 'withdrawn');
    assert.equal(activeValue(v.after.record.facts[f]), undefined);
  }
  assert.throws(() => submit(w, edit(w, 'correct', 'd', factsV2)), /withdrawn/);
});

test('R17 单字段更正只触及指定事实，不能调换批次或从空记录更正', () => {
  const p = seed();
  const delta = submit(p, edit(p, 'correct', 'b', { next: '覆膜' }));
  assert.equal(delta.after.record.facts.next.value, '覆膜');
  assert.equal(delta.after.record.facts.due.value, '周一');
  assert.throws(() => submit(p, edit(p, 'correct', 'c', { ...factsV2, batch: 'OTHER123' })), /batch/);
  assert.throws(() => submit(fixture(), edit(fixture(), 'correct', 'e', factsV1)), /empty/);
});

test('R17 同一变更号换正文须拒绝，即使已过一个版本也不能重用', () => {
  const p = seed();
  assert.throws(() => submit(p, edit(p, 'correct', 'a', factsV2, 'Chat')), /change_id_conflict/);
  const second = submit(p, edit(p, 'correct', 'b', factsV2)).page;
  assert.throws(() => submit(second, edit(second, 'correct', 'a', factsV1, 'Chat')), /change_id_conflict/);
});

test('R17 完整重送一次已生效的撤回不会再写，也不会回滚后续状态', () => {
  const p = seed(), req = edit(p, 'withdraw', 'b', ['due', 'reason']);
  const w = submit(p, req).page;
  const repeat = submit(w, structuredClone(req));
  assert.equal(repeat.effect, 'unchanged');
  assert.deepEqual(repeat.page, w);
});

test('R17 未定值和重复确认可以去重，变更原因和交期不能一半未定', () => {
  const p = seed(), data = { ...factsV1, due: '未定', reason: '未定' };
  const w = submit(p, edit(p, 'correct', 'b', data)).page;
  assert.equal(submit(w, edit(w, 'confirm', 'c', data, 'Chat')).effect, 'unchanged');
  assert.throws(() => submit(p, edit(p, 'correct', 'd', { ...factsV1, due: '未定' })), /partial_undecided/);
});

test('R17 来源不完整或初始版本伪装成有效变更时拒绝', () => {
  assert.throws(() => parseRecord(fixture().text.replace('记录版本：0', '记录版本：1')));
  assert.throws(() => parseRecord(fixture().text.replace('最近变更号：未记录', '最近变更号：x')));
  assert.throws(() => parseRecord(seed().text.replace('最近更新来源：Chat', '最近更新来源：未记录')));
});

test('R17 状态和保留字不接受未知值充当真实事实', () => {
  const p = seed();
  for (const word of ['未知', '未定', '已撤回']) {
    assert.throws(() => submit(p, edit(p, 'correct', 'b', { ...factsV1, next: word })));
  }
  const bad = readPage(p).record;
  bad.facts.done.status = 'constructor';
  assert.throws(() => formatRecord(bad), /invalid_status/);
  assert.throws(() => parseRecord(p.text.replace('状态：已确认', '状态：constructor')));
});

test('R17 迁移时只知道整条旧记录的入口，不杜撰逐字段原始作者', () => {
  const rec = upgradeLegacy('当前进度｜2｜Codex｜打样｜校对｜周四｜交通调整｜ABC123XY');
  assert.equal(rec.via, 'Codex');
  assert.equal(rec.facts.done.source, '旧版未分项');
  assert.deepEqual(parseRecord(formatRecord(rec)), rec);
});

test('R17 旧内容散列不能验证已变化的正文，空基线也不能写入', () => {
  const p = seed();
  assert.throws(() => readPage({ ...p, text: p.text.replace('周一', '周五') }), /snapshot/);
  assert.throws(() => changeRecord(readPage(p).record, p.seq, '', {
    ...edit(p, 'correct', 'b', factsV2), baseHash: '',
  }), /hash/);
});

test('R17 回执必须对应本页、本次意图和完整结果', () => {
  const p = seed();
  const a = submit(p, edit(p, 'correct', 'b', factsV2));
  const b = submit(p, edit(p, 'correct', 'c', { ...factsV2, due: '周五' }));
  assert.throws(() => assertWritten({ ...a, after: { ...a.after, pageId: 'not-the-page' } }), /unexpected_change/);
  assert.throws(() => assertWritten({ ...a, page: b.page, after: b.after }), /unexpected_change/);
  assert.throws(() => assertWritten({ ...a, page: p }), /unexpected_change/);
});

test('R17 重复确认不能冒充更正，未知版本不能缺少批次', () => {
  const p = seed();
  assert.throws(() => submit(p, edit(p, 'confirm', 'b', factsV2)), /correction_required/);
  const rec = readPage(p).record;
  rec.facts.batch = readPage(fixture()).record.facts.batch;
  assert.throws(() => formatRecord(rec), /incomplete/);
});

test('R17 模拟账本丢失或与当前页不一致，不能静默重置去重历史', () => {
  const p = seed();
  assert.throws(() => submit({ ...p, receipts: [] }, edit(p, 'correct', 'b', factsV2)), /ledger/);
  assert.throws(() => submit({ ...p, receipts: [{ id: 'other' }] }, edit(p, 'correct', 'b', factsV2)), /ledger/);
});

test('R17 回执中换了基线或意图都不能算本次保存', () => {
  const p = seed(), req = edit(p, 'correct', 'b', factsV2);
  const r = submit(p, req);
  assert.throws(() => assertWritten({ ...r, before: { ...r.before, hash: 'mismatch' } }), /unexpected_change/);
  assert.throws(() => assertWritten({ ...r, intent: { ...req, via: 'Chat' } }), /unexpected_change/);
});
