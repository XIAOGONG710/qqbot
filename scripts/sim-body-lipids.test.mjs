import assert from 'node:assert/strict';
import test from 'node:test';
import { run as runDigestion } from './sim-body-digestion.mjs';
import {
  TG_BASE_MMOL_L, TG_POSTPRANDIAL_RISE_MMOL_L, FAT_INFLUX_REF_G_PER_MIN,
  TC_BASE_MMOL_L, FAT0_G, TC_GAIN, LDL_SHARE_OF_TC, HDL_SHARE_OF_TC,
  ALT_BASE_U_L, AST_ALT_RATIO, ALT_STRESS_GAIN, AST_STRESS_GAIN, LIVER_ENERGY0_KCAL,
  hepaticStressOf, tgMmolPerL, lipidPanel, liverEnzymes, readouts,
} from './sim-body-lipids.mjs';

const near = (a, b, tol = 1e-9) => assert.ok(Math.abs(a - b) < tol,
  `预期 ${b}，实际 ${a}，差 ${(a - b).toExponential(3)}`);

test('常数有出处：脂肪池/肝能量起点复用既有模块，不另写一份', () => {
  assert.equal(FAT0_G, 12000);
  assert.equal(LIVER_ENERGY0_KCAL, 200);
  assert.equal(TG_BASE_MMOL_L, 1.1);
  assert.equal(TG_POSTPRANDIAL_RISE_MMOL_L, 2.2);
  assert.equal(FAT_INFLUX_REF_G_PER_MIN, 0.1);
  assert.equal(TC_BASE_MMOL_L, 4.5);
  assert.equal(TC_GAIN, 0.5);
  assert.equal(ALT_BASE_U_L, 22);
  assert.equal(AST_ALT_RATIO, 0.9);
  assert.equal(ALT_STRESS_GAIN, 0.4);
  assert.equal(AST_STRESS_GAIN, 0.5);
});

test('静息四项血脂 + 两项肝酶都落在参考区间', () => {
  const r = readouts({ fatInfluxGPerMin: 0, fatStoreG: FAT0_G, energyReserveKcal: LIVER_ENERGY0_KCAL });
  assert.ok(r.tgMmolPerL >= 0.5 && r.tgMmolPerL <= 1.7, `TG ${r.tgMmolPerL}`);
  assert.ok(r.tcMmolPerL >= 3 && r.tcMmolPerL <= 5.2, `TC ${r.tcMmolPerL}`);
  assert.ok(r.altUL >= 7 && r.altUL <= 40, `ALT ${r.altUL}`);
  assert.ok(r.astUL >= 7 && r.astUL <= 40, `AST ${r.astUL}`);
  near(r.tgMmolPerL, 1.1);
  near(r.tcMmolPerL, 4.5);
  near(r.ldlMmolPerL, 4.5 * LDL_SHARE_OF_TC);
  near(r.hdlMmolPerL, 4.5 * HDL_SHARE_OF_TC);
  near(r.altUL, 22);
  near(r.astUL, 22 * 0.9);
});

test('联动一：脂肪入血抬 TG，参考值处顶格，超过参考值不再抬', () => {
  const rest = tgMmolPerL(0);
  const ref = tgMmolPerL(FAT_INFLUX_REF_G_PER_MIN);
  const over = tgMmolPerL(FAT_INFLUX_REF_G_PER_MIN * 5);
  near(rest, 1.1);
  near(ref, 1.1 + 2.2);
  near(over, ref);
  assert.ok(ref > rest, '餐后须升');
  assert.equal(tgMmolPerL(null), null);
  assert.equal(tgMmolPerL(-1), null);
});

test('联动一（真消化流水）：高脂餐 TG 2 小时内升、4 小时后回落', () => {
  const meal = { id: 'hi-fat', t: 1, kind: 'meal', w: 500, carb: 30, protein: 10,
    fat: 30, res: 12, greasiness: 0.5 };
  const dig = runDigestion({ events: [meal], until: 300 });
  const influx = (t) => dig.flows[t - 1].absorb.fat;
  const peak = Math.max(...dig.flows.slice(0, 120).map((f) => f.absorb.fat));
  const tgPeak = tgMmolPerL(peak);
  const tg4h = tgMmolPerL(influx(240));
  assert.ok(peak > inflowBaseline(), '峰值须高于空腹吸收');
  assert.ok(tgPeak > tgMmolPerL(0) + 1, `餐后须明显升：${tgPeak}`);
  assert.ok(tg4h < tgPeak, `4h 须回落：${tgPeak} → ${tg4h}`);
  function inflowBaseline() { return dig.flows[0].absorb.fat; }
});

test('联动二：脂肪池下降按显式式抬 TC（文字说降、式子说升，以式子为准）', () => {
  const base = lipidPanel({ fatStoreG: FAT0_G });
  const low = lipidPanel({ fatStoreG: FAT0_G * 0.8 });
  assert.ok(low.tcMmolPerL > base.tcMmolPerL, `显式式子须升：${base.tcMmolPerL} → ${low.tcMmolPerL}`);
  near(low.tcMmolPerL, TC_BASE_MMOL_L * (1 + 0.5 * 0.2));
  near(low.ldlMmolPerL, low.tcMmolPerL * LDL_SHARE_OF_TC);
  near(low.hdlMmolPerL, low.tcMmolPerL * HDL_SHARE_OF_TC);
  // 限幅：脂肪池清空也不能超过 +15%
  const empty = lipidPanel({ fatStoreG: 0 });
  near(empty.tcMmolPerL, TC_BASE_MMOL_L * 1.15);
});

test('联动三：肝能量储备下降抬 ALT/AST；这是应激代理不是肝损伤', () => {
  const rest = liverEnzymes({ energyReserveKcal: LIVER_ENERGY0_KCAL });
  const stressed = liverEnzymes({ energyReserveKcal: LIVER_ENERGY0_KCAL * 0.4 });
  near(rest.hepaticStress, 0);
  near(stressed.hepaticStress, 0.6);
  near(stressed.altUL, ALT_BASE_U_L * (1 + ALT_STRESS_GAIN * 0.6));
  near(stressed.astUL, ALT_BASE_U_L * AST_ALT_RATIO * (1 + AST_STRESS_GAIN * 0.6));
  assert.ok(stressed.altUL > rest.altUL && stressed.astUL > rest.astUL);
  assert.ok(stressed.altUL <= 40 && stressed.astUL <= 40, '即使满应激也不越过参考上限');
  assert.equal(hepaticStressOf(null), null);
  assert.equal(hepaticStressOf(NaN), null);
});

test('缺上游逐项 null，不填 0、不拿健康值冒充', () => {
  const r = readouts({});
  assert.deepEqual(r, {
    tgMmolPerL: null, tcMmolPerL: null, ldlMmolPerL: null,
    hdlMmolPerL: null, altUL: null, astUL: null,
  });
  const partial = readouts({ fatInfluxGPerMin: 0, fatStoreG: null, energyReserveKcal: 200 });
  assert.equal(partial.tgMmolPerL, 1.1);
  assert.equal(partial.tcMmolPerL, null);
  assert.equal(partial.altUL, 22);
});
