// 肝功能四项（ALT/AST/胆红素/白蛋白）：独立合成库存账的【先红后绿】验收。
// 只看显式合成库存与同刻血浆体积；不读真实角色资料、不接线上、不改既有肝肾/循环/水盐/全天账。
// 本文件所有库存数值都是显式合成输入，绝非角色化验结果。
//
// 方向依据（公开资料，仅用于方向/口径，不给本模型任何生理速率）：
//   ALT/AST 升高＝肝细胞损伤漏出，AST 还来自心/骨骼肌/肾/红细胞等，不假定仅肝；
//   白蛋白由肝合成，低值提示合成减少；结合胆红素≈直接、非结合≈间接，胆汁外排只清结合池。
//   https://www.merckmanuals.com/professional/hepatic-and-biliary-disorders/testing-for-hepatic-and-biliary-disorders/laboratory-tests-of-the-liver-and-gallbladder
//   https://medlineplus.gov/lab-tests/liver-function-tests/
import assert from 'node:assert/strict';
import test from 'node:test';
import * as lp from './sim-body-liver-panel.mjs';
import { simulate as simulateCirculation } from './sim-body-circulation.mjs';

const {
  POOLS, SYNTHETIC_SPEC, blank, initial, syntheticInitial, applyStep, validate, readPanel,
} = lp;
const near = (a, b, tol = 1e-9) => assert.ok(Math.abs(a - b) < tol, `${a} vs ${b}`);

// 演示用的血浆体积取【实际循环脚本返回的 pv】，不是总血容量 bv；只是合成场景的取数口径。
const PV = simulateCirculation({ until: 1 }).rows[0].pv;

const poolsOf = (s) => structuredClone(s.pools);

// ============================================================
// 1. 基线读数：五类库存与单位（U/L、g/L、µmol/L）
// ============================================================
test('基线：显式合成库存 + 同刻循环 pv 出五类读数，单位与独立重算一致', () => {
  const s0 = syntheticInitial();
  validate(s0);
  const r = readPanel(s0, { plasmaVolumeMl: PV });
  assert.equal(r.plasmaVolumeMl, PV);
  near(r.altUL, SYNTHETIC_SPEC.altU * 1000 / PV);
  near(r.astUL, SYNTHETIC_SPEC.astU * 1000 / PV);
  near(r.albuminGL, SYNTHETIC_SPEC.albuminG * 1000 / PV);
  near(r.bilirubinUnconjugatedUmolL, SYNTHETIC_SPEC.bilirubinUnconjugatedUmol * 1000 / PV);
  near(r.bilirubinConjugatedUmolL, SYNTHETIC_SPEC.bilirubinConjugatedUmol * 1000 / PV);
  near(r.bilirubinTotalUmolL,
    (SYNTHETIC_SPEC.bilirubinUnconjugatedUmol + SYNTHETIC_SPEC.bilirubinConjugatedUmol) * 1000 / PV);
  near(r.bilirubinTotalUmolL, r.bilirubinUnconjugatedUmolL + r.bilirubinConjugatedUmolL);
  assert.deepEqual(r.inventories, { ...s0.pools });
});

// ============================================================
// 2–4. 四条分开变化：ALT、AST、白蛋白各自独立
// ============================================================
test('ALT 单独变化：显式释放入账、失活扣账，其余三路库存不动', () => {
  const s0 = syntheticInitial();
  const s1 = applyStep(s0, { alt: { releaseU: 100, inactivateU: 20 } });
  near(s1.pools.altU, SYNTHETIC_SPEC.altU + 100 - 20);
  assert.equal(s1.pools.astU, s0.pools.astU);
  assert.equal(s1.pools.albuminG, s0.pools.albuminG);
  assert.equal(s1.pools.bilirubinUnconjugatedUmol, s0.pools.bilirubinUnconjugatedUmol);
  assert.equal(s1.pools.bilirubinConjugatedUmol, s0.pools.bilirubinConjugatedUmol);
  assert.equal(s1.external.alt.in, 100);
  assert.equal(s1.external.alt.out, 20);
  assert.deepEqual(s1.external.ast, s0.external.ast);
  validate(s1);
});

