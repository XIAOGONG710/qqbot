#!/usr/bin/env node
// 内分泌独立模拟：激素水平是它自己的状态，下游只改设定点与速率。
//
// 验证的是「半衰期、负反馈滞后、悖论式反馈、皮质醇昼夜相位」这四件规格里
// 写明的事，不是生理校准，也不宣称 HPA 三级反馈的腺体细节（00-框架 第五节）。
import assert from 'node:assert/strict';

const DT = 1; // 分钟

export const P = {
  // 半衰期（分钟），照 01-概览「七个容易被忽略的事实」第 1 条
  HL: {
    insulin: 6, glucagon: 8, epinephrine: 1.5, adh: 18, aldosterone: 18,
    cortisol: 75, crh: 5, acth: 10, melatonin: 45, t3: 1440, t4: 10080,
  },
  // 基线（合成单位，只用于演示方向，不宣称是临床值）
  BASE: {
    insulin: 8, glucagon: 80, epinephrine: 30, adh: 2.0, aldosterone: 150,
    cortisol: 300, crh: 0.5, acth: 25, melatonin: 10, t3: 4.0, t4: 15,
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
  // 甲状腺慢性底色：冷暴露抬 T3 的幅度
  K_T3_COLD: 0.25,
};

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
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
  const crhTarget = P.BASE.crh * (phase * (1 + next.stress * P.K_CRH)) * (1 - 0.4 * (next.cortisol / (P.BASE.cortisol * 2)));
  next.crh += (Math.max(0.01, crhTarget) - next.crh) * rateFor(P.HL.crh) * DT;
  const acthTarget = P.BASE.acth * (next.crh / P.BASE.crh);
  next.acth += (acthTarget - next.acth) * rateFor(P.HL.acth) * DT;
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

  // ---- 甲状腺：慢性底色，按天走 ----
  const t3Target = P.BASE.t3 * (1 + next.cold * P.K_T3_COLD);
  next.t3 += (t3Target - next.t3) * rateFor(P.HL.t3) * DT;
  next.t4 += ((P.BASE.t4 * (next.t3 / P.BASE.t3)) - next.t4) * rateFor(P.HL.t4) * DT;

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

  console.log('[测试1] 激素半衰期：通过');
  console.log('[测试2] 皮质醇负反馈滞后：通过');
  console.log('[测试3] 悖论式反馈：通过');
  console.log('[测试4] 皮质醇昼夜相位：通过');
  console.log('[测试5] 边界与读数：通过');
  console.log('[测试6] 慢性冷暴露抬 T3：通过');

  console.log('\n--- 内分泌独立模拟（合成单位，非临床校准）---');
  console.log(`  皮质醇 ${morning.cortisol.toFixed(1)}（清晨）/${night.cortisol.toFixed(1)}（午夜）`);
  console.log(`  胰岛素 ${highIns.insulin.toFixed(1)}  胰高血糖素 ${gHigh.toFixed(1)}`);
  console.log(`  肾上腺素 ${epiHigh.toFixed(1)} → ${s.epinephrine.toFixed(1)}（停应激 3 个半衰期后）`);
  console.log(`  T3 ${cold3.t3.toFixed(3)}（冷暴露三天）`);
  console.log('  本验算只核激素水平的半衰期、反馈方向与相位，不宣称 HPA 三级反馈的腺体细节或临床数值。');
}
