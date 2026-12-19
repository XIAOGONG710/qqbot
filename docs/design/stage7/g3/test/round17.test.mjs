import { test } from 'node:test';
import assert from 'node:assert/strict';
import { changeRecord, formatRecord, initialRecord, parseRecord, upgradeLegacy } from '../demo/round17/record.mjs';
import { assertWritten, factsV1, factsV2, fixture, readPage, run, runConflict, submit } from '../demo/round17/run.mjs';

function intentFor(view, kind, via, data, changeId = 'evt-test', basis = '用户明确') {
  const common = { kind, via, baseSeq: view.seq, baseRev: view.record.rev, baseHash: view.hash, changeId, basis };
  return kind === 'withdraw' ? { ...common, fields: data } : { ...common, facts: data };
}
function confirmedPage() {
  const page = fixture();
  const res = submit(page, intentFor(readPage(page), 'confirm', 'Chat', factsV1, 'evt-1'));
  assertWritten(res);
  return res.page;
}

test('R17 合成闭环 T01–T10：入口互读、更正、假设、重复、撤回与未知可区分', () => {
  const log = run();
  assert.deepEqual(log.map(e => e.id), ['T01','T02','T03','T04','T05','T06','T07','T08','T09','T10']);
  assert.deepEqual(log.map(e => e.rev), [1,1,2,2,2,2,2,3,3,3]);
  assert.deepEqual(log.map(e => e.effect), ['changed','unchanged','changed','unchanged','unchanged','unchanged','unchanged','changed','unchanged','unchanged']);
  assert.equal(log.find(e => e.id === 'T03').active.due, '周四');
  assert.equal(log.find(e => e.id === 'T08').states.due, 'withdrawn');
  assert.equal(log.find(e => e.id === 'T09').states.due, 'withdrawn');
  assert.match(log.find(e => e.id === 'T10').note, /撤回页交期=withdrawn.*初始页交期=unknown/);
  assert.deepEqual(runConflict(), { staleError: 'stale', retryRev: 2, staleKeptWinner: true });
});

test('R17 自描述格式：字段行顺序无关，未知/未定/撤回语义不同', () => {
  const page = confirmedPage();
  const lines = page.text.trimEnd().split('\n');
  const reversed = lines.slice().reverse().join('\n') + '\n';
  assert.deepEqual(parseRecord(reversed), parseRecord(page.text));
  const init = parseRecord(fixture().text);
  assert.equal(init.facts.due.status, 'unknown');
  assert.equal(init.facts.due.value, '未知');
  const r1 = readPage(page);
  const undecided = changeRecord(r1.record, r1.seq, r1.hash, {
    ...intentFor(r1, 'correct', 'Chat', { ...factsV1, due: '未定', reason: '未定' }, 'evt-u'), facts: { ...factsV1, due: '未定', reason: '未定' },
  });
  // 交期/原因“未定”必须写成显式状态，不能藏在已确认的值里
  assert.throws(() => formatRecord({ ...undecided, facts: { ...undecided.facts, due: { ...undecided.facts.due, status: 'confirmed' } } }), /undecided_must_be_explicit/);
});

test('R17 版号、批次号与变更号不混用，缺依据或额外字段拒绝', () => {
  const { record } = parseRecord(confirmedPage().text) ? { record: parseRecord(confirmedPage().text) } : {};
  assert.equal(record.facts.batch.value, 'ABC123XY');
  assert.notEqual(record.rev, record.facts.batch.value);
  const bad = structuredClone(record); bad.facts.batch.value = '2';
  assert.throws(() => formatRecord(bad), /invalid_value/);
  const page = confirmedPage();
  assert.throws(() => changeRecord(readPage(page).record, page.seq, page.hash, { ...intentFor(readPage(page), 'confirm', 'Chat', factsV1), basis: '' }), /missing_basis/);
  assert.throws(() => changeRecord(readPage(page).record, page.seq, page.hash, { ...intentFor(readPage(page), 'confirm', 'Chat', { ...factsV1, extra: 'x' }) }), /invalid_fields/);
  assert.throws(() => parseRecord(page.text.replace('记录版本：1', '记录版本：二')), /invalid_rev/);
  const firstFact = page.text.split('\n').find(l => l.startsWith('已完成：'));
  assert.throws(() => parseRecord(page.text.replace(firstFact, firstFact + '\r\n' + firstFact)), /duplicate_field/);
});

