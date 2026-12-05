// 离线对照：确认睡眠 → 现有恢复模型 → 感受估计 → 行动限制 → 调整一项可变的安排。
// node --test scripts/sim-body-afternoon-sleep-choice.test.mjs
// 合成参数只用于对照，不接生产，不读取真实角色资料，不生成聊天内容。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { INITIAL, advanceS, night, runDays } from './sim-body-sleep-phase.mjs';
import { senseBody } from './sim-body-sensation.mjs';
import { chooseAction, recordOutcome } from './sim-body-choice.mjs';

const START = 23;
const WAKE = 31; // 次日 07:00
const AFTERNOON = 38; // 次日 14:00
const CONFIRMED_NIGHTS = Object.freeze({
  full: Object.freeze({ asleepAt: 23, awakeAt: WAKE, source: 'synthetic-confirmed' }),
  short: Object.freeze({ asleepAt: 27, awakeAt: WAKE, source: 'synthetic-confirmed' }),
});
const OPTIONS = [
  { id: 'photo-full-route', label: '按原计划去公园拍照', requested: 0.90 },
  { id: 'photo-nearby', label: '改去楼下拍一小圈', requested: 0.45 },
];

function wakeReadout(observed) {
  if (observed?.source !== 'synthetic-confirmed'
      || !Number.isFinite(observed.asleepAt) || !Number.isFinite(observed.awakeAt)
      || observed.asleepAt < START || observed.awakeAt > AFTERNOON
      || observed.awakeAt <= observed.asleepAt) return null;
  const d = Math.floor(observed.asleepAt / 24);
  const episode = night(d, observed.asleepAt % 24, observed.awakeAt % 24);
  assert.equal(episode.wakeAt, observed.awakeAt, '两臂用同一个确认醒来时刻');
  const { state } = runDays([episode], { ...INITIAL, at: START });
  return {
    sleepHours: observed.awakeAt - observed.asleepAt,
    // 次日下午时刻相同；睡眠债按现有清醒分支推进。
    sleepDebt: advanceS(state.S, [{ from: observed.awakeAt, to: AFTERNOON, state: 'awake' }]),
    // 研究假设：上午活动相同且无新增恢复事实，以晨间剩余疲劳作为本次选择的合成输入。
    // 不把睡眠债本身偷换成疲劳，也不宣称有真实的下午疲劳标定。
    // 现有模型的 fatigue 在睡眠时增加，是恢复余额，不能按疲劳强度直接用。
    fatigueProxy: (1 - state.fatigue) * 100,
  };
}

function planAfternoon(readout, { useFatigue = true } = {}) {
  if (readout === null) {
    return { status: 'missing_input', selection: null, attempts: [], completedActions: [] };
  }
  const fatigue = useFatigue
    ? senseBody(null, { fatigue: readout.fatigueProxy }, 60).sensations.fatigue
    : null;
  // 有合成输入但未达到感受检出线，不把 unknown 放进选择器并扣成确定的限制。
  const sensations = fatigue && !fatigue.unknown ? { fatigue } : {};
  const attempts = [];
  for (const option of OPTIONS) {
    const decision = chooseAction({ request: option, sensations });
    attempts.push({ option, decision });
    if (decision.decision === 'accept') {
      return { status: 'planned', selection: option, attempts, completedActions: [] };
    }
  }
  return { status: 'deferred', selection: null, attempts, completedActions: [] };
}

test('同一下午安排、只改确认睡眠：够睡走原路线；睡少改就近', (t) => {
  const full = wakeReadout(CONFIRMED_NIGHTS.full);
  const short = wakeReadout(CONFIRMED_NIGHTS.short);
  assert.equal(full.sleepHours, 8);
  assert.equal(short.sleepHours, 4);
  assert.ok(short.sleepDebt > full.sleepDebt);
  assert.ok(short.fatigueProxy > full.fatigueProxy);
  const fullPlan = planAfternoon(full);
  const shortPlan = planAfternoon(short);
  assert.equal(fullPlan.selection?.id, OPTIONS[0].id);
  assert.equal(shortPlan.selection?.id, OPTIONS[1].id);
  const fullAttempt = fullPlan.attempts[0].decision;
  const shortAttempt = shortPlan.attempts[0].decision;
  assert.equal(shortAttempt.decision, 'reduce');
  assert.ok(shortAttempt.allowedIntensity < fullAttempt.allowedIntensity);
  t.diagnostic([['8 小时', full, fullPlan], ['4 小时', short, shortPlan]].map(([name, data, plan]) =>
    name + '：' + plan.selection.label + '（14:00 睡眠债 ' + data.sleepDebt.toFixed(3) + '）').join('；'));
});

test('拿掉疲劳输入，两天方案相同：区别不是写死在两条剧情里', () => {
  const full = planAfternoon(wakeReadout(CONFIRMED_NIGHTS.full), { useFatigue: false });
  const short = planAfternoon(wakeReadout(CONFIRMED_NIGHTS.short), { useFatigue: false });
  assert.deepEqual(full, short);
  assert.equal(full.selection?.id, OPTIONS[0].id);
});

test('缺少确认时不猜睡了几个小时，也不替她改安排', () => {
  for (const observed of [
    undefined, { ...CONFIRMED_NIGHTS.short, awakeAt: undefined },
    { ...CONFIRMED_NIGHTS.short, source: 'chat-message' },
    { ...CONFIRMED_NIGHTS.short, source: 'legacy-planned-wake' },
  ]) {
    assert.equal(wakeReadout(observed), null);
    assert.deepEqual(planAfternoon(wakeReadout(observed)), {
      status: 'missing_input', selection: null, attempts: [], completedActions: [],
    });
  }
});

test('改计划不等于做过；明确完成后才记账，重投不重复', () => {
  const plan = planAfternoon(wakeReadout(CONFIRMED_NIGHTS.short));
  const { decision } = plan.attempts.at(-1);
  assert.deepEqual(plan.completedActions, []);
  assert.equal(decision.ledger, undefined);
  const cancelled = recordOutcome(decision, { id: decision.requestId, completed: false });
  assert.deepEqual(cancelled.ledger.log, []);
  assert.equal(cancelled.ledger.spent, 0);
  const outcome = { id: decision.requestId, actualIntensity: plan.selection.requested, completed: true };
  const done = recordOutcome(decision, outcome);
  assert.equal(done.ledger.log.length, 1);
  const duplicate = recordOutcome(done, outcome);
  assert.equal(duplicate.lastFeedback.status, 'duplicate');
  assert.deepEqual(duplicate.ledger, done.ledger);
});
