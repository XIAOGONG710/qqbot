// 独立血常规三系：只读【显式合成库存 + 循环同刻全血容积】浓度账验收（先红后绿）。
// 离线纯函数、无状态、无持久化、无生成/清除/免疫迁移/出血/生理拟合；
// 不读真实角色资料、不接 QQ/packages/线上、不改循环/全天/免疫/呼吸/水盐。
// 所有库存数字都是显式合成输入，绝不是「角色的化验结果」，也不产临床结论。
// 跑法：node --test scripts/sim-body-cbc.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { simulate } from './sim-body-circulation.mjs';
import * as cbc from './sim-body-cbc.mjs';

const {
  estimateRedLineage, estimateRedLineageFromMcv, estimateWhiteLineage,
  estimatePlateletLineage, readCbcSample,
} = cbc;
const near = (a, b, tolOrMsg = 1e-9) => {
  const tol = typeof tolOrMsg === 'number' ? tolOrMsg : 1e-9;
  const label = typeof tolOrMsg === 'string' ? `${tolOrMsg}: ` : '';
  assert.ok(Math.abs(a - b) < tol, `${label}${a} vs ${b}`);
};
const CATS = ['neutrophils', 'lymphocytes', 'monocytes', 'eosinophils', 'basophils'];
const DIFF = Object.freeze({
  neutrophils: 30, lymphocytes: 12, monocytes: 3, eosinophils: 4, basophils: 1,
});
// 同一组显式库存：25×10^12 红细胞、650 g Hb、50×10^9 白细胞、1500×10^9 血小板，5 L 全血
const INV = Object.freeze({
  bvMl: 5000, hct: 0.45,
  rbcInventoryTrillion: 25, hbInventoryG: 650,
  wbcInventoryBillions: 50, pltInventoryBillions: 1500,
  differentialBillions: DIFF,
});

// ========================= 红系：显式 g 库存，明确单一来源 =========================

test('红系：RBC(10^12/L)、Hb(g/L) 由同一 BV 反算，指数用同刻 Hct', () => {
  const r = estimateRedLineage(INV);
  near(r.rbcTrillionPerL, 5);            // 1000×25/5000
  near(r.hemoglobinGPerL, 130);          // 1000×650/5000
  assert.equal(r.hct, 0.45, '逐字取同刻循环 Hct，不重算');
  near(r.mcvFl, 90);                     // 1000×0.45/5
  near(r.mchPg, 26);                     // 130/5
  near(r.mchCGPerL, 130 / 0.45);         // Hb/Hct
  // 质量反推：浓度 × BV = 原库存
  near(r.rbcTrillionPerL * INV.bvMl / 1000, INV.rbcInventoryTrillion);
  near(r.hemoglobinGPerL * INV.bvMl / 1000, INV.hbInventoryG);
});

test('红系：体积稀释/浓缩方向、显式零、缺项与非法一律 null', () => {
  const twice = estimateRedLineage({ ...INV, bvMl: 10000 });
  const halfVol = estimateRedLineage({ ...INV, bvMl: 2500 });
  near(twice.rbcTrillionPerL, INV.rbcInventoryTrillion * 1000 / 10000);
  near(halfVol.rbcTrillionPerL, INV.rbcInventoryTrillion * 1000 / 2500);
  assert.ok(halfVol.hemoglobinGPerL > INV.hbInventoryG * 1000 / INV.bvMl, '体积减半浓度升高');
  assert.equal(estimateRedLineage({ ...INV, rbcInventoryTrillion: 0 }).rbcTrillionPerL, 0, '显式零库存得 0');
  assert.equal(estimateRedLineage({ ...INV, bvMl: 0 }).rbcTrillionPerL, null);
  assert.equal(estimateRedLineage({ ...INV, bvMl: -1 }).hemoglobinGPerL, null);
  assert.equal(estimateRedLineage({ ...INV, bvMl: NaN }).mchPg, null);
  assert.equal(estimateRedLineage({ ...INV, bvMl: Infinity }).mchPg, null);
  assert.equal(estimateRedLineage({ ...INV, bvMl: '5000' }).mchPg, null);
  assert.equal(estimateRedLineage({ ...INV, rbcInventoryTrillion: -1 }).rbcTrillionPerL, null);
  assert.equal(estimateRedLineage({ ...INV, hbInventoryG: NaN }).hemoglobinGPerL, null);
  assert.equal(estimateRedLineage({ ...INV, hbInventoryG: Infinity }).hemoglobinGPerL, null);
  assert.equal(estimateRedLineage({ ...INV, hbInventoryG: '650' }).hemoglobinGPerL, null);
});