test('R17 旧行可原样升级，新的带标签格式保留全部事实', () => {
  const old = '当前进度｜2｜Codex｜打样｜校对｜周四｜交通调整｜ABC123XY';
  const rec = upgradeLegacy(old);
  assert.equal(rec.rev, 2);
  assert.equal(rec.via, 'Codex');
  assert.equal(rec.facts.due.value, '周四');
  assert.equal(rec.facts.due.status, 'confirmed');
  const oldWithdraw = upgradeLegacy('当前进度｜3｜Chat｜打样｜校对｜未定｜未定｜ABC123XY');
  assert.equal(oldWithdraw.facts.due.status, 'undecided');
  assert.equal(oldWithdraw.facts.reason.status, 'undecided');
  assert.deepEqual(parseRecord(formatRecord(rec)), rec);
  assert.throws(() => upgradeLegacy('当前进度｜1｜Chat｜打样｜校对｜周一｜场地维修｜ABC123'), /invalid_value/);
});

test('R17 并发旧版不会覆盖赢家，重读后可继续更正', () => {
  const page = confirmedPage();
  const view = readPage(page);
  const first = submit(page, intentFor(view, 'correct', 'Codex', factsV2, 'evt-2'));
  assert.equal(first.effect, 'changed');
  assert.throws(() => submit(first.page, intentFor(view, 'correct', 'Chat', { ...factsV2, due: '周五' }, 'evt-old')), /stale/);
  const afterRead = readPage(first.page);
  const retry = submit(first.page, intentFor(afterRead, 'correct', 'Chat', { ...factsV2, due: '周五' }, 'evt-3'));
  assert.equal(retry.effect, 'changed');
  assert.equal(retry.after.seq, 3);
});

test('R17 未确认的猜测、私聊、引文与不记入请求不改变页面', () => {
  const page = confirmedPage();
  const view = readPage(page);
  for (const kind of ['read', 'tentative', 'private', 'quoted', 'opt_out']) {
    const r = submit(page, { kind });
    assert.equal(r.effect, 'unchanged');
    assert.equal(r.page.text, page.text);
    assert.equal(changeRecord(view.record, view.seq, view.hash, { kind }), null);
  }
});

test('R17 撤回范围受限：未知/已撤回不能再撤回，误写未知值被拒绝', () => {
  const page = confirmedPage();
  const view = readPage(page);
  const w = changeRecord(view.record, view.seq, view.hash, intentFor(view, 'withdraw', 'Chat', ['due', 'reason'], 'evt-w'));
  assert.equal(w.facts.due.status, 'withdrawn');
  assert.equal(w.facts.due.value, '周一');
  const wPage = submit(page, intentFor(view, 'withdraw', 'Chat', ['due', 'reason'], 'evt-w')).page;
  const wView = readPage(wPage);
  assert.throws(() => changeRecord(wView.record, wView.seq, wView.hash, intentFor(wView, 'withdraw', 'Chat', ['due'], 'evt-w2')), /withdraw_scope/);
  const fresh = fixture();
  assert.throws(() => changeRecord(readPage(fresh).record, fresh.seq, fresh.hash, intentFor(readPage(fresh), 'withdraw', 'Chat', ['due'], 'evt-w3')), /withdraw_scope/);
  assert.throws(() => changeRecord(view.record, view.seq, view.hash, intentFor(view, 'confirm', 'Chat', { ...factsV1, batch: 'abc123xy' }, 'evt-b')), /invalid_value/);
});

test('R17 页面读回与写入内容一致，写入必须递增版本号和序列号', () => {
  const page = fixture();
  const r = submit(page, intentFor(readPage(page), 'confirm', 'Chat', factsV1, 'evt-1'));
  assert.equal(r.after.seq, 1);
  assert.equal(r.after.record.rev, 1);
  assert.equal(r.after.record.changeId, 'evt-1');
  assert.deepEqual(parseRecord(r.page.text), r.after.record);
  assert.throws(() => assertWritten({ ...r, after: { ...r.after, seq: 0 } }), /unexpected_change/);
});
