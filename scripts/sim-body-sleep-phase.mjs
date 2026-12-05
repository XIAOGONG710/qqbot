// 独立模拟：昼夜相位、睡眠债与分期恢复（第 8 项，合成输入，未接线上）。
// 合同见 docs/ai拟人化/身体框架/神经系统/02-运作规格.md 第十二节。
// 全部系数为【设计假设】合成值，无实测/临床含义；不宣称生产、闭环或全天跨系统事务。
// 分期只作合成轨迹、不进事实日志；S 按清醒/睡眠总时长结算；体温/胃口/醒转各自读输入。
// 回归基线：scripts/sim-body-overnight.mjs（本脚本不复制它的睡眠回放测试）。
// 跑法：node scripts/sim-body-sleep-phase.mjs
import assert from 'node:assert/strict';

// 【设计假设】合成系数：无实测/临床含义，控制尽量简单。
const TAU_UP_H = 12, TAU_DOWN_H = 18;      // 睡眠债：清醒上升/睡眠消解（沿用第四节）
const RECOVER_PER_HOUR = 0.12;             // 睡眠段每小时恢复余额
const POST_WAKE_WEIGHT = 0.6;              // 每过一次短醒，下一段权重
const AWAKE_DRAIN_PER_HOUR = 0.04;         // 清醒期疲劳余额缓慢流失
const DELAY_PER_HOUR = 0.3;                // 晚于 01:00 入睡的相位后移
const LIGHT_ADVANCE = 0.5;                 // 晨光每小时的相位提前
const MEAL_ADVANCE = 0.1;                  // 醒后 2 h 内用餐的弱校时
const FREERUN_DRIFT = 0.2;                 // 无晨光的自由运转慢漂
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const near = (a, b, msg, tol = 1e-9) => assert.ok(Math.abs(a - b) < tol, `${msg}: ${a} vs ${b}`);
export const INITIAL = Object.freeze({ phaseOffset: 0, S: 0.8, fatigue: 0.3, factLog: [] });

// ===========================================================================
// 红灯：断言先于实现（下列函数为函数声明，可提前调用）
// ===========================================================================

// ===========================================================================
// 实现：合成模型，各路只按自己规则推进，不互相冒充
// ===========================================================================

function nightHour(h) { return h >= 12 ? h - 24 : h; } // 23:00→−1，02:00→2

// 一条夜间事件：bedAt/wakeAt 为绝对小时（跨零点用次日 >24 表示）。
export function night(day, bedHour, wakeHour, opts = {}) {
  const bedAt = day * 24 + bedHour;
  const wakeAt = day * 24 + wakeHour + (wakeHour < bedHour ? 24 : 0);
  const { mealAfterWakeMin = null, nightWakes = [], ...rest } = opts;
  return {
    bedAt, wakeAt, nightWakes,
    lightMin: 0,
    mealHours: mealAfterWakeMin == null ? [] : [wakeAt + mealAfterWakeMin / 60],
    coreTemp: 37.0, appetite: 50, wakeFeel: '一般',
    ...rest,
  };
}

function delayedSchedule() {
  return Array.from({ length: 4 }, (_, d) => night(d, 2, 10)); // 02:00→10:00，无晨光
}
function recoverySchedule() {
  return [
    night(4, 2, 7, { lightMin: 60, mealAfterWakeMin: 30 }),
    night(5, 1, 7, { lightMin: 60, mealAfterWakeMin: 30 }),
    night(6, 0, 7, { lightMin: 60, mealAfterWakeMin: 30 }),
    night(6, 23, 7, { lightMin: 60, mealAfterWakeMin: 30 }),
  ];
}
function sameBedSchedule(lightMin) {
  return Array.from({ length: 4 }, (_, d) => night(d, 23, 7, {
    lightMin, mealAfterWakeMin: lightMin ? 30 : null,
  }));
}

// 按确认短醒时刻分段：睡眠/清醒交替。
function segmentsOf(ep) {
  const segs = [];
  let cursor = ep.bedAt;
  for (const w of [...ep.nightWakes].sort((a, b) => a.at - b.at)) {
    segs.push({ from: cursor, to: w.at, state: 'sleep' });
    const end = w.at + w.durationMin / 60;
    segs.push({ from: w.at, to: end, state: 'awake' });
    cursor = end;
  }
  segs.push({ from: cursor, to: ep.wakeAt, state: 'sleep' });
  return segs;
}

// S 按清醒/睡眠总时长推进（与第四节同式，逐分钟）。分期不改 S。
// Fractional continuation of the existing one-minute recurrence, with the
// same unit-step quality adjustment. Does not alter sleep staging or constants.
export function advanceDebtMinutes(s, minutes, asleep, qualityPenalty = 0) {
  if (minutes === 0) return s;
  if (!asleep) return 1 - (1 - s) * (1 - 1 / (TAU_UP_H * 60)) ** minutes;
  const factor = 1 + Math.expm1(-1 / (TAU_DOWN_H * 60)) * (1 - qualityPenalty);
  return s * factor ** minutes;
}

