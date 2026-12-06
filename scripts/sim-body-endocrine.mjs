#!/usr/bin/env node
// 内分泌独立模拟：激素水平是它自己的状态，下游只改设定点与速率。
//
// 验证半衰期、负反馈滞后、悖论式反馈、昼夜相位，以及 HPA/HPT 的腺体级结构。
// 只核方向与量级，不做个体校准，不宣称临床数值。
//
// ── HPA/HPT 腺体级结构说明（task-N1-endocrine-axis）────────────────────────
// 【结构】每层 = 产生源 + 半衰期一阶趋近 + 下游负反馈项。
//   HPA：CRH → ACTH → 皮质醇；皮质醇长环抑制 CRH，另有垂体级短环项（默认增益 0）。
//   HPT：TRH → TSH → T4 → T3；T3 抑制 TRH、T4 抑制 TSH（长环负反馈）。
// 【文献支撑：半衰期量级】逐条来源见下方 HL 注释与新增断言的区间说明。
//   CRH 2–5 min / ACTH ~10 min（14–18 min 亦见文献）/ 皮质醇 50–120 min；
//   TRH ~5 min / TSH 54–60 min / T3 ~1 d / T4 5–7 d。
// 【设计假设：增益全为合成刻度，不是文献常数】
//   K_FB=0.4 沿用原脚本硬编码值，只为保持既有读数逐分钟等价；文献只支持
//   「皮质醇负反馈存在且分快/中/慢三相」，不支持具体增益数值。
//   K_FB_PIT=0 垂体级直接抑制默认关闭：在线性级联里让 CRH 与 ACTH 同时被
//   皮质醇线性抑制，两个反馈因子的乘积无法恒等于原来的单个因子，等价性要求下
//   只能把直接短环增益设为 0；结构保留、可调。
//   K_TRH_COLD / K_T3_FB / K_T4_FB / K_T3_COLD 只按方向取值，不宣称来源数值。
//   TRH/TSH 的 BASE 是合成刻度，非临床浓度。
// 【等价性】默认参数下 cortisol / insulin / aldosterone 全天逐分钟读数与改动前
//   相对误差 ≤ 1e-9；t3/t4 属 HPT 闭环的一部分，随结构调整。
// ──────────────────────────────────────────────────────────────────────────
import assert from 'node:assert/strict';

const DT = 1; // 分钟

export const P = {
  // 半衰期（分钟）。HPA/HPT 的量级对照逐条见新增断言与文件头。
  // CRH 2–5 min（Veldhuis 2014 Reference Module / Mastorakos 2004 Encyclopedia of Endocrine Diseases ~4 min）；
  // ACTH 10 min（IntechOpen ch.41044）；皮质醇 75 min（综述 60–90 min，Veldhuis 50–85 min）；
  // TRH 5 min（DailyMed protirelin 标签）；TSH 60 min（清华大学第一附属医院 54 min，临床约 1 h）；
  // T3 1440 min、T4 10080 min（Medscape：T3 1 d、T4 5–7 d）。
  HL: {
    insulin: 6, glucagon: 8, epinephrine: 1.5, adh: 18, aldosterone: 18,
    cortisol: 75, crh: 5, acth: 10, melatonin: 45, trh: 5, tsh: 60, t3: 1440, t4: 10080,
  },
  // 基线（合成单位，只用于演示方向，不宣称是临床值）
  BASE: {
    insulin: 8, glucagon: 80, epinephrine: 30, adh: 2.0, aldosterone: 150,
    cortisol: 300, crh: 0.5, acth: 25, melatonin: 10, trh: 5, tsh: 2, t3: 4.0, t4: 15,
  },
  // 餐后与应激的增益
  K_INSULIN: 4.2, // mU/L per mmol/L above 5.0（照 01-概览 十一节 k_i≈4.2，PMID 1916054）
  K_GLUCAGON: 40, // pg/mL per mmol/L below 5.0
  K_EPI: 90, // pg/mL at stress 1
  K_CRH: 1.2, // CRH 在 stress 1 时抬到 1.2
  K_ADH: 1.6, // pmol/L per mOsm/kg above 285
  K_ALDO: 60,
  // 清醒/睡眠时皮质醇的昼夜幅度（相对基线倍数）
  CIRCADIAN: 1.4,
  // 甲状腺慢性底色：冷暴露抬 T3 的幅度（【设计假设】按方向取值）
  K_T3_COLD: 0.25,
  // 【设计假设】皮质醇对 CRH 的负反馈增益。沿用原脚本硬编码的 0.4 以保持既有读数；
  // 文献只支持负反馈存在与分相（PMC8584241、Veldhuis 2014），不支持具体数值。
  K_FB: 0.4,
  // 【设计假设】皮质醇对 ACTH 的直接短环增益。默认 0：两个线性反馈因子相乘无法
  // 恒等于旧的单个因子，保持等价只能关掉；结构保留，K_FB=0 时一并移除。
  K_FB_PIT: 0,
  // 【设计假设】低血糖对 CRH 的驱动增益（task-glucose-cortisol）。只按方向取值：血糖低 → HPA 轴升。
  // 门限 4.3/3.0 g 取报警阈值量级；K_HYPO=1.5 为合成刻度，缺省或血糖≥4.3 时乘数恰为 1。
  K_HYPO: 1.5,
  // 【设计假设】HPT 的合成增益：冷暴露抬 TRH、T3 抑制 TRH、T4 抑制 TSH。
  // 文献只支持方向，不支持数值（Medscape 甲状腺生理、DailyMed TRH 标签）。
  K_TRH_COLD: 1,
  K_T3_FB: 0.2,
  K_T4_FB: 0.2,
};

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const clamp01 = (v) => clamp(v, 0, 1);
const rateFor = (halfLife) => Math.log(2) / halfLife;

