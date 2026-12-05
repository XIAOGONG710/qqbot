// 水盐参数联合定参与跨协议检验（B 口径）。
// 口径：RS 2023（60 min 窗）与 Yun 2022（30 min 窗）的累计尿量全部时点进目标函数，
// 两套等权：combined = 0.5·MSE(RS) + 0.5·MSE(Yun)，报 combined RMSE = sqrt(combined)。
// 网格与 .tmp/report-watersalt-params.md:36 一致：392 组时间常数 × 198 个倍率。
//
// 命名说明：任务书 ALLOW 写 scripts/sim-body-watersalt-calibrate.mjs；仓库既有的 RS 单向对照脚本
// 是 scripts/sim-body-calibrate-watersalt.mjs（名字顺序相反），本文件不覆盖它，只新增联合口径拟合。
//
// 只读 simulate 的公开接口；不写默认值、不接运行时、不读真实角色资料。
// 跑法：node scripts/sim-body-watersalt-calibrate.mjs
import assert from 'node:assert/strict';
import { simulate, TOL } from './sim-body-watersalt.mjs';

// ---- 两套拟合协议 ----
// RS 2023：4×250 mL / 60 min，t=60 是饮用窗末排空（不计入后续累计）。
const rsProtocol = {
  duration: 240,
  drinks: [1, 16, 31, 46].map((t) => ({ t, water: 250 })),
  meal: null,
  sweat: null,
  voids: [60, 120, 180, 240],
};
const rsObserved = [825, 1082, 1177];
// Yun 2022 Table 4 纯水组：5×200 mL / 30 min，饮完（t=30）后 1/2/3/4 h 累计。
const yunProtocol = {
  duration: 270,
  drinks: [1, 8, 16, 23, 30].map((t) => ({ t, water: 200 })),
  meal: null,
  sweat: null,
  voids: [90, 150, 210, 270],
};
const yunObserved = [638, 959, 1110, 1189];

// 当前默认值（scripts/sim-body-watersalt.mjs:19-23、:58）。运行时先断言与模块默认一致，防漂移。
const DEFAULT_PARAMS = { tHalfGI: 12, tRebalance: 30, adhTau: 15, urineScale: 1 };
assert.deepEqual(
  simulate(rsProtocol),
  simulate({ ...rsProtocol, ...DEFAULT_PARAMS }),
  '默认参数假定须与 sim-body-watersalt.mjs 现值一致',
);

const cumulativeAfter = (run, skip) => {
  let collected = 0;
  return run.voidsLog.slice(skip).map(({ water }) => (collected += water));
};
const meanSq = (prediction, reference) =>
  prediction.reduce((sum, value, i) => sum + (value - reference[i]) ** 2, 0) / reference.length;
const one = (n) => n.toFixed(1);
const two = (n) => n.toFixed(2);

const HALF_GI = [6, 9, 12, 18, 24, 36, 48, 60];
const REBALANCE = [10, 15, 20, 30, 45, 60, 90];
const ADH = [5, 10, 15, 20, 30, 45, 60];
const SCALES = Array.from({ length: 198 }, (_, i) => +(0.05 + i * 0.02).toFixed(2));

function fitAt(tHalfGI, tRebalance, adhTau) {
  let rsFit = null;
  let yunFit = null;
  let jointFit = null;
  for (const urineScale of SCALES) {
    const rsPrediction = cumulativeAfter(
      simulate({ ...rsProtocol, urineScale, tHalfGI, tRebalance, adhTau }), 1,
    );
    const rsMse = meanSq(rsPrediction, rsObserved);
    if (!rsFit || rsMse < rsFit.mse) {
      rsFit = { urineScale, prediction: rsPrediction, mse: rsMse, rmse: Math.sqrt(rsMse) };
    }
    const yunPrediction = cumulativeAfter(
      simulate({ ...yunProtocol, urineScale, tHalfGI, tRebalance, adhTau }), 0,
    );
    const yunMse = meanSq(yunPrediction, yunObserved);
    if (!yunFit || yunMse < yunFit.mse) {
      yunFit = { urineScale, prediction: yunPrediction, mse: yunMse, rmse: Math.sqrt(yunMse) };
    }
    const combined = 0.5 * rsMse + 0.5 * yunMse;
    if (!jointFit || combined < jointFit.combined) {
      jointFit = {
        urineScale, rsMse, yunMse, combined,
        rsRmse: Math.sqrt(rsMse), yunRmse: Math.sqrt(yunMse),
      };
    }
  }
  return { tHalfGI, tRebalance, adhTau, rsFit, yunFit, jointFit };
}

