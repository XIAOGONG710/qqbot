import assert from 'node:assert/strict';
import { simulate, TOL } from './sim-body-watersalt.mjs';

// Malmberg et al. (2020), doi:10.1155/2020/4108418, Table 2 (controls) + Table 4 (controls)。
// 隔离对照：只读 simulate 的公开接口，不改默认参数、不拟合、不接运行时、不读真实角色资料。
// 时点按表格周期（0/60/120/180/240/300 min）取值，优先于摘要的 baseline/2h/4h/6h。
// AVP 以 pg/ml 报告且部分周期未列，模型 ADH 是归一化 0..1 信号；单位与检出口径不一致，只并列、不映射。

const BASELINE = 60; // mock 基线：60 分钟无输入；clock zero 落在仿真分钟 t=60
const INGEST_ML = 1472;
const INGEST_MIN = 20;
const WINDOWS = 5; // Table 2 给水后 5 个 60 min 尿窗（Period 3..7）
const STUDY_MIN = WINDOWS * 60;

// 1472 mL / 20 min 近似匀速：20 份 73.6 mL，落在 clock zero 后第 1..20 分钟（t=61..80）。
const drinks = Array.from({ length: INGEST_MIN }, (_, i) => ({
  t: BASELINE + 1 + i,
  water: INGEST_ML / INGEST_MIN,
}));
// t=60 排空基线积尿（真实协议的期末收集），其后 5 个排尿点是 60 min 尿窗终点。
const voids = [BASELINE, ...Array.from({ length: WINDOWS }, (_, i) => BASELINE + (i + 1) * 60)];
const options = {
  duration: BASELINE + STUDY_MIN,
  drinks,
  meal: null,
  sweat: null,
  voids,
};

// 观测：study minute 相对 clock zero（t=60）。
const studyTimes = [0, 60, 120, 180, 240, 300];
const plasmaOsm = [292, 285, 286, 289, 290, 290]; // Table 2 P-Osm controls（mosmol/kg）
const avpPgMl = [0.3, null, 0.2, null, 0.3, 0.4]; // Table 4 AVP controls；null = 该表未列，不补数
const urineFlow = [5.55, 9.92, 7.35, 3.71, 2.35]; // mL/min，5 个尿窗
const urineOsm = [235.4, 95.9, 113.7, 231.8, 403.7]; // mosmol/kg
const ch2o = [2.40, 6.89, 4.68, 1.22, -0.14]; // CH2O, mL/min

// 由给水起点开始替换渗透压反馈，保留共同的给水前轨迹。
function feedbackFromPoints(offset) {
  const samples = [];
  for (let i = 1; i < studyTimes.length; i++) {
    const from = BASELINE + studyTimes[i - 1];
    const to = BASELINE + studyTimes[i];
    for (let minute = from; minute <= to; minute++) {
      const fraction = (minute - from) / (to - from);
      samples[minute] = plasmaOsm[i - 1] + (plasmaOsm[i] - plasmaOsm[i - 1]) * fraction + offset;
    }
  }
  return samples;
}

const defaultRun = simulate({ ...options, trace: true });
const { feedbackTrace: defaultTrace, ...defaultShape } = defaultRun;
assert.deepEqual(defaultShape, simulate(options), 'trace 不改变默认返回形状');

const anchor = defaultRun.rows[BASELINE].osm - plasmaOsm[0];
const absoluteRun = simulate({ ...options, feedbackOsmSeries: feedbackFromPoints(0), trace: true });
const relativeRun = simulate({ ...options, feedbackOsmSeries: feedbackFromPoints(anchor), trace: true });

const runs = [
  ['default', defaultRun, defaultTrace],
  ['absOsm', absoluteRun, absoluteRun.feedbackTrace],
  ['relOsm', relativeRun, relativeRun.feedbackTrace],
];
const rounded = (n) => +n.toFixed(2);