// 昼夜相位：hour 0–24，清晨 6–8 点最高、午夜最低。对称余弦的谷会落到 19 点，
// 与「午夜最低」不符，所以用一张非对称的 24 小时相位表线性插值：7 点 1、0 点 −0.8。
const PHASE_TABLE = [
  [0, -0.8], [2, -0.6], [4, 0.1], [6, 0.75], [7, 1], [9, 0.85],
  [12, 0.4], [15, -0.1], [18, -0.45], [21, -0.7], [24, -0.8],
];
export function circadian(hour) {
  const h = ((hour % 24) + 24) % 24;
  for (let i = 0; i < PHASE_TABLE.length - 1; i++) {
    const [h0, v0] = PHASE_TABLE[i];
    const [h1, v1] = PHASE_TABLE[i + 1];
    if (h >= h0 && h <= h1) return v0 + ((h - h0) / (h1 - h0)) * (v1 - v0);
  }
  return -0.8;
}

export function initial({ pancreatic = true } = {}) {
  return {
    t: 0,
    ...(pancreatic && { insulin: P.BASE.insulin, glucagon: P.BASE.glucagon }),
    epinephrine: P.BASE.epinephrine,
    adh: P.BASE.adh,
    aldosterone: P.BASE.aldosterone,
    crh: P.BASE.crh,
    acth: P.BASE.acth,
    cortisol: P.BASE.cortisol,
    melatonin: P.BASE.melatonin,
    trh: P.BASE.trh,
    tsh: P.BASE.tsh,
    t3: P.BASE.t3,
    t4: P.BASE.t4,
    stress: 0,
    glucose: 5.0,
    osmolality: 290,
    cold: 0,
    asleep: false,
    gnrh: 0, // 生殖轴占位：暂不实现，只留读数
    log: [],
  };
}

