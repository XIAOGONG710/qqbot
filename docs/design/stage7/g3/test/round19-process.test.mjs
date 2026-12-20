import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { create, preview, settle, status, read, decide } from '../demo/round19/writer.mjs';
import { viewLog } from '../demo/round19/journal.mjs';
import { fixture, initial, proof, location, blank, v1 } from './round19-fixtures.mjs';

async function simultaneous(t, file, snapshot, requests) {
  const workers = await Promise.all(requests.map(async ({ ticket, task }) => {
    const child = fork(new URL('./round19-child.mjs', import.meta.url), [], { execArgv: [], windowsHide: true });
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
    const done = once(child, 'exit');
    const [value] = await once(child, 'message');
    assert.equal(value, 'ready');
    let outcome;
    child.once('message', msg => { outcome = msg; });
    return async () => {
      child.send({ file, task, ticket, snapshot });
      const [code, signal] = await done;
      assert.equal(signal, null);
      return { code, outcome };
    };
  }));
  return Promise.all(workers.map(start => start()));
}

function setup(t) {
  const file = location(t), config = fixture();
  create(file, config);
  const snapshot = config.snapshot;
  return { file, snapshot, ticket: preview(file, initial(), snapshot) };
}

test('R19 四个独立进程对两个不同候选各重放一次，最多一个能拿到发布补丁', async t => {
  const { file, snapshot, ticket } = setup(t);
  const msg = initial();
  msg.scope.turn = msg.message.turn = 'other';
  msg.message.text = msg.message.text.replace('周三', '周二');
  const competing = preview(file, msg, snapshot);
  const decisions = await simultaneous(t, file, snapshot,
    [ticket, competing, ticket, competing].map(ticket => ({ ticket, task: 'accept' })));
  assert.ok(decisions.every(x => x.code === 0));
  const accepted = decisions.filter(x => x.outcome.patch);
  assert.equal(accepted.length, 1);
  assert.equal(decisions.filter(x => x.outcome.code === 'stale').length, 1);
  assert.equal(decisions.filter(x => x.outcome.code === 'unknown_or_consumed').length, 2);
  const winner = accepted[0].outcome.id === ticket.id ? ticket : competing;
  assert.equal(status(file).pending, winner.id);
  assert.equal(accepted[0].outcome.patch.changes[0].replacements[0].new, winner.after);
  const results = await simultaneous(t, file, snapshot, [1, 2].map(() => ({ ticket: winner, task: 'settle' })));
  assert.equal(results.filter(x => x.outcome.verified).length, 1);
  assert.equal(results.filter(x => x.outcome.code === 'wrong_ticket').length, 1);
  assert.equal(status(file).revision, 1);
  assert.equal(status(file).published, 1);
  assert.equal(read(file, proof(snapshot, winner.after).snapshot).text, winner.after);
});

test('R19 在 SQLite 提交之前终止子进程，没有半条核准、外发内容或残留事务', async t => {
  const { file, snapshot, ticket } = setup(t);
  const before = viewLog(file);
  const [exit] = await simultaneous(t, file, snapshot, [{ ticket, task: 'before_commit' }]);
  assert.deepEqual(exit, { code: 81, outcome: undefined });
  assert.deepEqual(viewLog(file), before);
  assert.deepEqual(read(file, snapshot), { revision: 0, text: blank });
  assert.equal(status(file).pending, null);
  assert.equal(decide(file, { ticket, decision: 'decline' }), null);
});

test('R19 提交后但返回补丁前崩溃，重开冻结发布，不能为缺失回执补签或再发', async t => {
  const { file, snapshot, ticket } = setup(t);
  const [exit] = await simultaneous(t, file, snapshot, [{ ticket, task: 'after_commit' }]);
  assert.deepEqual(exit, { code: 82, outcome: undefined });
  assert.equal(status(file).pending, ticket.id);
  assert.equal(status(file).published, 0);
  assert.equal(status(file).revision, 1);
  assert.throws(() => read(file, snapshot), /unverified/);
  assert.throws(() => decide(file, { ticket, decision: 'accept' }, snapshot), /consumed/);
  const lookalike = proof(snapshot, v1);
  delete lookalike.receipt;
  assert.throws(() => settle(file, ticket.id, lookalike), /receipt/);
  assert.equal(status(file).published, 0);
});

test('R19 同一决定在拒绝落盘后跨进程重放，不会改写当前事实', async t => {
  const { file, snapshot, ticket } = setup(t);
  const [first] = await simultaneous(t, file, snapshot, [{ ticket, task: 'decline' }]);
  assert.equal(first.outcome.patch, null);
  const [second] = await simultaneous(t, file, snapshot, [{ ticket, task: 'accept' }]);
  assert.equal(second.outcome.code, 'unknown_or_consumed');
  assert.equal(status(file).declined, 1);
  assert.equal(status(file).revision, 0);
});
