// 独立长期适应模拟：年龄基线、训练适应、停练、当天疲劳、可用储备与周期预测（第 10 项，合成输入，未接线上）。
// 合同见 docs/ai拟人化/身体框架/生殖系统/02-运作规格.md 第十三节。
// 全部系数为【设计假设】纯示意值，无实测/临床含义；不做生理拟合、不接线上/真实资料。
// 不宣称生产、闭环或全天跨系统事务；前序回归 scripts/sim-body-recovery.mjs（本脚本不复制其断言）。
// TDD：断言先于实现写好（函数声明可提前调用）。
// 跑法：node scripts/sim-body-adaptation.mjs
import assert from 'node:assert/strict';

const P = Object.freeze({
  AGE_DRIFT: 0.001,     // 年龄基线每天只降这么一点（缓慢漂移）
  DETRAIN: 0.85,        // 停练一天适应乘以本系数（去适应）
  ADAPT_GAIN: 0.05,     // 每单位实际完工输出累积的适应剂量
  FATIGUE_GAIN: 0.5,    // 每单位实际完工输出累积的当天疲劳
  RESERVE_COST: 0.1,    // 每单位实际完工输出消耗的储备
  CAP_REF: 0.8,         // 长时能力上限的参照容量（初始 age=1,adaptation=0,reserve=0.8），使基线封顶为 1
  MEAL_RESERVE: 0.2,    // 一次进食入账的储备
  SAT_TAU: 1,           // 短时饱食恢复时间常数（天，最快）
  RES_TAU: 14,          // 储备恢复时间常数（天）
  CYC_TAU: 60,          // 周期预测恢复时间常数（天，最慢）
  PERIOD_BURDEN: 1,     // 一次确认经期记的经期负担
  SED_VO2: 43.3,        // 久坐对照 VO2max（mL·kg⁻¹·min⁻¹）
  PRE_VO2: 62.1,        // 训练后参照 VO2max（mL·kg⁻¹·min⁻¹）
  ADAPT_REF: 1,         // 训练后 adaptation 参照值
});
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const near = (a, b, msg, tol = 1e-9) => assert.ok(Math.abs(a - b) < tol, `${msg}: ${a} vs ${b}`);

// ===========================================================================
// 红灯：断言先于实现（下列函数为函数声明，可提前调用）
// ===========================================================================

// ===========================================================================
// 实现：三组各自推进，不互相冒充；无生理拟合、无线上写入
// ===========================================================================

// A：能力 = 年龄基线 ×(1+适应)× 储备；输出 = min(请求, 能力×(1−疲劳))。
// 只有实际输出计适应/疲劳/储备；meal/activity 按 id 去重；tick 漂移年龄并在无训练日去适应；rest 清当天疲劳。
export function capacity(s) {
  return s.age * (1 + s.adaptation) * s.reserve;
}
// 下一天的最大实际强度上限：仅由年龄/训练适应/储备决定，0–1。
// 基线（初始状态）恰为 1，故接入全天不会改动原断言；储备不足或去适应才会压低。
// 与当天疲劳（fatigue）与免疫 staminaCap 是两本独立的账，不在此相乘。
export function intensityCap(s) {
  return clamp(capacity(s) / P.CAP_REF, 0, 1);
}
// VO2max 读数：adaptation 无量纲增量映射到有量纲 VO2max（久坐地板 43.3 → 训练参照 62.1）。
// 只读映射，不改 capacity 与 DETRAIN；量程与单调由 adaptation 决定，地板/封顶由 clamp 保证。
export function vo2max(s) {
  return P.SED_VO2 + (P.PRE_VO2 - P.SED_VO2) * clamp(s.adaptation / P.ADAPT_REF, 0, 1);
}
export function adaptRun(init, events) {
  let s = { ...init, seen: [...init.seen], log: [...init.log] };
  for (const ev of events) {
    if (ev.type === 'meal') {
      if (s.seen.includes(ev.id)) continue;
      s.seen.push(ev.id);
      s.reserve = clamp(s.reserve + (ev.gain ?? P.MEAL_RESERVE), 0, 1);
      continue;
    }
    if (ev.type === 'activity') {
      if (s.seen.includes(ev.id)) continue;
      s.seen.push(ev.id);
      const out = Math.min(ev.requested, capacity(s) * (1 - s.fatigue));
      s.adaptation += P.ADAPT_GAIN * out;
      s.fatigue = clamp(s.fatigue + P.FATIGUE_GAIN * out, 0, 1);
      s.reserve = clamp(s.reserve - P.RESERVE_COST * out, 0, 1);
      s.trainedToday = true;
      s.log.push(out);
      continue;
    }
    // 已完成剂量只结算一次：直接按实际完工量计适应，不重算能力（capacity）、
    // 不重复扣储备、不动当天疲劳。与 activity（请求→封顶→三本账）分开，避免重做动作能力或耗能。
    if (ev.type === 'train') {
      if (s.seen.includes(ev.id)) continue;
      s.seen.push(ev.id);
      assert.ok(Number.isFinite(ev.dose) && ev.dose >= 0, '实际训练剂量须为有限非负数');
      s.adaptation += P.ADAPT_GAIN * ev.dose;
      s.trainedToday ||= ev.dose > 0;
      continue;
    }
    if (ev.type === 'rest') {
      s.fatigue = 0;
      continue;
    }
    if (ev.type === 'tick') {
      const n = ev.days ?? 1;
      s.age = clamp(s.age - P.AGE_DRIFT * n, 0, 1);
      if (!s.trainedToday) s.adaptation *= Math.pow(P.DETRAIN, n);
      s.trainedToday = false;
      continue;
    }
  }
  return s;
}

