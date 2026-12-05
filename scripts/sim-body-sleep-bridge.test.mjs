// 离线迁移样本：只用合成输入。node --test scripts/sim-body-sleep-bridge.test.mjs
// 不导入 QQ 运行时，不读角色资料，不写任何运行数据。睡眠债复用现有身体模型。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { advanceS } from './sim-body-sleep-phase.mjs';

const MINUTE = 60_000;
const clock = (time) => Date.parse('2026-12-02T' + time + ':00+08:00');
const SOURCE = 'synthetic-life-observer';
const SLEEP = Object.freeze({
  source: SOURCE, id: 'sleep-1', kind: 'sleep.started', confirmed: true, at: clock('00:40'),
});
const WAKE = Object.freeze({
  source: SOURCE, id: 'wake-1', kind: 'sleep.ended', confirmed: true, at: clock('07:32'),
});
const initial = () => ({ settledAt: clock('00:40'), phase: 'awake', S: 0.8, facts: [] });

function assertMinute(at) {
  if (!Number.isSafeInteger(at) || at % MINUTE !== 0) {
    throw new RangeError('本样本仅接收对齐到整分钟的时间戳');
  }
}

function advance(state, to, trusted) {
  assertMinute(to);
  if (trusted !== true || to < state.settledAt) {
    return { state, settlement: 'pending_time' };
  }
  if (to === state.settledAt) return { state, settlement: 'settled' };
  const minutes = (to - state.settledAt) / MINUTE;
  const S = advanceS(state.S, [{ from: 0, to: minutes / 60, state: state.phase }]);
  return { state: { ...state, settledAt: to, S }, settlement: 'settled' };
}

// 这是合成来源的显式白名单，不是线上鉴权。拒绝从旧计划、文本或唤醒请求推断睡醒事实。
function admit(state, input, { observedAt, trusted }) {
  if (input.source !== SOURCE || input.confirmed !== true
      || !['sleep.started', 'sleep.ended'].includes(input.kind)) {
    return { state, admission: 'not_confirmation' };
  }
  if (typeof input.id !== 'string' || !input.id.trim()) throw new TypeError('确认事实需要稳定 ID');
  assertMinute(input.at);
  assertMinute(observedAt);
  if (trusted !== true || observedAt < state.settledAt) return { state, admission: 'pending_time' };
  if (input.at > observedAt) return { state, admission: 'future' };
  const fact = { source: input.source, id: input.id, kind: input.kind, at: input.at };
  const previous = state.facts.find(item => item.source === fact.source && item.id === fact.id);
  if (previous) {
    if (previous.kind !== fact.kind || previous.at !== fact.at) {
      return { state, admission: 'id_conflict' };
    }
    return { state, admission: 'duplicate' };
  }
  // 这里只声明需要回放。带检查点的迟到回放由更完整的身体模拟覆盖，不在这个接线样本复制。
  if (fact.at < state.settledAt) return { state, admission: 'needs_replay' };
  const phase = fact.kind === 'sleep.started' ? 'sleep' : 'awake';
  if (phase === state.phase) return { state, admission: 'no_transition' };
  const settled = advance(state, fact.at, true).state;
  return { state: { ...settled, phase, facts: [...settled.facts, fact] }, admission: 'accepted' };
}

const observe = (state, at, trusted = true) => {
  const result = advance(state, at, trusted);
  return {
    ...result,
    // 读数沿最后确认状态推演；只知道入睡时，不把假定的持续睡眠当成确认事实。
    estimate: result.state.phase === 'sleep' ? 'assuming_continued_sleep' : 'assuming_continued_wake',
    lastConfirmed: result.state.facts.at(-1) ?? null,
  };
};
const admitAt = (state, fact, observedAt = fact.at, trusted = true) =>
  admit(state, fact, { observedAt, trusted });
function asleep() {
  const result = admitAt(initial(), SLEEP);
  assert.equal(result.admission, 'accepted');
  return result.state;
}

