import assert from 'node:assert/strict';
import { simulate } from './sim-body-watersalt.mjs';

const protocol = {
  duration: 240,
  drinks: [1, 16, 31, 46].map((t) => ({ t, water: 250 })),
  meal: null,
  sweat: null,
  voids: [60, 120, 180, 240],
};
const result = simulate(protocol);
assert.equal(result.drinkWater, 1000);
assert.equal(result.mealWater + result.sweatWater + result.mealSalt, 0);
assert.deepEqual(result.voidsLog.map((row) => row.t), protocol.voids);

// Rodriguez-Sanchez & Galloway 2023, Table 3, young group, still water.
// Approximate 1 g = 1 mL for this comparison only. Hour 0 is after the 60-minute intake window.
const observed = [825, 1082, 1177];
const sampled = (run) => {
  let collected = 0;
  return run.voidsLog.slice(1).map(({ water }) => (collected += water));
};
const rmse = (prediction, count = observed.length) => Math.sqrt(
  observed.slice(0, count).reduce((sum, value, i) => sum + (prediction[i] - value) ** 2, 0) / count,
);
const baseline = sampled(result);
let best = null;
for (let step = 50; step <= 300; step++) {
  const urineScale = step / 100;
  const run = simulate({ ...protocol, urineScale });
  const prediction = sampled(run);
  const error = rmse(prediction, 2);
  if (!best || error < best.error) best = { urineScale, prediction, error, run };
}
const thirdHourBaseline = Math.abs(baseline[2] - observed[2]);
const thirdHourFit = Math.abs(best.prediction[2] - observed[2]);
assert.ok(best.run.maxErrWhole < 1e-6 && best.run.maxErrBladder < 1e-6);
assert.equal(best.run.voidsLog[0].t, 60, '饮用结束的排空另列，不计后续累计');
assert.equal(best.run.voidsLog[3].afterWater, 0);
const rounded = (levels) => levels.map((value) => Math.round(value)).join(' / ');
console.log('纯水饮用后 1 / 2 / 3 小时累计排尿（g≈mL），组均值对照：');
console.log(`参考 ${rounded(observed)}；原模型 ${rounded(baseline)}；拟合模型 ${rounded(best.prediction)}。`);
console.log(`拟合倍率 ${best.urineScale.toFixed(2)}；同组留出第 3 小时误差 ${thirdHourBaseline.toFixed(1)} → ${thirdHourFit.toFixed(1)} mL。`);
console.log('组均值无独立参与者留出，倍率仅在此对照使用。盐点没有可验证的钠质量换算，汗后咸餐和渴感留缺口。');
