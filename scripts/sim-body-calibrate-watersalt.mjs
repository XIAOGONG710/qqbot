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

// ---- 新增：同一纯水队列的两种拟合口径统一为可复现对照 ----
// 时点来自同一条组均值曲线，不是独立参与者；「留出」只是残差口径，不是独立人群验证。
const fitBy = (indices) => {
  let fit = null;
  for (let step = 50; step <= 300; step++) {
    const urineScale = step / 100;
    const prediction = sampled(simulate({ ...protocol, urineScale }));
    const error = Math.sqrt(
      indices.reduce((sum, i) => sum + (prediction[i] - observed[i]) ** 2, 0) / indices.length
    );
    if (!fit || error < fit.error) fit = { urineScale, prediction, error };
  }
  return fit;
};
const holdoutFit = fitBy([0, 1]); // 前两小时拟合，与上面 best 同口径
const jointFit = fitBy([0, 1, 2]); // 三小时联合拟合，同一队列内，不是独立验证

// 可复现：新增口径与既有 best 同输入时必须逐点一致，防止对照漂移。
assert.equal(holdoutFit.urineScale, best.urineScale, '新增两小时拟合须复现既有倍率');
assert.deepEqual(holdoutFit.prediction, best.prediction, '新增两小时拟合须复现既有预测');

const residual = (prediction) => prediction.map((v, i) => v - observed[i]);
const increment = (levels) => levels[2] - levels[1]; // 第三小时增量，避开累计值的共同历史
const signed = (levels) => levels.map((v) => (v >= 0 ? '+' : '') + v.toFixed(1)).join(' / ');

console.log('\n--- 同一纯水队列：拟合口径对照 ---');
console.log(`观测累计 ${rounded(observed)}；观测第三小时增量 ${increment(observed).toFixed(1)} mL。`);
for (const [name, fit] of [
  ['前2小时拟合/第3小时留出', holdoutFit],
  ['三小时联合拟合（非独立验证）', jointFit],
]) {
  console.log(
    `${name}：倍率 ${fit.urineScale.toFixed(2)}；累计 ${rounded(fit.prediction)}；` +
      `各时点残差(模型−观测) ${signed(residual(fit.prediction))} mL；` +
      `第三小时增量 ${increment(fit.prediction).toFixed(1)} mL；` +
      `第3小时绝对残差 ${Math.abs(fit.prediction[2] - observed[2]).toFixed(1)} mL。`
  );
}
console.log('三小时联合拟合用全部三时点求最小二乘，属同一队列内拟合；留出口径同理，二者都不是独立验证。');

console.log('\n--- 逐一留出时间点敏感性验证 ---');
for (const leftOut of [0, 1, 2]) {
  const kept = [0, 1, 2].filter((i) => i !== leftOut);
  const fit = fitBy(kept);
  console.log(
    `留第${leftOut + 1}小时：剩余两点拟合倍率 ${fit.urineScale.toFixed(2)}；` +
      `留出点预测 ${fit.prediction[leftOut].toFixed(1)} vs 观测 ${observed[leftOut]}；` +
      `残差 ${(fit.prediction[leftOut] - observed[leftOut]).toFixed(1)} mL。`
  );
}
console.log('三次留出对应同一队列的不同时点，不是独立人群；倍率随留出不稳即模型不合，保留此缺口，不外推倍率。');
