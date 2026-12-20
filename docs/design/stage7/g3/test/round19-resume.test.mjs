import test from 'node:test';
import assert from 'node:assert/strict';
import { create, preview, recheck, decide, status } from '../demo/round19/writer.mjs';
import { fixture, initial, location, v1 } from './round19-fixtures.mjs';

test('R19 控制端中断后只重建未处理过的同一预览，不产生批准、不触发派发、旧票终止', t => {
  const file = location(t), config = fixture(), base = config.snapshot;
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  create(file, config);
  const old = preview(file, initial(), base);
  assert.throws(() => recheck(file, old, initial(), base), /not_expired/);
  t.mock.timers.tick(900001);
  const changed = initial();
  changed.message.text = changed.message.text.replace('周三', '周五');
  assert.throws(() => recheck(file, old, changed, base));
  const other = structuredClone(base);
  other.page.content.blocks[1].hash = 'newer';
  assert.throws(() => recheck(file, old, initial(), other), /quarantine/);
  assert.throws(() => recheck(file, { ...old, before: '改过' }, initial(), base));
  const current = recheck(file, old, initial(), base);
  assert.notEqual(current.id, old.id);
  assert.equal(current.after, v1);
  assert.deepEqual({ ...current, id: old.id, expires: old.expires }, old);
  assert.equal(status(file).pending, null);
  assert.equal(status(file).revision, 0);
  assert.throws(() => decide(file, { ticket: old, decision: 'accept' }, base), /consumed/);
  assert.throws(() => recheck(file, old, initial(), base), /consumed/);
  decide(file, { ticket: current, decision: 'decline' });
  t.mock.timers.tick(900001);
  assert.throws(() => recheck(file, current, initial(), base), /consumed/);
  assert.equal(status(file).revision, 0);
});

test('R19 已派发但没有回执的预览不能重新生成，旧许可绝不能再次发出补丁', t => {
  const file = location(t), config = fixture(), base = config.snapshot;
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  create(file, config);
  const ticket = preview(file, initial(), base);
  decide(file, { ticket, decision: 'accept' }, base);
  t.mock.timers.tick(3600000);
  assert.throws(() => recheck(file, ticket, initial(), base), /consumed|unverified/);
  assert.equal(status(file).pending, ticket.id);
});
