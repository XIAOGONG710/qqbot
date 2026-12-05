// 水盐跨协议校准整合判定：把三种改法同时代入 Berry 纯水组与 Malmberg 口径。
// 只读 simulate 的公开接口；不改默认参数、不拟合、不探针、不接运行时、不读真实角色资料。
//
// 改法 = centralMode 除 fixed 外的三种：pool（即时总池比例）、lagged-pool（滞后总池比例）、
// capped-lagged-pool（加库存上界）。fixed 仅作偏差比较的基线参照，不算改法。
//
// 判据逐字沿用 scripts/sim-body-watersalt-redistribution.mjs 的 accepted 四条规则，
// 阈值与观测值也原样抄自该脚本；不新增 mL / 百分比容许带，不放松任何一条。
// 唯一的数值容差是 scripts/sim-body-watersalt.mjs 导出的 TOL=1e-6（守恒与尿窗子账）。
//
// 跑法：node scripts/sim-body-watersalt-crosscheck.mjs
import assert from 'node:assert/strict';
import { simulate, TOL } from './sim-body-watersalt.mjs';

const MODES = ['pool', 'lagged-pool', 'capped-lagged-pool'];
const BASELINE = 'fixed';
const ALL_MODES = [BASELINE, ...MODES];

// 验收规则原文（对应 redistribution.mjs:155-167）：
//   hour2Closer         = |hour2 - obs2| < |base2 - obs2|
//   flowAtLeastClearance = hour2 / 60 >= hour2FreeWaterClearance
//   hour3CloserOrEqual  = |hour3 - obs3| <= |base3 - obs3|
//   hour3NoOvershoot    = hour3 <= obs3
//   accepted = 四条全真
const ACCEPT_RULES = [
  'hour2Closer: |hour2-obs2| < |base2-obs2|',
  'flowAtLeastClearance: hour2/60 >= obsClearance',
  'hour3CloserOrEqual: |hour3-obs3| <= |base3-obs3|',
  'hour3NoOvershoot: hour3 <= obs3',
];

// 协议配置从 sim-body-watersalt-redistribution.mjs 原样抄短。
const specs = [
  {
    key: 'Berry',
    label: 'Berry 2020 纯水组',
    source: 'Berry et al. 2020, doi:10.3390/nu12051502，表 4 与图 2A；图读近似，1 g≈1 mL',
    options: {
      duration: 340,
      drinks: [{ t: 1, water: 500 }, ...[71, 79, 86, 94].map((t) => ({ t, water: 250 }))],
      meal: null,
      sweat: null,
      voids: [60, 100, 160, 220, 280, 340],
    },
    hourlyVoidStart: 2,
    observedHourly: [480, 400, 170],
    hour2FreeWaterClearance: 4,
  },
  {
    key: 'Malmberg',
    label: 'Malmberg 2020 健康对照',
    source: 'Malmberg et al. 2020, doi:10.1155/2020/4108418，表 2 controls，流量×60',
    options: {
      duration: 360,
      drinks: Array.from({ length: 20 }, (_, i) => ({ t: 61 + i, water: 1472 / 20 })),
      meal: null,
      sweat: null,
      voids: [60, 120, 180, 240, 300, 360],
    },
    hourlyVoidStart: 1,
    observedHourly: [333, 595.2, 441],
    hour2FreeWaterClearance: 6.89,
  },
];

const r2 = (n) => +n.toFixed(2);
let invariantRuns = 0;

function runProtocol(spec) {
  const defaults = simulate(spec.options);
  const runs = {};
  for (const mode of ALL_MODES) {
    const { feedbackTrace, ...run } = simulate({ ...spec.options, centralMode: mode, trace: true });
    if (mode === BASELINE) assert.deepEqual(run, defaults, `${spec.key}/${mode} 默认口径等价`);
    assert.deepEqual(run.rows.map(({ giWater }) => giWater), defaults.rows.map(({ giWater }) => giWater),
      `${spec.key}/${mode} 吸收轨迹不变`);
    assert.equal(feedbackTrace.length, spec.options.duration + 1, `${spec.key}/${mode} trace 长度`);
    assert.ok(Math.max(run.maxErrWhole, run.maxErrPool, run.maxErrBladder) < TOL,
      `${spec.key}/${mode} 水盐守恒`);
    assert.deepEqual(run.voidsLog.map(({ t }) => t), spec.options.voids, `${spec.key}/${mode} 排尿时点`);
    let previous = 0;
    for (const v of run.voidsLog) {
      const produced = run.producedPerMinute.slice(previous, v.t);
      assert.ok(Math.abs(produced.reduce((s, x) => s + x.water, 0) - v.water) < TOL,
        `${spec.key}/${mode} t=${v.t} 窗内产水`);
      assert.ok(Math.abs(produced.reduce((s, x) => s + x.salt, 0) - v.salt) < TOL,
        `${spec.key}/${mode} t=${v.t} 窗内产盐`);
      previous = v.t;
    }
    // 上界用产尿前库存，和 redistribution.mjs 同口径。
    if (mode === 'capped-lagged-pool') {
      const initial = run.rows[0];
      for (let i = 1; i < run.rows.length; i++) {
        const row = run.rows[i];
        const produced = run.producedPerMinute[i - 1];
        const capWater = initial.centralWater / initial.availableWater * (row.availableWater + produced.water);
        const capSalt = initial.centralSalt / initial.availableSalt * (row.availableSalt + produced.salt);
        const f = feedbackTrace[i];
        assert.ok(f.centralTargetWater <= capWater + TOL, `${spec.key}/${mode} 过期水盈余不进中心目标`);
        assert.ok(f.centralTargetSalt <= capSalt + TOL, `${spec.key}/${mode} 过期盐盈余不进中心目标`);
      }
      assert.deepEqual(run.producedPerMinute,
        simulate({ ...spec.options, centralMode: mode, voids: [] }).producedPerMinute,
        `${spec.key}/${mode} 排空膀胱不改上游产尿`);
    }
    invariantRuns++;
    runs[mode] = run;
  }
  return runs;
}

