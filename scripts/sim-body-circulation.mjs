// 独立循环短时模拟：静坐→突然起身→站稳→走动→坐下，按秒推进。
// 起身＝中心/外周等量转移（总量守恒）；压力反射一阶滞后调心率与阻力；
// 肌肉活动增需求也增回流；血氧固定，脑供血由血流×灌注推导，头晕只看脑流量持续不足。
// 数字全是【设计】低阶取值，非生理拟合、非临床；不接运行时/真实资料，不改既有脚本或断言。
// 合同见 docs/ai拟人化/身体框架/循环系统/02-运作规格.md 第九节。
// 跑法：node scripts/sim-body-circulation.mjs
import assert from 'node:assert/strict';

// 【设计】低阶系数，量纲自洽；不是人体实测值
const P = Object.freeze({
  TOTAL: 5000, CENTRAL0: 1000,
  SV_PER_ML: 0.07, SV_MAX: 150,
  HR0: 70, HR_MIN: 40, HR_MAX: 200,
  TPR0: 19, MAP_SET: 93,
  STAND_TRANSFER: 300, STAND_RETURN_FRAC: 0.3,
  TAU_STAND: 15, TAU_SIT: 6, TAU_TINY: 2,
  MUSCLE_PUMP: 8,
  K_ERR: 0.02, TAU_REFLEX: 4, HR_GAIN: 40, TONE_GAIN: 0.6,
  DRIVE_MAX: 0.6, TONE_MIN: 0.3, TONE_MAX: 2,
  ACTIVITY_HR: 25, ACTIVITY_VASODIL: 0.35,
  MUSCLE_REST: 900,
  MUSCLE_DEMAND: 6000,
  MAP_AUTOREG: 85, AUTOREG_MIN: 0.4, BRAIN_PCT0: 0.15,
  HEART_PCT: 0.05, OTHER_MIN: 600,
  SPO2: 98, HB: 130, PAO2: 95,
  BRAIN_FLOW0: 735, BRAIN_THRESHOLD: 588,
  DIZZY_ON: 3, DIZZY_OFF: 3,
  TINY_TRANSFER: 20,
});
const CAO2 = 1.34 * P.HB * P.SPO2 / 100 + 0.003 * P.PAO2; // mL O2/L ≈171，全程固定
const DURATION = 100, STAND_AT = 21, WALK_END = 70, SIT_AT = 71;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const near = (a, b, msg, tol = 1e-6) => assert.ok(Math.abs(a - b) < tol, `${msg}: ${a} vs ${b}`);

function activityAt(t) {
  if (t >= 41 && t <= 44) return (t - 40) / 4;   // 渐入 0.25/0.5/0.75/1
  if (t >= 45 && t <= 68) return 1;
  if (t >= 69 && t <= 70) return (71 - t) / 2;   // 渐出 1/0.5
  return 0;
}
function postureAt(t) {
  if (t < STAND_AT) return '静坐';
  if (t <= WALK_END) return t < 41 ? '站稳' : '走动';
  return '坐下';
}

