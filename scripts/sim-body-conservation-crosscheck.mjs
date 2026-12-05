// 循环—呼吸—泌尿三账本联验：同一段时间、同一步长同时驱动三个账本，只报告不修模型。
// 只读既有模块的公开接口；不改任何既有脚本、断言、参数或快照。
// 跑法：node scripts/sim-body-conservation-crosscheck.mjs
//
// 三条跨账本一致性：
//   [1] 尿量变化 ↔ 循环血量代理（可用水 → volumeScale → 总血量）
//   [2] 呼吸失水 ↔ 水账本（逐秒速率积分一次入账，不重复计/不漏计）
//   [3] 出汗合计 ↔ 体温调节蒸发（分泌 vs 蒸发的口径辨析）
//
// 证据行号见 docs/handoff/2026-12-05-conservation-crosscheck.md。
import assert from 'node:assert/strict';
import { simulate as circSim } from './sim-body-circulation.mjs';
import { simulate as respSim } from './sim-body-respiration.mjs';
import {
  applyEvent as renalApply, initial as renalInitial, validate as renalValidate,
  START as RENAL_START,
} from './sim-body-renal-ledger.mjs';
import { simulate as thermSim } from './sim-body-thermal-motion.mjs';

// ===========================================================================
// 误差阈值集中在 TOL，便于逐条追溯来源；没有第二处散落的容差。
// ===========================================================================
const TOL = Object.freeze({
  // 来源：sim-body-renal-ledger.mjs:11 的 TOL=1e-9，validate() 全式都用它。
  ledger: 1e-9,
  // 来源：同一档浮点容差；跨脚本接口交接（同一数值从两侧各读一次）用同值。
  handoff: 1e-9,
  // 来源：sim-body-thermal-motion.mjs:249 皮肤/水守恒断言的 1e-9。
  skin: 1e-9,
  // 来源：sim-body-day.mjs:319-320 的 1 + 0.30*(...) 与 clamp(0.72, 1.12)。
  volumeGain: 0.30,
  volumeScaleMin: 0.72,
  volumeScaleMax: 1.12,
  // 来源：sim-body-circulation.mjs:10 P.TOTAL=5000（总血量基数）。
  bloodTotal: 5000,
  // 来源：sim-body-renal-ledger.mjs:13 START.water=10000（proxy 的参考水量）。
  referenceWater: RENAL_START.water,
  // 【设计假设】步长 1 分钟，与 sim-body-day.mjs 的分钟发布一致（day.mjs:557-561）。
  stepMinutes: 1,
  // 【设计假设】24 h = 1440 分钟；day.mjs 的 END 是次日 08:00（1920 分），此处只跑头 24 h。
  durationMinutes: 1440,
});

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const volumeScaleFor = (water) => clamp(
  1 + TOL.volumeGain * (water / TOL.referenceWater - 1),
  TOL.volumeScaleMin, TOL.volumeScaleMax,
);

// 【设计假设】合成场景：只用于让三个账本都真正走到，不是人体实测、也不是真实角色资料。
const SAMPLE_MINUTES = [150, 750, 1440];
const WINDOWS = [
  { from: 121, to: 180, intensity: 2, label: '爬楼' },
  { from: 721, to: 780, intensity: 1, label: '走路' },
];
const RISING_SECONDS = new Set([(121 - 1) * 60 + 1, (721 - 1) * 60 + 1]);
const VOID_MINUTES = new Set([360, 720, 1080, 1440]);
const INPUT_EVENTS = [
  { id: 'cc-drink', kind: 'drink', at: 1, water: 500 },
  { id: 'cc-meal', kind: 'meal', at: 1, water: 100, salt: 50, nitrogen: 2 },
  { id: 'cc-absorb-1', kind: 'absorb', at: 2, water: 300, salt: 30, nitrogen: 1.5 },
  { id: 'cc-absorb-2', kind: 'absorb', at: 3, water: 300, salt: 20, nitrogen: 0.5 },
  { id: 'cc-liver', kind: 'liver', at: 3, nitrogen: 1 },
];
// 【设计假设】固定肾回吸比例，代替 day.mjs:738-739 的内分泌驱动（本联验不接内分泌）。
const WATER_REABSORB = 0.5;
const SALT_REABSORB = 0.8;

function intensityAtMinute(m) {
  const w = WINDOWS.find((x) => m >= x.from && m <= x.to);
  return w ? w.intensity : 0;
}
function activityAtSecond(sec) {
  return clamp(intensityAtMinute(Math.ceil(sec / 60)) / 2, 0, 1);
}
function envAtMinute(m) {
  if (intensityAtMinute(m) === 2) return 18;
  if (intensityAtMinute(m) === 1) return 20;
  return 22;
}