const grid = [];
for (const tHalfGI of HALF_GI) {
  for (const tRebalance of REBALANCE) {
    for (const adhTau of ADH) grid.push(fitAt(tHalfGI, tRebalance, adhTau));
  }
}
const defaultRow = grid.find((r) => r.tHalfGI === 12 && r.tRebalance === 30 && r.adhTau === 15);
const byCombined = [...grid].sort((a, b) => a.jointFit.combined - b.jointFit.combined);
const byRs = [...grid].sort((a, b) => a.rsFit.mse - b.rsFit.mse);
const byYun = [...grid].sort((a, b) => a.yunFit.mse - b.yunFit.mse);

console.log('水盐参数联合定参（B 口径：RS 2023 + Yun 2022 累计全时点等权）');
console.log(
  `网格：T_HALF_GI ${HALF_GI.join('/')} × T_REBALANCE ${REBALANCE.join('/')} × ADH_TAU ${ADH.join('/')}` +
    ` = ${grid.length} 组；urineScale ${SCALES[0]}..${SCALES.at(-1)} 步 0.02 共 ${SCALES.length} 档。`,
);
console.log(
  `默认参照 12/30/15：联合倍率 ${two(defaultRow.jointFit.urineScale)}；` +
    `RS ${one(defaultRow.jointFit.rsRmse)} / Yun ${one(defaultRow.jointFit.yunRmse)} / ` +
    `combined ${one(Math.sqrt(defaultRow.jointFit.combined))} mL；` +
    `单套最优倍率 RS ${two(defaultRow.rsFit.urineScale)}（${one(defaultRow.rsFit.rmse)}）、` +
    `Yun ${two(defaultRow.yunFit.urineScale)}（${one(defaultRow.yunFit.rmse)}）。`,
);
console.log(
  `单套全局最优：RS ${one(byRs[0].rsFit.rmse)}（${byRs[0].tHalfGI}/${byRs[0].tRebalance}/${byRs[0].adhTau}，` +
    `scale ${two(byRs[0].rsFit.urineScale)}）；Yun ${one(byYun[0].yunFit.rmse)}（` +
    `${byYun[0].tHalfGI}/${byYun[0].tRebalance}/${byYun[0].adhTau}，scale ${two(byYun[0].yunFit.urineScale)}）。`,
);
console.log('（以上为累计尿量 RMSE，单位 mL；单套最优仅作量级参照，不作为候选。）');

const CANDIDATE_COUNT = 10;
const candidates = byCombined.slice(0, CANDIDATE_COUNT).map((row, index) => ({
  rank: index + 1,
  tHalfGI: row.tHalfGI,
  tRebalance: row.tRebalance,
  adhTau: row.adhTau,
  urineScale: row.jointFit.urineScale,
  rsRmse: row.jointFit.rsRmse,
  yunRmse: row.jointFit.yunRmse,
  combinedRmse: Math.sqrt(row.jointFit.combined),
}));

console.log(`\n== 候选值表（联合口径前 ${CANDIDATE_COUNT} 名；拟合残差为累计尿量 RMSE）==`);
console.table(candidates.map((c) => ({
  rank: c.rank,
  T_HALF_GI: c.tHalfGI,
  T_REBALANCE: c.tRebalance,
  ADH_TAU: c.adhTau,
  urineScale: c.urineScale,
  RS_RMSE: one(c.rsRmse),
  Yun_RMSE: one(c.yunRmse),
  combined_RMSE: one(c.combinedRmse),
})));

