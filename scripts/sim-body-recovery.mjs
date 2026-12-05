// 独立免疫病程/局部修复/快慢压力模拟：三组短小独立模型（第 9 项，合成输入，未接线上）。
// 合同见 docs/ai拟人化/身体框架/免疫系统/02-运作规格.md 第十三节。
// 全部系数为【设计假设】纯示意值，无实测/临床含义；不做生理拟合、不接线上/真实资料。
// 不宣称生产、闭环或全天跨系统事务；前序回归 scripts/sim-body-sleep-phase.mjs（本脚本不复制其断言）。
// TDD：断言先于实现写好（函数声明可提前调用）。
// 跑法：node scripts/sim-body-recovery.mjs
import assert from 'node:assert/strict';

const P = Object.freeze({
  // A 病程负荷
  COURSE_TAU: 36, TEMP_BIAS: 1.2, APP_SUPP: 0.7, CAP_SUPP: 0.8,
  APP_TAU: 12, CAP_TAU: 30,
  // A' 抗体可检出程度（滞后病程，不做滴度）、淋巴回流、组织负荷
  ANTIBODY_TAU_H: 336, LYMPH_GAIN: 0.4, TISSUE_TAU_H: 720,
  // B 局部修复
  REST_PAIN_TAU: 24, ACTIVITY_PAIN_TAU: 2, LOAD_TAU: 48, BASE_REPAIR: 0.5, OVERLOAD_PENALTY: 0.45,
  REPAIR_RATE: 0.008, PAIN_GAIN: 1.2,
  // C 快慢压力
  ACUTE_TAU: 3, SLOW_TAU_H: 14 * 24, ACUTE_GAIN: 20, BASE_GAIN: 20, HR_BASE: 72,
});
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const near = (a, b, msg, tol = 1e-9) => assert.ok(Math.abs(a - b) < tol, `${msg}: ${a} vs ${b}`);

// ===========================================================================
// 红灯：断言先于实现（下列函数为函数声明，可提前调用）
// ===========================================================================

// ===========================================================================
// 实现：三组各自推进，不互相冒充；无病程控制、无生理拟合
// ===========================================================================

// A：course 固定衰减（开环，忽略任何 cure 输入）；三个读数各自滞后；能量只按事件、按 id 去重。
export function runIllness(hours, events, init) {
  let s = { ...init, seen: [...init.seen] };
  for (const e of events) {
    if (s.seen.includes(e.id)) continue;
    s.seen.push(e.id);
    s.energy = clamp(s.energy + (e.gain ?? 0) - (e.cost ?? 0), 0, 1);
    if (e.onset != null) {
      s.course = clamp(e.onset, 0, 1);
      s.tempTarget = 37 + P.TEMP_BIAS * s.course;
    }
  }
  for (let h = 0; h < hours; h++) {
    const dt = Math.min(1, hours - h);
    const course = s.course * Math.exp(-dt / P.COURSE_TAU);
    const tempTarget = 37 + P.TEMP_BIAS * course;
    const appetite = s.appetite + ((1 - P.APP_SUPP * course) - s.appetite) * (1 - Math.exp(-dt / P.APP_TAU));
    const staminaCap = s.staminaCap + ((1 - P.CAP_SUPP * course) - s.staminaCap) * (1 - Math.exp(-dt / P.CAP_TAU));
    // 抗体可检出程度随病程上升但滞后（不做滴度，只做 0–1 相对量）；淋巴回流随病程升高；组织负荷累积慢、恢复也慢
    const antibody = (s.antibody ?? 0) + (clamp(course * 1.2, 0, 1) - (s.antibody ?? 0)) * (1 - Math.exp(-dt / P.ANTIBODY_TAU_H));
    const lymph = 1 + P.LYMPH_GAIN * course;
    const tissueLoad = (s.tissueLoad ?? 0) + (course - (s.tissueLoad ?? 0)) * (1 - Math.exp(-dt / P.TISSUE_TAU_H));
    s = { ...s, course, tempTarget, appetite, staminaCap, antibody, lymph, tissueLoad };
  }
  return s;
}