test('AST 单独变化：非肝来源并入显式 release，不假定仅肝', () => {
  const s0 = syntheticInitial();
  const s1 = applyStep(s0, { ast: { releaseU: 80, inactivateU: 10 } });
  near(s1.pools.astU, SYNTHETIC_SPEC.astU + 80 - 10);
  assert.equal(s1.pools.altU, s0.pools.altU);
  assert.equal(s1.pools.albuminG, s0.pools.albuminG);
  assert.equal(s1.pools.bilirubinUnconjugatedUmol, s0.pools.bilirubinUnconjugatedUmol);
  assert.equal(s1.external.ast.in, 80); // 这 80 U 是调用方确认的总释放（肝+非肝），模型不拆分来源
  assert.equal(s1.external.ast.out, 10);
  validate(s1);
});

test('白蛋白单独变化：合成与清除独立，酶活与胆红素账不动', () => {
  const s0 = syntheticInitial();
  const s1 = applyStep(s0, { albumin: { synthesizeG: 10, clearG: 2 } });
  near(s1.pools.albuminG, SYNTHETIC_SPEC.albuminG + 10 - 2);
  assert.equal(s1.pools.altU, s0.pools.altU);
  assert.equal(s1.pools.astU, s0.pools.astU);
  assert.equal(s1.pools.bilirubinUnconjugatedUmol, s0.pools.bilirubinUnconjugatedUmol);
  assert.equal(s1.pools.bilirubinConjugatedUmol, s0.pools.bilirubinConjugatedUmol);
  assert.equal(s1.external.albumin.in, 10);
  assert.equal(s1.external.albumin.out, 2);
  validate(s1);
});

// ============================================================
// 5–6. 胆红素：内部转移不改总量，胆汁外排降总量
// ============================================================
test('胆红素：同一步先生成再等量结合转移，总量只增生成量且逐池守恒', () => {
  const s0 = syntheticInitial();
  const beforeTotal = s0.pools.bilirubinUnconjugatedUmol + s0.pools.bilirubinConjugatedUmol;
  const s1 = applyStep(s0, { bilirubin: { generateUmol: 12, conjugateUmol: 8 } });
  near(s1.pools.bilirubinUnconjugatedUmol, SYNTHETIC_SPEC.bilirubinUnconjugatedUmol + 12 - 8);
  near(s1.pools.bilirubinConjugatedUmol, SYNTHETIC_SPEC.bilirubinConjugatedUmol + 8);
  const afterTotal = s1.pools.bilirubinUnconjugatedUmol + s1.pools.bilirubinConjugatedUmol;
  near(afterTotal, beforeTotal + 12); // 转移不改总量
  assert.equal(s1.external.bilirubin.generated, 12);
  assert.equal(s1.external.bilirubin.conjugated, 8);
  assert.equal(s1.external.bilirubin.excreted, 0);
  near(readPanel(s1, { plasmaVolumeMl: PV }).bilirubinTotalUmolL, afterTotal * 1000 / PV);
  validate(s1);
});

