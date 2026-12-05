// 离线迁移接线：旧账本用项目现有的磁盘格式和读写器；数据全部是合成的。
// 运行 node --test scripts/sim-legacy-sleep-import.test.mjs；不接受外部路径，不读线上目录。
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readLifeEvents, writeLifeEvents } from '../packages/bot/src/world/life-events.ts';
import { advanceS } from './sim-body-sleep-phase.mjs';

const VERIFIED_SOURCE = 'synthetic-independent-observer';
const stamp = (day, hhmm) => '2026-12-0' + day + 'T' + hhmm + ':00+08:00';
const legacy = (id, kind, source, result, startedAt, endedAt) => ({
  id, kind, source, result, startedAt, endedAt, day: '2026-12-02', actor: 'linmengyao',
  subject: '不应进入新系统的原始文本', contact: 1234, episode: 'private-fixture',
});
const scheduled = legacy('planned-sleep', 'sleep', 'simulation', 'succeeded', stamp(1, '23:00'), stamp(2, '07:00'));
const reported = legacy('chat-sleep', 'sleep', 'conversation', 'succeeded', stamp(1, '23:00'), stamp(2, '07:00'));
const imported = legacy('imported-sleep', 'sleep', 'external', 'succeeded', stamp(2, '03:00'), stamp(2, '07:00'));
const failed = legacy('failed-sleep', 'sleep', 'external', 'failed', stamp(2, '03:00'), stamp(2, '07:00'));
const interrupted = legacy('interrupted-sleep', 'sleep', 'external', 'interrupted', stamp(2, '03:00'), stamp(2, '07:00'));
const readBook = legacy('read-book', 'read_book', 'simulation', 'succeeded', stamp(2, '10:00'), stamp(2, '10:30'));

function withLedger(events, check) {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-synthetic-sleep-ledger-'));
  const path = join(dir, 'events.json');
  try {
    writeLifeEvents(path, events);
    const before = readFileSync(path);
    const rows = readLifeEvents(path, assert.fail);
    check(rows);
    assert.deepEqual(readFileSync(path), before, '试迁不能写回旧账');
  } finally {
    rmSync(path, { force: true });
    rmdirSync(dir);
  }
}

const ENDPOINTS = Object.freeze([
  ['sleep.started', 'startedAt'], ['sleep.ended', 'endedAt'],
]);
const MINUTE = 60_000;

// 合成旁证必须与同一旧行、同一端点、同一时刻匹配。真实旁证的授权/签验不在本样本。
function projectSleep(rows, confirmations, asOf) {
  assert.ok(Number.isFinite(asOf), '必须有可信的观察截止时刻');
  const facts = [];
  const counts = { missing_confirmation: 0, not_completed: 0, unsupported: 0 };
  for (const row of rows) {
    if (row.kind !== 'sleep') { counts.unsupported++; continue; }
    if (row.result !== 'succeeded') { counts.not_completed++; continue; }
    for (const [kind, field] of ENDPOINTS) {
      const at = Date.parse(row[field]);
      if (at > asOf) continue;
      const found = confirmations.some(proof => proof.source === VERIFIED_SOURCE && proof.confirmed === true
        && proof.legacyId === row.id && proof.kind === kind && proof.at === at
        && Number.isFinite(proof.observedAt) && proof.observedAt >= at && proof.observedAt <= asOf);
      if (!found) { counts.missing_confirmation++; continue; }
      facts.push({ id: JSON.stringify([row.id, kind]), kind, source: VERIFIED_SOURCE, at, confirmed: true });
    }
  }
  facts.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
  return { facts, counts };
}

function estimateNight(facts) {
  // 只消费一对已确认边界；没有确认醒来就不给一晚睡了多久的数字。
  if (facts.length !== 2 || facts[0].kind !== 'sleep.started' || facts[1].kind !== 'sleep.ended') return null;
  const [start, end] = facts.map(f => f.at);
  if (start >= end || start % MINUTE !== 0 || end % MINUTE !== 0) return null;
  if (JSON.parse(facts[0].id)[0] !== JSON.parse(facts[1].id)[0]) return null;
  const hours = (end - start) / (60 * MINUTE);
  return { hours, debtAtWake: advanceS(0.8, [{ from: 0, to: hours, state: 'sleep' }]) };
}

function proof(row, kind, field, extra = {}) {
  const at = Date.parse(row[field]);
  return { legacyId: row.id, kind, at, observedAt: at, source: VERIFIED_SOURCE, confirmed: true, ...extra };
}

const START = proof(imported, 'sleep.started', 'startedAt');
const WAKE = proof(imported, 'sleep.ended', 'endedAt');
const MORNING = Date.parse(stamp(2, '08:00'));

test('实际账本格式往返：simulation、conversation 或 external 加 succeeded 均不等于有确认', () => {
  withLedger([scheduled, reported, imported, failed, interrupted, readBook], rows => {
    const result = projectSleep(rows, [proof(failed, 'sleep.started', 'startedAt')], MORNING);
    assert.deepEqual(result, { facts: [], counts: { missing_confirmation: 6, not_completed: 2, unsupported: 1 } });
    assert.equal(estimateNight(result.facts), null);
  });
});

test('一条确认入睡不能自带醒来；增加匹配醒来旁证后才给模型结算', (t) => {
  withLedger([scheduled, imported], rows => {
    const partial = projectSleep(rows, [START, START], MORNING);
    assert.deepEqual(partial.facts.map(f => f.kind), ['sleep.started']);
    assert.equal(estimateNight(partial.facts), null);
    const complete = projectSleep(rows, [WAKE, START, WAKE], MORNING);
    assert.deepEqual(complete.facts.map(f => f.kind), ['sleep.started', 'sleep.ended']);
    assert.ok(complete.facts.every(f => Object.keys(f).sort().join(',') === 'at,confirmed,id,kind,source'));
    const result = estimateNight(complete.facts);
    assert.equal(result.hours, 4);
    assert.ok(result.debtAtWake < 0.8);
    t.diagnostic('旧账保留原样；新身体只收到两条旁证确认，结算 4 小时。');
  });
});

test('错行、错时刻、未确认或晚到的旁证不能提前填出醒来事实', () => {
  withLedger([imported], rows => {
    for (const bad of [
      { ...WAKE, legacyId: 'other' }, { ...WAKE, at: WAKE.at + MINUTE },
      { ...WAKE, confirmed: false }, { ...WAKE, source: 'chat' },
      { ...WAKE, observedAt: WAKE.at - MINUTE }, { ...WAKE, observedAt: MORNING + MINUTE },
    ]) {
      const result = projectSleep(rows, [START, bad], MORNING);
      assert.equal(result.facts.length, 1);
      assert.equal(estimateNight(result.facts), null);
    }
  });
});