// 同一份驱动跑两遍：urineEnabled=false 的反事实只关掉本驱动里的产尿事件，
// 呼吸失水/出汗时间表取自基线，隔离「尿量→可用水→循环血量代理」单因素效应。
function runDay({ urineEnabled, recorded = null }) {
  let circ = circSim({ until: 0 }).state;
  let resp = respSim({ duration: 0 }).state;
  let therm = thermSim({ dayMode: true, phases: [{ from: 0, to: 0, env: 22 }] }).state;
  let renal = renalInitial();
  for (const ev of INPUT_EVENTS) renal = renalApply(renal, ev);

  const samples = [];
  const breathe = [];
  const secrete = [];
  const urinePerMinute = [];
  const openingWaterAt = new Map();

  for (let m = 1; m <= TOL.durationMinutes; m += TOL.stepMinutes) {
    // day.mjs:563 在分钟开头取可用水；本分钟的产尿下一分钟才影响循环。
    const openingWater = renal.available.water;
    openingWaterAt.set(m, openingWater);
    const vs = volumeScaleFor(openingWater);
    const activityOf = (sec) => activityAtSecond(sec);
    const postureOf = (sec) => (activityAtSecond(sec) > 0 ? '走动' : '静坐');

    const circRun = circSim({
      from: circ, until: m * TOL.stepMinutes * 60, dayMode: true, volumeScale: vs,
      standAtSecond: (sec) => RISING_SECONDS.has(sec), activityOf, postureOf,
    });
    circ = circRun.state;
    const circMap = new Map(circRun.rows.map((r) => [r.t, r]));

    const respRun = respSim({
      from: resp, duration: m * TOL.stepMinutes * 60, circulationOf: (sec) => circMap.get(sec),
      activityOf, renalVentilation: true,
    });
    resp = respRun.state;
    // day.mjs:461 对 60 个 mL/min 速率各取 1/60 后求和，不用末秒外推整分钟。
    const breathingWater = recorded
      ? recorded.breathe[m - 1]
      : respRun.rows.reduce((s, r) => s + r.insensibleWater / 60, 0);
    breathe[m - 1] = breathingWater;

    // day.mjs:733-747 肾产尿是 available → bladder 的内部转移，不改全身总水。
    let urine = 0;
    if (urineEnabled && renal.available.water > 20) {
      const fw = Math.min(renal.available.water * 0.0008, 2);
      const fs = Math.min(renal.available.salt * 0.0008, 0.2);
      const fn = Math.min(renal.available.ureaNitrogen * 0.0004, 0.01);
      renal = renalApply(renal, {
        id: `cc-kidney-${m}`, kind: 'kidney',
        filter: { water: fw, salt: fs, nitrogen: fn },
        reabsorb: { water: fw * WATER_REABSORB, salt: fs * SALT_REABSORB, nitrogen: fn * 0.5 },
      });
      urine = fw * (1 - WATER_REABSORB);
    }
    urinePerMinute[m - 1] = urine;

    // day.mjs:345-350 体温取当前可用水为出汗供给上限，产尿之后才读。
    const thermRun = thermSim({
      from: therm, dayMode: true,
      phases: [{ from: m, to: m, env: envAtMinute(m), effort: clamp(intensityAtMinute(m) / 2, 0, 1),
        clothing: m >= 1380, sweatWaterAvailable: renal.available.water }],
    });
    therm = thermRun.state;
    const secreted = recorded ? recorded.secrete[m - 1] : thermRun.rows.at(-1).sec;
    secrete[m - 1] = secreted;

    // day.mjs:770-782 出汗/呼吸失水各从可用体液扣一次；排尿只把膀胱移出体外。
    if (secreted > 0) {
      renal = renalApply(renal, {
        id: `cc-sweat-${m}`, kind: 'sweat', water: secreted,
        salt: Math.min(secreted / 15, renal.available.salt),
      });
    }
    if (breathingWater > 0) {
      renal = renalApply(renal, { id: `cc-insensible-${m}`, kind: 'insensible', water: breathingWater });
    }
    if (VOID_MINUTES.has(m)) {
      renal = renalApply(renal, { id: `cc-void-${m}`, kind: 'void', fraction: 0.5 });
    }
    renalValidate(renal);

    if (SAMPLE_MINUTES.includes(m)) {
      const lc = circRun.rows.at(-1), lr = respRun.rows.at(-1);
      samples.push({
        minute: m,
        循环_中心mL: +lc.central.toFixed(3),
        循环_总血量代理mL: +(lc.central + lc.peripheral).toFixed(3),
        循环_肌血流mLmin: +lc.muscleFlow.toFixed(1),
        循环_肾灌注: +lc.renalPerfusion.toFixed(4),
        呼吸_VA_Lmin: +lr.VA_L.toFixed(3),
        呼吸_失水率mLmin: +lr.insensibleWater.toFixed(4),
        泌尿_分钟初可用水mL: +openingWater.toFixed(3),
        泌尿_产尿累计mL: +urinePerMinute.slice(0, m).reduce((s, x) => s + x, 0).toFixed(3),
        泌尿_膀胱mL: +renal.bladder.water.toFixed(3),
        泌尿_排尿mL: +renal.external.void.water.toFixed(3),
        体温_蒸发累计mL: +therm.evapTotal.toFixed(3),
      });
    }
  }
  renalValidate(renal);
  return { samples, breathe, secrete, urinePerMinute, openingWaterAt, renal, therm, resp, circ,
    finalBlood: circ.central + circ.peripheral };
}

