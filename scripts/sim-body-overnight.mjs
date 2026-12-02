// 独立设计验算。只模拟睡眠债与事实日志。运行 node scripts/sim-body-overnight.mjs。
import assert from 'node:assert/strict';

const minuteMs = 60_000;
const at = (time) => Date.parse(`2026-12-02T${time}:00+08:00`);
const sleep = { kind: '入睡', at: at('00:40'), source: '合成生活模块确认' };
const wake = { kind: '醒来', at: at('07:32'), source: '合成生活模块确认' };
const initial = { settledAt: sleep.at, debt: 0.8, facts: [sleep] };
const restore = (checkpoint) => JSON.parse(JSON.stringify(checkpoint));
const near = (actual, expected) => assert.ok(
  Math.abs(actual - expected) < 1e-12, `预期 ${expected}，实际 ${actual}`,
);

const morning = settle(initial, at('07:30'));
near(morning.checkpoint.debt, 0.547291790500507);
assert.deepEqual(morning.checkpoint.facts, [sleep]);
assert.equal(morning.checkpoint.settledAt, at('07:30'));
assert.equal(morning.estimatedSleep, true);
report('正常过夜', morning);

for (const restartCheckpoint of [initial, settle(initial, at('03:10')).checkpoint]) {
  const resumed = settle(restore(restartCheckpoint), at('07:30'));
  near(resumed.checkpoint.debt, morning.checkpoint.debt);
  assert.equal(resumed.checkpoint.settledAt, morning.checkpoint.settledAt);
  assert.deepEqual(resumed.checkpoint.facts, morning.checkpoint.facts);
  report(`半夜重启（${restartCheckpoint.settledAt === initial.settledAt ? '早上补算' : '03:10 已结算'}）`, resumed);
}

const delivered = receive(initial, { kind: '收到消息', at: at('07:30') });
const requested = receive(delivered.checkpoint, { kind: '请求唤醒', at: at('07:32') });
near(delivered.checkpoint.debt, morning.checkpoint.debt);
assert.deepEqual(delivered.checkpoint.facts, [sleep]);
assert.deepEqual(requested.checkpoint.facts, [sleep]);
assert.equal(requested.estimatedSleep, true);
assert.deepEqual(delivered.unknown, ['实际醒来时间', '夜间是否醒过', '连续睡眠时长', '睡眠质量']);
report('只收到消息', delivered);

const awakened = receive(delivered.checkpoint, wake);
// 00:40 至 07:32 共 412 分钟，0.8 × exp(−412/1080)。
near(awakened.checkpoint.debt, 0.5462792250347522);
assert.equal(awakened.estimatedSleep, false);
assert.deepEqual(awakened.checkpoint.facts, [sleep, wake]);
const later = settle(awakened.checkpoint, at('07:33'));
near(later.checkpoint.debt, awakened.checkpoint.debt + (1 - awakened.checkpoint.debt) / 720);
assert.deepEqual(receive(later.checkpoint, wake).checkpoint, later.checkpoint);
report('确认唤醒后一分钟', later);

const saved = restore(settle(initial, at('03:10')).checkpoint);
for (const paused of [settle(saved, at('02:10')), settle(saved, at('07:30'), false)]) {
  assert.equal(paused.pending, true);
  assert.deepEqual(paused.checkpoint, saved);
  report('时钟回拨或时间不可信', paused);
  const recovered = settle(paused.checkpoint, at('07:30'));
  near(recovered.checkpoint.debt, morning.checkpoint.debt);
  assert.equal(recovered.pending, false);
  assert.deepEqual(recovered.checkpoint.facts, [sleep]);
  assert.deepEqual(settle(recovered.checkpoint, at('07:30')), recovered);
  report('时间重新确认可信后补算', recovered);
}

const lateWake = { ...wake, at: at('06:50') };
const timely = settle(receive(saved, lateWake).checkpoint, at('07:30'));
const corrected = receiveLateWake(morning.checkpoint, lateWake, [saved, morning.checkpoint]);
assert.deepEqual(corrected, timely);
assert.deepEqual(corrected.checkpoint.facts, [sleep, lateWake]);
assert.ok(corrected.checkpoint.debt > morning.checkpoint.debt);
assert.deepEqual(receiveLateWake(corrected.checkpoint, lateWake, []), corrected);
report('迟到醒来（从 03:10 回放）', corrected);