test('结合单独变化不改变总量（U→C 等量），胆汁外排只扣结合池使血浆总量下降', () => {
  const s0 = syntheticInitial();
  const beforeTotal = s0.pools.bilirubinUnconjugatedUmol + s0.pools.bilirubinConjugatedUmol;
  const transferOnly = applyStep(s0, { bilirubin: { conjugateUmol: 4 } });
  near(transferOnly.pools.bilirubinUnconjugatedUmol, SYNTHETIC_SPEC.bilirubinUnconjugatedUmol - 4);
  near(transferOnly.pools.bilirubinConjugatedUmol, SYNTHETIC_SPEC.bilirubinConjugatedUmol + 4);
  near(transferOnly.pools.bilirubinUnconjugatedUmol + transferOnly.pools.bilirubinConjugatedUmol, beforeTotal);
  near(readPanel(transferOnly, { plasmaVolumeMl: PV }).bilirubinTotalUmolL,
    readPanel(s0, { plasmaVolumeMl: PV }).bilirubinTotalUmolL);

  const excreted = applyStep(s0, { bilirubin: { excreteBileUmol: 4 } });
  near(excreted.pools.bilirubinUnconjugatedUmol, s0.pools.bilirubinUnconjugatedUmol);
  near(excreted.pools.bilirubinConjugatedUmol, SYNTHETIC_SPEC.bilirubinConjugatedUmol - 4);
  const afterTotal = excreted.pools.bilirubinUnconjugatedUmol + excreted.pools.bilirubinConjugatedUmol;
  assert.ok(afterTotal < beforeTotal, `胆汁外排须降血浆总量：${afterTotal} < ${beforeTotal}`);
  assert.ok(readPanel(excreted, { plasmaVolumeMl: PV }).bilirubinTotalUmolL
    < readPanel(s0, { plasmaVolumeMl: PV }).bilirubinTotalUmolL);
  assert.equal(excreted.external.bilirubin.excreted, 4);
  validate(excreted);
});

test('固定顺序：同一步可把刚结合的胆红素再外排，U=期初+生成−结合、C=期初+结合−外排', () => {
  const s0 = syntheticInitial();
  // 生成 0、结合 10、外排 6：先加(0) → 转移(10) → 移除(6)，刚转入的 6 µmol 可当步进外排。
  const s1 = applyStep(s0, { bilirubin: { conjugateUmol: 10, excreteBileUmol: 6 } });
  near(s1.pools.bilirubinUnconjugatedUmol, SYNTHETIC_SPEC.bilirubinUnconjugatedUmol - 10);
  near(s1.pools.bilirubinConjugatedUmol, SYNTHETIC_SPEC.bilirubinConjugatedUmol + 10 - 6);
  near(s1.pools.bilirubinUnconjugatedUmol + s1.pools.bilirubinConjugatedUmol,
    SYNTHETIC_SPEC.bilirubinUnconjugatedUmol + SYNTHETIC_SPEC.bilirubinConjugatedUmol - 6);
  validate(s1);
});

// ============================================================
// 7. 同刻 pv 只改读数不改库存
// ============================================================
test('循环 pv 只改浓度读数、不改库存（pv 非总血容量）', () => {
  const s0 = syntheticInitial();
  const r1 = readPanel(s0, { plasmaVolumeMl: PV });
  const r2 = readPanel(s0, { plasmaVolumeMl: PV / 2 });
  assert.deepEqual(r2.inventories, r1.inventories);
  for (const k of ['altUL', 'astUL', 'albuminGL', 'bilirubinUnconjugatedUmolL',
    'bilirubinConjugatedUmolL', 'bilirubinTotalUmolL']) {
    near(r2[k], r1[k] * 2);
  }
  assert.deepEqual(s0.pools, { ...SYNTHETIC_SPEC });
  assert.equal(r1.plasmaVolumeMl, PV);
  assert.notEqual(PV, simulateCirculation({ until: 1 }).rows[0].bv); // pv≠bv
});

// ============================================================
// 8. 重复读数/JSON 续算不二次写账（纯函数，无事件去重）
// ============================================================
test('重复读取与 JSON 快照续算不二次写账（纯函数无事件去重，非生产级重放）', () => {
  const s0 = syntheticInitial();
  const s1 = applyStep(s0, { alt: { releaseU: 10 } });
  const before = poolsOf(s1);
  const r1 = readPanel(s1, { plasmaVolumeMl: PV });
  const r2 = readPanel(s1, { plasmaVolumeMl: PV });
  assert.deepEqual(r2, r1);
  assert.deepEqual(s1.pools, before);
  assert.equal(s1.steps, 1);

  // JSON 往返只是反序列化，不是重放；没有 id 去重，也没有第二次记账。
  const restarted = JSON.parse(JSON.stringify(s1));
  const s2 = applyStep(restarted, { alt: { inactivateU: 4 } });
  const direct = applyStep(s1, { alt: { inactivateU: 4 } });
  assert.deepEqual(s2, direct);
  assert.equal(s2.external.alt.in, 10);
  assert.equal(s2.external.alt.out, 4);
  assert.equal(s2.steps, 2);
  validate(s2);
});