export function advanceS(S, segs) {
  let s = S;
  for (const seg of segs) {
    const minutes = Math.round((seg.to - seg.from) * 60);
    for (let m = 0; m < minutes; m++) {
      if (seg.state === 'sleep') s *= Math.exp(-1 / (TAU_DOWN_H * 60));
      else s += (1 - s) / (TAU_UP_H * 60);
    }
  }
  return s;
}

// 疲劳恢复按分期合成轨迹：首段权重 1，每次短醒后下一段 ×0.6。
function recoveryOf(segs) {
  let weight = 1, recovered = 0;
  for (const seg of segs) {
    if (seg.state === 'awake') { weight *= POST_WAKE_WEIGHT; continue; }
    recovered += (seg.to - seg.from) * RECOVER_PER_HOUR * weight;
  }
  return recovered;
}

// 相位按当日输入在醒来时结算；入睡钟点折算成夜间钟点。
function phaseStep(offset, ep) {
  const bedClock = ((ep.bedAt % 24) + 24) % 24;
  const delay = DELAY_PER_HOUR * Math.max(0, nightHour(bedClock) - 1);
  const light = LIGHT_ADVANCE * (ep.lightMin / 60);
  const meal = ep.mealHours.some((h) => h - ep.wakeAt <= 2) ? MEAL_ADVANCE : 0;
  const drift = ep.lightMin === 0 ? FREERUN_DRIFT : 0;
  return clamp(offset + delay - light - meal + drift, -3, 6);
}

export function runDays(schedule, initial = INITIAL) {
  let state = { ...initial, factLog: [...initial.factLog] };
  const days = [];
  for (const ep of schedule) {
    const segs = segmentsOf(ep);
    const nightWakeH = ep.nightWakes.reduce((s, w) => s + w.durationMin / 60, 0);
    const spanH = ep.wakeAt - ep.bedAt;
    const sleepH = spanH - nightWakeH;
    const awakeFrom = state.at ?? ep.bedAt;
    assert.ok(ep.bedAt >= awakeFrom, '入睡不能早于上一次结算时刻');
    const gap = { from: awakeFrom, to: ep.bedAt, state: 'awake' };
    const S = advanceS(state.S, [gap, ...segs]);
    const recovered = recoveryOf(segs);
    const beforeSleep = Math.max(0, state.fatigue - AWAKE_DRAIN_PER_HOUR * (ep.bedAt - awakeFrom));
    const fatigue = clamp(beforeSleep + recovered - AWAKE_DRAIN_PER_HOUR * nightWakeH, 0, 1);
    const morningOffset = state.phaseOffset;
    const phaseOffset = phaseStep(morningOffset, ep);
    const wakeHour = ep.wakeAt % 24;
    const thermalMinimumAt = (4.5 + morningOffset + 24) % 24;
    const appetiteWindowAt = (8 + morningOffset + 24) % 24;
    const clearance = 70 - 40 * S
      - 10 * Math.cos((wakeHour - thermalMinimumAt) * 2 * Math.PI / 24);
    const factLog = [
      ...state.factLog,
      { kind: '入睡', at: ep.bedAt },
      ...ep.nightWakes.map((w) => ({ kind: '短醒', at: w.at })),
      { kind: '醒来', at: ep.wakeAt },
    ];
    state = { S, fatigue, phaseOffset, factLog, at: ep.wakeAt };
    days.push({
      bedAt: ep.bedAt, wakeAt: ep.wakeAt, sleepH,
      S, fatigue, phaseOffset, recovered,
      readings: {
        coreTemperature: ep.coreTemp, appetite: ep.appetite, wakeFeel: ep.wakeFeel,
        thermalMinimumAt, appetiteWindowAt, wakeClearance: clamp(clearance, 0, 100),
      },
      staging: segs.map(({ from, to, state: st }) => ({ from, to, state: st })),
    });
  }
  return { days, state };
}

export function simulateMeta() {
  return {
    integration: '待联验', production: false, closedLoop: false, allDayCrossSystem: false,
    regression: 'scripts/sim-body-overnight.mjs',
  };
}

