// 经验轨迹对照（只读、离线、不拟合）：把公开原始研究的崴脚疼痛时序与停练长期变化，
// 拿来和本项目现有的 recovery.applyAll / adaptation.adaptRun 读数逐点并列。
// 目的不是把系数调成文献值，而是标出「能对齐的指标差多少」和「为什么不能比」。
//
// 数据来源（公开研究，人工转录自公开表格/摘要；运行时不联网、不下载、不读真实角色资料）：
//  [1] Bleakley CM, O'Connor SR, Tully MA, et al. Effect of accelerated rehabilitation on
//      function after ankle sprain: randomised controlled trial. BMJ 2010;340:c1964.
//      doi:10.1136/bmj.c1964  PMID 20457737
//      - Table 1: 伤后时间 standard 57.3(29.8) h / exercise 49.7(32.5) h → 基线≈伤后 2 天（T2）
//      - Table 2: LEFS(0–80)、pain at rest / pain on activity（10 cm VAS，表中记 0–100）、swelling
//      - Fig 4: pain with activity 均值时序， whiskers=95%CI；图上未逐点标数字，定量用 Table 2
//      - 两组：standard=PRICE + 第 1 周起统一康复；exercise=早期治疗性运动 + 统一康复
//        → 对照组不是「无干预」，不可当纯休息组；LEFS 是主观功能分，不可当 bearingCap
//  [2] Coyle EF, Martin WH, Sinacore DR, Joyner MJ, Hagberg JM, Holloszy JO. Time course of
//      loss of adaptations after stopping prolonged intense endurance training.
//      J Appl Physiol 1984;57(6):1857–1864. doi:10.1152/jappl.1984.57.6.1857  PMID 6511559
//      - 摘要/正文：停练 12/21/56/84 天；VO2max 单位 mL·kg⁻¹·min⁻¹；久坐对照 43.3
//      - 原始论文 Table 2：pre 62.1，12d 57.7，21d 57.9，56d 53.2，84d 50.8。
//      - VO2max 有量纲，不等于本项目无量纲 adaptation / age；只做「相对基线保留分数」对照
//
// 状态：非生产、非拟合、非线上；不改任何系数、不改旧断言。
// 跑法：node scripts/sim-body-calibrate-trajectories.mjs
import assert from 'node:assert/strict';
import { applyAll } from './sim-body-recovery.mjs';
import { adaptRun, vo2max } from './sim-body-adaptation.mjs';

// ---------------------------------------------------------------------------
// 公开数据（转录常量，非运行时下载；不读真实角色资料）
// ---------------------------------------------------------------------------
const SOURCES = Object.freeze({
  bleakley: 'Bleakley et al., BMJ 2010;340:c1964, doi:10.1136/bmj.c1964 — Table 1/2, Fig 4',
  coyle: 'Coyle et al., J Appl Physiol 1984;57(6):1857-1864, doi:10.1152/jappl.1984.57.6.1857 — 摘要',
  coyleTable: 'Coyle 1984 原始论文 Table 2，体重归一 VO2max 均值±SE',
});

// Table 2：时间点是「伤后」天；基线 ≈ T+2d（Table 1 的 57.3/49.7 h）。
// 10 cm VAS 在表中记作 0–100。LEFS 0–80 单列，不作承重。
const BLEAKLEY = Object.freeze({
  day: [2, 7, 14, 21, 28], // baseline(≈T+2d), week1..week4 after injury
  painRestVAS: { standard: [25.8, 10.3, 5.9, 3.1, 1.7], exercise: [22.7, 6.2, 3.6, 2.0, 1.9] },
  painActivityVAS: { standard: [54.0, 33.5, 18.7, 11.9, 8.9], exercise: [57.5, 28.9, 20.1, 12.3, 9.5] },
  lefs: { standard: [35.8, 52.1, 61.8, 69.1, 71.9], exercise: [36.2, 57.9, 68.6, 71.5, 74.9] },
  baselineHoursAfterInjury: { standard: 57.3, exercise: 49.7 },
  fig4: 'pain with activity 均值时序，95%CI 误差线；图上未逐点标数字，使用 Table 2 原值',
  betweenGroupPainP: 0.3514,
});

// Coyle：VO2max 单位 mL·kg⁻¹·min⁻¹；保留分数 = 该天 / pre。
const COYLE = Object.freeze({
  day: [12, 21, 56, 84],
  vo2maxMLkgMin: { pre: 62.1, d12: 57.7, d21: 57.9, d56: 53.2, d84: 50.8 },
  se: { pre: 3.3, d12: 2.6, d21: 3.1, d56: 2.1, d84: 1.9 },
  sedentaryControl: 43.3,
  enzymeHalfTimeDays: 12,
});

