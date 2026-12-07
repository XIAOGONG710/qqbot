// 独立血常规三系【浓度账】：红系、白系、血小板各读显式绝对库存 / 循环同刻全血容积(bv, mL)。
// 无状态、无持久化、无生成/清除/免疫迁移/出血/生理拟合；不读真实角色资料、不接 QQ/packages/线上，
// 不改全天账/循环/免疫/呼吸/水盐，也不改氧运输与长期疲劳。
//
// 输入合同（避免双来源，禁止默认常量）：
//  · 库存全是【显式合成输入】：RBC 用 10^12 个细胞总数、Hb 用 g、WBC/PLT 及五分类用 10^9 个细胞总数。
//    Hb 只从显式 g 库存出，不从 RBC×MCH 反推；MCH 是读数不是第二个来源。
//  · 体积只用同刻全血容积 bvMl（有限正数），取自循环 simulate 返回行的 bv；不从水量/血池代理另算。
//  · 浓度 = 1000 × 库存 / bvMl，单位随库存：RBC 10^12/L、Hb g/L、WBC/PLT 10^9/L。
//  · 红细胞指数默认用【同刻循环 Hct】：MCV(fL)=1000×Hct/RBC(10^12/L)、
//    MCH(pg)=Hb(g/L)/RBC(10^12/L)、MCHC(g/L)=Hb/Hct。可选备选口径用显式 MCV 推
//    Hct=红细胞总数×MCV/BV，绝不与循环真实 Hct 混合。
//  · 五类白细胞缺项不伪造为零，只有五类全量时才合计总数；百分点仅在已知正总量时输出。
//  · 免疫负荷 0–1 不是计数；Hct 不是 RBC 也不是 Hb。缺项/非有限/越界一律 null（明确未知）。
//
// 跑法：node scripts/sim-body-cbc.mjs
// 回归：node --test scripts/sim-body-cbc.test.mjs
//
// 单位口径资料（只用来定单位与读法，不代表本模型有相应生理机制）：
//  1. NCBI Bookshelf《Red Blood Cell Indexes》及 CBC 单位：https://www.ncbi.nlm.nih.gov/sites/books/NBK260/
//  2. NCBI Bookshelf《Complete Blood Count》及白细胞分类/血小板单位：https://www.ncbi.nlm.nih.gov/sites/books/NBK604207/
import assert from 'node:assert/strict';
import { simulate } from './sim-body-circulation.mjs';

const finite = (x) => typeof x === 'number' && Number.isFinite(x);
const positive = (x) => finite(x) && x > 0;
const nonnegative = (x) => finite(x) && x >= 0;
const validFraction = (x) => finite(x) && x > 0 && x <= 1;

const WBC_CATEGORIES = Object.freeze([
  'neutrophils', 'lymphocytes', 'monocytes', 'eosinophils', 'basophils',
]);

// 同一体积口径：显式库存 → 每升浓度。库存可为显式 0（得 0），但体积必须有限正数。
function perLiter(inventory, bvMl) {
  if (!nonnegative(inventory) || !positive(bvMl)) return null;
  const value = 1000 * inventory / bvMl;
  return finite(value) ? value : null;
}

// ===========================================================================
// 红系：Hb 只从显式 g 库存出；指数默认吃循环同刻 Hct，缺 Hct 只让 Hct 相关指数未知。
// ===========================================================================
export function estimateRedLineage({
  bvMl, hct, rbcInventoryTrillion, hbInventoryG,
} = {}) {
  const rbc = perLiter(rbcInventoryTrillion, bvMl);
  const hb = perLiter(hbInventoryG, bvMl);
  const hctKnown = validFraction(hct);
  return {
    rbcTrillionPerL: rbc,
    hemoglobinGPerL: hb,
    hct: hctKnown ? hct : null,
    mcvFl: hctKnown && rbc > 0 ? 1000 * hct / rbc : null,
    mchPg: rbc > 0 && hb !== null ? hb / rbc : null,
    mchCGPerL: hctKnown && hb !== null ? hb / hct : null,
  };
}

// 备选口径：显式 MCV → Hct=红细胞总数×MCV/BV（mL）；不读、不混合循环 Hct。
// Hb 仍只来自显式 g 库存，MCV 不成为 Hb 的第二个来源。
export function estimateRedLineageFromMcv({
  bvMl, mcvFl, rbcInventoryTrillion, hbInventoryG,
} = {}) {
  const rbc = perLiter(rbcInventoryTrillion, bvMl);
  const hb = perLiter(hbInventoryG, bvMl);
  const rawHct = positive(mcvFl) && positive(bvMl) && nonnegative(rbcInventoryTrillion)
    ? rbcInventoryTrillion * mcvFl / bvMl : null;
  const hctKnown = finite(rawHct) && validFraction(rawHct);
  const hct = hctKnown ? rawHct : null;
  return {
    rbcTrillionPerL: rbc,
    hemoglobinGPerL: hb,
    hct,
    mcvFl: hctKnown ? mcvFl : null,
    mchPg: rbc > 0 && hb !== null ? hb / rbc : null,
    mchCGPerL: hctKnown && hb !== null ? hb / hct : null,
  };
}