function hourlyOf(run, spec) {
  return run.voidsLog.slice(spec.hourlyVoidStart, spec.hourlyVoidStart + 3).map(({ water }) => water);
}

console.log('水盐跨协议校准整合判定（试运行，验证提交闸门）');
console.log(`改法：${MODES.join(' / ')}；${BASELINE} 仅作基线参照，不算改法。`);
console.log(`判据：逐字沿用 sim-body-watersalt-redistribution.mjs 的 accepted 四条，不新增、不放松：`);
for (const rule of ACCEPT_RULES) console.log(`  - ${rule}`);
console.log(`数值容差：只引用 sim-body-watersalt.mjs 的 TOL=${TOL}（守恒/尿窗子账）；无 mL 或百分比容许带。`);
console.log('');

const verdicts = [];
const details = {};

for (const spec of specs) {
  const runs = runProtocol(spec);
  const base = hourlyOf(runs[BASELINE], spec);
  const [obs1, obs2, obs3] = spec.observedHourly;
  const [base1, base2, base3] = base;
  const base2Dev = Math.abs(base2 - obs2);
  const base3Dev = Math.abs(base3 - obs3);

  console.log(`=== ${spec.label} ===`);
  console.log(`协议：${spec.source}`);
  console.log(`配置：duration=${spec.options.duration}；voids=[${spec.options.voids.join(',')}]；` +
    `小时尿窗从第 ${spec.hourlyVoidStart + 1} 个 void 起；观测 h1/h2/h3=${obs1}/${obs2}/${obs3} mL；` +
    `第二小时自由水清除下界=${spec.hour2FreeWaterClearance} mL/min。`);
  console.log(`基线 ${BASELINE} 小时尿量 h1/h2/h3=${r2(base1)}/${r2(base2)}/${r2(base3)} mL；` +
    `基线偏差 |h2-obs2|=${r2(base2Dev)}，|h3-obs3|=${r2(base3Dev)}。`);

  const rows = ALL_MODES.map((mode) => {
    const run = runs[mode];
    const [h1, h2, h3] = hourlyOf(run, spec);
    const h2Dev = Math.abs(h2 - obs2);
    const h3Dev = Math.abs(h3 - obs3);
    const h2Flow = h2 / 60;
    const h2Closer = h2Dev < base2Dev;
    const flowAtLeastClearance = h2Flow >= spec.hour2FreeWaterClearance;
    const h3CloserOrEqual = h3Dev <= base3Dev;
    const h3NoOvershoot = h3 <= obs3;
    const accepted = h2Closer && flowAtLeastClearance && h3CloserOrEqual && h3NoOvershoot;
    const row = {
      mode,
      hour1: r2(h1), hour2: r2(h2), hour3: r2(h3),
      obs1, obs2, obs3,
      h2Dev: r2(h2Dev), base2Dev: r2(base2Dev),
      h3Dev: r2(h3Dev), base3Dev: r2(base3Dev),
      h2Flow: r2(h2Flow), flowFloor: spec.hour2FreeWaterClearance,
      flowGap: r2(h2Flow - spec.hour2FreeWaterClearance),
      h3Over: r2(h3 - obs3),
      h2Closer, flowAtLeastClearance, h3CloserOrEqual, h3NoOvershoot,
      accepted: mode === BASELINE ? 'n/a(基线)' : accepted,
    };
    if (mode !== BASELINE) {
      verdicts.push({ mode, protocol: spec.key, accepted, row });
      details[`${mode}/${spec.key}`] = row;
    }
    return row;
  });
  console.table(rows);
  console.log('');
}

console.log('=== 改法 × 协议 × 是否通过 × 偏差值 ===');
console.table(verdicts.map(({ mode, protocol, accepted, row }) => ({
  mode,
  protocol,
  verdict: accepted ? 'PASS' : 'FAIL',
  hour2Dev: `${row.h2Dev} vs 基线 ${row.base2Dev}`,
  hour3Dev: `${row.h3Dev} vs 基线 ${row.base3Dev}`,
  hour2FlowVsFloor: `${row.h2Flow} / ${row.flowFloor}`,
  hour3Over: row.h3Over,
  failedRules: [
    !row.h2Closer && 'hour2Closer',
    !row.flowAtLeastClearance && 'flowAtLeastClearance',
    !row.h3CloserOrEqual && 'hour3CloserOrEqual',
    !row.h3NoOvershoot && 'hour3NoOvershoot',
  ].filter(Boolean).join(',') || '无',
})));

console.log('=== 跨协议汇总（同时通过两协议才算可用） ===');
console.table(MODES.map((mode) => {
  const berry = verdicts.find((v) => v.mode === mode && v.protocol === 'Berry').accepted;
  const malmberg = verdicts.find((v) => v.mode === mode && v.protocol === 'Malmberg').accepted;
  return { mode, berry: berry ? 'PASS' : 'FAIL', malmberg: malmberg ? 'PASS' : 'FAIL',
    both: berry && malmberg ? 'PASS' : 'FAIL' };
}));

// 只有在上面所有断言真的跑过之后才打印通过标记，不预先写死。
console.log(`✔ 守恒/尿窗子账/上界自检通过：${invariantRuns} 次运行，TOL=${TOL}；未改默认参数与容许误差。`);