// 一步：输入是外部的（血糖、应激、渗透压、冷、睡眠、时钟），输出只落激素水平。
export function step(s, { glucose = null, stress = null, osmolality = null, cold = null, asleep = null, hour = null, kick = null, proteinInflux = null, fatInflux = null, renin = null } = {}) {
  const next = { ...s, log: s.log.slice(-19) };
  if (glucose != null) next.glucose = glucose;
  if (stress != null) next.stress = clamp(stress, 0, 1);
  if (osmolality != null) next.osmolality = osmolality;
  if (cold != null) next.cold = clamp(cold, 0, 1);
  if (asleep != null) next.asleep = !!asleep;

  // 全天的血糖环已拥有胰岛控制。单独运行时才结算这里的胰岛子模型。
  if (next.insulin !== undefined) {
    // ---- 胰岛素：唯一降糖激素，一阶趋近餐后目标 ----
    const insulinTarget = P.BASE.insulin + Math.max(0, next.glucose - 5.0) * P.K_INSULIN;
    next.insulin += (insulinTarget - next.insulin) * rateFor(P.HL.insulin) * DT;

    // ---- 胰高血糖素：低血糖升，但被胰岛素刺激（悖论式反馈，不归零） ----
    const glucagonTarget = P.BASE.glucagon
      + Math.max(0, 5.0 - next.glucose) * P.K_GLUCAGON
      + next.insulin * 0.8;
    next.glucagon += (glucagonTarget - next.glucagon) * rateFor(P.HL.glucagon) * DT;
  }

  // ---- 肾上腺素：秒级应激 ----
  const epiTarget = P.BASE.epinephrine + next.stress * P.K_EPI;
  next.epinephrine = epiTarget + (next.epinephrine - epiTarget) * Math.exp(-rateFor(P.HL.epinephrine) * DT); // 指数趋近，避免 1 分钟步长把 90 秒半衰期离散坏

  // ---- HPA：CRH → ACTH → 皮质醇，逐级滞后 ----
  const phase = hour == null ? 1 : P.CIRCADIAN * (0.5 + 0.5 * circadian(hour)) + (1 - P.CIRCADIAN) * 0.5 + 0.5;
  // 低血糖驱动只看 input.glucose：缺省（undefined/null）时 hypoDrive=0、乘数恰为 1，输出逐位不变。
  // step 是 advance 的唯一递推步，这条路径一接通，advance 的多分钟推进自然生效。
  const hypoDrive = glucose == null ? 0 : clamp01((4.3 - glucose) / 1.3);
  // 下丘脑层：产生源 = 昼夜相位 × 应激 × 低血糖驱动；半衰期 HL.crh；负反馈 = 皮质醇长环。
  // 写成与旧式逐字相同的运算次序（K_FB 默认 0.4），保证缺省路径皮质醇轨迹不变。
  const crhFb = 1 - P.K_FB * (next.cortisol / (P.BASE.cortisol * 2));
  const crhTarget = P.BASE.crh * (phase * (1 + next.stress * P.K_CRH)) * crhFb * (1 + P.K_HYPO * hypoDrive);
  next.crh += (Math.max(0.01, crhTarget) - next.crh) * rateFor(P.HL.crh) * DT;
  // 垂体层：产生源 = CRH；半衰期 HL.acth；负反馈 = 皮质醇短环（默认增益 0，见文件头）。
  const acthFb = 1 - P.K_FB * P.K_FB_PIT * (next.cortisol / P.BASE.cortisol - 1);
  const acthTarget = P.BASE.acth * (next.crh / P.BASE.crh) * acthFb;
  next.acth += (acthTarget - next.acth) * rateFor(P.HL.acth) * DT;
  // 靶腺层：产生源 = ACTH；半衰期 HL.cortisol。
  const cortisolTarget = P.BASE.cortisol * (next.acth / P.BASE.acth);
  next.cortisol += (cortisolTarget - next.cortisol) * rateFor(P.HL.cortisol) * DT;

  // ---- ADH / 醛固酮：水钠 ----
  const adhTarget = P.BASE.adh + Math.max(0, next.osmolality - 285) * P.K_ADH;
  next.adh += (adhTarget - next.adh) * rateFor(P.HL.adh) * DT;
  // 肾素是已滞后的肾源驱动，醛固酮仍由内分泌自己趋近。
  const aldoTarget = P.BASE.aldosterone + next.stress * P.K_ALDO + clamp(renin ?? 0, 0, 1) * 80;
  next.aldosterone += (aldoTarget - next.aldosterone) * rateFor(P.HL.aldosterone) * DT;

  // ---- 褪黑素：暗期升起、亮期落 ----
  const melatoninTarget = next.asleep ? 80 : 10;
  next.melatonin += (melatoninTarget - next.melatonin) * rateFor(P.HL.melatonin) * DT;

  // ---- HPT：TRH → TSH → T4 → T3，长环负反馈，按天走 ----
  // 下丘脑层：产生源 = 冷暴露驱动；半衰期 HL.trh；负反馈 = T3。
  const trhFb = 1 - P.K_T3_FB * (next.t3 / P.BASE.t3 - 1);
  const trhTarget = P.BASE.trh * (1 + next.cold * P.K_TRH_COLD) * trhFb;
  next.trh += (Math.max(0.01, trhTarget) - next.trh) * rateFor(P.HL.trh) * DT;
  // 垂体层：产生源 = TRH；半衰期 HL.tsh；负反馈 = T4。
  const tshFb = 1 - P.K_T4_FB * (next.t4 / P.BASE.t4 - 1);
  const tshTarget = P.BASE.tsh * (next.trh / P.BASE.trh) * tshFb;
  next.tsh += (Math.max(0.01, tshTarget) - next.tsh) * rateFor(P.HL.tsh) * DT;
  // 靶腺层：产生源 = TSH；半衰期 HL.t4。
  const t4Target = P.BASE.t4 * (next.tsh / P.BASE.tsh);
  next.t4 += (t4Target - next.t4) * rateFor(P.HL.t4) * DT;
  // 外周转化层：T4 → T3，冷暴露额外抬升；半衰期 HL.t3；T3 的负反馈打在 TRH 上。
  const t3Target = P.BASE.t3 * (1 + next.cold * P.K_T3_COLD) * (next.t4 / P.BASE.t4);
  next.t3 += (t3Target - next.t3) * rateFor(P.HL.t3) * DT;

  // 蛋白/脂肪流入：消化→内分泌（91），只并入氨基酸/脂肪酸池，不直接改激素。
  if (proteinInflux != null) next.aaInflux = (next.aaInflux ?? 0) * Math.exp(-DT / 120) + proteinInflux;
  if (fatInflux != null) next.fattyInflux = (next.fattyInflux ?? 0) * Math.exp(-DT / 120) + fatInflux;
  if (kick) next.log.push(kick);
  next.t = s.t + DT;
  return next;
}

