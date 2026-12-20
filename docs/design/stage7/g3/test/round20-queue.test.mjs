import test from 'node:test';
import assert from 'node:assert/strict';
import { initialize, reserve, confirm, state, stamp } from '../demo/round20/queue.mjs';
import { viewLog } from '../demo/round19/journal.mjs';
import { location } from './round19-fixtures.mjs';

const commit = n => (n + 32).toString(16).repeat(20);
const pin = n => stamp({ key: 'private-scope', page: 'private-project', sequence: 5 + n,
  ids: n ? ['first', 'second'] : ['first'], hashes: n ? ['stable', 'new-' + n] : ['stable'] });
const release = n => ({ data: { revision: n, round: 20, samples: [], instruction: 'unchanged' },
  checks: { commit: commit(n), passed: 12, failed: 0, skipped: 0 }, parent: commit(n - 1) });

test('R20 只在本机固定基线和摘要，三个版本各派发一次，同一已核实版本重跑无副作用', t => {
  const file = location(t);
  initialize(file, commit(0), pin(0));
  assert.throws(() => initialize(file, commit(0), pin(0)));
  assert.throws(() => reserve(file, release(2), pin(0)), /lineage/);
  for (const n of [1, 2, 3]) {
    const r = reserve(file, release(n), pin(n - 1));
    assert.equal(r.action, 'dispatch');
    assert.equal(r.revision, n);
    assert.ok(r.markdown.includes(commit(n).slice(0, 8)));
    if (n === 1) assert.equal(r.previous, null);
    else assert.ok(r.previous.includes(commit(n - 1).slice(0, 8)));
    assert.throws(() => reserve(file, release(n), pin(n - 1)), /pending/);
    assert.throws(() => confirm(file, 'other', pin(n)), /receipt/);
    assert.throws(() => confirm(file, r.id, pin(n - 1)), /receipt/);
    confirm(file, r.id, pin(n));
    assert.throws(() => confirm(file, r.id, pin(n)), /receipt/);
    const log = viewLog(file);
    assert.deepEqual(reserve(file, release(n), pin(n)), { action: 'unchanged', revision: n });
    assert.deepEqual(viewLog(file), log);
    assert.equal(state(file).revision, n);
  }
  assert.throws(() => reserve(file, release(1), pin(3)));
  assert.throws(() => reserve(file, release(4), pin(3)));
  assert.doesNotMatch(JSON.stringify(viewLog(file)), /private-scope|private-project|stable|new-3/);
});

test('R20 另一份手记、错版、变更后的同一提交与派发结果不明均不能覆盖旧稿', t => {
  const file = location(t);
  initialize(file, commit(0), pin(0));
  assert.throws(() => reserve(file, release(1), pin(1)), /drift/);
  const changed = release(1);
  changed.checks.failed = 1;
  assert.throws(() => reserve(file, changed, pin(0)));
  const r = reserve(file, release(1), pin(0));
  assert.throws(() => reserve(file, release(2), pin(1)), /pending/);
  assert.equal(state(file).pending, r.id);
  assert.equal(state(file).revision, 0);
  confirm(file, r.id, pin(1));
  const altered = release(1);
  altered.checks.passed++;
  assert.throws(() => reserve(file, altered, pin(1)), /different/);
  assert.throws(() => reserve(file, release(2), pin(0)), /drift/);
  const wrong = release(2);
  wrong.parent = commit(0);
  assert.throws(() => reserve(file, wrong, pin(1)), /lineage/);
  assert.equal(state(file).pending, null);
});