// B：单部位单写。injure 按 id 幂等；load 按 id 去重；tick 只让疼痛/承重衰减并累积修复。
// 疼痛拆成静息痛（restPain）与活动诱发痛（activityPain）两个分量，pain 作为复合读数保留。
// 旧存档兼容：缺 restPain 时用 pain 兜底为静息痛、活动痛置 0。
function normalizeInjury(s) {
  return s.restPain == null ? { ...s, restPain: s.pain ?? 0, activityPain: 0 } : s;
}
export function applyAll(init, events) {
  return events.reduce((acc, ev) => {
    const s = normalizeInjury(acc);
    if (ev.type === 'injure') {
      if (s.log.includes(ev.id)) return s;
      return { ...s, injuryId: ev.id, restPain: 0.8, activityPain: 0, pain: 0.8,
        load: 0, repairSpeed: 0.5, repair: 0,
        bearingCap: 0.25, log: [...s.log, ev.id] };
    }
    if (ev.type === 'load' || ev.type === 'walk') {
      if (s.charged.includes(ev.id)) return s;
      const distance = ev.type === 'walk' ? ev.requested * s.bearingCap : 0;
      const dose = ev.amount ?? distance / 100;
      const activityPain = clamp(s.activityPain + P.PAIN_GAIN * dose, 0, 1);
      return { ...s, charged: [...s.charged, ev.id],
        distance: s.distance + distance, spent: s.spent + distance * 0.001,
        load: clamp(s.load + dose, 0, 1),
        activityPain,
        pain: clamp(s.restPain + activityPain, 0, 1) };
    }
    if (ev.type === 'tick') {
      const dt = ev.dt;
      const load = s.load * Math.exp(-dt / P.LOAD_TAU);
      const repairSpeed = clamp(P.BASE_REPAIR - P.OVERLOAD_PENALTY * load, 0.05, 1);
      const loadHours = s.load * P.LOAD_TAU * -Math.expm1(-dt / P.LOAD_TAU);
      const repair = clamp(s.repair + P.REPAIR_RATE * (P.BASE_REPAIR * dt - P.OVERLOAD_PENALTY * loadHours), 0, 1);
      const restPain = s.restPain * Math.exp(-dt / P.REST_PAIN_TAU);
      const activityPain = s.activityPain * Math.exp(-dt / P.ACTIVITY_PAIN_TAU);
      return { ...s,
        restPain, activityPain,
        pain: clamp(restPain + activityPain, 0, 1),
        load,
        repairSpeed,
        repair, bearingCap: 0.25 + 0.75 * repair };
    }
    return s;
  }, init);
}

// C：急性（小时）与长期背景（天）各用一个时间常数；压力水平为 0 即自然回落。
export function stressRun(s, hours, level) {
  for (let h = 0; h < hours; h++) {
    s = {
      acute: s.acute + (P.ACUTE_GAIN * level - s.acute) * (1 - Math.exp(-1 / P.ACUTE_TAU)),
      base: s.base + (P.BASE_GAIN * level - s.base) * (1 - Math.exp(-1 / P.SLOW_TAU_H)),
    };
  }
  return { ...s, hr: P.HR_BASE + s.acute + s.base };
}

// 睡眠债：合成确认历史按 id 去重求和，重算一致、不二次累加。
export function sleepDebt(history) {
  const seen = new Set();
  let debt = 0;
  for (const e of history) {
    if (seen.has(e.id)) continue;
    seen.add(e.id);
    debt += e.h;
  }
  return debt;
}

export function simulateMeta() {
  return {
    integration: '待联验', production: false, fitted: false, online: false,
    regression: 'scripts/sim-body-sleep-phase.mjs',
  };
}