// ---------------------------------------------------------------------------
// 缺口账：不能比 / 只能是方向 / 单位不可换算的，逐条记下，不硬拟合
// ---------------------------------------------------------------------------
const gaps = [];
const gap = (id, note) => gaps.push({ id, note });

gap('fig4-image-only',
  'Fig 4 只有活动痛的方向（两组都下降、CI 重叠、组间 P=0.3514），图上未逐点标数字；'
  + '定量对照改用同研究 Table 2，不从图上读数拟合。');
gap('rest-vs-activity',
  '模型只有一个 pain 通道，未区分静息痛与活动痛；本研究两者分别测量（试验两种读数各自记录）。'
  + '下表把 pain 对照活动痛只是声明的口径选择，不是等价。');
gap('lefs-not-bearingcap',
  'LEFS(0–80) 是主观下肢功能分，与模型 bearingCap(0–1) 没有已发表换算；'
  + '不把 LEFS 当承重上限，不参与拟合。');
gap('control-not-no-intervention',
  'standard 组在 PRICE 之外，第 1 周起两组都做统一康复训练；'
  + '对照组不是无干预/纯休息，模型也没有治疗臂，不做「休息 vs 运动」归因。');
gap('baseline-t2-approx',
  `基线按 T+2d 取整；原文 Table 1 为 ${BLEAKLEY.baselineHoursAfterInjury.standard}/`
  + `${BLEAKLEY.baselineHoursAfterInjury.exercise} h（约 2.1–2.4 d），这是声明的取整不是作者数据。`);
gap('vo2max-unit-mismatch',
  'VO2max(mL·kg⁻¹·min⁻¹) 是有量纲生理量；adaptation/age 是无量纲设计标量，'
  + '无已发表换算。只对齐「相对基线保留分数」，不是单位换算，也不是把 VO2max 当适应或年龄。');
gap('no-raw-subjects',
  '公开表为组汇总统计，没有逐受试者原始数据；不能拟合个体轨迹，只并列组均值。');
gap('coyle-absolute-vs-normalized',
  '原始 Table 2 同时报 L/min 和 mL/kg/min。摘要百分比按绝对摄氧量，脚本使用体重归一列，二者各自保留。');
gap('coyle-plateau-and-floor',
  'Coyle 的 VO2max 在 ~56d 后趋稳且 84d 仍高于久坐对照(50.8 vs 43.3)；'
  + '模型 DETRAIN 是逐日指数、无地板/残留，结构不同，不做参数对齐。');

// ---------------------------------------------------------------------------
// 模型轨迹：直接复用现有纯接口，不改其内部常数
// ---------------------------------------------------------------------------
const INJ0 = Object.freeze({
  injuryId: null, pain: 0, load: 0, repairSpeed: 1, repair: 0, bearingCap: 1,
  distance: 0, spent: 0, charged: [], log: [],
});
const ADAPT0 = Object.freeze({
  age: 1, adaptation: 0, fatigue: 0, reserve: 0.8,
  trainedToday: false, seen: [], log: [],
});

// 崴脚：T0 受伤，随后只给 tick（无新伤、无负重脉冲），按伤后天数读 pain。
// 单例轨迹对应「典型病程」，不冒充 standard / exercise 两个治疗臂。
export function bleakleyModelTrajectory() {
  let inj = applyAll(INJ0, [{ type: 'injure', id: 'empirical-sprain' }]);
  const atInjuryDisplay = inj.pain * 100;
  const rows = [];
  let prevDay = 0;
  for (const day of BLEAKLEY.day) {
    inj = applyAll(inj, [{ type: 'tick', dt: (day - prevDay) * 24 }]);
    prevDay = day;
    rows.push({ day, pain: inj.pain, painDisplay: inj.pain * 100,
      repair: inj.repair, bearingCap: inj.bearingCap });
  }
  return { atInjuryDisplay, rows };
}

// 停练：把「训练后的适应」声明归一化为 1.0（无量纲参照，不是 VO2max 的数值），
// 之后只给 tick、不给 train/activity，读 adaptation 保留分数。
export function coyleModelTrajectory() {
  let s = { ...ADAPT0, adaptation: 1, reserve: 1 };
  const rows = [];
  let prevDay = 0;
  for (const day of COYLE.day) {
    s = adaptRun(s, [{ type: 'tick', days: day - prevDay }]);
    prevDay = day;
    rows.push({ day, adaptation: s.adaptation, retention: s.adaptation / 1, vo2max: vo2max(s), age: s.age });
  }
  return rows;
}