// ===========================================================================
// 红灯：断言先于实现写好（simulate 为函数声明，可提前调用）
// ===========================================================================
export function simulate({
  compensation = true, tinyDip = false,
  from = null, until = DURATION,
  activityOf = activityAt, postureOf = postureAt,
  standAt = STAND_AT, sitAt = SIT_AT, dayMode = false,
} = {}) {
  let central = from ? from.central : P.CENTRAL0;
  let drive = from ? from.drive : 0;
  let lowSec = from ? from.lowSec : 0;
  let goodSec = from ? from.goodSec : 0;
  let dizzy = from ? from.dizzy : false;
  const rows = [];
  const t0 = from ? from.t : 0;

  for (let t = t0 + 1; t <= until; t++) {
    const activity = activityOf(t);
    const posture = postureOf(t);
    let peripheral = P.TOTAL - central;

    // 1. 容量：事件当秒只做等量转移；之后才逐步回流（事件秒不做慢回流）
    if (t === standAt) central -= tinyDip ? P.TINY_TRANSFER : P.STAND_TRANSFER;
    if (t > standAt) {
      const sitting = dayMode ? posture === '静坐' : t >= sitAt;
      const target = tinyDip || sitting ? P.CENTRAL0
        : P.CENTRAL0 - P.STAND_TRANSFER * (1 - P.STAND_RETURN_FRAC);
      const tau = tinyDip ? P.TAU_TINY : sitting ? P.TAU_SIT : P.TAU_STAND;
      let d = (target - central) / tau;
      if (!tinyDip && activity > 0) d += P.MUSCLE_PUMP * activity;
      central += d;
    }
    peripheral = P.TOTAL - central;

    // 2–3. 泵与血管（当秒用上一秒的 drive，滞后就在这里）
    const sv = clamp(P.SV_PER_ML * central, 0, P.SV_MAX);
    const hr = clamp(P.HR0 + drive * P.HR_GAIN + activity * P.ACTIVITY_HR, P.HR_MIN, P.HR_MAX);
    const co = hr * sv / 1000;
    const tone = clamp(1 + drive * P.TONE_GAIN - activity * P.ACTIVITY_VASODIL, P.TONE_MIN, P.TONE_MAX);
    const tpr = P.TPR0 * tone;
    const map = co * tpr;

    // 4. 反射滞后：当秒算出的目标从下一秒起才影响心率/阻力
    const targetDrive = compensation ? clamp((P.MAP_SET - map) * P.K_ERR, 0, P.DRIVE_MAX) : 0;
    drive += (targetDrive - drive) / P.TAU_REFLEX;

    // 5. 脑：血氧固定，脑供血由血流与灌注推导
    const brainPct = P.BRAIN_PCT0 * clamp(map / P.MAP_AUTOREG, P.AUTOREG_MIN, 1);
    const brainFlow = co * 1000 * brainPct;
    const brainO2 = brainFlow / 1000 * CAO2;

    // 6. 分区：脑、心先锁，肌肉只拿剩余的一份，其余给胃肠/肾/皮
    const total = co * 1000;
    const heartFlow = P.HEART_PCT * total;
    const remaining = total - brainFlow - heartFlow;
    const muscleDemand = P.MUSCLE_REST + (P.MUSCLE_DEMAND - P.MUSCLE_REST) * activity;
    const muscleFlow = clamp(Math.min(muscleDemand, remaining - P.OTHER_MIN), 0, remaining);
    const otherFlow = remaining - muscleFlow;

    // 7. 头晕看脑流量持续不足，不看血氧
    const low = brainFlow < P.BRAIN_THRESHOLD;
    lowSec = low ? lowSec + 1 : 0;
    goodSec = low ? 0 : goodSec + 1;
    if (lowSec >= P.DIZZY_ON) dizzy = true;
    if (dizzy && goodSec >= P.DIZZY_OFF) dizzy = false;

    rows.push({
      t, posture, activity, central, peripheral, sv, hr, tone, co, tpr, map, drive,
      brainFlow, brainO2, total, heartFlow, muscleDemand, muscleFlow, remaining, otherFlow,
      spo2: P.SPO2, low, dizzy,
    });
  }
  return { rows, state: { t: until, central, drive, lowSec, goodSec, dizzy } };
}