if (import.meta.main) {

// A. 病程下降 → 体温目标回落、食欲/体力各自滞后；退热不清零；只按实际摄入/活动出入账；无病程控制。
const ILL_INIT = Object.freeze({
  course: 0.9, tempTarget: 37 + 1.2 * 0.9,
  appetite: 1 - 0.7 * 0.9, staminaCap: 1 - 0.8 * 0.9,
  energy: 0.7, seen: [],
});
const illEnd = runIllness(72, [], ILL_INIT);
assert.ok(illEnd.course > 0 && illEnd.course < 0.2, '病程负荷衰减但初始化非零');
assert.ok(illEnd.tempTarget < 37.2, '病程下降后体温目标回落到 ~37');
assert.ok(illEnd.appetite < 0.99 && illEnd.staminaCap < 0.99, '退热时食欲与体力上限仍未清零');
assert.ok(illEnd.appetite > illEnd.staminaCap, '食欲 τ 短、体力 τ 长 → 各自滞后不同');
near(runIllness(72, [], ILL_INIT).energy, 0.7, '无摄入/活动事件时能量账不动');
near(runIllness(0, [{ id: 'meal-1', gain: 0.2 }], ILL_INIT).energy, 0.9, '实际摄入按事件入账');
near(runIllness(0, [{ id: 'meal-1', gain: 0.2 }, { id: 'meal-1', gain: 0.2 }], ILL_INIT).energy,
  0.9, '同一摄入事件 id 只入账一次');
near(runIllness(0, [{ id: 'walk-1', cost: 0.15 }], ILL_INIT).energy, 0.55, '实际活动按事件出账');
near(runIllness(72, [], { ...ILL_INIT, cureAttempt: true }).course, illEnd.course,
  '无病程控制：治愈尝试不改轨迹');
assert.ok(illEnd.antibody > 0 && illEnd.antibody < illEnd.course, '抗体可检出程度滞后于病程且不到 1');
assert.equal(runIllness(0, [], { ...ILL_INIT, antibody: 0 }).antibody, 0, '健康初值抗体为 0');
assert.ok(illEnd.lymph > 1, '淋巴回流随病程升高');
assert.ok(runIllness(24, [], ILL_INIT).tissueLoad > runIllness(6, [], ILL_INIT).tissueLoad, '组织负荷随病程累积');
console.log('[A] 病程回落+食欲/体力各自滞后+退热不清零+实际出入账+无病程控制+抗体/淋巴/组织负荷读数：通过');

// B. 部位单写；疼痛/承重/修复速度分离；负重耗能只计一次；症状减轻不确认修复结束；无新伤不再次受伤；低负重对照。
const INJ0 = Object.freeze({ injuryId: null, pain: 0, load: 0, repairSpeed: 1, repair: 0, bearingCap: 0.25, distance: 0, spent: 0, charged: [], log: [] });
const inj = applyAll(INJ0, [{ type: 'injure', id: 'ankle-1' }]);
assert.equal(inj.injuryId, 'ankle-1');
near(inj.pain, 0.8); near(inj.load, 0); near(inj.repairSpeed, 0.5); near(inj.repair, 0);
assert.ok(inj.pain !== inj.load && inj.load !== inj.repairSpeed, '疼痛/承重/修复速度分离');
const injAgain = applyAll(inj, [{ type: 'injure', id: 'ankle-1' }]);
near(injAgain.pain, inj.pain);
assert.equal(injAgain.log.length, 1, '同 id 幂等写，不生成再次受伤');
const loadDup = applyAll(inj, [{ type: 'load', id: 'L1', amount: 0.5 }, { type: 'load', id: 'L1', amount: 0.5 }]);
near(loadDup.load, 0.5, '同一负重事件耗能/承重只计一次');
const overloaded = applyAll(inj, [
  { type: 'tick', dt: 24 },
  { type: 'load', id: 'L1', amount: 0.5 },
  { type: 'load', id: 'L2', amount: 0.5 },
  { type: 'tick', dt: 72 },
]);
const lowload = applyAll(inj, [
  { type: 'tick', dt: 24 },
  { type: 'load', id: 'L1', amount: 0.05 },
  { type: 'load', id: 'L2', amount: 0.05 },
  { type: 'tick', dt: 72 },
]);
assert.ok(overloaded.repair < lowload.repair, '过量负重拖慢修复（低负重对照）');
const longRest = applyAll(inj, [{ type: 'tick', dt: 120 }]);
assert.ok(longRest.pain < 0.1 && longRest.repair < 1, '症状减轻不确认修复结束');
assert.equal(longRest.injuryId, 'ankle-1');
assert.equal(longRest.log.length, 1, '无新伤记录不生成再次受伤');
assert.ok(longRest.bearingCap > inj.bearingCap && longRest.bearingCap < 1, '承重随修复回升');
const walk = applyAll(inj, [{ type: 'walk', id: 'W1', requested: 100 }]);
near(walk.distance, 25, '尝试受当下承重限制');
near(walk.spent, 0.025, '耗能按实际位移');
assert.deepEqual(applyAll(walk, [{ type: 'walk', id: 'W1', requested: 100 }]), walk);
const splitRest = applyAll(loadDup, [{ type: 'tick', dt: 24 }, { type: 'tick', dt: 48 }]);
near(splitRest.repair, applyAll(loadDup, [{ type: 'tick', dt: 72 }]).repair, '负重后修复与检查点分段无关');
// 疼痛拆项：静息痛/活动痛各自衰减，pain 为复合读数。
const rest5d = applyAll(inj, [{ type: 'tick', dt: 24 * 5 }]);
assert.ok(rest5d.restPain < 0.01, '纯休息 5 天静息痛 < 0.01');
const afterLoad = applyAll(inj, [{ type: 'load', id: 'pain-load', amount: 0.5 }]);
assert.ok(afterLoad.activityPain > inj.activityPain, '活动后活动痛上升');
assert.ok(afterLoad.pain > inj.pain, '活动后复合痛上升');
const activityDecay = applyAll(afterLoad, [{ type: 'tick', dt: 2 }]);
near(activityDecay.activityPain, afterLoad.activityPain * Math.exp(-1), '活动痛 2 小时衰减到约 1/e');
near(afterLoad.restPain, inj.restPain, '静息痛不受 load 影响');
console.log('[B] 单写+三字段分离+耗能一次+症状减轻≠修复完成+无新伤+低负重对照+疼痛拆项：通过');

// C. 压力结束一天内急性回落、长期背景按日衰减；睡眠债取确认历史不二次加；参数纯示意。
const STR0 = Object.freeze({ acute: 0, base: 0 });
const stressed = stressRun(STR0, 96, 1);
assert.ok(stressed.acute > 15, '急性项快速上升');
const afterDay = stressRun(stressed, 24, 0);
assert.ok(afterDay.acute < 1, '压力结束一天内急性项回落到基线附近');
assert.ok(afterDay.base > 4, '长期背景一天后仍高于基线');
const after10d = stressRun(afterDay, 24 * 10, 0);
assert.ok(after10d.base < afterDay.base, '长期背景按日衰减');
const h1 = [{ id: 'a', h: 3 }, { id: 'b', h: 2 }];
near(sleepDebt(h1), 5, '睡眠债取确认历史');
near(sleepDebt([...h1, { id: 'a', h: 3 }]), 5, '重复 id 不二次加');
const meta = simulateMeta();
assert.equal(meta.production, false);
assert.equal(meta.fitted, false);
assert.equal(meta.online, false);
console.log('[C] 急性日内回落+长期按日衰减+睡眠债不二次加+纯示意标注：通过');

const f = (x, n = 4) => x.toFixed(n);
console.log('\n--- A 病程：72 h 后体温/食欲/体力 ---');
console.log(`  course ${f(ILL_INIT.course, 2)}→${f(illEnd.course)}`
  + `  体温目标 ${f(ILL_INIT.tempTarget, 2)}→${f(illEnd.tempTarget, 2)} °C`
  + `  食欲 ${f(ILL_INIT.appetite)}→${f(illEnd.appetite)}`
  + `  体力上限 ${f(ILL_INIT.staminaCap)}→${f(illEnd.staminaCap)}`);
console.log(`  能量账：无事件 ${f(0.7)}，摄入 +0.2 → ${f(0.9)}，重复同 id 仍 ${f(0.9)}，活动 −0.15 → ${f(0.55)}`);

console.log('\n--- B 局部修复：崴脚过量 vs 低负重（同 96 h）---');
console.log(`  受伤→休息 24 h：疼痛 ${f(0.8)}→${f(applyAll(inj, [{ type: 'tick', dt: 24 }]).pain)}`
  + `  修复 ${f(0)}→${f(applyAll(inj, [{ type: 'tick', dt: 24 }]).repair)}`);
console.log(`  试走 100 m → ${walk.distance} m，活动能耗 ${walk.spent}`);
console.log(`  过量负重修复 ${f(overloaded.repair)}  < 低负重对照 ${f(lowload.repair)}`);
console.log(`  长休息 120 h：疼痛 ${f(longRest.pain)}（低）但修复 ${f(longRest.repair)} < 1；伤数 ${longRest.log.length}`);

console.log('\n--- C 快慢压力与标注 ---');
console.log(`  压力中急性 ${f(stressed.acute, 2)}，停压 1 天后 ${f(afterDay.acute)}；`
  + `长期背景 ${f(afterDay.base, 2)}→10 天后 ${f(after10d.base, 2)}`);
console.log(`  睡眠债确认历史 ${f(sleepDebt(h1), 1)} h，重复 id 后 ${f(sleepDebt([...h1, { id: 'a', h: 3 }]), 1)} h`);
console.log(`  状态 ${meta.integration}/生产=${meta.production}/拟合=${meta.fitted}/线上=${meta.online}；回归 ${meta.regression}`);
console.log('所有系数与读数均为合成设计假设（纯示意），无运行时/临床含义；未做生理拟合，未接线上。');
}