test('红系：Hct 不冒充 RBC/Hb，Hb 不从 MCH 双来源推，指数缺 Hct 才 null', () => {
  const hctOnly = estimateRedLineage({ bvMl: 5000, hct: 0.45 });
  assert.equal(hctOnly.rbcTrillionPerL, null, '只有 Hct 不能出 RBC 计数');
  assert.equal(hctOnly.hemoglobinGPerL, null, '只有 Hct 不能出 Hb');
  assert.equal(hctOnly.mchPg, null, 'RBC/Hb 未知则指数未知');
  const stray = estimateRedLineage({ bvMl: 5000, hct: 0.45, hematocrit: 45, mch: 26, rbcCount: 5 });
  assert.equal(stray.rbcTrillionPerL, null, '旁证字段不代入');
  assert.equal(stray.hemoglobinGPerL, null, '不从 mch×rbc 反推 Hb（双来源）');
  const noHct = estimateRedLineage({ ...INV, hct: undefined });
  near(noHct.rbcTrillionPerL, 5);
  near(noHct.hemoglobinGPerL, 130);
  assert.equal(noHct.mcvFl, null, '无同刻 Hct：MCV 未知');
  assert.equal(noHct.mchCGPerL, null, '无同刻 Hct：MCHC 未知');
  near(noHct.mchPg, 26, 'MCH 只用 Hb/RBC，不依赖 Hct');
  for (const bad of [0, -0.45, 1.5, NaN, Infinity, '0.45']) {
    const x = estimateRedLineage({ ...INV, hct: bad });
    assert.equal(x.mcvFl, null, `非法 Hct ${bad} 须留未知`);
    assert.equal(x.mchCGPerL, null, `非法 Hct ${bad} 须留未知`);
    near(x.mchPg, 26, 'MCH 不依赖 Hct');
  }
});

test('红系备选口径：显式 MCV 推 Hct，绝不与循环真实 Hct 混合', () => {
  const fromMcv = estimateRedLineageFromMcv({ ...INV, hct: 0.99, mcvFl: 90 });
  const r = estimateRedLineage(INV);
  near(fromMcv.hct, 0.45);                // 25×90/5000，而不是传入的 0.99
  near(fromMcv.hct, r.hct);               // 本例与同刻循环 Hct 数值相等，但来自不同口径
  near(fromMcv.mcvFl, 90);
  near(fromMcv.mchPg, 26);
  near(fromMcv.mchCGPerL, r.mchCGPerL);
  // 改 MCV 只动推导 Hct 与 MCHC，Hb 仍是显式 g 库存，不被 MCV 改写
  const bigger = estimateRedLineageFromMcv({ ...INV, mcvFl: 100 });
  near(bigger.hct, 0.5);
  near(bigger.hemoglobinGPerL, 130, 'MCV 不改 Hb 单一来源');
  assert.notEqual(bigger.hct, r.hct, '推导 Hct 与循环真实 Hct 不混用');
  assert.equal(estimateRedLineageFromMcv({ ...INV, mcvFl: 0 }).hct, null);
  assert.equal(estimateRedLineageFromMcv({ ...INV, mcvFl: -1 }).hct, null);
  assert.equal(estimateRedLineageFromMcv({ ...INV, mcvFl: NaN }).hct, null);
  assert.equal(estimateRedLineageFromMcv({ ...INV, mcvFl: Infinity }).hct, null);
  assert.equal(estimateRedLineageFromMcv({ ...INV, mcvFl: '90' }).hct, null);
  assert.equal(estimateRedLineageFromMcv({ ...INV, mcvFl: undefined }).hct, null);
});

// ========================= 白系：五类全量才合计 =========================

test('白系：显式五类全量才合计，百分点仅在已知正总量时输出', () => {
  const r = estimateWhiteLineage({ ...INV, wbcInventoryBillions: undefined });
  assert.equal(r.totalSource, 'differential');
  near(r.wbcBillionsPerL, 10);            // 1000×50/5000
  const expected = [60, 24, 6, 8, 2];
  CATS.forEach((k, i) => {
    near(r.categories[k].billionsPerL, DIFF[k] * 1000 / INV.bvMl);
    near(r.categories[k].percent, expected[i]);
  });
  near(CATS.reduce((s, k) => s + r.categories[k].percent, 0), 100);
});