if (import.meta.main) {
const main = simulate({});
const tiny = simulate({ tinyDip: true });
const noComp = simulate({ compensation: false });

// 1. 守恒：血量两池恒定、四区合计=实际总输出、肌肉不超剩余供给与需求
assert.equal(main.rows.length, DURATION, `须产出 t=1..${DURATION}`);
for (const r of main.rows) {
  near(r.central + r.peripheral, P.TOTAL, `t=${r.t} 中心+外周守恒`);
  near(r.heartFlow + r.brainFlow + r.muscleFlow + r.otherFlow, r.total, `t=${r.t} 四区合计=总输出`);
  assert.ok(r.muscleFlow <= r.remaining + 1e-9, `t=${r.t} 肌肉不超剩余供给`);
  assert.ok(r.muscleFlow <= r.muscleDemand + 1e-9, `t=${r.t} 肌肉不超需求`);
  for (const k of ['central', 'peripheral', 'sv', 'hr', 'co', 'map', 'brainFlow', 'muscleFlow', 'otherFlow']) {
    assert.ok(r[k] >= 0, `t=${r.t} ${k} 不得为负：${r[k]}`);
  }
  assert.equal(r.spo2, P.SPO2, `t=${r.t} 血氧固定`);
}
console.log('[测试1] 逐秒血量守恒 + 分区合计=总输出 + 肌肉供给上限：通过');

// 2. 起身等量转移、每搏量下降；反射有滞后
const before = main.rows[STAND_AT - 2], at = main.rows[STAND_AT - 1], later = main.rows[STAND_AT + 4];
near(before.central - at.central, P.STAND_TRANSFER, '起身中心恰减 300 mL');
near(at.peripheral - before.peripheral, P.STAND_TRANSFER, '起身外周恰增 300 mL');
assert.ok(at.sv < before.sv, '每搏量随回流下降');
assert.equal(at.hr, P.HR0, '起身当秒心率仍静息（当秒用旧 drive）');
assert.ok(at.drive < (P.MAP_SET - at.map) * P.K_ERR, '当秒 drive 只走四分之一，未到目标');
assert.ok(later.drive > at.drive && later.hr > at.hr && later.tone > at.tone,
  '数秒后反射才调心率与血管阻力（滞后）');
console.log('[测试2] 起身等量转移 + 每搏量下降 + 反射滞后：通过');

// 3. 同血氧但脑供血变化；脑氧输送随血流降
const baseline = main.rows[0];
const minBrain = Math.min(...main.rows.map((r) => r.brainFlow));
const minBrainO2 = Math.min(...main.rows.map((r) => r.brainO2));
assert.ok(minBrain < P.BRAIN_FLOW0 * 0.8, `脑供血须短降 ≥20%，实际最低 ${minBrain.toFixed(1)}`);
assert.ok(minBrainO2 < baseline.brainO2 * 0.8, '脑氧输送随血流降，不是血氧掉');
assert.ok(main.rows.every((r) => r.spo2 === P.SPO2), '血氧全程 98% 不变');
console.log('[测试3] 血氧不变而脑供血/脑氧输送变化：通过');

// 4. 短暂头晕且恢复
const dizzyRows = main.rows.filter((r) => r.dizzy);
assert.ok(dizzyRows.length >= 2 && dizzyRows.length <= 15, `头晕须短暂，实际 ${dizzyRows.length} s`);
assert.ok(dizzyRows[0].t > STAND_AT, '头晕出现在起身后');
const last = main.rows[main.rows.length - 1];
assert.equal(last.dizzy, false, '头晕最终解除');
assert.ok(last.brainFlow >= P.BRAIN_FLOW0 * 0.95, '脑供血恢复到 0.95× 以上');
console.log('[测试4] 脑差时短暂头晕且恢复：通过');

// 5. 对照：无起身、20 mL 短降 2 s 回弹 —— 不头晕
assert.equal(tiny.rows.filter((r) => r.dizzy).length, 0, '无起身短降不头晕');
assert.ok(Math.min(...tiny.rows.map((r) => r.brainFlow)) > P.BRAIN_THRESHOLD, '短降未越过脑阈值');
console.log('[测试5] 无起身短降不头晕：通过');

// 6. 对照：关掉代偿恢复更慢
const recovery = (s, tol) => {
  const r = s.rows.find((x) => x.t >= STAND_AT && Math.abs(x.map - P.MAP_SET) <= tol);
  return r ? r.t : Infinity;
};
assert.ok(recovery(main, 10) < recovery(noComp, 10), '关代偿后 MAP 回到 ±10 mmHg 更晚');
assert.ok(noComp.rows[39].map < main.rows[39].map - 8, '关代偿站稳期 MAP 至少低 8 mmHg');
console.log('[测试6] 关掉代偿恢复更慢：通过');

// 7. 走动需求/回流与坐下逐步回落
const walk = main.rows.find((r) => r.t === 55);
assert.equal(walk.activity, 1);
assert.ok(walk.muscleDemand > 0 && walk.muscleFlow > 0 && walk.muscleFlow < walk.muscleDemand,
  '需求大于剩余供给时只给剩余');
assert.ok(walk.central > main.rows.find((r) => r.t === 40).central, '肌肉回流抬高中心血量');
const peakHr = Math.max(...main.rows.filter((r) => r.t >= 41 && r.t <= 70).map((r) => r.hr));
assert.ok(peakHr > P.HR0 + 10, '走动心率升');
assert.ok(Math.abs(last.hr - P.HR0) <= 3 && Math.abs(last.map - P.MAP_SET) <= 4, '坐下逐步回基线');
console.log('[测试7] 走动需求/回流 + 坐下逐步回落：通过');

// ===========================================================================
// 实现：纯函数，按秒推进；容量两池 + 反射滞后量，其余现算
// ===========================================================================
// ===========================================================================
// 输出：真实运行读数（由逐秒状态算出，不是写死的曲线）
// ===========================================================================
console.log('\n--- 主场：静坐 → t=21 起身 → 站稳 → 走动 → 坐下（按秒）---');
console.log('  t   阶段   MAP     HR    CO     每搏   脑血流   肌血流   中心    drive  头晕');
for (const t of [1, 20, 21, 23, 28, 40, 45, 55, 68, 71, 80, 100]) {
  const r = main.rows[t - 1];
  console.log(`  ${String(r.t).padStart(3)} ${r.posture}  ${r.map.toFixed(1).padStart(5)}`
    + ` ${r.hr.toFixed(1).padStart(5)} ${r.co.toFixed(2).padStart(5)} ${r.sv.toFixed(1).padStart(5)}`
    + ` ${r.brainFlow.toFixed(0).padStart(6)} ${r.muscleFlow.toFixed(0).padStart(6)}`
    + ` ${r.central.toFixed(0).padStart(5)} ${r.drive.toFixed(3).padStart(6)}  ${r.dizzy ? '是' : '否'}`);
}
console.log(`  脑血流 静息 ${baseline.brainFlow.toFixed(0)} → 最低 ${minBrain.toFixed(0)} mL/min（${(minBrain / baseline.brainFlow * 100).toFixed(0)}%）`
  + `；脑氧输送 ${baseline.brainO2.toFixed(0)} → ${minBrainO2.toFixed(0)} mL O2/min；血氧恒 ${P.SPO2}%`);
console.log(`  头晕 ${dizzyRows.length} s（t=${dizzyRows[0]?.t}–${dizzyRows[dizzyRows.length - 1]?.t}），末秒脑血流 ${last.brainFlow.toFixed(0)}`);

console.log('\n--- 对照 ---');
console.log(`  无起身短降：最低脑血流 ${Math.min(...tiny.rows.map((r) => r.brainFlow)).toFixed(0)} mL/min，头晕 ${tiny.rows.filter((r) => r.dizzy).length} s`);
console.log(`  关代偿：MAP 回 ±10 mmHg 于 t=${recovery(noComp, 10)}（主场 t=${recovery(main, 10)}），`
  + `站稳期 t=40 MAP ${noComp.rows[39].map.toFixed(1)} vs ${main.rows[39].map.toFixed(1)} mmHg`);

const maxResidual = Math.max(...main.rows.map((r) => Math.abs(
  r.heartFlow + r.brainFlow + r.muscleFlow + r.otherFlow - r.total,
)));
console.log(`\n分区合计最大残差 ${maxResidual.toExponential(2)}；血量恒 ${P.TOTAL} mL；CaO₂ ${CAO2.toFixed(1)} mL O2/L`);
console.log('说明：以上全是【设计】低阶取值（见规格第九节），非生理拟合、非临床，不接线上/生产数据。');
}