const observedRetention = (day) => COYLE.vo2maxMLkgMin[`d${day}`] / COYLE.vo2maxMLkgMin.pre;

// 增量保留口径：扣掉久坐基线 43.3 后的训练增量，观察与模型同尺度。
// 观察侧 (vo2max−43.3)/(62.1−43.3)，模型侧用 vo2max(s) 同一公式，两列并列对照。
const SED_VO2 = COYLE.sedentaryControl;
const PRE_VO2 = COYLE.vo2maxMLkgMin.pre;
const incrementRetentionOf = (vo2) => (vo2 - SED_VO2) / (PRE_VO2 - SED_VO2);
const observedIncrementRetention = (day) => incrementRetentionOf(COYLE.vo2maxMLkgMin[`d${day}`]);

// ---------------------------------------------------------------------------
// 单元自检：单位、量纲、声明口径、可复现性、缺口账
// ---------------------------------------------------------------------------
function unitSelfCheck() {
  // 观察值单位/量程
  for (const arm of ['standard', 'exercise']) {
    for (const v of BLEAKLEY.painRestVAS[arm]) assert.ok(v >= 0 && v <= 100, '静息痛须在 0–100 VAS');
    for (const v of BLEAKLEY.painActivityVAS[arm]) assert.ok(v >= 0 && v <= 100, '活动痛须在 0–100 VAS');
    for (const v of BLEAKLEY.lefs[arm]) assert.ok(v >= 0 && v <= 80, 'LEFS 须在 0–80');
    assert.equal(BLEAKLEY.lefs[arm].length, BLEAKLEY.day.length, 'LEFS 与时间点对齐');
  }
  for (const v of Object.values(COYLE.vo2maxMLkgMin)) {
    assert.ok(v >= 30 && v <= 80, 'VO2max 须在 mL·kg⁻¹·min⁻¹ 的可信区间');
  }
  assert.ok(COYLE.sedentaryControl < COYLE.vo2maxMLkgMin.d84, '84d 后仍高于久坐对照');

  // 模型字段是无量纲 0–1；映射 0–1 → 0–100 只是声明的读数口径
  const ble = bleakleyModelTrajectory();
  assert.ok(ble.atInjuryDisplay > 0 && ble.atInjuryDisplay <= 100, '模型疼痛映射后落在 0–100');
  for (const r of ble.rows) {
    assert.ok(r.pain >= 0 && r.pain <= 1, '模型 pain 无量纲 0–1');
    assert.ok(r.bearingCap >= 0.25 && r.bearingCap <= 1, 'bearingCap 无量纲 0–1');
    assert.ok(r.repair >= 0 && r.repair <= 1, 'repair 无量纲 0–1');
  }
  const co = coyleModelTrajectory();
  for (const r of co) {
    assert.ok(r.retention >= 0 && r.retention <= 1, 'adaptation 保留分数 0–1');
    assert.ok(r.age <= 1 && r.age > 0.9, 'age 只按日缓慢漂移，84 天内不得大幅变化');
    assert.ok(r.vo2max >= 43.3 && r.vo2max <= 62.1, '模型 VO2max 量程 43.3–62.1');
  }
  for (let i = 1; i < co.length; i++) {
    assert.ok(co[i].vo2max < co[i - 1].vo2max, '模型 VO2max 随停练单调下降');
  }
  assert.ok(vo2max({ adaptation: 0 }) >= 43.3, '无训练时 vo2max 不低于久坐地板 43.3');
  // 0.85^84 应远小于观察保留分数：差异是结论，不是拟合目标。
  assert.ok(co.at(-1).retention < 1e-4 && observedRetention(84) > 0.8,
    '结构差异须如实暴露，不得为对齐而改 DETRAIN');

  // 纯函数可复现；缺口账非空（说明确实标了不可比处）
  assert.deepEqual(bleakleyModelTrajectory(), ble, '同输入同输出');
  assert.deepEqual(coyleModelTrajectory(), co, '同输入同输出');
  assert.ok(gaps.length >= 8, '缺口账须记录不可比项');
  return { ble, co };
}

// ---------------------------------------------------------------------------
// 输出
// ---------------------------------------------------------------------------
const f = (x, n = 2) => Number.isFinite(x) ? x.toFixed(n) : String(x);

