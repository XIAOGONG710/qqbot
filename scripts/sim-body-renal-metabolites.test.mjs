import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MUSCLE_KG, CREATININE_MG_PER_KG_DAY, CREATININE_MG_PER_DAY, ENDOGENOUS_N_MG_PER_DAY, BASE_GFR_ML_PER_MIN,
  CREATININE_MW_MG_PER_MMOL, N_MG_PER_MMOL,
  CREATININE_INITIAL_UMOL_PER_L, BUN_INITIAL_MMOL_PER_L,
  creatinineProductionMgPerMin, gfrMlPerMin, creatinineClearanceLPerMin,
  ureaClearanceLPerMin, initial, advance, read, validate, upstream, runFixed,
} from './sim-body-renal-metabolites.mjs';

const near = (a, b, tol = 1e-9) => assert.ok(Math.abs(a - b) < tol,
  `预期 ${b}，实际 ${a}，差 ${(a - b).toExponential(3)}`);

test('常数逐条对得上任务书：生成量、GFR 上下限、两种清除率', () => {
  assert.equal(MUSCLE_KG, 30);
  assert.equal(CREATININE_MG_PER_KG_DAY, 20);
  assert.equal(CREATININE_MG_PER_DAY, 1200);
  near(creatinineProductionMgPerMin(), 1200 / 1440);
  // 生成量按 1200 mg/天时，稳态必须落在血肌酐参考区间 44–97 里，否则参数不自洽。
  const steadyStateUmolPerL = 1200 / 1440 / creatinineClearanceLPerMin(gfrMlPerMin(1))
    / CREATININE_MW_MG_PER_MMOL * 1000;
  assert.ok(steadyStateUmolPerL >= 44 && steadyStateUmolPerL <= 97,
    `稳态 ${steadyStateUmolPerL.toFixed(1)} µmol/L 不在 44–97 内`);
  assert.equal(BASE_GFR_ML_PER_MIN, 110);
  near(gfrMlPerMin(1), 110);
  near(gfrMlPerMin(0.2), 110 * 0.3); // clamp 下限
  near(gfrMlPerMin(2), 110 * 1.5);   // clamp 上限
  near(creatinineClearanceLPerMin(110), 0.1545);
  near(ureaClearanceLPerMin(110), 0.066);
  assert.ok(ureaClearanceLPerMin(110) < creatinineClearanceLPerMin(110), '尿素清除低于肌酐');
  assert.equal(gfrMlPerMin(NaN), null);
  assert.equal(creatinineClearanceLPerMin(null), null);
});

test('初值由参考区间浓度 × TBW 推出，不是写死的读数', () => {
  const s = initial(10);
  near(s.creatinineMg, CREATININE_INITIAL_UMOL_PER_L * CREATININE_MW_MG_PER_MMOL / 1000 * 10);
  near(s.ureaNMg, BUN_INITIAL_MMOL_PER_L * N_MG_PER_MMOL * 10);
  const r = read(s, { tbwL: 10 });
  near(r.creatinineUmolPerL, CREATININE_INITIAL_UMOL_PER_L);
  near(r.bunMmolPerL, BUN_INITIAL_MMOL_PER_L);
  assert.equal(initial(0), null);
  assert.equal(initial(NaN), null);
});

test('库存账逐分钟守恒：期末 = 期初 + 生成 − 清除（量纲 mg / mgN）', () => {
  let s = initial(10);
  for (let t = 0; t < 60; t++) {
    const next = advance(s, { tbwL: 10, renalPerfusion: 1, cumulativeUreaGenerationGN: t * 0.01 });
    validate(next);
    s = next;
  }
  assert.equal(s.steps, 60);
  near(s.totals.producedMg, 60 * creatinineProductionMgPerMin());
  near(s.totals.ureaGeneratedMgN, 59 * 0.01 * 1000 + 60 * (ENDOGENOUS_N_MG_PER_DAY / 1440));
  near(s.creatinineMg, s.origin.creatinineMg + s.totals.producedMg - s.totals.creatinineClearedMg);
  near(s.ureaNMg, s.origin.ureaNMg + s.totals.ureaGeneratedMgN - s.totals.ureaClearedMgN);
});