// 跨协议：RS 2023（三小时协议）、Yun 2022、Berry 2020、Malmberg 2020。
// Berry/Malmberg 的配置与观测逐字取 scripts/sim-body-watersalt-crosscheck.mjs:33-64，不改阈值。
const crossSpecs = [
  {
    key: 'RS2023',
    label: 'Rodriguez-Sanchez 2023 年轻男性（60 min 窗）',
    options: rsProtocol,
    hourlySkip: 1,
    observedHourly: [825, 257, 95],
    source: 'scripts/sim-body-calibrate-watersalt.mjs:4-18；累计 825/1082/1177',
  },
  {
    key: 'Yun2022',
    label: 'Yun 2022 运动员（30 min 窗）',
    options: yunProtocol,
    hourlySkip: 0,
    observedHourly: [638, 321, 151, 79],
    source: '.tmp/report-watersalt-3h.md:21-26；累计 638/959/1110/1189',
  },
  {
    key: 'Berry',
    label: 'Berry 2020 纯水组',
    options: {
      duration: 340,
      drinks: [{ t: 1, water: 500 }, ...[71, 79, 86, 94].map((t) => ({ t, water: 250 }))],
      meal: null,
      sweat: null,
      voids: [60, 100, 160, 220, 280, 340],
    },
    hourlySkip: 2,
    observedHourly: [480, 400, 170],
    source: 'scripts/sim-body-watersalt-crosscheck.mjs:34-48（图读近似，1 g≈1 mL）',
  },
  {
    key: 'Malmberg',
    label: 'Malmberg 2020 健康对照',
    options: {
      duration: 360,
      drinks: Array.from({ length: 20 }, (_, i) => ({ t: 61 + i, water: 1472 / 20 })),
      meal: null,
      sweat: null,
      voids: [60, 120, 180, 240, 300, 360],
    },
    hourlySkip: 1,
    observedHourly: [333, 595.2, 441],
    source: 'scripts/sim-body-watersalt-crosscheck.mjs:49-63（Table 2 流量×60）',
  },
];

const cumulativeOf = (hourly) => {
  const out = [];
  let acc = 0;
  for (const value of hourly) {
    acc += value;
    out.push(acc);
  }
  return out;
};
for (const spec of crossSpecs) spec.observedCumulative = cumulativeOf(spec.observedHourly);

function evaluateCross(candidate) {
  const { tHalfGI, tRebalance, adhTau, urineScale } = candidate;
  return crossSpecs.map((spec) => {
    const run = simulate({ ...spec.options, urineScale, tHalfGI, tRebalance, adhTau });
    assert.ok(Math.max(run.maxErrWhole, run.maxErrPool, run.maxErrBladder) < TOL,
      `${spec.key} 候选参数水盐守恒`);
    const hourly = run.voidsLog
      .slice(spec.hourlySkip, spec.hourlySkip + spec.observedHourly.length)
      .map(({ water }) => water);
    const hourlyError = hourly.map((value, i) => value - spec.observedHourly[i]);
    const cumulative = cumulativeOf(hourly);
    const cumulativeError = cumulative.map((value, i) => value - spec.observedCumulative[i]);
    return {
      key: spec.key,
      hourly,
      hourlyError,
      hourlyRmse: Math.sqrt(meanSq(hourly, spec.observedHourly)),
      hourlyMaxAbs: Math.max(...hourlyError.map(Math.abs)),
      cumulative,
      cumulativeError,
      cumulativeRmse: Math.sqrt(meanSq(cumulative, spec.observedCumulative)),
    };
  });
}

const current = evaluateCross(DEFAULT_PARAMS);

console.log('\n== 现状（默认 12/30/15，urineScale=1）逐协议逐小时 ==');
console.table(current.map((row) => {
  const spec = crossSpecs.find((s) => s.key === row.key);
  return {
    protocol: row.key,
    'h1 模型/观测': `${one(row.hourly[0])} / ${spec.observedHourly[0]}`,
    'h2 模型/观测': `${one(row.hourly[1])} / ${spec.observedHourly[1]}`,
    'h3 模型/观测': `${one(row.hourly[2])} / ${spec.observedHourly[2]}`,
    'h4 模型/观测': spec.observedHourly[3] === undefined
      ? '—' : `${one(row.hourly[3])} / ${spec.observedHourly[3]}`,
    '逐时 RMSE': one(row.hourlyRmse),
    '最大绝对误差': one(row.hourlyMaxAbs),
    '累计 RMSE': one(row.cumulativeRmse),
  };
}));