test('白系：缺一类不伪造为零，该类与全部百分点留未知，其它类仍可读', () => {
  const partial = { ...DIFF, basophils: undefined };
  const r = estimateWhiteLineage({ ...INV, wbcInventoryBillions: undefined, differentialBillions: partial });
  assert.equal(r.wbcBillionsPerL, null, '五类不全 → 总数未知，不按四类求和');
  assert.equal(r.totalSource, null);
  near(r.categories.neutrophils.billionsPerL, 6);
  near(r.categories.lymphocytes.billionsPerL, 2.4);
  assert.equal(r.categories.basophils.billionsPerL, null, '缺项不伪造 0');
  for (const k of CATS) assert.equal(r.categories[k].percent, null, '总量未知 → 所有百分点未知');
  // 显式 0 是已知值，不是缺项
  const zero = estimateWhiteLineage({
    ...INV, wbcInventoryBillions: undefined, differentialBillions: { ...DIFF, basophils: 0 },
  });
  near(zero.wbcBillionsPerL, 49 * 1000 / 5000, '显式零替代 1，五类合计 49×10⁹');
  assert.equal(zero.categories.basophils.billionsPerL, 0, '显式零得 0');
  assert.equal(zero.categories.basophils.percent, 0, '正总量下显式零得 0%');
});

test('白系：显式总数可用；零/负总数不给百分点；免疫负荷不当计数', () => {
  const explicit = estimateWhiteLineage({ ...INV, wbcInventoryBillions: 50 });
  assert.equal(explicit.totalSource, 'explicit');
  near(explicit.wbcBillionsPerL, 10);
  near(explicit.categories.neutrophils.percent, 60);
  assert.equal(estimateWhiteLineage({ ...INV, wbcInventoryBillions: 0 }).wbcBillionsPerL, 0);
  assert.equal(estimateWhiteLineage({ ...INV, wbcInventoryBillions: 0 }).categories.neutrophils.percent,
    null, '总数零 → 百分点未知');
  assert.equal(estimateWhiteLineage({ ...INV, wbcInventoryBillions: -1 }).wbcBillionsPerL, null,
    '显式负数不回退到五类求和');
  assert.equal(estimateWhiteLineage({ ...INV, wbcInventoryBillions: NaN }).wbcBillionsPerL, null);
  const immuneOnly = estimateWhiteLineage({ bvMl: 5000, immuneLoad: 0.8, course: 1, bCell: 9 });
  assert.equal(immuneOnly.wbcBillionsPerL, null, '免疫负荷/病程不是白细胞计数');
  for (const k of CATS) assert.equal(immuneOnly.categories[k].billionsPerL, null);
});

// ========================= 血小板 =========================

test('血小板：显式库存/同刻 BV，单位 10^9/L，缺项与旁证不代入', () => {
  near(estimatePlateletLineage(INV).plateletBillionsPerL, 300);
  near(estimatePlateletLineage({ ...INV, bvMl: 4250 }).plateletBillionsPerL, 1500 * 1000 / 4250);
  assert.equal(estimatePlateletLineage({ ...INV, pltInventoryBillions: 0 }).plateletBillionsPerL, 0);
  assert.equal(estimatePlateletLineage({ ...INV, pltInventoryBillions: -1 }).plateletBillionsPerL, null);
  assert.equal(estimatePlateletLineage({ bvMl: 5000, platelets: 300, immuneLoad: 1 }).plateletBillionsPerL, null);
  assert.equal(estimatePlateletLineage({ ...INV, bvMl: 0 }).plateletBillionsPerL, null);
});

test('白系：同一份总数和分类冲突时保留绝对读数，分类比例未知', () => {
  for (const total of [40, 60]) {
    const r = estimateWhiteLineage({ ...INV, wbcInventoryBillions: total });
    near(r.wbcBillionsPerL, total / 5);
    near(r.categories.neutrophils.billionsPerL, 6);
    for (const key of CATS) assert.equal(r.categories[key].percent, null);
  }
  const partial = estimateWhiteLineage({
    ...INV, wbcInventoryBillions: 40, differentialBillions: { neutrophils: 30 },
  });
  near(partial.categories.neutrophils.percent, 75);
  assert.equal(partial.categories.lymphocytes.percent, null);
});

