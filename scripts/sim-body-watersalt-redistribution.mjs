import assert from 'node:assert/strict';
import { simulate, TOL } from './sim-body-watersalt.mjs';

// 中心目标再分配：固定／即时比例／滞后比例／库存约束下的滞后比例。
// 两份协议配置从 sim-body-watersalt-berry.mjs 与 sim-body-watersalt-malmberg.mjs 原样抄短，不改旧驱动。
// 不拟合系数、不探针、不挑最优；肾功能动力学与尿渗透压留空未知。
// 跑法：node scripts/sim-body-watersalt-redistribution.mjs
const MODES = ['fixed', 'pool', 'lagged-pool', 'capped-lagged-pool'];
const rounded = (n) => {
  const v = +n.toFixed(2);
  return v === 0 ? 0 : v; // 避免 -0 误读；NaN 原样保留，不掩盖缺口
};

// Berry et al. (2020), doi:10.3390/nu12051502：500 mL 于 t1，250 mL 于 t71/79/86/94。
// voids 前两次是喝前/喝完收集，之后每小时一个尿窗（t160/220/280/340）。
const berry = {
  label: 'Berry 2020',
  options: {
    duration: 340,
    drinks: [{ t: 1, water: 500 }, ...[71, 79, 86, 94].map((t) => ({ t, water: 250 }))],
    meal: null,
    sweat: null,
    voids: [60, 100, 160, 220, 280, 340],
  },
  hourlyVoidStart: 2,
  observedHourly: [480, 400, 170], // 图读近似，与结构对照脚本同口径
  hour2FreeWaterClearance: 4,
  preMinute: 70, // 喝前血样（rel -30）
  deltaMinute: 160, // +60 min 血样
  observedOsmDelta: 287 - 291, // -4，血清 P-Osm
};

// Malmberg et al. (2020), doi:10.1155/2020/4108418：1472 mL / 20 min 匀速，首口 t61。
// t60 是基线期末收集，其后 5 个 void 分别是 60 min 尿窗终点。
const malmberg = {
  label: 'Malmberg 2020',
  options: {
    duration: 360,
    drinks: Array.from({ length: 20 }, (_, i) => ({ t: 61 + i, water: 1472 / 20 })),
    meal: null,
    sweat: null,
    voids: [60, 120, 180, 240, 300, 360],
  },
  hourlyVoidStart: 1,
  observedHourly: [333, 595.2, 441], // Table 2：流量 × 60
  hour2FreeWaterClearance: 6.89,
  preMinute: 60, // clock zero / 首口之前
  deltaMinute: 180, // 首口起 +120 min
  observedOsmDelta: 286 - 292, // -6，Table 2 controls P-Osm
};

function runProtocol(spec) {
  const defaults = simulate(spec.options);
  const runs = {};
  for (const centralMode of MODES) {
    const { feedbackTrace, ...run } = simulate({ ...spec.options, centralMode, trace: true });
    // trace 只包装诊断量，不改默认返回形状；默认口径必须与旧驱动逐点一致。
    if (centralMode === 'fixed') {
      assert.deepEqual(run, defaults, `${spec.label} 默认口径等价`);
    }
    assert.deepEqual(run.rows.map(({ giWater }) => giWater), defaults.rows.map(({ giWater }) => giWater));
    assert.equal(feedbackTrace.length, spec.options.duration + 1);
    // 守恒与尿窗子账逐笔核对；失败直接抛出，不吞掉已知问题。
    assert.ok(
      Math.max(run.maxErrWhole, run.maxErrPool, run.maxErrBladder) < TOL,
      `${spec.label}/${centralMode} 水盐守恒`
    );
    assert.deepEqual(run.voidsLog.map(({ t }) => t), spec.options.voids, `${spec.label}/${centralMode} 排尿时点`);
    let previous = 0;
    for (const v of run.voidsLog) {
      const produced = run.producedPerMinute.slice(previous, v.t);
      assert.ok(
        Math.abs(produced.reduce((s, x) => s + x.water, 0) - v.water) < TOL,
        `${spec.label}/${centralMode} t=${v.t} 窗内产水`
      );
      assert.ok(
        Math.abs(produced.reduce((s, x) => s + x.salt, 0) - v.salt) < TOL,
        `${spec.label}/${centralMode} t=${v.t} 窗内产盐`
      );
      previous = v.t;
    }
    // 上界使用产尿前库存，不能拿已经扣过产尿的快照比较。
    if (centralMode === 'capped-lagged-pool') {
      for (let i = 1; i < run.rows.length; i++) {
        const row = run.rows[i];
        const produced = run.producedPerMinute[i - 1];
        const initial = run.rows[0];
        const capWater = initial.centralWater / initial.availableWater * (row.availableWater + produced.water);
        const capSalt = initial.centralSalt / initial.availableSalt * (row.availableSalt + produced.salt);
        const f = feedbackTrace[i];
        assert.ok(f.centralTargetWater <= capWater + TOL, '过期水盈余不进入中心交换目标');
        assert.ok(f.centralTargetSalt <= capSalt + TOL, '过期盐盈余不进入中心交换目标');
      }
      assert.deepEqual(run.producedPerMinute,
        simulate({ ...spec.options, centralMode, voids: [] }).producedPerMinute, '排空膀胱不改变上游产尿');
    }
    runs[centralMode] = { run, feedbackTrace };
  }
  return runs;
}

