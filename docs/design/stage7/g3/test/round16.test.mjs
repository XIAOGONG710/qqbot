import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decode, encode, labelled, plan, reconcile } from '../demo/round16/state.mjs';
import { apply, facts, fixture, propose, read, run } from '../demo/round16/run.mjs';

function setup() {
  const db = fixture(), before = read(db), intent = propose(before, 'Chat', 'confirm', facts);
  const request = plan(before, intent);
  const delta = apply(db, request, 'one');
  return { db, before, intent, request, delta, after: read(db) };
}

test('R16 更正、假设、重复与撤回，另一入口只读', () => {
  const log = run();
  assert.deepEqual(log.map(x => x.rev), [1, 2, 2, 2, 3, 3]);
  assert.equal(log.at(-1).due, '未定');
  assert.deepEqual(log.map(x => x.effect), ['confirmed','confirmed','unchanged','unchanged','confirmed','unchanged']);
});

test('R16 版号和批次在展示行中分别带标签，禁止额外字段', () => {
  const row = encode(setup().after);
  assert.match(labelled(row), /版号：1｜.*批次号：ABC123XY$/);
  assert.throws(() => decode(row + '｜正文'));
  assert.throws(() => encode({ ...setup().after, facts: { ...facts, raw: 'x' } }));
});

test('R16 两个旧窗口竞争时不覆盖赢家，旧请求不可重复执行', () => {
  const { db, after, intent, request } = setup();
  assert.throws(() => plan(after, intent), /stale/);
  assert.throws(() => apply(db, request, 'two'), /conflict/);
  assert.deepEqual(read(db), after);
  for (const kind of ['private','quoted','opt_out','tentative','read']) assert.equal(plan(after, { kind }), null);
  assert.throws(() => plan(after, propose(after, 'Chat', 'withdraw', { ...facts, due:'未定', reason:'未定', next:'其他' })));
});

test('R16 共享状态不明、同名换页、版本落后或指定块变化拒绝写入', () => {
  for (const f of [x => { x.sharing.inherited_access.complete = false; },
    x => x.sharing.shares.push({}), x => x.page.metadata.current_sequence++,
    x => { x.page.content.page_id = 'wrong'; }, x => { x.page.content.blocks[1].id = 'other'; }]) {
    const db = fixture(); f(db); assert.throws(() => read(db));
  }
});

test('R16 审批没完成、来源不可用与历史压缩分别判定', () => {
  const { before, after, intent, delta } = setup();
  const d = apply(fixture(), null);
  assert.equal(reconcile(before, before, intent, d).effect, 'not_observed');
  assert.throws(() => reconcile(before, after, intent, delta, 'two'), /other_actor/);
  delta.changes[0].actor_summary.conversation_id = 'unavailable';
  assert.deepEqual(reconcile(before, after, intent, delta, 'one'), {effect:'confirmed', attributed:false});
  assert.throws(() => reconcile(before, after, intent, { ...delta, resync_required:true }), /history_gap/);
  delta.changes.push(delta.changes[0]);
  assert.throws(() => reconcile(before, after, intent, delta), /ambiguous_write/);
});