// ========================= 一次读出 + 真实循环输入 =========================

test('一次读出三系：缺项彼此独立，不产诊断结论', () => {
  const rec = readCbcSample(INV);
  near(rec.red.rbcTrillionPerL, 5);
  near(rec.white.wbcBillionsPerL, 10);
  near(rec.platelets.plateletBillionsPerL, 300);
  assert.equal('diagnosis' in rec, false);
  const partial = readCbcSample({ ...INV, pltInventoryBillions: undefined, hct: undefined });
  near(partial.red.rbcTrillionPerL, 5, '缺 Hct 不影响 RBC/Hb');
  assert.equal(partial.red.mcvFl, null);
  near(partial.white.wbcBillionsPerL, 10, '缺血小板不影响白系');
  assert.equal(partial.platelets.plateletBillionsPerL, null);
});

test('真实循环静息/失水行：同库存浓缩，方向正确且质量反推不变', () => {
  // 与 sim-body-circulation.mjs 测试12 同一条失水路径，只读 bv/hct，不写回循环。
  const rest = simulate({}).rows[1];
  const base = simulate({ until: 1 });
  const dry = simulate({ from: JSON.parse(JSON.stringify(base.state)), volumeScale: 0.85, until: 2 }).rows[0];
  assert.equal(rest.t, dry.t, '同一时刻对照');
  near(rest.bv, 5000);
  near(dry.bv, 4250);
  near(rest.hct, 0.45);
  near(dry.hct, 0.52);

  const stock = {
    rbcInventoryTrillion: 25, hbInventoryG: 650,
    wbcInventoryBillions: 50, pltInventoryBillions: 1500,
    differentialBillions: DIFF,
  };
  const r1 = readCbcSample({ ...stock, bvMl: rest.bv, hct: rest.hct });
  const r2 = readCbcSample({ ...stock, bvMl: dry.bv, hct: dry.hct });
  for (const [key, inv] of [
    [r1.red.rbcTrillionPerL, stock.rbcInventoryTrillion],
    [r1.red.hemoglobinGPerL, stock.hbInventoryG],
    [r1.white.wbcBillionsPerL, stock.wbcInventoryBillions],
    [r1.platelets.plateletBillionsPerL, stock.pltInventoryBillions],
  ]) near(key * rest.bv / 1000, inv, '静息质量反推回原库存');
  assert.ok(r2.red.rbcTrillionPerL > r1.red.rbcTrillionPerL, '失水 RBC 计数升');
  assert.ok(r2.red.hemoglobinGPerL > r1.red.hemoglobinGPerL, '失水 Hb 升');
  assert.ok(r2.white.wbcBillionsPerL > r1.white.wbcBillionsPerL, '失水 WBC 升');
  assert.ok(r2.platelets.plateletBillionsPerL > r1.platelets.plateletBillionsPerL, '失水 PLT 升');
  for (const [key, inv] of [
    [r2.red.rbcTrillionPerL, stock.rbcInventoryTrillion],
    [r2.red.hemoglobinGPerL, stock.hbInventoryG],
    [r2.white.wbcBillionsPerL, stock.wbcInventoryBillions],
    [r2.platelets.plateletBillionsPerL, stock.pltInventoryBillions],
  ]) near(key * dry.bv / 1000, inv, '失水后同一库存不变，只是被浓缩');
  // 指数用的是传入的同刻 Hct，不由 RCV/BV 重算
  near(r2.red.mcvFl, 1000 * dry.hct / r2.red.rbcTrillionPerL);
  near(r2.red.mchPg, r1.red.mchPg, 'MCH 是质量比，稀释/浓缩不变');
});

test('导出面只有五个纯读数入口；重复读不改输入、无状态、无持久化', () => {
  assert.deepEqual(Object.keys(cbc).sort(), [
    'estimatePlateletLineage', 'estimateRedLineage', 'estimateRedLineageFromMcv',
    'estimateWhiteLineage', 'readCbcSample',
  ], '无生成/清除/免疫迁移/出血/持久化入口');
  const frozen = Object.freeze({ ...INV, differentialBillions: Object.freeze({ ...DIFF }) });
  const a = readCbcSample(frozen);
  const b = readCbcSample(frozen);
  assert.deepEqual(a, b, '重复读出一致');
  assert.equal(frozen.bvMl, 5000, '不改输入');
  assert.equal(frozen.differentialBillions.basophils, 1, '不改输入分类');
});