// B：短时饱食/储备/周期预测各用一个时间常数；target 为恢复目标（低摄入期是低目标）。
export function recoveryRun(init, days, target = 1) {
  let s = { ...init };
  for (let i = 0; i < days; i++) {
    s = {
      day: s.day + 1,
      satiation: s.satiation + (target - s.satiation) * (1 - Math.exp(-1 / P.SAT_TAU)),
      reserve: s.reserve + (target - s.reserve) * (1 - Math.exp(-1 / P.RES_TAU)),
      cyclePredict: s.cyclePredict + (target - s.cyclePredict) * (1 - Math.exp(-1 / P.CYC_TAU)),
    };
  }
  return s;
}

// 接口对照：运动只读同一份可用储备；周期读取慢供给，写预计日，不写事实。
export function compareSupply(supply, activityState, cycleState) {
  const walk = adaptRun({ ...activityState, log: [], reserve: supply.reserve }, [
    { type: 'activity', id: 'supply-walk', requested: 2 },
  ]);
  const anchor = cycleState.periodFacts.at(-1);
  const estimatedLength = Math.round(28 + 10 * (1 - supply.cyclePredict));
  const cycle = anchor
    ? cycleLedger(cycleState, [{ type: 'predict', day: anchor.day, cycleLength: estimatedLength }])
    : cycleState;
  return { walk, cycle };
}

// C：确认事件与预测分账。confirmPeriod 只记事实+经期负担；walk 只记活动疲劳；predict 只写估算，不写事实。
export function cycleLedger(init, events) {
  let s = { ...init, seenC: [...init.seenC], seenW: [...init.seenW], periodFacts: [...init.periodFacts] };
  for (const ev of events) {
    if (ev.type === 'confirmPeriod') {
      if (s.seenC.includes(ev.id)) continue;
      s.seenC.push(ev.id);
      s.periodFacts.push({ id: ev.id, day: ev.day });
      s.periodBurden += P.PERIOD_BURDEN;
      continue;
    }
    if (ev.type === 'walk') {
      if (s.seenW.includes(ev.id)) continue;
      s.seenW.push(ev.id);
      s.activityFatigue += ev.amount;
      continue;
    }
    if (ev.type === 'predict') {
      s.prediction = { nextDay: ev.day + ev.cycleLength, cycleLength: ev.cycleLength };
      continue;
    }
  }
  return s;
}
export function totalBurden(s) {
  return s.activityFatigue + s.periodBurden;
}

export function simulateMeta() {
  return {
    integration: '待联验', production: false, fitted: false, online: false,
    regression: 'scripts/sim-body-recovery.mjs',
  };
}