const evaluated = candidates.map((candidate) => ({
  ...candidate,
  rows: evaluateCross(candidate),
}));

console.log('\n== 候选值逐协议逐小时（小时尿窗，mL）==');
for (const candidate of evaluated) {
  console.log(
    `候选 #${candidate.rank}：${candidate.tHalfGI}/${candidate.tRebalance}/${candidate.adhTau}，` +
      `urineScale ${two(candidate.urineScale)}`,
  );
  console.table(candidate.rows.map((row) => {
    const spec = crossSpecs.find((s) => s.key === row.key);
    return {
      protocol: row.key,
      'h1 模型': one(row.hourly[0]),
      'h2 模型': one(row.hourly[1]),
      'h3 模型': one(row.hourly[2]),
      'h4 模型': row.hourly[3] === undefined ? '—' : one(row.hourly[3]),
      'h1 误差': one(row.hourlyError[0]),
      'h2 误差': one(row.hourlyError[1]),
      'h3 误差': one(row.hourlyError[2]),
      'h4 误差': row.hourlyError[3] === undefined ? '—' : one(row.hourlyError[3]),
      '逐时 RMSE': one(row.hourlyRmse),
      观测: spec.observedHourly.join('/'),
    };
  }));
}

console.log('\n== 候选 × 四协议误差汇总（逐时 RMSE / 累计 RMSE，mL）==');
console.table(evaluated.map((candidate) => ({
  rank: candidate.rank,
  params: `${candidate.tHalfGI}/${candidate.tRebalance}/${candidate.adhTau}/${two(candidate.urineScale)}`,
  'RS 逐时': one(candidate.rows[0].hourlyRmse),
  'Yun 逐时': one(candidate.rows[1].hourlyRmse),
  'Berry 逐时': one(candidate.rows[2].hourlyRmse),
  'Malmberg 逐时': one(candidate.rows[3].hourlyRmse),
  'RS 累计': one(candidate.rows[0].cumulativeRmse),
  'Yun 累计': one(candidate.rows[1].cumulativeRmse),
  'Berry 累计': one(candidate.rows[2].cumulativeRmse),
  'Malmberg 累计': one(candidate.rows[3].cumulativeRmse),
})));

// 采纳判据（任务书原文）：所有协议上的误差都不比现状差，且至少一套明显更好。
// 误差主指标 = 逐小时尿窗 RMSE（mL）；明显更好 = 至少降低 10%。
const notWorse = (candidate) => candidate.rows.every((row, i) =>
  row.hourlyRmse <= current[i].hourlyRmse + 1e-9);
const clearlyBetter = (candidate) => candidate.rows.some((row, i) =>
  row.hourlyRmse <= current[i].hourlyRmse * 0.9);

console.log('\n== 采纳判定（主指标：逐小时尿窗 RMSE；明显更好 = 降低 ≥10%）==');
console.table(evaluated.map((candidate) => ({
  rank: candidate.rank,
  params: `${candidate.tHalfGI}/${candidate.tRebalance}/${candidate.adhTau}/${two(candidate.urineScale)}`,
  '全部协议不比现状差': notWorse(candidate) ? '是' : '否',
  '至少一套明显更好': clearlyBetter(candidate) ? '是' : '否',
  '字面判据': notWorse(candidate) && clearlyBetter(candidate) ? '满足' : '不满足',
  'RS 变化': one(candidate.rows[0].hourlyRmse - current[0].hourlyRmse),
  'Yun 变化': one(candidate.rows[1].hourlyRmse - current[1].hourlyRmse),
  'Berry 变化': one(candidate.rows[2].hourlyRmse - current[2].hourlyRmse),
  'Malmberg 变化': one(candidate.rows[3].hourlyRmse - current[3].hourlyRmse),
})));