function report(spec, runs) {
  console.log(`\n=== ${spec.label} ===`);
  console.log(
    `协议：duration=${spec.options.duration}；饮水 ${spec.options.drinks.length} 笔；` +
      `voids=[${spec.options.voids.join(',')}]；每小时尿窗取第 ${spec.hourlyVoidStart + 1} 个 void 起。`
  );
  console.log(
    `观测：每小时尿量 ${spec.observedHourly.join(' / ')} mL；` +
      `P-Osm 对照点相对基线 delta ${spec.observedOsmDelta}。模型中心渗透压是实测血浆／血清渗透压的代理。`
  );

  console.table(
    MODES.map((mode) => {
      const { run, feedbackTrace } = runs[mode];
      const hourly = run.voidsLog
        .slice(spec.hourlyVoidStart, spec.hourlyVoidStart + 3)
        .map(({ water }) => water);
      // 总质量：体内现有（胃肠+可用+膀胱）应与初始库存 + 摄入 − 汗/排尿逐笔闭合。
      // 胃肠库存只在 rows 上公开，取末行与其余终态口径对齐。
      const finalRow = run.rows[run.rows.length - 1];
      const totalWater = finalRow.giWater + run.availableWater + run.bladderWater;
      const totalSalt = finalRow.giSalt + run.availableSalt + run.bladderSalt;
      const expectWater =
        run.rows[0].availableWater + run.drinkWater + run.mealWater + run.streamWaterTotal - run.sweatWater - run.voidWater;
      const expectSalt = run.rows[0].availableSalt + run.mealSalt - run.sweatSalt - run.voidSalt;
      return {
        mode,
        hour1: rounded(hourly[0]),
        hour2: rounded(hourly[1]),
        hour3: rounded(hourly[2]),
        osmPre: rounded(run.rows[spec.preMinute].osm),
        osmAt: rounded(run.rows[spec.deltaMinute].osm),
        osmDelta: rounded(run.rows[spec.deltaMinute].osm - run.rows[spec.preMinute].osm),
        adhPre: rounded(feedbackTrace[spec.preMinute].adhNorm),
        adhAt: rounded(feedbackTrace[spec.deltaMinute].adhNorm),
        availableAt: rounded(run.rows[spec.deltaMinute].availableWater),
        centerTargetAt: rounded(feedbackTrace[spec.deltaMinute].centralTargetWater),
        totalWater: rounded(totalWater),
        totalSalt: rounded(totalSalt),
        massErrW: rounded(totalWater - expectWater),
        massErrS: rounded(totalSalt - expectSalt),
        maxErrWhole: run.maxErrWhole.toExponential(1),
        maxErrPool: run.maxErrPool.toExponential(1),
      };
    })
  );

  const hourlyOf = (mode) =>
    runs[mode].run.voidsLog.slice(spec.hourlyVoidStart, spec.hourlyVoidStart + 3).map(({ water }) => water);
  const [, base2, base3] = hourlyOf('fixed');
  const [, obs2, obs3] = spec.observedHourly;
  console.table(MODES.slice(1).map((mode) => {
    const [, hour2, hour3] = hourlyOf(mode);
    const hour2Closer = Math.abs(hour2 - obs2) < Math.abs(base2 - obs2);
    const flowAtLeastClearance = hour2 / 60 >= spec.hour2FreeWaterClearance;
    const hour3CloserOrEqual = Math.abs(hour3 - obs3) <= Math.abs(base3 - obs3);
    const hour3NoOvershoot = hour3 <= obs3;
    return {
      mode,
      hour2Closer,
      hour2Flow: rounded(hour2 / 60),
      observedHour2Clearance: spec.hour2FreeWaterClearance,
      flowAtLeastClearance,
      hour3CloserOrEqual,
      hour3NoOvershoot,
      accepted: hour2Closer && flowAtLeastClearance && hour3CloserOrEqual && hour3NoOvershoot,
    };
  }));

}

for (const spec of [berry, malmberg]) {
  report(spec, runProtocol(spec));
}

console.log('\n说明：');
console.log('  - 肾功能动力学（GFR/重吸收/排盐时间常数）与尿渗透压在本对照中留空未知，不拟合、不建立 pg/ml→ADH 映射。');
console.log('  - 平滑后的可用水/盐只作中心目标估计量，不进守恒账；四口径均逐分钟水盐守恒，排尿窗子账逐笔匹配。');
console.log('  - 只报四口径的原始结果，不探针系数、不挑选最优；验收失败如实标 FAIL。');