// ============================================================
// 9–10. 显式零 / 未知
// ============================================================
test('显式零流量：库存不变、外部账不变，但记一步', () => {
  const s0 = syntheticInitial();
  const s1 = applyStep(s0, {
    alt: { releaseU: 0, inactivateU: 0 },
    ast: { releaseU: 0, inactivateU: 0 },
    albumin: { synthesizeG: 0, clearG: 0 },
    bilirubin: { generateUmol: 0, conjugateUmol: 0, excreteBileUmol: 0 },
  });
  assert.deepEqual(s1.pools, s0.pools);
  assert.deepEqual(s1.external, s0.external);
  assert.equal(s1.steps, 1);
  validate(s1);
});

test('未知初值保持未知：读数为 null，零流量仍未知，非零流量整步拒绝', () => {
  const b = blank();
  assert.deepEqual(Object.values(b.pools), POOLS.map(() => null));
  const r = readPanel(b, { plasmaVolumeMl: PV });
  for (const k of ['altUL', 'astUL', 'albuminGL', 'bilirubinUnconjugatedUmolL',
    'bilirubinConjugatedUmolL', 'bilirubinTotalUmolL']) assert.equal(r[k], null, `${k} 未知`);
  assert.deepEqual(Object.values(r.inventories), POOLS.map(() => null));
  assert.equal(readPanel(b).plasmaVolumeMl, null, '无 pv 也未知');

  const bz = applyStep(b, { alt: { releaseU: 0, inactivateU: 0 }, bilirubin: { generateUmol: 0 } });
  assert.deepEqual(Object.values(bz.pools), POOLS.map(() => null), '零流量不把未知变已知');

  const before = structuredClone(b);
  assert.throws(() => applyStep(b, { alt: { releaseU: 1 } }), /未知/, '未知池非零流量须拒绝');
  assert.throws(() => applyStep(b, { bilirubin: { generateUmol: 1 } }), /未知/);
  assert.deepEqual(b, before, '拒绝后原账本不变（无部分写入）');

  // 只给部分初值也不能结算其余池；未给者保持未知。
  const partial = initial({ altU: 60 });
  assert.equal(partial.pools.altU, 60);
  assert.equal(partial.pools.astU, null);
  assert.throws(() => applyStep(partial, { ast: { releaseU: 1 } }), /未知/);
});

// ============================================================
// 11–12. 负数/NaN/越界、余额不足：整步拒绝且无部分写入
// ============================================================
test('胆红素仅有一个已知池时，可独立更新该池；跨池转移仍需两个余额', () => {
  const u = initial({ bilirubinUnconjugatedUmol: 25 });
  const c = initial({ bilirubinConjugatedUmol: 5 });
  const formed = applyStep(u, { bilirubin: { generateUmol: 2 } });
  const excreted = applyStep(c, { bilirubin: { excreteBileUmol: 2 } });
  assert.equal(formed.pools.bilirubinUnconjugatedUmol, 27);
  assert.equal(excreted.pools.bilirubinConjugatedUmol, 3);
  for (const state of [formed, excreted]) {
    assert.equal(readPanel(state, { plasmaVolumeMl: PV }).bilirubinTotalUmolL, null);
    assert.throws(() => applyStep(state, { bilirubin: { conjugateUmol: 1 } }), /未知/);
  }
});

