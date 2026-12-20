import test from 'node:test';
import assert from 'node:assert/strict';
import { create, preview, decide, settle, status, read } from '../demo/round19/writer.mjs';
import { fixture, initial, proof, location, v1 } from './round19-fixtures.mjs';

test('R19 已有上升序号仍不能接受不确定回执或不同流的证据', t => {
  const file = location(t), config = fixture(), base = config.snapshot;
  create(file, config);
  const ticket = preview(file, initial(), base);
  decide(file, { ticket, decision: 'accept' }, base);
  for (const change of [
    p => { p.receipt.commit_status = 'unknown'; },
    p => { p.receipt.through_sequence = 2; },
    p => { p.receipt.operation_results[0].ignored_reason = 'block_deleted'; },
    p => { p.receipt.operation_results[0].status = 'rejected'; },
    p => { p.delta.stream_kind = 'scratch'; },
    p => { p.delta.resync_required = true; },
    p => { p.delta.changes[0].actor_summary.account_user_id = 'other'; },
    p => { p.delta.changes[0].actor_summary.account_user_id = null; },
    p => { p.delta.changed_blocks[0].markdown = '不是已核实的正文'; },
    p => { p.snapshot.page.content.blocks[2].markdown = v1.replace('周三', '周五'); },
    p => { p.snapshot.page.content.blocks[1].markdown = '附加修改'; },
    p => { p.snapshot.share.shares.push({}); },
  ]) {
    const evidence = proof(base, v1);
    change(evidence);
    assert.throws(() => settle(file, ticket.id, evidence));
    assert.equal(status(file).pending, ticket.id);
    assert.equal(status(file).published, 0);
  }
  const valid = proof(base, v1);
  delete valid.receipt.operation_results[0].status;
  settle(file, ticket.id, valid);
  assert.deepEqual(read(file, valid.snapshot), { revision: 1, text: v1 });
});

test('R19 即使版本和正文相同，回执附带的目标、流或调用标识也不能与原始变更相矛盾', t => {
  const file = location(t), config = fixture(), base = config.snapshot;
  create(file, config);
  const ticket = preview(file, initial(), base);
  decide(file, { ticket, decision: 'accept' }, base);
  const data = proof(base, v1);
  data.delta.changes[0].update_id = 'change-1';
  Object.assign(data.receipt, { page_id: config.pin.id, stream_kind: 'content',
    tool_call_id: 'call-1', update_id: 'change-1' });
  for (const key of ['page_id', 'stream_kind', 'tool_call_id', 'update_id']) {
    const changed = structuredClone(data);
    changed.receipt[key] = 'different';
    assert.throws(() => settle(file, ticket.id, changed), /receipt/);
    assert.equal(status(file).pending, ticket.id);
  }
  settle(file, ticket.id, data);
  assert.equal(status(file).published, 1);
});

test('R19 超过十五分钟或时钟回退，原票不可再使用', t => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  for (const jump of [900000, -1]) {
    const file = location(t), config = fixture();
    t.mock.timers.setTime(now);
    create(file, config);
    const ticket = preview(file, initial(), config.snapshot);
    t.mock.timers.setTime(now + jump);
    assert.throws(() => decide(file, { ticket, decision: 'accept' }, config.snapshot), /expired/);
    t.mock.timers.setTime(now + 1);
    assert.throws(() => decide(file, { ticket, decision: 'accept' }, config.snapshot), /consumed/);
    assert.equal(status(file).cancelled, 1);
    assert.equal(status(file).revision, 0);
  }
});