// ===========================================================================
// 白系：五类各自独立读数；只有五类全量（或调用方显式给总数）才有总数。
// 缺项 → null 而不是 0；显式 0 是已知值，得 0 浓度 / 0 百分点。
// 分类与总数相容且总数为正时才输出比例；免疫负荷、病程强度等旁证一律不读。
// ===========================================================================
export function estimateWhiteLineage({ bvMl, wbcInventoryBillions, differentialBillions } = {}) {
  const diff = differentialBillions && typeof differentialBillions === 'object'
    ? differentialBillions : {};
  const categories = {};
  for (const key of WBC_CATEGORIES) {
    categories[key] = { billionsPerL: perLiter(diff[key], bvMl), percent: null };
  }

  const knownCounts = WBC_CATEGORIES.map((key) => diff[key]).filter(nonnegative);
  const classifiedTotal = knownCounts.reduce((sum, count) => sum + count, 0);
  const complete = knownCounts.length === WBC_CATEGORIES.length;
  let wbcBillionsPerL = null;
  let totalSource = null;
  let totalInventory = null;
  if (wbcInventoryBillions !== undefined && wbcInventoryBillions !== null) {
    // 显式总数优先；给了但非法则留未知，不偷偷回退到五类求和。
    if (nonnegative(wbcInventoryBillions)) {
      totalInventory = wbcInventoryBillions;
      wbcBillionsPerL = perLiter(wbcInventoryBillions, bvMl);
      if (wbcBillionsPerL !== null) totalSource = 'explicit';
    }
  } else if (complete) {
    totalInventory = classifiedTotal;
    wbcBillionsPerL = perLiter(classifiedTotal, bvMl);
    if (wbcBillionsPerL !== null) totalSource = 'differential';
  }

  // 仅容忍五类相加的浮点误差。五类齐全须相等，部分已知时小计须不超过总数。
  const tolerance = Math.max(classifiedTotal, totalInventory) * Number.EPSILON * WBC_CATEGORIES.length;
  const excess = classifiedTotal - totalInventory;
  const compatible = finite(classifiedTotal) && excess <= tolerance && (!complete || excess >= -tolerance);
  if (wbcBillionsPerL > 0 && compatible) {
    for (const key of WBC_CATEGORIES) {
      if (categories[key].billionsPerL !== null) {
        categories[key].percent = 100 * Math.min(1, diff[key] / totalInventory);
      }
    }
  }
  return { wbcBillionsPerL, categories, totalSource };
}

// ===========================================================================
// 血小板：显式库存 / 同刻 BV，单位 10^9/L。
// ===========================================================================
export function estimatePlateletLineage({ bvMl, pltInventoryBillions } = {}) {
  return { plateletBillionsPerL: perLiter(pltInventoryBillions, bvMl) };
}

// 一次读出三系：缺项彼此独立，互不代入，也不产出诊断结论。
export function readCbcSample({
  bvMl, hct, rbcInventoryTrillion, hbInventoryG,
  wbcInventoryBillions, differentialBillions, pltInventoryBillions,
} = {}) {
  return {
    bvMl: positive(bvMl) ? bvMl : null,
    red: estimateRedLineage({ bvMl, hct, rbcInventoryTrillion, hbInventoryG }),
    white: estimateWhiteLineage({ bvMl, wbcInventoryBillions, differentialBillions }),
    platelets: estimatePlateletLineage({ bvMl, pltInventoryBillions }),
  };
}