test('负数/NaN/非有限/非数/未知通道一律整步拒绝，无部分写入', () => {
  const s0 = syntheticInitial();
  const before = structuredClone(s0);
  const bad = [
    { alt: { releaseU: -1 } },
    { alt: { releaseU: NaN } },
    { ast: { inactivateU: Infinity } },
    { albumin: { synthesizeG: '10' } },
    { bilirubin: { conjugateUmol: -0.1 } },
    { glycogen: 5 }, // 不从糖原/尿素/乳酸/血糖/氨基酸代填
    { urea: 5 }, { lactate: 5 }, { glucose: 5 }, { aminoAcid: 5 },
  ];
  for (const step of bad) {
    assert.throws(() => applyStep(s0, step), undefined, `须拒绝 ${JSON.stringify(step)}`);
    assert.deepEqual(s0, before, '拒绝后账本逐位不变');
  }
  // 第一路合法、第二路非法：也不得先写第一路。
  assert.throws(() => applyStep(s0, {
    alt: { releaseU: 10 }, albumin: { synthesizeG: NaN },
  }));
  assert.deepEqual(s0, before);
});

test('余额不足整步拒绝：失活/清除/外排/转移超额都不留半笔', () => {
  const s0 = syntheticInitial();
  const before = structuredClone(s0);
  const cases = [
    { alt: { inactivateU: SYNTHETIC_SPEC.altU + 1 } },
    { ast: { inactivateU: SYNTHETIC_SPEC.astU + 1 } },
    { albumin: { clearG: SYNTHETIC_SPEC.albuminG + 1 } },
    { bilirubin: { excreteBileUmol: SYNTHETIC_SPEC.bilirubinConjugatedUmol + 1 } },
    { bilirubin: { conjugateUmol: SYNTHETIC_SPEC.bilirubinUnconjugatedUmol + 1 } },
  ];
  for (const step of cases) {
    assert.throws(() => applyStep(s0, step), undefined, `须拒绝 ${JSON.stringify(step)}`);
    assert.deepEqual(s0, before, '拒绝后账本逐位不变');
  }
});

// ============================================================
// 13. 多步总账守恒 + 导出面无跨模型桥接
// ============================================================
test('多步后逐池守恒式成立；导出面无糖原/尿素/乳酸/血糖/氨基酸桥接', () => {
  let s = syntheticInitial();
  s = applyStep(s, { alt: { releaseU: 10 }, ast: { releaseU: 6 } });
  s = applyStep(s, { albumin: { synthesizeG: 5, clearG: 1 } });
  s = applyStep(s, { bilirubin: { generateUmol: 9, conjugateUmol: 7, excreteBileUmol: 3 } });
  s = applyStep(s, { alt: { inactivateU: 4 }, bilirubin: { excreteBileUmol: 2 } });
  validate(s);
  near(s.pools.altU, SYNTHETIC_SPEC.altU + 10 - 4);
  near(s.pools.astU, SYNTHETIC_SPEC.astU + 6);
  near(s.pools.albuminG, SYNTHETIC_SPEC.albuminG + 5 - 1);
  near(s.pools.bilirubinUnconjugatedUmol, SYNTHETIC_SPEC.bilirubinUnconjugatedUmol + 9 - 7);
  near(s.pools.bilirubinConjugatedUmol, SYNTHETIC_SPEC.bilirubinConjugatedUmol + 7 - 3 - 2);
  near(s.pools.bilirubinUnconjugatedUmol + s.pools.bilirubinConjugatedUmol,
    SYNTHETIC_SPEC.bilirubinUnconjugatedUmol + SYNTHETIC_SPEC.bilirubinConjugatedUmol + 9 - 3 - 2);
  assert.equal(s.steps, 4);

  assert.deepEqual(Object.keys(lp).sort(), [
    'POOLS', 'SYNTHETIC_SPEC', 'applyStep', 'blank', 'initial', 'readPanel', 'syntheticInitial', 'validate',
  ]);
  for (const k of ['POOLS', 'SYNTHETIC_SPEC']) assert.ok(lp[k]);
  for (const k of ['glycogen', 'urea', 'lactate', 'glucose', 'aminoAcid']) {
    assert.equal(k in lp, false, `不得导出 ${k} 桥接`);
  }
});