test('静息 60 分钟落在参考区间', () => {
  const rest = runFixed({ minutes: 60, tbwL: 10, renalPerfusion: 1 });
  assert.ok(rest.creatinineUmolPerL >= 44 && rest.creatinineUmolPerL <= 97,
    `肌酐 ${rest.creatinineUmolPerL}`);
  assert.ok(rest.bunMmolPerL >= 2.9 && rest.bunMmolPerL <= 8.2, `BUN ${rest.bunMmolPerL}`);
});

test('联动一：肾灌注 1 → 0.4，GFR/清除率降，肌酐与 BUN 都升', () => {
  const rest = runFixed({ minutes: 60, tbwL: 10, renalPerfusion: 1 });
  const low = runFixed({ minutes: 60, tbwL: 10, renalPerfusion: 0.4 });
  assert.ok(upstream(0.4).gfrMlPerMin < upstream(1).gfrMlPerMin);
  assert.ok(low.creatinineUmolPerL > rest.creatinineUmolPerL,
    `肌酐 ${rest.creatinineUmolPerL} → ${low.creatinineUmolPerL}`);
  assert.ok(low.bunMmolPerL > rest.bunMmolPerL,
    `BUN ${rest.bunMmolPerL} → ${low.bunMmolPerL}`);
});

test('联动二：失水 TBW 10 → 9.2 L 且灌注降到 0.7，肌酐与 BUN 都升', () => {
  const rest = runFixed({ minutes: 60, tbwL: 10, renalPerfusion: 1 });
  const dry = runFixed({ minutes: 60, tbwL: 9.2, renalPerfusion: 0.7, startState: initial(10) });
  assert.ok(dry.creatinineUmolPerL > rest.creatinineUmolPerL);
  assert.ok(dry.bunMmolPerL > rest.bunMmolPerL);
  // 同一库存、同样灌注下单独降 TBW 也必须浓缩（不是只靠灌注那条线）
  const dryOnly = runFixed({ minutes: 60, tbwL: 9.2, renalPerfusion: 1, startState: initial(10) });
  assert.ok(dryOnly.creatinineUmolPerL > rest.creatinineUmolPerL);
  assert.ok(dryOnly.bunMmolPerL > rest.bunMmolPerL);
});

test('联动三：肝尿素前体增加，BUN 升而肌酐不动', () => {
  const none = runFixed({ minutes: 60, tbwL: 10, renalPerfusion: 1, cumulativeUreaGenerationGN: 0 });
  const fed = runFixed({ minutes: 60, tbwL: 10, renalPerfusion: 1, cumulativeUreaGenerationGN: 0.2 });
  assert.ok(fed.bunMmolPerL > none.bunMmolPerL);
  near(fed.creatinineUmolPerL, none.creatinineUmolPerL);
});

test('缺上游返回 null；累计游标回退整步拒绝；入参不被改', () => {
  const s = initial(10);
  assert.equal(advance(s, { tbwL: null, renalPerfusion: 1 }), null);
  assert.equal(advance(s, { tbwL: 10, renalPerfusion: undefined }), null);
  assert.equal(advance(s, { tbwL: 10, renalPerfusion: 1, cumulativeUreaGenerationGN: null }), null,
    '显式 null 的肝尿素前体不得当 0');
  assert.equal(advance(null, { tbwL: 10, renalPerfusion: 1 }), null);
  assert.throws(() => advance({ ...s, genCursorMgN: 500 },
    { tbwL: 10, renalPerfusion: 1, cumulativeUreaGenerationGN: 0.1 }), /回退/);
  const before = JSON.stringify(s);
  advance(s, { tbwL: 10, renalPerfusion: 1, cumulativeUreaGenerationGN: 0.1 });
  assert.equal(JSON.stringify(s), before, 'advance 不得改入参');
  assert.equal(read(null, { tbwL: 10 }).creatinineUmolPerL, null);
  assert.equal(read(s, { tbwL: 0 }).bunMmolPerL, null);
});