// ===========================================================================
// 运行两条同场景：基线 + 只关产尿的反事实。
// ===========================================================================
const base = runDay({ urineEnabled: true });
const noUrine = runDay({ urineEnabled: false, recorded: { breathe: base.breathe, secrete: base.secrete } });

console.log('循环—呼吸—泌尿 24 h 三账本联验（独立脚本，不改既有模型）');
console.log(`步长 ${TOL.stepMinutes} 分钟 / 共 ${TOL.durationMinutes} 分钟；合成场景：t=121-180 爬楼、t=721-780 走路，`
  + `t=1 饮水 500 + 餐 100 mL，t=360/720/1080/1440 排尿 50%。`);
console.log(`阈值集中在 TOL：守恒 ${TOL.ledger}（renal-ledger.mjs:11）、交接 ${TOL.handoff}（同档）、`
  + `皮肤水 ${TOL.skin}（thermal-motion.mjs:249）；`
  + `体积系数 ${TOL.volumeGain}、上下限 ${TOL.volumeScaleMin}-${TOL.volumeScaleMax}（day.mjs:319-320）、`
  + `血量基数 ${TOL.bloodTotal}（circulation.mjs:10）、参考水 ${TOL.referenceWater}（renal-ledger.mjs:13）；`
  + `步长/时长为【设计假设】。`);
console.log('');

// ---- [1] 尿量变化 ↔ 循环血量代理 ----
const check1 = [];
for (const m of SAMPLE_MINUTES) {
  const wA = base.openingWaterAt.get(m), wB = noUrine.openingWaterAt.get(m);
  const urineThrough = base.urinePerMinute.slice(0, m - 1).reduce((s, x) => s + x, 0);
  const bA = base.samples.find((s) => s.minute === m).循环_总血量代理mL;
  const bB = noUrine.samples.find((s) => s.minute === m).循环_总血量代理mL;
  const waterResidual = Math.abs((wA - wB) + urineThrough);
  const expectedBloodDiff = TOL.bloodTotal * (volumeScaleFor(wA) - volumeScaleFor(wB));
  const bloodResidual = Math.abs((bA - bB) - expectedBloodDiff);
  assert.ok(waterResidual <= TOL.handoff, `t=${m} 尿量→可用水差额超界：${waterResidual}`);
  assert.ok(bloodResidual <= TOL.handoff, `t=${m} 可用水→循环血量代理差额超界：${bloodResidual}`);
  check1.push({ 分钟: m, 基线尿量mL: +urineThrough.toFixed(3),
    基线血量代理mL: bA, 无尿反事实血量代理mL: bB,
    实测血量差mL: +(bA - bB).toFixed(6), 期望血量差mL: +expectedBloodDiff.toFixed(6),
    允许误差mL: TOL.handoff, 残差: +Math.max(waterResidual, bloodResidual).toExponential(2) });
}
console.log('[1] 尿量变化 ↔ 循环血量代理（反事实：只关产尿）');
console.table(check1);
console.log(`  判定：一致 / PASS。关系：血量代理 = ${TOL.bloodTotal} × clamp(1 + ${TOL.volumeGain}`
  + `×(分钟初可用水/${TOL.referenceWater} − 1), ${TOL.volumeScaleMin}, ${TOL.volumeScaleMax})。`
  + `实测最大残差 ${Math.max(...check1.map((r) => r.残差))} ≤ ${TOL.handoff}。`);