// ===========================================================================
// 直接运行：纯合成例 + 循环实际返回的静息/失水行（只读 bv/hct，不写回）。
// ===========================================================================
if (import.meta.main) {
  const nearCheck = (a, b, msg, tol = 1e-9) => assert.ok(Math.abs(a - b) < tol, `${msg}: ${a} vs ${b}`);
  const f4 = (x) => x === null ? '未知' : x.toFixed(4);
  const pct = (x) => x === null ? '未知' : x.toFixed(2) + '%';

  console.log('=== 独立血常规三系浓度账（显式合成库存 + 循环同刻 BV；非角色化验、非临床结论）===');

  // 与循环脚本测试 12 同一条失水路径，只读它实际返回的两行。
  const rest = simulate({}).rows[1];
  const base = simulate({ until: 1 });
  const dry = simulate({ from: JSON.parse(JSON.stringify(base.state)), volumeScale: 0.85, until: 2 }).rows[0];
  nearCheck(rest.bv, 5000, '静息 BV');
  nearCheck(dry.bv, 4250, '失水 BV');
  nearCheck(rest.hct, 0.45, '静息同刻 Hct');
  nearCheck(dry.hct, 0.52, '失水同刻 Hct');

  const WBC_STOCK = 50; // 五类显式库存之和：30+12+3+4+1
  const stock = Object.freeze({
    rbcInventoryTrillion: 25, hbInventoryG: 650,
    pltInventoryBillions: 1500,
    differentialBillions: Object.freeze({
      neutrophils: 30, lymphocytes: 12, monocytes: 3, eosinophils: 4, basophils: 1,
    }),
  });
  console.log(`\n[同一组合成库存] RBC ${stock.rbcInventoryTrillion}×10¹² 个 / Hb ${stock.hbInventoryG} g`
    + ` / WBC 五类合计 ${WBC_STOCK}×10⁹ 个 / PLT ${stock.pltInventoryBillions}×10⁹ 个`);

  const show = (label, row) => {
    const r = readCbcSample({ ...stock, bvMl: row.bv, hct: row.hct });
    const cats = Object.entries(r.white.categories)
      .map(([k, v]) => `${k[0].toUpperCase()} ${f4(v.billionsPerL)}×10⁹/L (${pct(v.percent)})`)
      .join('，');
    console.log(`\n[${label}] t=${row.t} BV=${row.bv} mL，同刻循环 Hct=${row.hct}`);
    console.log(`  红系：RBC ${f4(r.red.rbcTrillionPerL)}×10¹²/L，Hb ${f4(r.red.hemoglobinGPerL)} g/L，`
      + `Hct ${f4(r.red.hct)}，MCV ${f4(r.red.mcvFl)} fL，MCH ${f4(r.red.mchPg)} pg，MCHC ${f4(r.red.mchCGPerL)} g/L`);
    console.log(`  白系：WBC ${f4(r.white.wbcBillionsPerL)}×10⁹/L（${r.white.totalSource}）；${cats}`);
    console.log(`  血小板：PLT ${f4(r.platelets.plateletBillionsPerL)}×10⁹/L`);
    return r;
  };
  const restOut = show('静息（循环实际行）', rest);
  const dryOut = show('失水（循环实际行，volumeScale=0.85）', dry);

  assert.ok(dryOut.red.rbcTrillionPerL > restOut.red.rbcTrillionPerL, '失水 RBC 升');
  assert.ok(dryOut.red.hemoglobinGPerL > restOut.red.hemoglobinGPerL, '失水 Hb 升');
  assert.ok(dryOut.white.wbcBillionsPerL > restOut.white.wbcBillionsPerL, '失水 WBC 升');
  assert.ok(dryOut.platelets.plateletBillionsPerL > restOut.platelets.plateletBillionsPerL, '失水 PLT 升');
  for (const [conc, bv, inv, name] of [
    [restOut.red.rbcTrillionPerL, rest.bv, stock.rbcInventoryTrillion, 'RBC 静息'],
    [restOut.red.hemoglobinGPerL, rest.bv, stock.hbInventoryG, 'Hb 静息'],
    [dryOut.red.rbcTrillionPerL, dry.bv, stock.rbcInventoryTrillion, 'RBC 失水'],
    [dryOut.red.hemoglobinGPerL, dry.bv, stock.hbInventoryG, 'Hb 失水'],
    [dryOut.white.wbcBillionsPerL, dry.bv, WBC_STOCK, 'WBC 失水'],
    [dryOut.platelets.plateletBillionsPerL, dry.bv, stock.pltInventoryBillions, 'PLT 失水'],
  ]) nearCheck(conc * bv / 1000, inv, `${name} 质量反推=原库存`);
  console.log('\n[方向/质量反推] 同库存浓缩：BV 5000→4250，四系浓度全升；'
    + '浓度×BV/1000 均回到原库存，未生成/清除任何成分。');
  console.log(`  MCH 是质量比，${f4(restOut.red.mchPg)} → ${f4(dryOut.red.mchPg)} pg 不随体积变；`
    + `MCV ${f4(restOut.red.mcvFl)} → ${f4(dryOut.red.mcvFl)} fL、MCHC ${f4(restOut.red.mchCGPerL)} → ${f4(dryOut.red.mchCGPerL)} g/L 随同刻 Hct 变。`);

  const alt = estimateRedLineageFromMcv({ ...stock, bvMl: 5000, mcvFl: 90, hct: 0.99 });
  nearCheck(alt.hct, 0.45, '备选口径推导 Hct');
  console.log(`\n[备选口径] 显式 MCV=90 fL → Hct'=红细胞总数×MCV/BV=${f4(alt.hct)}，`
    + '不读循环真实 Hct（此处刻意传入 0.99 验证不混用）；Hb 仍只来自显式 g 库存。');
  console.log('\n仍缺：红细胞/白细胞/血小板的生成、清除、寿命分布、免疫迁移与出血；'
    + '不接全天、不拟合生理、不改氧运输或长期疲劳；以上均非角色化验。');
}