if (import.meta.main) {


// 1. 晚睡晚起 8 h 仍使相位后移；恢复早起第一天有额外债，持续晨光/用餐分几天对齐。
const delayed = runDays(delayedSchedule());
assert.equal(delayed.days.length, 4);
for (const d of delayed.days) near(d.sleepH, 8, '晚睡晚起每天睡满 8 h');
near(delayed.days[3].phaseOffset, 2.0, '8 h 睡眠仍使相位后移 +2.0 h');
assert.ok(delayed.days.every((d, i, a) => i === 0 || d.phaseOffset > a[i - 1].phaseOffset),
  '相位逐天后移');
assert.ok(delayed.state.S > 0 && delayed.state.S < 0.8, '8 h 睡眠后的晨起债下降但不清零');

const recovered = runDays(recoverySchedule(), delayed.state);
assert.ok(recovered.state.factLog.every((event, i, events) => !i || event.at >= events[i - 1].at),
  '两段连续作息的事实时刻不能重新从第零天开始');
assert.equal(recovered.days.length, 4);
near(recovered.days[0].sleepH, 5, '恢复早起第一天只睡 5 h');
assert.ok(recovered.days[0].S > delayed.state.S, '第一天有额外睡眠债');
for (let i = 1; i < recovered.days.length; i++) {
  assert.ok(recovered.days[i].S < recovered.days[i - 1].S, '债随后逐日下降');
}
assert.ok(recovered.days.every((d, i, a) => i === 0 || d.phaseOffset < a[i - 1].phaseOffset),
  '相位逐日提前');
assert.ok(Math.abs(recovered.state.phaseOffset) < 0.5, '几天后相位回到 0 附近');
near(recovered.days.at(-1).sleepH, 8, '最后回到 8 h 睡眠');
console.log('[测试1] 晚睡晚起相位后移 + 早起首日额外债 + 晨光用餐分几天对齐：通过');

// 2. 断晨光对照：同睡眠时长相位不同；同相位睡眠时长不同。
const lit = runDays(sameBedSchedule(60));
const dark = runDays(sameBedSchedule(0));
for (let i = 0; i < 4; i++) {
  near(lit.days[i].sleepH, 8, '有晨光组每天 8 h');
  near(dark.days[i].sleepH, 8, '断晨光组每天 8 h');
}
near(lit.days[3].phaseOffset, -2.4, '有晨光组相位提前到 -2.4');
near(dark.days[3].phaseOffset, 0.8, '断晨光组相位后移到 +0.8');
assert.ok(Math.abs(lit.days[3].phaseOffset - dark.days[3].phaseOffset) > 1, '同睡眠时长相位不同');
const longSleep = runDays([night(0, 23, 7)], INITIAL).days[0];
const shortSleep = runDays([night(0, 23, 4)], INITIAL).days[0];
near(longSleep.phaseOffset, shortSleep.phaseOffset, '两种睡法相位相同');
assert.ok(shortSleep.S > longSleep.S, '同相位下睡 5 h 债更高');
assert.ok(longSleep.recovered > shortSleep.recovered, '同相位下睡 8 h 恢复更多');
assert.ok(shortSleep.readings.wakeClearance < longSleep.readings.wakeClearance,
  '同相位下，较大的晨起睡眠债应降低清醒读数');
console.log('[测试2] 断晨光同睡眠时长相位异 + 同相位睡时长异债与恢复异：通过');

// 3. 半夜短醒按确认时刻分段；分期是合成轨迹不进事实日志；可改疲劳恢复。
const clean = runDays([night(0, 23, 7)], INITIAL).days[0];
const fragmented = runDays([night(0, 23, 7, {
  nightWakes: [{ at: 26, durationMin: 10 }],
})], INITIAL).days[0];
near(fragmented.sleepH, 7 + 50 / 60, '短醒后总睡眠 7h50m');
assert.equal(fragmented.staging.filter((s) => s.state === 'sleep').length, 2, '分段成两条睡眠轨迹');
assert.ok(fragmented.S > clean.S, '短醒使睡眠债略高（清醒时长计入）');
assert.ok(fragmented.recovered < clean.recovered, '分期变浅降低恢复');
const factLog = runDays([night(0, 23, 7, {
  nightWakes: [{ at: 26, durationMin: 10 }],
})], INITIAL).state.factLog;
assert.deepEqual(factLog.map((f) => f.kind), ['入睡', '短醒', '醒来'], '事实日志只含确认事件');
assert.ok(!factLog.some((f) => f.kind === '分段'), '分期不进事实日志');
const sameTotal = runDays([night(0, 23 + 10 / 60, 7)], INITIAL).days[0];
near(sameTotal.sleepH, fragmented.sleepH, '对照同睡眠总时长');
near(sameTotal.phaseOffset, fragmented.phaseOffset, '对照同相位');
assert.ok(Math.abs(sameTotal.S - fragmented.S) < 0.006,
  '同总时长 S 近同：分期不改睡眠债，分段先后只留微小顺序差');
assert.ok(sameTotal.recovered > fragmented.recovered, '同总时长因分期恢复不同');
console.log('[测试3] 短醒按 confirmed 分段 + 分期不入事实日志 + 改变疲劳恢复：通过');

// 4. 体温/胃口/醒转各自读输入，互不连带。
const base = runDays([night(0, 23, 7, {
  coreTemp: 36.8, appetite: 70, wakeFeel: '清爽',
})], INITIAL).days[0];
const tempChanged = runDays([night(0, 23, 7, {
  coreTemp: 37.6, appetite: 70, wakeFeel: '清爽',
})], INITIAL).days[0];
const appChanged = runDays([night(0, 23, 7, {
  coreTemp: 36.8, appetite: 30, wakeFeel: '清爽',
})], INITIAL).days[0];
assert.equal(base.readings.coreTemperature, 36.8);
assert.equal(tempChanged.readings.coreTemperature, 37.6);
assert.equal(tempChanged.readings.appetite, base.readings.appetite, '改体温不动胃口');
assert.equal(tempChanged.readings.wakeFeel, base.readings.wakeFeel, '改体温不动醒转');
assert.equal(appChanged.readings.appetite, 30);
assert.equal(appChanged.readings.coreTemperature, base.readings.coreTemperature, '改胃口不动体温');
console.log('[测试4] 体温/胃口/醒转分路读取、互不连带：通过');

// 5. 可复算 + 不宣称线上/全天跨系统事务。
assert.deepEqual(runDays(delayedSchedule()), delayed, '同一输入复算一致');
const meta = simulateMeta();
assert.equal(meta.integration, '待联验');
assert.equal(meta.production, false);
assert.equal(meta.closedLoop, false);
assert.equal(meta.allDayCrossSystem, false);
assert.ok(meta.regression.includes('sim-body-overnight'), '指向既有回归脚本');
console.log('[测试5] 复算一致 + 待联验/非生产/非闭环/非全天跨系统标注：通过');

// ===========================================================================
// 输出：真运行读数（由逐段状态算出，非写死曲线）
// ===========================================================================
const hhmm = (absHour) => {
  const totalMin = Math.round(absHour * 60);
  const h = ((Math.floor(totalMin / 60) % 24) + 24) % 24;
  return `${String(h).padStart(2, '0')}:${String(totalMin % 60).padStart(2, '0')}`;
};
const row = (label, d) => `${label.padEnd(12)} ${hhmm(d.bedAt)}→${hhmm(d.wakeAt)}`
  + `  ${d.sleepH.toFixed(2).padStart(5)}h  S=${d.S.toFixed(6)}`
  + `  φ=${d.phaseOffset.toFixed(2).padStart(6)}h  恢复=${d.recovered.toFixed(3)}`;

console.log('\n--- 轨迹1：晚睡晚起（8 h）→ 恢复早起（晨光+用餐）---');
console.log('  阶段         入睡→醒来    睡眠   睡眠债        相位       恢复');
delayed.days.forEach((d, i) => console.log(row(`晚睡第${i + 1}天`, d)));
recovered.days.forEach((d, i) => console.log(row(`恢复第${i + 1}天`, d)));
console.log(`  债：${delayed.state.S.toFixed(6)} → 首日 ${recovered.days[0].S.toFixed(6)}`
  + ` → 末日 ${recovered.state.S.toFixed(6)}；相位 +2.00h → ${recovered.state.phaseOffset.toFixed(2)}h`);

console.log('\n--- 轨迹2：断晨光对照（同 8 h 睡眠）---');
for (const [name, run] of [['有晨光', lit], ['断晨光', dark]]) {
  const d = run.days[3];
  console.log(`  ${name}：睡眠 ${d.sleepH.toFixed(2)}h，末日相位 ${d.phaseOffset.toFixed(2)}h`);
}
console.log(`  同相位(φ=${longSleep.phaseOffset.toFixed(2)}h)：8h 债 ${longSleep.S.toFixed(6)}`
  + `/恢复 ${longSleep.recovered.toFixed(3)} vs 5h 债 ${shortSleep.S.toFixed(6)}`
  + `/恢复 ${shortSleep.recovered.toFixed(3)}`);

console.log('\n--- 短醒分段：同 7h50m 睡眠的恢复差 ---');
console.log(`  无短醒：恢复 ${clean.recovered.toFixed(3)}；有 10min 短醒：恢复 ${fragmented.recovered.toFixed(3)}`);
console.log(`  事实日志 ${factLog.map((f) => f.kind).join('→')}（分期不入库）`);

console.log('\n--- 分路读取与标注 ---');
console.log(`  体温 ${base.readings.coreTemperature}→${tempChanged.readings.coreTemperature}`
  + `，胃口不变 ${tempChanged.readings.appetite}；醒转 ${tempChanged.readings.wakeFeel}`);
console.log(`  状态 ${meta.integration}/生产=${meta.production}/闭环=${meta.closedLoop}`
  + `/全天跨系统=${meta.allDayCrossSystem}；回归 ${meta.regression}`);
console.log('所有系数与读数均为合成设计假设，无运行时/临床含义；未接线上，未做全天联验。');
}