export function advance(s, input = {}, minutes = 1) {
  for (let i = 0; i < minutes; i++) s = step(s, input);
  return s;
}

export function readouts(s) {
  return {
    aaInflux: s.aaInflux ?? 0,
    fattyInflux: s.fattyInflux ?? 0,
    insulin: s.insulin,
    glucagon: s.glucagon,
    epinephrine: s.epinephrine,
    cortisol: s.cortisol,
    adh: s.adh,
    aldosterone: s.aldosterone,
    melatonin: s.melatonin,
    t3: s.t3,
    t4: s.t4,
    gnrh: s.gnrh,
  };
}

if (import.meta.main) {
  // 统计真实执行的断言次数；任何一个断言失败都会直接抛错、exit 1。
  let assertionCount = 0;
  for (const key of ['ok', 'equal', 'deepEqual', 'notEqual']) {
    const original = assert[key].bind(assert);
    assert[key] = (...args) => { assertionCount++; return original(...args); };
  }

  // ---- 测试 1：半衰期（停输入后三个半衰期剩约 12.5%） ----
  let s = initial();
  s.stress = 1;
  s = advance(s, { stress: 1, glucose: 5 }, 30); // 肾上腺素升到近稳态
  const epiHigh = s.epinephrine;
  s = advance(s, { stress: 0, glucose: 5 }, Math.round(P.HL.epinephrine * 3));
  const ratio = (s.epinephrine - P.BASE.epinephrine) / (epiHigh - P.BASE.epinephrine);
  assert.ok(ratio > 0.05 && ratio < 0.2, `三个半衰期须剩约 12.5%，实际 ${(ratio * 100).toFixed(1)}%`);

  // ---- 测试 2：负反馈滞后（皮质醇升高后 CRH 被压，但 CRH 先动） ----
  s = initial();
  s = advance(s, { stress: 1, glucose: 5 }, 120);
  const crhPeak = s.crh;
  assert.ok(crhPeak > P.BASE.crh * 1.5, `应激须先抬 CRH：${crhPeak.toFixed(3)}`);
  s = advance(s, { stress: 0, glucose: 5 }, 420);
  assert.ok(s.crh < crhPeak, `撤应激后 CRH 须回落：${crhPeak.toFixed(3)} → ${s.crh.toFixed(3)}`);
  assert.ok(s.cortisol > P.BASE.cortisol * 0.8, `皮质醇回落但仍高于下限：${s.cortisol.toFixed(1)}`);

  // ---- 测试 3：悖论式反馈（胰岛素高时胰高血糖素不归零，反应被刺激抬升） ----
  const lowIns = initial();
  const highIns = { ...initial(), insulin: 60, glucose: 5 };
  const gLow = step(lowIns, { glucose: 5 }).glucagon;
  const gHigh = step(highIns, { glucose: 5 }).glucagon;
  assert.ok(gHigh > gLow, `胰岛素高时胰高血糖素须被刺激抬升：${gLow.toFixed(1)} vs ${gHigh.toFixed(1)}`);
  assert.ok(gHigh > 0, '胰高血糖素不得归零');

  // ---- 测试 4：皮质醇昼夜相位（7 点高、0 点最低，午夜量级贴近文档约 155） ----
  const morning = advance(initial(), { hour: 7, glucose: 5 }, 240);
  const night = advance(initial(), { hour: 0, glucose: 5 }, 240);
  assert.ok(morning.cortisol > night.cortisol, `清晨皮质醇须高于午夜：${morning.cortisol.toFixed(1)} vs ${night.cortisol.toFixed(1)}`);
  assert.ok(night.cortisol < 220, `午夜皮质醇须压到文档量级附近（约 155）：${night.cortisol.toFixed(1)}`);
  assert.ok(circadian(0) < circadian(19), `谷须在午夜而不是 19 点：${circadian(0).toFixed(2)} vs ${circadian(19).toFixed(2)}`);

  // ---- 测试 5：边界（非负、ADH 不因低渗转负、读数齐全） ----
  const lowPerfusion = advance(initial(), { renin: 0.8 }, 60);
  const baselinePerfusion = advance(initial(), { renin: 0 }, 60);
  assert.ok(lowPerfusion.aldosterone > baselinePerfusion.aldosterone, '肾素驱动通过醛固酮滞后送出');
  const weird = advance(initial(), { osmolality: 260, glucose: 2, stress: 0 }, 120);
  assert.ok(weird.adh >= 0 && weird.insulin >= 0 && weird.glucagon >= 0, '激素水平不得为负');
  const r = readouts(weird);
  for (const k of ['insulin', 'glucagon', 'epinephrine', 'cortisol', 'adh', 'aldosterone', 'melatonin', 't3', 't4', 'gnrh']) {
    assert.ok(Number.isFinite(r[k]), `读数 ${k} 须是数`);
  }

  // ---- 测试 6：慢性冷暴露抬 T3（以天计） ----
  const cold3 = advance(initial(), { cold: 1, glucose: 5 }, 3 * 1440);
  assert.ok(cold3.t3 > P.BASE.t3 * 1.1, `三天冷暴露 T3 须高于基线：${cold3.t3.toFixed(3)}`);

  // ---- 测试 7：HPA 腺体级负反馈（task-N1）----
  // [1] 皮质醇升高 → CRH 下降（长环负反馈方向）
  const crhHi = step({ ...initial(), cortisol: P.BASE.cortisol * 2 }, { hour: 12 }).crh;
  const crhLo = step({ ...initial(), cortisol: P.BASE.cortisol * 0.5 }, { hour: 12 }).crh;
  assert.ok(crhHi < crhLo, `皮质醇高时 CRH 须更低：${crhHi.toFixed(4)} vs ${crhLo.toFixed(4)}`);

  // [2] 皮质醇升高 → ACTH 下降（经 CRH 的长环，一阶滞后后仍成立）
  const acthHi = advance({ ...initial(), cortisol: P.BASE.cortisol * 2 }, { hour: 12 }, 60).acth;
  const acthLo = advance({ ...initial(), cortisol: P.BASE.cortisol * 0.5 }, { hour: 12 }, 60).acth;
  assert.ok(acthHi < acthLo, `皮质醇高时 ACTH 须更低：${acthHi.toFixed(3)} vs ${acthLo.toFixed(3)}`);

  // [3] 移除负反馈（K_FB=0）→ 同输入下皮质醇峰值升高
  const stressPeak = (kfb) => {
    const saved = P.K_FB;
    P.K_FB = kfb;
    try {
      let x = initial();
      let peak = -Infinity;
      for (let i = 0; i < 240; i++) {
        x = step(x, { hour: 8 + i / 60, stress: i < 60 ? 1 : 0 });
        peak = Math.max(peak, x.cortisol);
      }
      return peak;
    } finally { P.K_FB = saved; }
  };
  const peakWithFb = stressPeak(P.K_FB);
  const peakNoFb = stressPeak(0);
  assert.ok(peakNoFb > peakWithFb, `K_FB=0 时皮质醇峰值须更高：${peakNoFb.toFixed(1)} vs ${peakWithFb.toFixed(1)}`);

  // ---- 测试 8：HPT 腺体级负反馈（task-N1）----
  // [4] T4 升高 → TSH 下降（T4 对 TSH 的负反馈方向）
  const tshHiT4 = step({ ...initial(), t4: P.BASE.t4 * 1.5 }, {}).tsh;
  const tshLoT4 = step({ ...initial(), t4: P.BASE.t4 * 0.5 }, {}).tsh;
  assert.ok(tshHiT4 < tshLoT4, `T4 高时 TSH 须更低：${tshHiT4.toFixed(4)} vs ${tshLoT4.toFixed(4)}`);

  // [5] T3 升高 → TRH 下降
  const trhHiT3 = step({ ...initial(), t3: P.BASE.t3 * 1.5 }, {}).trh;
  const trhLoT3 = step({ ...initial(), t3: P.BASE.t3 * 0.5 }, {}).trh;
  assert.ok(trhHiT3 < trhLoT3, `T3 高时 TRH 须更低：${trhHiT3.toFixed(4)} vs ${trhLoT3.toFixed(4)}`);

  // [6] TRH 升高 → TSH 升高（产生源方向）
  const tshHiTrh = step({ ...initial(), trh: P.BASE.trh * 2 }, {}).tsh;
  const tshLoTrh = step({ ...initial(), trh: P.BASE.trh * 0.5 }, {}).tsh;
  assert.ok(tshHiTrh > tshLoTrh, `TRH 高时 TSH 须更高：${tshHiTrh.toFixed(4)} vs ${tshLoTrh.toFixed(4)}`);

  // [7] TSH 升高 → T4 升高（靶腺产生源方向）
  const t4HiTsh = step({ ...initial(), tsh: P.BASE.tsh * 2 }, {}).t4;
  const t4LoTsh = step({ ...initial(), tsh: P.BASE.tsh * 0.5 }, {}).t4;
  assert.ok(t4HiTsh > t4LoTsh, `TSH 高时 T4 须更高：${t4HiTsh.toFixed(4)} vs ${t4LoTsh.toFixed(4)}`);

  // [8] 冷暴露经 TRH → TSH 抬升（HPT 产生源方向，不只是直接改 T3）
  const coldTrh = advance(initial(), { cold: 1 }, 120).trh;
  const warmTrh = advance(initial(), { cold: 0 }, 120).trh;
  assert.ok(coldTrh > warmTrh, `冷暴露须抬 TRH：${coldTrh.toFixed(4)} vs ${warmTrh.toFixed(4)}`);

  // [9] 半衰期与公开值的量级对照（区间 + 来源逐条写明）
  const halfLifeRanges = [
    ['crh', 2, 5, 'Veldhuis 2014 Reference Module: CRH 2–5 min；Mastorakos 2004: ~4 min'],
    ['acth', 7, 18, 'IntechOpen ch.41044: ACTH 10 min；Veldhuis 2014: 14–18 min'],
    ['cortisol', 50, 120, '糖皮质激素综述 60–90 min；Veldhuis 50–85 min；IntechOpen 70–120 min'],
    ['trh', 3, 7, 'DailyMed protirelin 标签：静脉后平均血浆半衰期约 5 min'],
    ['tsh', 45, 120, '清华大学第一附属医院「激素及其抗体」：TSH 54 min；临床常引约 1 h'],
    ['t3', 720, 2880, 'Medscape Thyroid Hormone Toxicity：T3 约 1 天'],
    ['t4', 7200, 10080, 'Medscape Thyroid Hormone Toxicity：T4 5–7 天'],
  ];
  for (const [key, lo, hi, source] of halfLifeRanges) {
    assert.ok(P.HL[key] >= lo && P.HL[key] <= hi,
      `半衰期 ${key}=${P.HL[key]} 须落在 [${lo},${hi}] min（${source}）`);
  }

  // [10] 中间量不进对外读数：未新增任何字段，crh/acth/trh/tsh 不可见；
  // t3/t4 是改动前就有的对外字段，day.mjs 的 b.readouts 也从未发布它们。
  const publicKeys = Object.keys(readouts(initial())).sort();
  const legacyKeys = ['aaInflux', 'fattyInflux', 'insulin', 'glucagon', 'epinephrine',
    'cortisol', 'adh', 'aldosterone', 'melatonin', 't3', 't4', 'gnrh'].sort();
  assert.deepEqual(publicKeys, legacyKeys, 'readouts 对外字段集合未变，未新增中间量');
  for (const key of ['crh', 'acth', 'trh', 'tsh']) {
    assert.ok(!publicKeys.includes(key), `${key} 不得进入对外读数`);
  }

  // ---- 测试 9：低血糖经 CRH 推皮质醇（task-glucose-cortisol）----
  const noGlucoseCortisol = advance(initial(), { hour: 12 }, 60).cortisol;
  assert.equal(noGlucoseCortisol, 302.1709774911583,
    `缺省 glucose 时 60 min 皮质醇与改动前逐位相同：${noGlucoseCortisol}`);
  const aboveThreshold = advance(initial(), { hour: 12, glucose: 4.5 }, 60).cortisol;
  assert.equal(aboveThreshold, noGlucoseCortisol,
    'glucose=4.5 在门限以上：hypoDrive=0，与不传 glucose 逐位相同');
  const hypoCortisol = advance(initial(), { hour: 12, glucose: 3.0 }, 60).cortisol;
  assert.ok(hypoCortisol >= noGlucoseCortisol * 1.15,
    `低血糖 3.0 g 须把皮质醇抬高至少 15%：${noGlucoseCortisol.toFixed(3)} → ${hypoCortisol.toFixed(3)}`);

  console.log('[测试1] 激素半衰期：通过');
  console.log('[测试2] 皮质醇负反馈滞后：通过');
  console.log('[测试3] 悖论式反馈：通过');
  console.log('[测试4] 皮质醇昼夜相位：通过');
  console.log('[测试5] 边界与读数：通过');
  console.log('[测试6] 慢性冷暴露抬 T3：通过');
  console.log('[测试7] HPA 腺体级负反馈：通过');
  console.log('[测试8] HPT 腺体级负反馈与半衰期量级：通过');
  console.log('[测试9] 低血糖经 CRH 推皮质醇（缺省/阈值/低血糖）：通过');
  console.log(`\n断言数：${assertionCount}，通过数：${assertionCount}（任一失败即抛错、exit 1）`);

  console.log('\n--- 内分泌独立模拟（合成单位，非临床校准）---');
  console.log(`  皮质醇 ${morning.cortisol.toFixed(1)}（清晨）/${night.cortisol.toFixed(1)}（午夜）`);
  console.log(`  胰岛素 ${highIns.insulin.toFixed(1)}  胰高血糖素 ${gHigh.toFixed(1)}`);
  console.log(`  肾上腺素 ${epiHigh.toFixed(1)} → ${s.epinephrine.toFixed(1)}（停应激 3 个半衰期后）`);
  console.log(`  T3 ${cold3.t3.toFixed(3)}（冷暴露三天）`);
  console.log(`  低血糖 3.0 g（hour=12, 60 min）皮质醇：${noGlucoseCortisol.toFixed(1)} → ${hypoCortisol.toFixed(1)}（不传 → 低血糖）`);
  console.log('  本验算只核激素水平的半衰期、反馈方向与相位及腺体级结构，不宣称临床数值或个体校准。');
}