if (import.meta.main) {

const A0 = Object.freeze({ age: 1, adaptation: 0, fatigue: 0, reserve: 0.8, trainedToday: false, seen: [], log: [] });

// A. 年龄按日缓慢漂移；实际完工才计适应剂量；封顶未完工不算；当天疲劳压低输出、休息清理；停练去适应；四因素分别解释同路段。
const a10 = adaptRun(A0, [{ type: 'tick', days: 10 }]);
near(a10.age, 0.99, '年龄基线按日缓慢漂移');

const aMeal = adaptRun(A0, [{ type: 'meal', id: 'm1' }]);
near(aMeal.reserve, 1.0, '实际进食入账储备');
const aDupMeal = adaptRun(A0, [{ type: 'meal', id: 'm1' }, { type: 'meal', id: 'm1' }]);
near(aDupMeal.reserve, 1.0, '同一进食 id 一天只记一次');

const aAct = adaptRun(A0, [{ type: 'activity', id: 'a1', requested: 0.5 }]);
near(aAct.log[0], 0.5, '活动实际完工输出');
near(aAct.adaptation, 0.025, '适应剂量按实际完工计入');
near(aAct.fatigue, 0.25, '当天疲劳按实际完工累积');
near(aAct.reserve, 0.75, '储备按实际完工扣除');
const aCap = adaptRun(A0, [{ type: 'activity', id: 'a2', requested: 5 }]);
near(aCap.log[0], 0.8, '超出能力的请求被封顶');
near(aCap.adaptation, 0.04, '未完工部分不计入适应剂量');
const aDupAct = adaptRun(A0, [
  { type: 'activity', id: 'a1', requested: 0.5 },
  { type: 'activity', id: 'a1', requested: 0.5 },
]);
assert.equal(aDupAct.log.length, 1, '同一活动 id 一天只记一次');
near(aDupAct.adaptation, 0.025, '重复活动不重复计适应剂量');

const noRest = adaptRun(A0, [
  { type: 'activity', id: 'a1', requested: 0.7 },
  { type: 'activity', id: 'a2', requested: 0.7 },
]);
const withRest = adaptRun(A0, [
  { type: 'activity', id: 'a1', requested: 0.7 },
  { type: 'rest' },
  { type: 'activity', id: 'a2', requested: 0.7 },
]);
assert.ok(noRest.log[1] < noRest.log[0], '当天疲劳压低同日第二次输出');
assert.ok(withRest.log[1] > noRest.log[1], '休息清理当天疲劳后同请求输出更高');
near(withRest.log[1], 0.7, '休息后疲劳清零');

function buildFit() {
  const evs = [];
  for (let i = 1; i <= 7; i++) {
    evs.push({ type: 'activity', id: `t${i}`, requested: 0.7 });
    evs.push({ type: 'rest' });
    evs.push({ type: 'tick', days: 1 });
  }
  evs.push({ type: 'rest' });
  return adaptRun(A0, evs);
}
const fit = buildFit();
const detrained = adaptRun(fit, [{ type: 'tick', days: 5 }]);
assert.ok(fit.adaptation > 0, '训练数周累积适应');
assert.ok(detrained.adaptation < fit.adaptation, '停练数天去适应');
const fitClean = { ...fit, fatigue: 0, reserve: 0.8 };
const detrainClean = { ...detrained, fatigue: 0, reserve: 0.8 };
const fitOut = adaptRun(fitClean, [{ type: 'activity', id: 'z', requested: 1 }]).log.at(-1);
const detrainOut = adaptRun(detrainClean, [{ type: 'activity', id: 'z', requested: 1 }]).log.at(-1);
assert.ok(detrainOut < fitOut, '停练后同路段实际输出下降');
const lowReserveOut = adaptRun({ ...fitClean, reserve: 0.4 }, [{ type: 'activity', id: 'z', requested: 1 }]).log.at(-1);
assert.ok(lowReserveOut < fitOut, '可用储备单独压低同路段输出');
const tiredOut = adaptRun({ ...fitClean, fatigue: 0.5 }, [{ type: 'activity', id: 'z', requested: 1 }]).log.at(-1);
assert.ok(tiredOut < fitOut, '当天疲劳单独压低同路段输出');
// VO2max 读数：量程 43.3–62.1、随停练单调下降、无训练落到久坐地板。
near(vo2max(A0), 43.3, '无训练时 vo2max 落到久坐地板 43.3');
assert.ok(vo2max(fit) >= 43.3 && vo2max(fit) <= 62.1, 'vo2max 量程 43.3–62.1');
assert.ok(vo2max(detrained) < vo2max(fit), '停练后 vo2max 单调下降');
near(vo2max({ ...A0, adaptation: 2 }), 62.1, 'adaptation 超参照封顶在 62.1');
console.log('[A] 年龄漂移+实际完工计剂量+封顶+疲劳/休息+停练去适应+四因素分解释+VO2max 读数：通过');

// A2. 已完成剂量只结算一次：不重算能力、不重扣储备、不动当天疲劳；长时能力独立限幅。
const D0 = Object.freeze({ ...A0, reserve: 0.4, fatigue: 0.3 });
const trainEv = { type: 'train', id: 'dose-day1', dose: 1 };
const trainedOnce = adaptRun(D0, [trainEv]);
const trainedTwice = adaptRun(D0, [trainEv, { ...trainEv }]);
near(trainedOnce.adaptation, 0.05, '已完成剂量计入适应');
assert.equal(trainedTwice.adaptation, trainedOnce.adaptation, '同一剂量 id 只结算一次');
near(trainedOnce.fatigue, 0.3, '结算剂量不重做当天疲劳');
near(trainedOnce.reserve, 0.4, '结算剂量不重做耗能（储备不变）');
const weakCap = intensityCap(D0);
const strongCap = intensityCap({ ...A0, adaptation: 2, reserve: 1 });
assert.ok(weakCap < 1 && strongCap === 1, '年龄/训练/储备决定长时能力上限，基线封顶为 1');
console.log(`[A2] 已完成剂量一次结算（适应 ${D0.adaptation}→${trainedOnce.adaptation}，储备/疲劳不变）`
  + ` + 长时能力独立限幅（${weakCap.toFixed(4)} / ${strongCap.toFixed(4)}）：通过`);

// B. 低摄入数周后恢复，短时饱食、储备、周期预测三条按不同速率各自恢复。
const B0 = Object.freeze({ day: 0, satiation: 1, reserve: 1, cyclePredict: 1 });
const depleted = recoveryRun(B0, 60, 0.2);
assert.ok(depleted.satiation < 0.25 && depleted.reserve < 0.25 && depleted.cyclePredict < 0.6, '低摄入数周后三者偏低');
const r1 = recoveryRun(depleted, 1);
const r14 = recoveryRun(depleted, 14);
const r90 = recoveryRun(depleted, 90);
assert.ok(r1.satiation > 0.7, '短时饱食 1 天先恢复');
assert.ok(r1.reserve < 0.3 && r1.cyclePredict < 0.55, '第 1 天储备与周期预测仍低');
assert.ok(r14.reserve > 0.6 && r14.cyclePredict < 0.7, '第 14 天储备回升、周期预测仍落后');
assert.ok(r14.satiation > r14.reserve && r14.reserve > r14.cyclePredict, '三条恢复速率不同，不互相代替');
assert.ok(r90.cyclePredict > 0.85, '周期预测最慢，到第 90 天才接近目标');
console.log('[B] 低摄入数周→短时饱食/储备/周期预测分别恢复：通过');

// C. 确认事件去重；经期与走路疲劳分两本账不重复扣；预测不添加事实。
const C0 = Object.freeze({ seenC: [], seenW: [], periodFacts: [], activityFatigue: 0, periodBurden: 0, prediction: null });
const c1 = cycleLedger(C0, [
  { type: 'confirmPeriod', id: 'p1', day: 1 },
  { type: 'walk', id: 'w1', amount: 0.4 },
]);
assert.equal(c1.periodFacts.length, 1, '确认事件记录经期事实');
near(c1.periodBurden, 1, '经期负担单记');
near(c1.activityFatigue, 0.4, '走路疲劳单记');
near(totalBurden(c1), 1.4, '两本账合计不重复扣');
const c2 = cycleLedger(c1, [
  { type: 'confirmPeriod', id: 'p1', day: 1 },
  { type: 'walk', id: 'w1', amount: 0.4 },
]);
assert.equal(c2.periodFacts.length, 1, '重复确认不新增事实');
near(c2.activityFatigue, 0.4, '重复走路不重复扣疲劳');
near(totalBurden(c2), 1.4, '重复投递后合计不变');
const c3 = cycleLedger(c1, [{ type: 'predict', day: 1, cycleLength: 28 }]);
assert.equal(c3.periodFacts.length, 1, '预测不添加经期事实');
assert.equal(c3.prediction.nextDay, 29, '预测给出估算读数');
const c4 = cycleLedger(c3, [{ type: 'predict', day: 29, cycleLength: 28 }]);
assert.equal(c4.periodFacts.length, 1, '到预测日仍不自动成为事实，须确认事件');
near(c4.periodBurden, 1);
const onlyPeriod = cycleLedger(C0, [{ type: 'confirmPeriod', id: 'pA', day: 1 }]);
near(onlyPeriod.activityFatigue, 0, '确认经期不产生走路疲劳');
const onlyWalk = cycleLedger(C0, [{ type: 'walk', id: 'wA', amount: 0.3 }]);
near(onlyWalk.periodBurden, 0, '走路不产生经期负担');
const meta = simulateMeta();
assert.equal(meta.production, false);
assert.equal(meta.fitted, false);
assert.equal(meta.online, false);
console.log('[C] 确认去重+经期/走路分账+预测不添加事实+纯示意标注：通过');

// ===========================================================================
// 输出：真运行读数（由模型算出，非写死曲线）
// ===========================================================================
const f = (x, n = 4) => x.toFixed(n);
console.log('\n--- A 年龄/训练/疲劳/储备：同一路段输出 ---');
console.log(`  年龄基线 1→${f(a10.age)}（10 天缓慢漂移）`);
console.log(`  训练 7 天适应 ${f(fit.adaptation)} → 停练 5 天 ${f(detrained.adaptation)}；同路段输出 ${f(fitOut)} → ${f(detrainOut)}`);
console.log(`  VO2max 读数：训练后 ${f(vo2max(fit), 1)} → 停练 5 天 ${f(vo2max(detrained), 1)} mL·kg⁻¹·min⁻¹（久坐地板 ${f(P.SED_VO2, 1)}、参照 ${f(P.PRE_VO2, 1)}）`);
console.log(`  同日第二次输出 ${f(noRest.log[1])}（疲劳压低）→ 休息后 ${f(withRest.log[1])}（疲劳清零）`);
console.log(`  储备 0.8→0.4 时同路段输出 ${f(fitOut)} → ${f(lowReserveOut)}；疲劳 0→0.5 时 → ${f(tiredOut)}`);
console.log(`  进食 ${f(aMeal.reserve)} / 重复 id ${f(aDupMeal.reserve)}；实际完工 ${f(aAct.log[0])} 计剂量 ${f(aAct.adaptation)}，封顶 ${f(aCap.log[0])} 计 ${f(aCap.adaptation)}`);

console.log('\n--- B 低摄入数周后恢复：三条不同步 ---');
console.log(`  低摄入 60 天：饱食 ${f(depleted.satiation)} / 储备 ${f(depleted.reserve)} / 周期预测 ${f(depleted.cyclePredict)}`);
console.log(`  恢复第 1 天：饱食 ${f(r1.satiation)} / 储备 ${f(r1.reserve)} / 周期预测 ${f(r1.cyclePredict)}`);
console.log(`  恢复第 14 天：饱食 ${f(r14.satiation)} / 储备 ${f(r14.reserve)} / 周期预测 ${f(r14.cyclePredict)}`);
console.log(`  恢复第 90 天：周期预测 ${f(r90.cyclePredict)}（最慢，最后回）`);

console.log('\n--- C 确认去重与分账 ---');
console.log(`  事实数 ${c2.periodFacts.length}（重复确认仍 1）；经期负担 ${f(c2.periodBurden)} + 走路疲劳 ${f(c2.activityFatigue)} = 合计 ${f(totalBurden(c2))}`);
console.log(`  预测下次 ${c3.prediction.nextDay}：事实数 ${c4.periodFacts.length}（预测不添加事实）`);
console.log(`  状态 ${meta.integration}/生产=${meta.production}/拟合=${meta.fitted}/线上=${meta.online}；回归 ${meta.regression}`);
console.log('所有系数与读数均为合成设计假设（纯示意），无运行时/临床含义；未做生理拟合，未接线上。');

const lowSupply = compareSupply(depleted, fitClean, c1);
const earlySupply = compareSupply(r1, fitClean, c1);
const restoredSupply = compareSupply(r14, fitClean, c1);
assert.ok(lowSupply.walk.log[0] < restoredSupply.walk.log[0], '营养储备实际约束可完成步行');
assert.equal(lowSupply.cycle.prediction.nextDay, earlySupply.cycle.prediction.nextDay, '饱食先恢复时周期仍可原地滞后');
assert.ok(restoredSupply.cycle.prediction.nextDay < lowSupply.cycle.prediction.nextDay, '慢供给实际改变周期预计日');
assert.deepEqual(restoredSupply.cycle.periodFacts, c1.periodFacts, '接入慢供给仍保留同一份确认事实');
near(restoredSupply.walk.reserve, r14.reserve - P.RESERVE_COST * restoredSupply.walk.log[0], '实际走路只扣一次');
console.log(`  联动：实际步行 ${f(lowSupply.walk.log[0])} → ${f(restoredSupply.walk.log[0])}，预计周期日 ${lowSupply.cycle.prediction.nextDay} → ${restoredSupply.cycle.prediction.nextDay}，确认事实仍 ${restoredSupply.cycle.periodFacts.length} 条。`);
}