console.log('  口径说明：尿量是 available→bladder 的内部转移（全身总水不变），循环里没有独立血浆池；'
  + '这里对的是「可用水→血量代理」的 0.15 mL/mL 系数，不是 1:1 血浆量。'
  + '产尿发生在分钟末，血量代理在下一分钟才体现，属采样时点口径不同，不是守恒缺陷。');
console.log('');

// ---- [2] 呼吸失水 ↔ 水账本 ----
const respWater = base.breathe.reduce((s, x) => s + x, 0);
const renalInsensible = base.renal.external.insensible.water;
const d2 = Math.abs(respWater - renalInsensible);
renalValidate(base.renal);
assert.ok(d2 <= TOL.handoff, `呼吸失水与水账不闭合：${d2}`);
console.log('[2] 呼吸失水 ↔ 水账本（逐秒速率积分一次入账）');
console.table([{
  呼吸逐秒积分mL: +respWater.toFixed(6),
  水账externalInsensiblemL: +renalInsensible.toFixed(6),
  允许误差mL: TOL.handoff,
  残差: d2.toExponential(2),
  判定: d2 <= TOL.handoff ? '一致 / PASS（无漏计）' : '不一致',
}]);
console.log('  口径说明：呼吸失水只以 insensible 一项入水账；体温蒸发走皮肤水盆，不重复进 external。'
  + `水账 validate 全式通过（阈值 ${TOL.ledger}），无重复计。`);
console.log('');

// ---- [3] 出汗合计 ↔ 体温调节蒸发 ----
const sweatLedger = base.renal.external.sweat.water;
const secTotal = base.therm.secTotal;
const evapTotal = base.therm.evapTotal;
const dripTotal = base.therm.dripTotal;
const skinWater = base.therm.waterSkin;
const dSec = Math.abs(sweatLedger - secTotal);
const dSkin = Math.abs(secTotal - evapTotal - dripTotal - skinWater);
assert.ok(dSec <= TOL.handoff, `水账出汗与体温分泌不一致：${dSec}`);
assert.ok(dSkin <= TOL.skin, `体温皮肤水守恒不成立：${dSkin}`);
const evapGap = sweatLedger - evapTotal;
console.log('[3] 出汗合计 ↔ 体温调节蒸发（分泌 vs 蒸发口径辨析）');
console.table([{
  水账出汗mL: +sweatLedger.toFixed(6),
  体温分泌secTotalMl: +secTotal.toFixed(6),
  体温蒸发evapTotalMl: +evapTotal.toFixed(6),
  滴落dripTotalMl: +dripTotal.toFixed(6),
  皮肤余水waterSkinMl: +skinWater.toFixed(6),
  允许误差mL: TOL.handoff,
  分泌残差: dSec.toExponential(2),
  皮肤水残差: dSkin.toExponential(2),
  分泌判定: dSec <= TOL.handoff ? '一致 / PASS' : '不一致',
}]);
console.log(`  蒸发口径：出汗合计 − 蒸发 = ${evapGap.toFixed(6)} mL，恒等于`
  + `滴落 ${dripTotal.toFixed(6)} + 皮肤余水 ${skinWater.toFixed(6)} mL；`
  + `逐项残差 ${dSkin.toExponential(2)} ≤ ${TOL.skin}。`);
if (Math.abs(evapGap) <= TOL.handoff) {
  console.log('  判定：出汗合计与「体温分泌量」「蒸发量」本次都相等（蒸发能力足、滴落与皮肤余水均为 0）；'
    + '但两者口径不同：分泌先从可用水出账，蒸发只动皮肤水盆，不该改模型让两者恒等。');
} else {
  console.log('  判定：出汗合计与「体温分泌量」一致；与「蒸发量」不等属口径不同（分泌→皮肤→蒸发/滴落/余水），'
    + '不是缺陷，也不该改模型让两者相等。');
}
console.log('');

// ---- 三时刻三账本数值表 ----
console.log('24 h 中三个时刻的三账本数值（同一份基线运行）');
console.table(base.samples);
console.table(noUrine.samples.map((s) => ({ 分钟: s.minute, 反事实_血量代理mL: s.循环_总血量代理mL,
  反事实_分钟初可用水mL: s.泌尿_分钟初可用水mL, 反事实_产尿累计mL: s.泌尿_产尿累计mL })));
console.log('✔ 三项跨账本联验完成：三项数值一致性均通过；口径说明 3 条（血量代理系数与采样时点、'
  + '呼吸失水与皮肤蒸发分账、出汗分泌与蒸发分属两盆），均未改模型。');