const deferred = receiveLateWake(morning.checkpoint, lateWake, [morning.checkpoint]);
assert.deepEqual(deferred.checkpoint, morning.checkpoint);
assert.deepEqual(deferred.pendingCorrection, lateWake);
assert.ok(!deferred.unknown.includes('实际醒来时间'));
assert.deepEqual(receiveLateWake(deferred.checkpoint, lateWake, []), deferred);
assert.deepEqual(receiveLateWake(deferred.checkpoint, deferred.pendingCorrection, [saved]), timely);
report('迟到醒来（缺少可用检查点）', deferred);

console.log('原五类场景及迟到醒来断言全部通过。');

// 可信度由场景注入。回拨后的恢复观测代表外部已确认整段时间差可信。
function settle(checkpoint, target, trusted = true) {
  const asleep = checkpoint.facts.at(-1).kind === '入睡';
  const unknown = ['夜间是否醒过', '连续睡眠时长', '睡眠质量'];
  if (asleep) unknown.unshift('实际醒来时间');

  if (!trusted || target < checkpoint.settledAt) {
    return { checkpoint, pending: true, estimatedSleep: asleep, unknown };
  }

  const minutes = (target - checkpoint.settledAt) / minuteMs;
  let debt = checkpoint.debt;
  if (asleep) {
    debt *= Math.exp(-minutes / (18 * 60));
  } else {
    // 按神经系统规格的清醒递推式，以分钟为步长演算。
    for (let remaining = minutes; remaining > 0; remaining -= 1) {
      debt += (1 - debt) * Math.min(remaining, 1) / (12 * 60);
    }
  }

  return {
    checkpoint: { ...checkpoint, settledAt: target, debt },
    pending: false,
    estimatedSleep: asleep,
    unknown,
  };
}

function receive(checkpoint, event) {
  if (event.kind !== '醒来') return settle(checkpoint, event.at);
  assert.ok(event.source, '醒来确认必须带来源');
  if (hasFact(checkpoint, event)) return settle(checkpoint, checkpoint.settledAt);

  const current = settle(checkpoint, event.at);
  if (current.pending) return current;
  return settle({
    ...current.checkpoint,
    facts: [...current.checkpoint.facts, event],
  }, event.at);
}

function hasFact(checkpoint, event) {
  return checkpoint.facts.some((fact) =>
    fact.kind === event.kind && fact.at === event.at && fact.source === event.source);
}

// 本场景只回放一条迟到事件。现有事实须全部包含在用于回放的检查点中。
function receiveLateWake(checkpoint, event, history) {
  assert.ok(event.kind === '醒来' && event.source && event.at < checkpoint.settledAt);
  const current = settle(checkpoint, checkpoint.settledAt);
  if (hasFact(checkpoint, event)) return current;

  const previous = history
    .filter((entry) => entry.settledAt <= event.at
      && entry.facts.length === checkpoint.facts.length
      && checkpoint.facts.every((fact) => hasFact(entry, fact)))
    .sort((left, right) => right.settledAt - left.settledAt)[0];
  if (!previous) {
    return {
      ...current,
      unknown: current.unknown.filter((field) => field !== '实际醒来时间'),
      pendingCorrection: event,
    };
  }

  const replayed = receive(previous, event);
  return settle(replayed.checkpoint, checkpoint.settledAt);
}

function report(name, result) {
  const time = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  const { checkpoint, pending, pendingCorrection, unknown } = result;
  const facts = checkpoint.facts.map((fact) => `${time.format(fact.at)} ${fact.kind}`);
  console.log(`${name} | 结算至 ${time.format(checkpoint.settledAt)} | S=${checkpoint.debt.toFixed(6)}`
    + ` | 已入账事实 ${facts.join('、')} | 未知 ${unknown.join('、')}${pending ? ' | 待补算' : ''}`
    + (pendingCorrection ? ` | 待校正：${time.format(pendingCorrection.at)} 已确认醒来，尚未入账` : ''));
}