const adopted = evaluated.filter((c) => notWorse(c) && clearlyBetter(c));
const best = evaluated[0];
console.log(
  `字面判据：${evaluated.length} 个候选里 ${adopted.length} 个满足「四协议都不比现状差且至少一套明显更好」。`,
);
console.log(
  `绝对口径：联合最优 #1 的 combined 仍为 ${one(best.combinedRmse)} mL（RS ${one(best.rsRmse)} / Yun ${one(best.yunRmse)}），` +
    `单套最优可到 ${one(byRs[0].rsFit.rmse)} / ${one(byYun[0].yunFit.rmse)}，相差约 ` +
    `${one(Math.min(best.rsRmse / byRs[0].rsFit.rmse, best.yunRmse / byYun[0].yunFit.rmse))} 倍以上。`,
);
console.log('本脚本不改默认值；是否采纳与代价见 docs/handoff/2026-12-05-watersalt-param-decision.md。');

// ---- 帕累托前沿：392 组时间常数各取联合倍率，四协议逐时 RMSE 为四个目标 ----
for (const row of grid) {
  row.cross = evaluateCross({
    tHalfGI: row.tHalfGI,
    tRebalance: row.tRebalance,
    adhTau: row.adhTau,
    urineScale: row.jointFit.urineScale,
  });
}
const targets = (row) => row.cross.map((r) => r.hourlyRmse);
const dominates = (a, b) => {
  const ta = targets(a);
  const tb = targets(b);
  return ta.every((v, i) => v <= tb[i] + 1e-9) && ta.some((v, i) => v < tb[i] - 1e-9);
};
const front = grid.filter((row) => !grid.some((other) => other !== row && dominates(other, row)));
const baselineHourly = current.map((r) => r.hourlyRmse);
const regret = (row) => Math.max(...targets(row).map((v, i) => v / baselineHourly[i]));
const leastBad = [...front].sort((a, b) => regret(a) - regret(b))[0];

console.log('\n== 帕累托前沿（四目标：RS/Yun/Berry/Malmberg 逐时 RMSE）==');
console.log(
  `392 组时间常数（各取联合倍率）中非支配点 ${front.length} 个；` +
    '「最不坏」按各协议 RMSE 相对现状的最大倍数最小化选取。',
);
console.table([leastBad].map((row) => ({
  params: `${row.tHalfGI}/${row.tRebalance}/${row.adhTau}`,
  urineScale: two(row.jointFit.urineScale),
  'RS RMSE': one(row.cross[0].hourlyRmse),
  'Yun RMSE': one(row.cross[1].hourlyRmse),
  'Berry RMSE': one(row.cross[2].hourlyRmse),
  'Malmberg RMSE': one(row.cross[3].hourlyRmse),
  'RS 累计': one(row.cross[0].cumulativeRmse),
  'Yun 累计': one(row.cross[1].cumulativeRmse),
  'Berry 累计': one(row.cross[2].cumulativeRmse),
  'Malmberg 累计': one(row.cross[3].cumulativeRmse),
  最大倍数: two(regret(row)),
})));
console.log('「最不坏」点逐小时残差（模型−观测，mL）：');
console.table(leastBad.cross.map((row) => {
  const spec = crossSpecs.find((s) => s.key === row.key);
  return {
    protocol: row.key,
    h1: one(row.hourlyError[0]),
    h2: one(row.hourlyError[1]),
    h3: one(row.hourlyError[2]),
    h4: row.hourlyError[3] === undefined ? '—' : one(row.hourlyError[3]),
    观测: spec.observedHourly.join('/'),
  };
}));
console.log('「最不坏」点相对现状的代价（逐时 RMSE，mL / 百分比）：');
console.table(leastBad.cross.map((row, i) => ({
  protocol: row.key,
  现状: one(baselineHourly[i]),
  最不坏点: one(row.hourlyRmse),
  变化: one(row.hourlyRmse - baselineHourly[i]),
  变化百分比: `${((row.hourlyRmse / baselineHourly[i] - 1) * 100).toFixed(1)}%`,
})));

console.log('\n口径说明：候选表用累计尿量拟合（B 的口径），跨协议判定用逐小时尿窗 RMSE；' +
  '两者都逐协议列出，不取跨协议平均。默认参数未被本脚本修改。');