if (process.argv[2] === '--resume-fixture') {
  const { checkpoint, to } = JSON.parse(readFileSync(0, 'utf8'));
  assert.equal(checkpoint.facts[0].source, SOURCE);
  process.stdout.write(JSON.stringify(observe(checkpoint, to)));
} else {
  test('只有明确的合成确认能让身体进入睡眠；旧计划到期也不算', () => {
    const base = initial();
    const inputs = [
      { ...SLEEP, source: 'legacy-action-queue', result: 'succeeded' },
      { ...SLEEP, source: 'legacy-life-ledger', result: 'succeeded' },
      { ...SLEEP, confirmed: false },
      { ...SLEEP, kind: 'wake.requested' },
      { ...SLEEP, kind: 'chat.received' },
    ];
    for (const input of inputs) assert.deepEqual(admitAt(base, input), { state: base, admission: 'not_confirmation' });
    assert.equal(asleep().phase, 'sleep');
    assert.equal(asleep().facts.length, 1);
    assert.equal(admitAt(base, WAKE, clock('07:30')).admission, 'future');
  });

  test('07:30 有没有消息，读数和已确认事实都一样；实际何时醒来未知', () => {
    const sleeping = asleep();
    const to = clock('07:30');
    const silent = observe(sleeping, to);
    const msg = admitAt(sleeping, { ...WAKE, kind: 'chat.received', at: to });
    assert.equal(msg.admission, 'not_confirmation');
    assert.deepEqual(observe(msg.state, to), silent);
    assert.deepEqual(observe(silent.state, to), silent, '同一时刻重复读取不会新增事实');
    assert.ok(Math.abs(silent.state.S - 0.547291790500507) < 1e-12);
    assert.equal(silent.estimate, 'assuming_continued_sleep');
    assert.equal(silent.lastConfirmed.kind, 'sleep.started');
    assert.equal(silent.state.facts.length, 1);
  });

  test('03:10 的检查点交给全新 Node 进程，结果与连续过夜一致', () => {
    const sleeping = asleep();
    const to = clock('07:30');
    const checkpoint = observe(sleeping, clock('03:10')).state;
    const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--resume-fixture'], {
      input: JSON.stringify({ checkpoint, to }), encoding: 'utf8', timeout: 10_000,
    });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
    assert.deepEqual(JSON.parse(child.stdout), observe(sleeping, to));
  });

  test('唤醒请求不切分支；确认醒来只记一次，ID 冲突不能覆盖', () => {
    const sleeping = asleep();
    const request = admitAt(sleeping, { ...WAKE, kind: 'wake.requested' });
    assert.deepEqual(request, { state: sleeping, admission: 'not_confirmation' });
    const { state: awake, admission } = admitAt(sleeping, WAKE);
    assert.equal(admission, 'accepted');
    assert.equal(awake.phase, 'awake');
    assert.equal(awake.facts.length, 2);
    assert.ok(observe(awake, clock('07:33')).state.S > awake.S);
    assert.deepEqual(admitAt(awake, WAKE), { state: awake, admission: 'duplicate' });
    assert.deepEqual(admitAt(awake, { ...WAKE, at: clock('07:33') }), { state: awake, admission: 'id_conflict' });
  });

  test('重启后时间不可信则冻结；迟到的确认不覆盖已结算状态', () => {
    const checkpoint = observe(asleep(), clock('03:10')).state;
    assert.equal(observe(checkpoint, clock('07:30'), false).settlement, 'pending_time');
    assert.deepEqual(observe(checkpoint, clock('07:30'), false).state, checkpoint);
    assert.deepEqual(observe(checkpoint, clock('02:10')).state, checkpoint);
    assert.deepEqual(admitAt(checkpoint, WAKE, WAKE.at, false), { state: checkpoint, admission: 'pending_time' });
    const morning = observe(checkpoint, clock('07:30')).state;
    assert.deepEqual(admitAt(morning, { ...WAKE, at: clock('06:50') }, clock('07:30')),
      { state: morning, admission: 'needs_replay' });
  });
}
