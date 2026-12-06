// 独立免疫病程/局部修复/快慢压力模拟：三组短小独立模型（第 9 项，合成输入，未接线上）。
// 合同见 docs/ai拟人化/身体框架/免疫系统/02-运作规格.md 第十三节。
// 全部系数为【设计假设】纯示意值，无实测/临床含义；不做生理拟合、不接线上/真实资料。
// 不宣称生产、闭环或全天跨系统事务；前序回归 scripts/sim-body-sleep-phase.mjs（本脚本不复制其断言）。
// 2026-12-05 用户要求解冻「抗体/淋巴/病理分支」（原 2026-12-04 冻结，见 101 文档 §二/§六）：
//   A 组补 IgM/IgG 分项、淋巴回流与淋巴结肿大、局部感染 vs 全身炎症两条路；原有对外读数保持等价。
//   这里只补内部状态，不产生「发烧」这类主观标签——「免疫不发烧」是感知口径，不是状态口径。
// 抗体分项的量级依据：IgM 血清半衰期约 5 d、IgG 约 21 d（教科书 Abbas《Cellular and Molecular Immunology》9e
//   第 1 章；IgG 亦见 Morell 1970, J Clin Invest 49:673–680, DOI 10.1172/JCI106279）。
//   半衰期取自上述来源；生成速率、类别转换滞后/上升段、抗原残留 τ、淋巴结肿大比例均为【设计假设】。
//   淋巴结肿大随病原负荷/局部炎症增大是定性观察（Robbins《Basic Pathology》10e 第 6 章，反应性淋巴结病），
//   本模型只把它压成 0–1 相对量，比例与时间常数仍是【设计假设】。
//   仍只做 0–1 相对量，不做真实滴度。
// TDD：断言先于实现写好（函数声明可提前调用）。
// 跑法：node scripts/sim-body-recovery.mjs
import assert from 'node:assert/strict';

const P = Object.freeze({
  // A 病程负荷
  COURSE_TAU: 36, TEMP_BIAS: 1.2, APP_SUPP: 0.7, CAP_SUPP: 0.8,
  // 睡眠与蛋白供给对免疫的压制：0 按原速度恢复，1 时病程衰减的时间常数翻倍（恢复慢一倍）。
  RESTRAINT_TAU_GAIN: 1.0,
  APP_TAU: 12, CAP_TAU: 30,
  // A' 抗体可检出程度（滞后病程，不做滴度）、淋巴回流、组织负荷
  ANTIBODY_TAU_H: 336, LYMPH_GAIN: 0.4, TISSUE_TAU_H: 720,
  // A'' 抗体分项 / 淋巴 / 病理分支（2026-12-05 解冻，0–1 相对量，不做滴度）
  // 半衰期见文件头来源；以下速率与滞后全为【设计假设】纯示意值。
  IGM_HALF_LIFE_H: 120, IGG_HALF_LIFE_H: 504,      // IgM ≈5 d、IgG ≈21 d（教科书量级）
  IGM_GAIN: 0.012, IGG_GAIN: 0.008,                 // 产生速率常数（每 h，按 0–1 相对量标定）
  ANTIGEN_TAU_H: 240,                               // 抗原残留/生发中心持续刺激 τ（10 d）
  IGG_LAG_H: 72, IGG_SWITCH_TAU_H: 48,              // 类别转换滞后与上升段
  RECALL_LAG_SCALE: 0.3,                            // 二次应答潜伏期缩短（02 规格第四节 0.2–0.5 取 0.3）
  RECALL_IGM_GAIN: 1.5, RECALL_IGG_GAIN: 2,         // 二次应答更强【设计假设】
  LOCAL_TAU_H: 24,                                  // 局部感染负荷消退 τ
  LYMPH_FLOW_GAIN: 0.4,                             // 淋巴回流（相对静息 = 1）随总病原负荷
  LYMPH_SWELL_SYSTEMIC: 0.8, LYMPH_SWELL_LOCAL: 1.1, LYMPH_SWELL_TAU_H: 18, // 淋巴结肿大（0–1）
  // B 局部修复
  REST_PAIN_TAU: 24, ACTIVITY_PAIN_TAU: 2, LOAD_TAU: 48, BASE_REPAIR: 0.5, OVERLOAD_PENALTY: 0.45,
  REPAIR_RATE: 0.008, PAIN_GAIN: 1.2,
  // C 快慢压力
  ACUTE_TAU: 3, SLOW_TAU_H: 14 * 24, ACUTE_GAIN: 20, BASE_GAIN: 20, HR_BASE: 72,
});
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const near = (a, b, msg, tol = 1e-9) => assert.ok(Math.abs(a - b) < tol, `${msg}: ${a} vs ${b}`);
// 一阶生成-清除 dX/dt = source − λ·X 在 dt 内的精确解（source 视为本步常量）。
const advanceLevel = (x, source, lambda, dt) => {
  const kept = Math.exp(-lambda * dt);
  return x * kept + (source / lambda) * (1 - kept);
};