function report() {
  const { ble, co } = unitSelfCheck();

  console.log('=== 经验轨迹对照（离线、只读、不拟合；不改系数）===');
  console.log(`出处 [1] ${SOURCES.bleakley}`);
  console.log(`出处 [2] ${SOURCES.coyle}`);
  console.log(`出处 [2数值] ${SOURCES.coyleTable}`);
  console.log('复现：node scripts/sim-body-calibrate-trajectories.mjs');

  console.log('\n--- 1) Bleakley 2010 崴脚疼痛：观察 vs 模型 ---');
  console.log('单位：观察=10cm VAS 折算 0–100（Table 2）；模型=pain(0–1)×100（声明口径，非单位换算）。');
  console.log('工况：伤后基线≈T+2d，随后 7/14/21/28d；模型 T0 injure + applyAll tick，无新伤/无负重脉冲。');
  console.log(`模型 T0 疼痛 ${f(ble.atInjuryDisplay, 1)}（观察基线已约伤后 2d，故不直接比 T0）。`);
  console.log(' 天 | 活动痛 观察 std/exe | 模型痛(展示分) | 静息痛 观察 std/exe');
  ble.rows.forEach((r, i) => {
    const oa = BLEAKLEY.painActivityVAS.standard[i];
    const ob = BLEAKLEY.painActivityVAS.exercise[i];
    const ra = BLEAKLEY.painRestVAS.standard[i];
    const rb = BLEAKLEY.painRestVAS.exercise[i];
    console.log(` ${String(r.day).padStart(2)} | ${f(oa, 1).padStart(6)}/${f(ob, 1).padEnd(6)}`
      + ` | ${f(r.painDisplay, 1).padStart(6)} | ${f(ra, 1).padStart(6)}/${f(rb, 1).padEnd(6)}`);
  });
  console.log(`修复/承重（模型）：修复 ${f(ble.rows[0].repair, 3)}→${f(ble.rows.at(-1).repair, 3)}，`
    + `bearingCap ${f(ble.rows[0].bearingCap, 3)}→${f(ble.rows.at(-1).bearingCap, 3)}；`
    + `观察端 LEFS 未用于承重（见缺口 lefs-not-bearingcap）。`);
  console.log(`Fig 4 只给方向：${BLEAKLEY.fig4}；组间活动痛 P=${BLEAKLEY.betweenGroupPainP}。`);

  console.log('\n--- 2) Coyle 1984 停练增量保留：观察 vs 模型 ---');
  console.log('单位：观察 VO2max mL·kg⁻¹·min⁻¹ → 增量保留 (vo2max−43.3)/(62.1−43.3)；模型同口径用 vo2max(s)。');
  console.log('工况：训练后停练 12/21/56/84d；模型 adaptation@trained=1 + adaptRun tick，无训练事件。');
  console.log(' 天 | VO2max(mL/kg/min) | 观察增量保留 | 模型VO2max | 模型增量保留');
  co.forEach((r, i) => {
    const day = r.day;
    const vo = COYLE.vo2maxMLkgMin[`d${day}`];
    const oir = observedIncrementRetention(day);
    const mir = incrementRetentionOf(r.vo2max);
    console.log(` ${String(day).padStart(2)} | ${f(vo, 1).padStart(7)} ± ${f(COYLE.se[`d${day}`], 1).padEnd(4)}`
      + ` | ${f(oir, 3).padStart(7)} | ${f(r.vo2max, 1).padStart(7)} | ${f(mir, 3).padStart(7)}`);
  });
  console.log(`pre=${COYLE.vo2maxMLkgMin.pre}，久坐对照=${COYLE.sedentaryControl}；`
    + `84d 观察增量保留 ${f(observedIncrementRetention(84), 3)} 仍高于 0（见缺口 coyle-plateau-and-floor），`
    + `模型增量保留 ${f(incrementRetentionOf(co.at(-1).vo2max), 3)}（0.85^n 无量纲，见缺口 vo2max-unit-mismatch）。`);

  console.log('\n--- 缺口账（不可比 / 只有方向 / 单位不可换算，均不硬拟合）---');
  gaps.forEach((g, i) => console.log(` ${i + 1}. [${g.id}] ${g.note}`));

  console.log('\n--- 收尾 ---');
  console.log('单元自检：单位/量程/口径/复现性/缺口账 全过；本脚本离线运行，复用独立模拟的原有系数。');
  console.log('状态：非生产/非拟合/非线上。差异是筛查结果。观察和模型缺同尺度映射，保留疼痛、负重修复和适应的未校准状态。');
}

report();
