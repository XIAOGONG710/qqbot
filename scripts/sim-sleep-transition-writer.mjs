// 新版唯一写者的离线原型。不会接收 QQ/DSH 消息、旧日程或旧账本，也没有生产入口。
// node --test scripts/sim-sleep-transition-writer.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { writeJsonAtomic } from '../packages/bot/src/memory/json-file.ts';

const SOURCE = 'local-simulated-life-executor';
const NEXT = Object.freeze({ 'sleep.started': 'asleep', 'sleep.ended': 'awake' });
const own = (object, key) => Object.hasOwn(object, key);
const validTime = at => Number.isSafeInteger(at) && at >= 0;
const validId = id => typeof id === 'string' && id.trim().length > 0;

function validFact(row) {
  return row && validId(row.id) && own(NEXT, row.kind) && validTime(row.at)
    && row.source === SOURCE && row.confirmed === true;
}

function validateSnapshot(snapshot) {
  if (snapshot?.version !== 1 || !validTime(snapshot.anchorAt)
      || !['awake', 'asleep'].includes(snapshot.anchorPhase) || !Array.isArray(snapshot.facts)) {
    throw new Error('无可恢复的睡醒快照');
  }
  let at = snapshot.anchorAt;
  let phase = snapshot.anchorPhase;
  const ids = new Set();
  for (const f of snapshot.facts) {
    if (!validFact(f) || f.at < at || (ids.size > 0 && f.at === at)
        || NEXT[f.kind] === phase || ids.has(f.id)) throw new Error('睡醒快照的事实不一致');
    at = f.at;
    phase = NEXT[f.kind];
    ids.add(f.id);
  }
  if (snapshot.at !== at || snapshot.phase !== phase) throw new Error('睡醒快照的状态与事实不一致');
  return snapshot;
}

export function freshSleepState(phase, at) {
  return validateSnapshot({ version: 1, anchorAt: at, anchorPhase: phase, at, phase, facts: [] });
}

// 只在离线实验中由模拟执行器调用。source 字段帮助检查误接线，不是身份认证。
// 单一同步调用者；persist 必须原子地保存整份快照。并发写锁不是这个原型的一部分。
export function createSleepTransitionWriter(initial, persist) {
  let state = structuredClone(validateSnapshot(initial));
  const noFact = status => ({ status, fact: null });
  return {
    view: () => structuredClone(state),
    commitExecution(receipt, clock) {
      if (receipt?.source !== SOURCE || receipt.status !== 'executed' || !validId(receipt.id)
          || !own(NEXT, receipt.kind) || !validTime(receipt.at)) return noFact('not_execution');
      if (clock?.trusted !== true || !validTime(clock.at)) return noFact('pending_time');
      if (receipt.at > clock.at) return noFact('future');
      const old = state.facts.find(f => f.id === receipt.id);
      if (old) return noFact(old.kind === receipt.kind && old.at === receipt.at ? 'duplicate' : 'conflict');
      if (receipt.at < state.at || (state.facts.length > 0 && receipt.at === state.at)) return noFact('needs_review');
      const phase = NEXT[receipt.kind];
      if (state.phase === phase) return noFact('no_transition');
      const fact = { id: receipt.id, kind: receipt.kind, at: receipt.at, source: SOURCE, confirmed: true };
      const next = { ...state, at: receipt.at, phase, facts: [...state.facts, fact] };
      // 持久化失败会抛出；没有更新内存，也不会返回确认事件。
      persist(structuredClone(next));
      state = next;
      return { status: 'committed', fact: { ...fact } };
    },
  };
}

if (import.meta.main) {
  const clock = { at: 2000, trusted: true };
  const start = { id: 'night-1/start', kind: 'sleep.started', at: 1000, source: SOURCE, status: 'executed' };
  const end = { id: 'night-1/end', kind: 'sleep.ended', at: 2000, source: SOURCE, status: 'executed' };
  const fresh = () => freshSleepState('awake', 1000);

  test('只有模拟生活执行器的已执行回执能提交；话语、日程、请求和坏时钟不能', () => {
    let writes = 0;
    const writer = createSleepTransitionWriter(fresh(), () => { writes++; });
    for (const input of [
      { ...start, source: 'legacy-queue' }, { ...start, source: 'assistant-message' },
      { ...start, status: 'scheduled' }, { ...start, status: 'requested' }, { ...start, status: 'failed' },
    ]) assert.deepEqual(writer.commitExecution(input, clock), { status: 'not_execution', fact: null });
    assert.equal(writer.commitExecution(start, { ...clock, trusted: false }).status, 'pending_time');
    assert.equal(writer.commitExecution({ ...start, at: 2001 }, clock).status, 'future');
    assert.equal(writes, 0);
    assert.deepEqual(writer.view(), fresh());
  });

  test('写盘失败不发布确认；同一回执重试成功才切换状态', () => {
    let allowWrite = false;
    const writer = createSleepTransitionWriter(fresh(), () => {
      if (!allowWrite) throw new Error('模拟写盘失败');
    });
    assert.throws(() => writer.commitExecution(start, clock), /模拟写盘失败/);
    assert.deepEqual(writer.view(), fresh());
    allowWrite = true;
    assert.equal(writer.commitExecution(start, clock).fact.confirmed, true);
    assert.equal(writer.view().phase, 'asleep');
  });

  test('重建写者从原子快照恢复；同一回执不重写，醒来需要自己的回执', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qqbot-offline-sleep-writer-'));
    const path = join(dir, 'state.json');
    const read = () => JSON.parse(readFileSync(path, 'utf8'));
    const write = state => writeJsonAtomic(path, state);
    try {
      const first = createSleepTransitionWriter(fresh(), write);
      const result = first.commitExecution(start, clock);
      assert.deepEqual(read(), first.view());
      const saved = readFileSync(path, 'utf8');
      const resumed = createSleepTransitionWriter(read(), write);
      assert.equal(resumed.view().phase, 'asleep');
      assert.deepEqual(resumed.commitExecution(start, clock), { status: 'duplicate', fact: null });
      assert.equal(resumed.commitExecution({ ...start, at: 1500 }, clock).status, 'conflict');
      assert.equal(resumed.commitExecution({ ...end, status: 'requested' }, clock).status, 'not_execution');
      assert.equal(readFileSync(path, 'utf8'), saved);
      assert.equal(result.fact.kind, 'sleep.started');
      assert.equal(resumed.commitExecution(end, clock).fact.kind, 'sleep.ended');
      assert.equal(read().phase, 'awake');
      assert.deepEqual(read().facts.map(x => x.id), [start.id, end.id]);
      assert.equal(resumed.commitExecution({ ...start, id: 'late', at: 1100 }, clock).status, 'needs_review');
      assert.throws(() => createSleepTransitionWriter({ ...read(), phase: 'asleep' }, write), /不一致/);
    } finally {
      rmSync(path, { force: true });
      rmdirSync(dir);
    }
  });
}