// ===========================================================================
// 红灯：断言先于实现（下列函数为函数声明，可提前调用）
// ===========================================================================

// ===========================================================================
// 实现：三组各自推进，不互相冒充；无病程控制、无生理拟合
// ===========================================================================

// A：course 固定衰减（开环，忽略任何 cure 输入）；三个读数各自滞后；能量只按事件、按 id 去重。
// 病理分支（2026-12-05 解冻）：`path: 'local'` 只写局部负荷，不动 course/体温/食欲/体力，
// 因此 day 的 cytokineAppetiteSuppress（= course×50）也不动；默认（无 path 或 'systemic'）走全身炎症，
// 才动这三个对外读数。局部与全身都驱动淋巴与抗体产生。
export function runIllness(hours, events, init, restraint = 0) {
  let s = {
    ...init,
    seen: [...init.seen],
    localLoad: init.localLoad ?? 0, antigenLoad: init.antigenLoad ?? 0,
    igm: init.igm ?? 0, igg: init.igg ?? 0, exposureHours: init.exposureHours ?? 0,
    recall: init.recall ?? false, antigen: init.antigen ?? null,
    memory: [...(init.memory ?? [])],
    lymphFlow: init.lymphFlow ?? 1, lymphNodeSwelling: init.lymphNodeSwelling ?? 0,
    path: init.path ?? null,
  };
  for (const e of events) {
    if (s.seen.includes(e.id)) continue;
    s.seen.push(e.id);
    s.energy = clamp(s.energy + (e.gain ?? 0) - (e.cost ?? 0), 0, 1);
    if (e.onset != null) {
      const local = e.path === 'local';
      if (local) {
        s.localLoad = clamp(e.onset, 0, 1);
      } else {
        s.course = clamp(e.onset, 0, 1);
        s.tempTarget = 37 + P.TEMP_BIAS * s.course;
      }
      s.exposureHours = 0;
      if (e.antigen) {
        s.recall = s.memory.includes(e.antigen);
        s.antigen = e.antigen;
        if (!s.recall) s.memory = [...s.memory, e.antigen];
      } else {
        s.recall = false;
        s.antigen = null;
      }
      s.path = local
        ? (s.course > 0 ? 'mixed' : 'local')
        : (s.localLoad > 0 ? 'mixed' : 'systemic');
    }
  }
  const igmLambda = Math.LN2 / P.IGM_HALF_LIFE_H;
  const iggLambda = Math.LN2 / P.IGG_HALF_LIFE_H;
  const iggLag = P.IGG_LAG_H * (s.recall ? P.RECALL_LAG_SCALE : 1);
  const igmGain = P.IGM_GAIN * (s.recall ? P.RECALL_IGM_GAIN : 1);
  const iggGain = P.IGG_GAIN * (s.recall ? P.RECALL_IGG_GAIN : 1);
  for (let h = 0; h < hours; h++) {
    const dt = Math.min(1, hours - h);
    // 睡不够、蛋白不够时恢复变慢：只拉长病程衰减的时间常数，不改曲线形状。
    // restraint=0 时 τ 保持原值，逐位不变。
    const courseTau = P.COURSE_TAU * (1 + P.RESTRAINT_TAU_GAIN * Math.min(1, Math.max(0, Number(restraint) || 0)));
    const course = s.course * Math.exp(-dt / courseTau);
    const tempTarget = 37 + P.TEMP_BIAS * course;
    const appetite = s.appetite + ((1 - P.APP_SUPP * course) - s.appetite) * (1 - Math.exp(-dt / P.APP_TAU));
    const staminaCap = s.staminaCap + ((1 - P.CAP_SUPP * course) - s.staminaCap) * (1 - Math.exp(-dt / P.CAP_TAU));
    // 抗体可检出程度随病程上升但滞后（不做滴度，只做 0–1 相对量）；淋巴回流随病程升高；组织负荷累积慢、恢复也慢
    const antibody = (s.antibody ?? 0) + (clamp(course * 1.2, 0, 1) - (s.antibody ?? 0)) * (1 - Math.exp(-dt / P.ANTIBODY_TAU_H));
    const lymph = 1 + P.LYMPH_GAIN * course;
    const tissueLoad = (s.tissueLoad ?? 0) + (course - (s.tissueLoad ?? 0)) * (1 - Math.exp(-dt / P.TISSUE_TAU_H));
    // 解冻新增：局部负荷按自己的 τ 消退；总病原负荷（全身+局部）驱动抗体产生与淋巴回流；
    // IgG 另经「抗原残留 → 类别转换」两段滞后，所以峰值晚于 IgM、回落也慢。
    const localLoad = s.localLoad * Math.exp(-dt / P.LOCAL_TAU_H);
    const pathogenLoad = clamp(course + localLoad, 0, 2); // 两路各 ≤1，此处只防异常初值
    const antigenLoad = s.antigenLoad + (pathogenLoad - s.antigenLoad) * (1 - Math.exp(-dt / P.ANTIGEN_TAU_H));
    const igm = advanceLevel(s.igm, igmGain * pathogenLoad, igmLambda, dt);
    const exposureHours = s.exposureHours + dt;
    const classSwitch = 1 - Math.exp(-Math.max(0, exposureHours - iggLag) / P.IGG_SWITCH_TAU_H);
    const igg = advanceLevel(s.igg, iggGain * antigenLoad * classSwitch, iggLambda, dt);
    const lymphFlow = 1 + P.LYMPH_FLOW_GAIN * pathogenLoad;
    const swellTarget = clamp(P.LYMPH_SWELL_SYSTEMIC * course + P.LYMPH_SWELL_LOCAL * localLoad, 0, 1);
    const lymphNodeSwelling = s.lymphNodeSwelling
      + (swellTarget - s.lymphNodeSwelling) * (1 - Math.exp(-dt / P.LYMPH_SWELL_TAU_H));
    s = { ...s, course, tempTarget, appetite, staminaCap, antibody, lymph, tissueLoad,
      localLoad, antigenLoad, exposureHours, igm, igg, lymphFlow, lymphNodeSwelling };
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

// ===========================================================================
// N10 局部损伤分项（B 组 / injury 相关）：按部位各写一条链，不再用单一全局标量代表全身。
// 既有 applyAll（单部位标量，day 对外读数）原样保留、逐位等价；这里是新增的按部位校准层。
// 公开来源（只取「形状/方向」，系数与函数形式均为【设计假设】，无实测/临床含义）：
//  · 离心收缩致肌损伤与 CK/肌联蛋白(titin) 标记、强度剂量-反应：Hody 等 2019,
//    Front Physiol 10:536, DOI 10.3389/fphys.2019.00536；Chen 等 2020（离心强度
//    10/50/100% MVC → CK 1049/1473/2104 IU·L⁻¹，剂量高则标记高），Eur J Appl Physiol
//    120:267–279, DOI 10.1007/s00421-019-04272-w。
//  · DOMS 时程 24–72 h 达峰、与乳酸无关：Cheung/Hume/Maxwell 2003,
//    Sports Med 33:145–164, DOI 10.2165/00007256-200333020-00005；规格 01-概览.md 取 24–48 h。
//  剂量→损伤饱和式、DOMS 钟形、恢复半衰期与剂量无关均为【设计假设】，文献未给该精确函数。
// ===========================================================================
export const PARTS = Object.freeze(['thigh', 'calf', 'shoulder']);
export const PART = Object.freeze({
  DOSE_TO_DAMAGE: 0.6,     // 离心剂量→损伤的饱和速率【设计假设】
  DOMS_PEAK_H: 36,         // DOMS 峰值滞后（h），落在 24–48 h【设计假设】
  DOMS_GAIN: 1,            // 损伤→DOMS 峰值幅度【设计假设】
  REPAIR_HALF_LIFE_H: 48,  // 恢复半衰期（h），与剂量无关【设计假设】
});

// 每个部位独立状态：离心剂量、损伤（0–1）、DOMS 峰值幅度与峰值时刻。
export function emptyPartInjury() {
  return Object.fromEntries(PARTS.map((part) => [part,
    { eccentricDose: 0, damage: 0, domsAmplitude: 0, domsPeakH: PART.DOMS_PEAK_H }]));
}
// 剂量（离心负荷）→ 损伤：饱和单调 1−exp(−k·dose)；只写指定部位，其余部位原样拷贝。
export function applyEccentric(parts, part, dose) {
  assert.ok(PARTS.includes(part), `未知部位：${part}`);
  assert.ok(Number.isFinite(dose) && dose >= 0, '离心剂量须为有限非负数');
  const next = Object.fromEntries(PARTS.map((p) => [p, { ...parts[p] }]));
  const s = next[part];
  s.eccentricDose += dose;
  s.damage = 1 - Math.exp(-PART.DOSE_TO_DAMAGE * s.eccentricDose);
  s.domsAmplitude = PART.DOMS_GAIN * s.damage;
  return next;
}
// DOMS 时程：h=0 为 0，在 DOMS_PEAK_H（24–48 h）达峰，之后回落（钟形）。
export function domsAt(parts, part, hours) {
  const s = parts[part];
  const h = Math.max(0, hours);
  const peak = s.domsPeakH;
  return s.domsAmplitude * (h / peak) * Math.exp(1 - h / peak);
}
// 恢复：损伤按固定半衰期指数衰减，半衰期只由 PART.REPAIR_HALF_LIFE_H 决定，与剂量无关。
export function damageAfter(parts, part, hours) {
  return parts[part].damage * Math.exp(-Math.LN2 * hours / PART.REPAIR_HALF_LIFE_H);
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

// A'' 2026-12-05 解冻新增：IgM/IgG 分项、淋巴回流/淋巴结肿大、局部感染 vs 全身炎症两条路。
const HEALTHY = Object.freeze({ course: 0, tempTarget: 37, appetite: 1, staminaCap: 1, energy: 1, seen: [] });
const hourSteps = (s, hours) => {
  let out = s;
  for (let i = 0; i < hours; i++) out = runIllness(1, [], out);
  return out;
};
// 初感染：同一抗原 0.9 负荷，逐小时走到 30 天，记录 IgM/IgG 峰值时刻。
const naiveInit = runIllness(0, [{ id: 'expo-1', onset: 0.9, antigen: 'flu-a' }], HEALTHY);
let naiveRun = naiveInit;
let peakIgM = { h: 0, v: 0 };
let peakIgG = { h: 0, v: 0 };
for (let h = 1; h <= 720; h++) {
  naiveRun = runIllness(1, [], naiveRun);
  if (naiveRun.igm > peakIgM.v) peakIgM = { h, v: naiveRun.igm };
  if (naiveRun.igg > peakIgG.v) peakIgG = { h, v: naiveRun.igg };
}
assert.ok(peakIgM.v > 0 && peakIgG.v > 0, '初感染 IgM 与 IgG 都产生可检出量');
assert.ok(peakIgM.h < peakIgG.h, `IgM 峰值（${peakIgM.h} h）早于 IgG（${peakIgG.h} h）`);
assert.ok(naiveRun.igg > 0.05 && naiveRun.igg > 5 * naiveRun.igm,
  '病程结束后 IgG 仍高于基线而 IgM 回落');
// 二次暴露：30 天后同一抗原再感染，潜伏期缩短、幅度更大（记忆性）。
const recallInit = runIllness(0, [{ id: 'expo-2', onset: 0.9, antigen: 'flu-a' }], naiveRun);
assert.ok(recallInit.recall, '同一抗原二次暴露命中记忆');
assert.equal(recallInit.memory.filter((a) => a === 'flu-a').length, 1, '记忆只登记一次，不重复');
const recall96 = hourSteps(recallInit, 96);
const naive96 = hourSteps(naiveInit, 96);
assert.ok(recall96.igg > 0.05 && recall96.igg > 10 * naive96.igg, '二次暴露 IgG 升得更快（记忆性）');
// 局部感染：只动局部负荷与淋巴，不动全身病程/体温/食欲/体力。
const localInit = runIllness(0, [{ id: 'skin-1', onset: 0.9, path: 'local' }], HEALTHY);
const local24 = hourSteps(localInit, 24);
const systemic24 = hourSteps(runIllness(0, [{ id: 'flu-24', onset: 0.9 }], HEALTHY), 24);
const control24 = hourSteps(HEALTHY, 24);
assert.equal(localInit.path, 'local', '局部感染记为局部路径');
assert.equal(local24.course, 0, '局部感染不写全身病程');
near(local24.tempTarget, 37, '局部感染不移动体温设定点');
near(local24.appetite, 1, '局部感染不压食欲');
near(local24.staminaCap, 1, '局部感染不改体力上限');
assert.ok(local24.lymphNodeSwelling > 0.2, '局部感染仍引起局部淋巴结肿大');
assert.ok(local24.lymphNodeSwelling > 0 && local24.tempTarget === 37, '淋巴结肿大不反写核心体温');
assert.ok(systemic24.tempTarget > local24.tempTarget && systemic24.appetite < local24.appetite,
  '只有全身炎症反应才动体温与食欲');
near(control24.lymphNodeSwelling, 0, '无感染时淋巴结不肿');
// 淋巴肿大随病原负荷单调；淋巴回流随总负荷上升。
const swellAt = (load) => hourSteps(
  runIllness(0, [{ id: `local-${load}`, onset: load, path: 'local' }], HEALTHY), 24).lymphNodeSwelling;
const swell20 = swellAt(0.2);
const swell50 = swellAt(0.5);
const swell90 = swellAt(0.9);
assert.ok(swell20 > 0 && swell20 < swell50 && swell50 < swell90, '淋巴结肿大随病原负荷单调上升');
assert.ok(swell90 > 0 && swell90 <= 1, '淋巴结肿大保持在 0–1');
assert.ok(local24.lymphFlow > 1, '局部感染也抬高淋巴回流（不反写体温）');
console.log('[A\'\'] 解冻：IgM 先于 IgG+二次更快+病程后 IgG 残留+局部不改全身+全身才压食欲+淋巴结随负荷单调：通过');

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

// ---- N10 新增（只加不改既有断言）：按部位分项的「剂量→损伤→DOMS→恢复」链 ----
{
  const base = emptyPartInjury();
  assert.deepEqual(Object.keys(base).sort(), [...PARTS].sort(), '损伤状态按 thigh/calf/shoulder 三个部位分项');
  assert.ok(!('injury' in base) && !('damage' in base), '不再用单一全局标量代表全身损伤');
  // 1. 离心剂量越高损伤越高（单调、饱和 ≤1）
  const d1 = applyEccentric(base, 'calf', 0.3);
  const d2 = applyEccentric(base, 'calf', 1.2);
  assert.ok(d2.calf.damage > d1.calf.damage, `离心剂量越高损伤越高：${d2.calf.damage} > ${d1.calf.damage}`);
  assert.ok(d2.calf.damage <= 1, '损伤限幅 ≤1（饱和）');
  // 2. 单部位损伤不改变其他部位
  assert.deepEqual(d2.thigh, base.thigh, '只伤 calf 不改 thigh');
  assert.deepEqual(d2.shoulder, base.shoulder, '只伤 calf 不改 shoulder');
  const shoulderOnly = applyEccentric(base, 'shoulder', 1);
  assert.deepEqual(shoulderOnly.calf, base.calf, '只伤 shoulder 不改 calf');
  // 3. DOMS 峰值滞后于运动 24–48 h（h=0 为 0，36 h 达峰，12 h 与 72 h 都更低）
  const dosed = applyEccentric(base, 'thigh', 1);
  const doms0 = domsAt(dosed, 'thigh', 0);
  const doms36 = domsAt(dosed, 'thigh', PART.DOMS_PEAK_H);
  const doms12 = domsAt(dosed, 'thigh', 12);
  const doms72 = domsAt(dosed, 'thigh', 72);
  near(doms0, 0, '运动结束瞬间 DOMS 为 0');
  assert.ok(PART.DOMS_PEAK_H >= 24 && PART.DOMS_PEAK_H <= 48, 'DOMS 峰值滞后落在 24–48 h');
  assert.ok(doms36 > doms12 && doms36 > doms72, 'DOMS 在 36 h 达峰，12 h 与 72 h 都更低');
  near(doms36, dosed.thigh.domsAmplitude, 'DOMS 峰值等于该部位损伤幅度');
  // 4. 恢复半衰期与剂量无关：不同剂量在一个半衰期处都恰好减半
  const lo = applyEccentric(base, 'calf', 0.2);
  const hi = applyEccentric(base, 'calf', 2);
  near(damageAfter(lo, 'calf', PART.REPAIR_HALF_LIFE_H), lo.calf.damage / 2, '低剂量：一个半衰期减半');
  near(damageAfter(hi, 'calf', PART.REPAIR_HALF_LIFE_H), hi.calf.damage / 2, '高剂量：一个半衰期也减半');
  near(damageAfter(lo, 'calf', 2 * PART.REPAIR_HALF_LIFE_H), lo.calf.damage / 4, '两个半衰期为 1/4');
  assert.ok(damageAfter(hi, 'calf', 240) > 0, '恢复不提前归零');
  // 5. 链：剂量→损伤→DOMS 幅度→随时间回落
  assert.ok(dosed.thigh.domsAmplitude > d1.calf.domsAmplitude, '损伤越高 DOMS 峰值幅度越高');
  assert.ok(domsAt(dosed, 'thigh', PART.DOMS_PEAK_H * 20) < doms36 * 0.01, '长期后 DOMS 基本消退');
  console.log('[N10-局部损伤] 三部位分项+剂量单调+单部位隔离+DOMS 24–48h 达峰+半衰期与剂量无关+剂量→DOMS→恢复链：通过');
}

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

console.log('\n--- A″ 抗体分项、淋巴与病理分支（2026-12-05 用户解冻）---');
console.log(`  IgM 峰 ${peakIgM.h} h（${f(peakIgM.v)}），IgG 峰 ${peakIgG.h} h（${f(peakIgG.v)}）；`
  + `720 h IgM ${f(naiveRun.igm)} / IgG ${f(naiveRun.igg)}`);
console.log(`  二次暴露 96 h IgG ${f(recall96.igg)} > 初感染 ${f(naive96.igg)}（记忆性）`);
console.log(`  局部感染 24 h：全身病程 ${f(local24.course)}，体温目标 ${f(local24.tempTarget, 2)} °C，`
  + `淋巴结肿大 ${f(local24.lymphNodeSwelling)}；全身炎症 24 h：体温目标 ${f(systemic24.tempTarget, 2)} °C，食欲 ${f(systemic24.appetite)}`);
console.log(`  淋巴结肿大（局部负荷 0.2/0.5/0.9，24 h）：${f(swell20)} / ${f(swell50)} / ${f(swell90)}`);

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