// ---- 不变量：守恒、尿窗子账、GI 轨迹 ----
for (const [name, run] of runs) {
  assert.ok(Math.max(run.maxErrWhole, run.maxErrPool, run.maxErrBladder) < TOL, `${name} 守恒`);
  assert.ok(Math.abs(run.drinkWater - INGEST_ML) < TOL, `${name} 饮水量`);
  assert.equal(run.mealWater + run.sweatWater + run.mealSalt, 0, `${name} 无餐无汗`);
  assert.deepEqual(run.rows.slice(0, BASELINE), defaultRun.rows.slice(0, BASELINE), `${name} 给水前轨迹`);
  assert.deepEqual(run.voidsLog.map(({ t }) => t), voids, `${name} 排尿时点`);
  let previous = 0;
  for (const v of run.voidsLog) {
    const produced = run.producedPerMinute.slice(previous, v.t);
    assert.ok(Math.abs(produced.reduce((s, x) => s + x.water, 0) - v.water) < TOL, `${name} t=${v.t} 窗内产水`);
    assert.ok(Math.abs(produced.reduce((s, x) => s + x.salt, 0) - v.salt) < TOL, `${name} t=${v.t} 窗内产盐`);
    assert.ok(Math.abs(v.afterWater) < TOL && Math.abs(v.afterSalt) < TOL, `${name} t=${v.t} 排空`);
    previous = v.t;
  }
}
// GI 不变量：feedbackOsmSeries 只改 ADH → 产尿，不改吸收；三条轨迹胃肠水逐分钟必须相同。
const giSeries = (run) => run.rows.map(({ giWater }) => giWater);
for (const [name, run] of runs) assert.deepEqual(giSeries(run), giSeries(defaultRun), `${name} GI 轨迹`);
assert.ok(defaultRun.rows[options.duration].giWater < 1, 'GI 末态基本排空');

// ---- 全时点：模型渗透压与 ADH（三口径并列） ----
console.log('Malmberg 2020 healthy controls：1472 mL/20min 匀速，clock zero=t60（60min 无输入基线），5 个 60min 尿窗，无补水 preload。');
console.log(`基线相对锚点 = 模型 t60 渗透压 ${defaultRun.rows[BASELINE].osm} − 观测首点 ${plasmaOsm[0]} = ${anchor}。`);
console.table(studyTimes.map((minute, i) => {
  const t = BASELINE + minute;
  return {
    studyMin: minute,
    plasmaOsm: plasmaOsm[i],
    avpPgMl: avpPgMl[i] ?? null,
    osmDefault: rounded(defaultRun.rows[t].osm),
    osmAbs: rounded(absoluteRun.rows[t].osm),
    osmRel: rounded(relativeRun.rows[t].osm),
    adhDefault: rounded(defaultTrace[t].adhNorm),
    adhAbs: rounded(absoluteRun.feedbackTrace[t].adhNorm),
    adhRel: rounded(relativeRun.feedbackTrace[t].adhNorm),
  };
}));

// ---- 全尿窗：覆盖 5 小时、ADH/体积并列 ----
// 溶质粗算 = 流量均值 × Uosm 均值，1 mL≈1 g 水 → mosmol/窗；组均值乘积的粗估，不做肾盐点换算。
const roughSolute = (i) => rounded(urineFlow[i] * 60 * urineOsm[i] / 1000);
console.table(urineFlow.map((flow, i) => {
  const volume = runs.map(([, run]) => run.voidsLog[i + 1].water);
  return {
    window: `${i * 60}-${(i + 1) * 60}min`,
    flowObs: flow,
    volObsMl: rounded(flow * 60),
    uOsmObs: urineOsm[i],
    ch2oObs: ch2o[i],
    roughSoluteMosmol: roughSolute(i),
    roughViaClearanceMosmol: rounded((flow - ch2o[i]) * plasmaOsm[i + 1] * 0.06),
    volDefaultMl: rounded(volume[0]),
    volAbsMl: rounded(volume[1]),
    volRelMl: rounded(volume[2]),
    flowDefaultMlMin: rounded(volume[0] / 60),
  };
}));

assert.ok(defaultRun.voidsLog[3].water / 60 < ch2o[2], '第三小时总尿流上界低于实测自由水清除');
assert.ok(absoluteRun.voidsLog[3].water > urineFlow[2] * 60, '替换渗透输入后第三小时总尿量过冲');

console.log('P-Osm 取 Table 2 六周期点（优先于摘要 baseline/2h/4h/6h）；AVP 取 Table 4 四个时点，60/180 min 表内未列故留空。');
console.log('AVP 为 pg/ml（含检出/未报告口径），模型 ADH 为归一化 0..1；单位不一致，不建立 pg/ml→ADH 映射。');
console.log('溶质粗算为组均值乘积（1 mL≈1 g 水），保留为粗估；模型盐点不做钠质量换算。');
console.log('通过：逐分钟水盐守恒、6 个尿窗子账逐笔匹配、三条轨迹 GI 逐分钟一致；模型 Uosm 与真实 CH2O 留缺口，不拟合、不改默认。');
