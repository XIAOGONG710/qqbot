// 水盐反馈：汗 → 饮水延迟吸收 → 咸餐 → 饭后补水 → 确认排尿，最小分钟模型。
// 复用 sim-body-drink.mjs v6 的守恒分区思想，但不复制整脚本；不做生理校准、不接运行时、不读真实资料。
// 设计合同见 docs/ai拟人化/身体框架/泌尿系统/02-运作规格.md 第十一节。
// 跑法：node scripts/sim-body-watersalt.mjs
//
// 尿素氮与净排酸不在本脚本合并，沿用 scripts/sim-body-renal-ledger.mjs 回归。
import assert from 'node:assert/strict';

const DT = 1;
export const STEPS = 120;
export const TOL = 1e-6;

export const W0 = 10000;
const S0 = 1000;
const PLASMA_ML = 3000;
const K_SHARE = 0.18; // 中心池入水份额（v6 设计系数）
const PLASMA_SALT0 = S0 * K_SHARE; // 180 点
const SALT_CONC_BASE = S0 / W0; // 0.1 点/mL
const T_HALF_GI = 12;
const T_REBALANCE = 30;
const GFR = 125;
const OSM_BASE = 290;
const ADH_TAU = 15;
const BLADDER_CAP = 500; // 【设计】成人膀胱最大容量 400–600 mL，取中值；与尿意投影 180+320=500 同口径
const W_VOLUME = 4.0;
const W_GUT = 0.9;
const GUT_FULL_ML = 90; // v6 设计系数，非实测
const K_SALT_EXC = 0.005; // 排盐拟合初值，实测待查
const FIXED_WATER_RATE = 150 / STEPS; // 固定对照：积分到 150 mL
const FIXED_SALT_RATE = 20 / STEPS; // 固定对照：积分到 20 点

// 体液三室：血浆 3000 + 间质 2100 + 细胞内 4900 = 10000（血浆:间质:细胞内 = 3:12:28）
const INTERSTITIAL_ML = 2100; // 7000 × 12/40
const INTRACELL_ML = 4900; // 7000 × 28/40
const INTRACELL_SOLUTE = OSM_BASE * INTRACELL_ML; // t=0 时 osmIn === OSM_BASE，内外严格等渗
const K_CELL_EXCHANGE = 0.02; // 每分钟最多交换细胞外水量的 2%；由 clamp 限速到 ±5%

const EVENTS = {
  sweat: { t: 1, water: 400, salt: 20 }, // 失水 4% > 失盐 2%
  drink1: { t: 2, water: 500 },
  meal: { t: 20, water: 100, salt: 50 },
  drink2: { t: 40, water: 500 },
};
const VOIDS = [70, 110];

const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const clamp01 = (x) => Math.min(1, Math.max(0, x));
const reabsAt = (adh) =>
  Math.min(0.995, Math.max(0.80, 0.90 + 0.095 / (1 + Math.exp(-(adh - 0.25) / 0.12))));
const adhOsmAt = (osm) => 1 / (1 + Math.exp(-(osm - OSM_BASE) / 0.8));
const near = (a, b, msg) =>
  assert.ok(
    Math.abs(a - b) < TOL,
    `${msg}：预期 ${b}，实际 ${a}，差 ${(a - b).toExponential(3)}`
  );

// ---------------------------------------------------------------------------
// 最小分钟模型：各流量按发生时刻处理，水盐逐笔守恒。
// ---------------------------------------------------------------------------
export function simulate({
  duration = STEPS,
  drinks = [EVENTS.drink1, EVENTS.drink2],
  meal = EVENTS.meal,
  sweat = EVENTS.sweat,
  mealSalt = meal?.salt ?? 0,
  urineScale = 1,
  voids = VOIDS,
  voidFraction = 1,
  fixedKidney = false,
  absorbStream = null, // opt-in：数组，索引 t-1 为该分钟上游消化已吸收的水(mL)；null 保持原路径
  centralMode = 'fixed', // opt-in：'fixed' 锚定固定中心库存（默认）；'pool' 锚定与可用池成比例的中心目标；'lagged-pool' 平滑可用池信号；'capped-lagged-pool' 的信号不超过当分钟存量
  feedbackOsmSeries = null, // 独立诊断：分钟索引对应 ADH 渗透反馈输入，缺值使用模型信号
  trace = false, // opt-in：返回逐分钟 ADH 与中心目标；不改变 rows，也不改默认返回形状
  // opt-in：覆盖三个时间常数，仅供拟合/敏感性分析显式传入；默认仍取上方模块常量。
  tHalfGI = T_HALF_GI,
  tRebalance = T_REBALANCE,
  adhTau = ADH_TAU,
} = {}) {
  assert.ok(voidFraction > 0 && voidFraction <= 1, '排尿比例须在 (0,1]');
  assert.ok(
    centralMode === 'fixed' || centralMode === 'pool' || centralMode === 'lagged-pool'
      || centralMode === 'capped-lagged-pool',
    'centralMode 须为 fixed、pool、lagged-pool 或 capped-lagged-pool'
  );
  assert.ok(Number.isInteger(duration) && duration >= 0, '结算窗须为非负整数分钟');
  assert.ok(Number.isFinite(urineScale) && urineScale > 0, '产尿响应倍率须为有限正数');
  for (const [name, value] of Object.entries({ tHalfGI, tRebalance, adhTau })) {
    assert.ok(Number.isFinite(value) && value > 0, `${name} 须为有限正数`);
  }
  for (const event of [...drinks, meal, sweat].filter(Boolean)) {
    assert.ok(Number.isInteger(event.t) && event.t >= 1, '进出事件须有正整数分钟');
    assert.ok(Number.isFinite(event.water) && event.water >= 0, '事件水量须为有限非负数');
  }
  assert.ok(Number.isFinite(mealSalt) && mealSalt >= 0, '餐盐须为有限非负数');
  assert.ok(sweat === null || (Number.isFinite(sweat.salt) && sweat.salt >= 0), '汗盐须为有限非负数');
  const streamMode = absorbStream !== null;
  let streamWaterTotal = 0; // 外部标记：本子系统从上游吸收流直接收到的水

  let giWater = 0;
  let giSalt = 0;
  let availableWater = W0;
  let availableSalt = S0;
  // lagged-pool 专用估计量（不是库存，不进任何守恒账）：从 W0/S0 起，每分钟平滑可用池信号一次。
  let lagWater = W0;
  let lagSalt = S0;
  let centralWater = PLASMA_ML;
  let centralSalt = PLASMA_SALT0;
  // peripheralWater 不再是独立状态：任何进出外围池的水都走间质，外围合计 = 间质 + 细胞内。
  let interstitialWater = INTERSTITIAL_ML;
  let intracellularWater = INTRACELL_ML;
  let peripheralSalt = S0 - PLASMA_SALT0;
  let bladderWater = 0;
  let bladderSalt = 0;
  let drinkWater = 0;
  let mealWater = 0;
  let mealSaltTotal = 0;
  let sweatWater = 0;
  let sweatSalt = 0;
  let voidWater = 0;
  let voidSalt = 0;
  let involuntaryVoidWater = 0;
  let involuntaryVoidSalt = 0;
  let producedWaterTotal = 0;
  let producedSaltTotal = 0;
  let adhNorm = adhOsmAt(OSM_BASE);
  let maxErrWhole = 0;
  let maxErrPool = 0;
  let maxErrBladder = 0;

  const feedbackTrace = trace ? [] : null;

  const rows = [];
  const producedPerMinute = [];
  const voidsLog = [];
  const putRow = (t, osm, urineRate, saltRate) =>
    rows.push({
      t,
      osm,
      urineRate,
      saltRate,
      availableWater,
      availableSalt,
      giWater,
      giSalt,
      bladderWater,
      bladderSalt,
      centralWater,
      centralSalt,
      interstitialWater,
      intracellularWater,
      cellVolumeRatio: intracellularWater / INTRACELL_ML,
    });

  // t=0 是快照，不推进任何一步
  putRow(
    0,
    OSM_BASE,
    fixedKidney ? FIXED_WATER_RATE : urineScale * GFR * (1 - reabsAt(adhNorm)),
    fixedKidney ? FIXED_SALT_RATE : K_SALT_EXC * Math.max(0, availableSalt - SALT_CONC_BASE * availableWater)
  );
  feedbackTrace?.push({ t: 0, adhTarget: adhNorm, adhNorm });

  for (let t = 1; t <= duration; t += DT) {
    // 1) 各流量随发生时刻处理：汗（始终）→ 饮/餐（仅原路径）
    if (t === sweat?.t) {
      const sw = Math.min(sweat.water, availableWater);
      const ss = Math.min(sweat.salt, availableSalt);
      centralWater -= sw * K_SHARE;
      interstitialWater -= sw * (1 - K_SHARE);
      centralSalt -= ss * K_SHARE;
      peripheralSalt -= ss * (1 - K_SHARE);
      availableWater -= sw;
      availableSalt -= ss;
      sweatWater += sw;
      sweatSalt += ss;
    }
    if (streamMode) {
      // 吸收流路径：水已由上游消化吸收进血，直接入可用体液与中心/其余池，并记外部标记；
      // 跳过本子系统自己的餐水、饮水和胃肠吸收（胃肠为空，第 2 步自然为零）。
      const w = absorbStream[t - 1] ?? 0;
      assert.ok(Number.isFinite(w) && w >= 0, `t=${t} 上游吸收流水须为有限非负数`);
      if (w > 0) {
        availableWater += w;
        centralWater += w * K_SHARE;
        interstitialWater += w * (1 - K_SHARE);
        streamWaterTotal += w;
      }
      // 盐不由消化流提供，餐盐仍按时刻直接入可用盐（不经胃肠）
      if (t === meal?.t) {
        availableSalt += mealSalt;
        centralSalt += mealSalt * K_SHARE;
        peripheralSalt += mealSalt * (1 - K_SHARE);
        mealSaltTotal += mealSalt;
      }
    } else {
      for (const drink of drinks) {
        if (drink.t !== t) continue;
        giWater += drink.water;
        drinkWater += drink.water;
      }
      if (t === meal?.t) {
        giWater += meal.water;
        giSalt += mealSalt;
        mealWater += meal.water;
        mealSaltTotal += mealSalt;
      }
    }

    // 2) 胃肠排空并吸收：吸收量不得超过胃肠现存量，按中心份额入池
    const emptyW = giWater * (1 - Math.pow(2, -DT / tHalfGI));
    const emptyS = giSalt * (1 - Math.pow(2, -DT / tHalfGI));
    assert.ok(emptyW <= giWater + TOL && emptyS <= giSalt + TOL, '吸收不得超过胃肠现存量');
    giWater -= emptyW;
    giSalt -= emptyS;
    availableWater += emptyW;
    availableSalt += emptyS;
    centralWater += emptyW * K_SHARE;
    interstitialWater += emptyW * (1 - K_SHARE);
    centralSalt += emptyS * K_SHARE;
    peripheralSalt += emptyS * (1 - K_SHARE);

    // 3) 再分布只在中心和外围之间搬运存量。滞后信号是目标估计量，不计入库存。
    const exchangeFraction = 1 - Math.pow(2, -DT / tRebalance);
    const capLag = centralMode === 'capped-lagged-pool';
    const useLag = capLag || centralMode === 'lagged-pool';
    if (useLag) {
      lagWater += (availableWater - lagWater) * exchangeFraction;
      lagSalt += (availableSalt - lagSalt) * exchangeFraction;
    }
    // 上升可滞后；下降时旧高值不再支撑中心池目标。只裁估计量，不裁真实库存。
    if (capLag) {
      lagWater = Math.min(lagWater, availableWater);
      lagSalt = Math.min(lagSalt, availableSalt);
    }
    const targetPoolWater = useLag ? lagWater : availableWater;
    const targetPoolSalt = useLag ? lagSalt : availableSalt;
    const centralTargetWater = centralMode === 'fixed' ? PLASMA_ML : PLASMA_ML * (targetPoolWater / W0);
    const centralTargetSalt = centralMode === 'fixed' ? PLASMA_SALT0 : PLASMA_SALT0 * (targetPoolSalt / S0);
    if (centralMode !== 'fixed') {
      assert.ok(centralTargetWater > 0 && centralTargetSalt > 0, '比例中心目标须为正');
    }
    const redW = (centralWater - centralTargetWater) * exchangeFraction;
    centralWater -= redW;
    interstitialWater += redW;
    const redS = (centralSalt - centralTargetSalt) * exchangeFraction;
    centralSalt -= redS;
    peripheralSalt += redS;

    // 4) 浓度反馈：渗透压主通路 × 容量抑制 × 胃肠抑制
    assert.ok(centralWater > 0 && centralSalt > 0, '中心池库存须为正');
    const osm = OSM_BASE * (centralSalt / PLASMA_SALT0) / (centralWater / PLASMA_ML);
    const volumeExpansion = clamp01((centralWater - PLASMA_ML) / PLASMA_ML);
    const gutDistension = clamp01(giWater / GUT_FULL_ML);
    const feedbackOsm = feedbackOsmSeries?.[t] ?? osm;
    if (feedbackOsmSeries !== null) {
      assert.ok(Number.isFinite(feedbackOsm) && feedbackOsm > 0, `t=${t} 渗透反馈输入须为有限正数`);
    }
    const adhTarget =
      adhOsmAt(feedbackOsm) * clamp01(1 - W_VOLUME * volumeExpansion) * (1 - W_GUT * gutDistension);
    adhNorm += (adhTarget - adhNorm) * (DT / adhTau);
    const urineRate = fixedKidney ? FIXED_WATER_RATE : urineScale * GFR * (1 - reabsAt(adhNorm));
    // 排盐独立：钠库存相对「当前可用容量在基线浓度下应有的钠」的超出量
    const saltRate =
      fixedKidney
        ? FIXED_SALT_RATE
        : K_SALT_EXC * Math.max(0, availableSalt - SALT_CONC_BASE * availableWater);

    // 4.5) 细胞内外水交换：先由上面把 central/peripheral 调平，再在 peripheral 内部按渗透梯度搬运。
    // 只在间质与细胞内之间倒水，不改外围合计，也不改全身总量，故两条守恒式都不受影响。
    {
      const peripheralWater = interstitialWater + intracellularWater;
      const osmIn = INTRACELL_SOLUTE / intracellularWater; // 细胞内溶质固定，水变则浓度变
      const drift = (osm - osmIn) / OSM_BASE; // 细胞外变浓为正 → 水出细胞
      const exchange = clamp(
        drift * K_CELL_EXCHANGE * peripheralWater,
        -0.05 * peripheralWater,
        0.05 * peripheralWater
      );
      intracellularWater -= exchange;
      interstitialWater += exchange;
    }

    // 5) 产尿是内部转移：可用体液 → 膀胱；非负库存限幅，两池按份额配对回流
    const producedWater = Math.min(urineRate * DT, availableWater);
    const producedSalt = Math.min(saltRate * DT, availableSalt);
    const wBack = producedWater * (1 - K_SHARE);
    centralWater -= producedWater;
    interstitialWater -= wBack;
    centralWater += wBack;
    const sBack = producedSalt * (1 - K_SHARE);
    centralSalt -= producedSalt;
    peripheralSalt -= sBack;
    centralSalt += sBack;
    availableWater -= producedWater;
    availableSalt -= producedSalt;
    // 膀胱容量上限：存不下的尿直接漏出身体（走 involuntaryVoidWater/involuntaryVoidSalt 离开侧，守恒式加项）。
    const room = Math.max(0, BLADDER_CAP - bladderWater);
    const storedWater = Math.min(producedWater, room);
    const overflowWater = producedWater - storedWater;
    const overflowSalt = producedWater > 0 ? producedSalt * (overflowWater / producedWater) : 0;
    const storedSalt = producedSalt - overflowSalt;
    bladderWater += storedWater;
    bladderSalt += storedSalt;
    producedWaterTotal += producedWater;
    producedSaltTotal += producedSalt;
    involuntaryVoidWater += overflowWater;
    involuntaryVoidSalt += overflowSalt;
    const minuteProduced = { t, water: producedWater, salt: producedSalt };
    // overflow 是逐笔诊断读数，不属于“产量”元组；保持不可枚举，既有产尿一致性 deepEqual 不受影响。
    Object.defineProperty(minuteProduced, 'overflow', { value: overflowWater, enumerable: false });
    producedPerMinute.push(minuteProduced);

    // 6) 确认排尿：只移出当时膀胱里已有的内容，不改可用体液
    if (voids.includes(t)) {
      const beforeWater = bladderWater;
      const beforeSalt = bladderSalt;
      const dw = beforeWater * voidFraction;
      const ds = beforeSalt * voidFraction;
      bladderWater -= dw;
      bladderSalt -= ds;
      voidWater += dw;
      voidSalt += ds;
      voidsLog.push({
        t,
        water: dw,
        salt: ds,
        beforeWater,
        beforeSalt,
        afterWater: bladderWater,
        afterSalt: bladderSalt,
      });
    }

    // 7) 每步守恒
    // 吸收流路径的上游水作为本子系统外部进项入账；原路径 streamWaterTotal 恒为 0，式子不变。
    const peripheralWater = interstitialWater + intracellularWater; // 现算合计，细胞交换不改此和
    const errWholeW =
      W0 + drinkWater + mealWater + streamWaterTotal -
      (giWater + availableWater + bladderWater + sweatWater + voidWater + involuntaryVoidWater);
    const errWholeS =
      S0 + mealSaltTotal - (giSalt + availableSalt + bladderSalt + sweatSalt + voidSalt + involuntaryVoidSalt);
    const errPoolW = centralWater + peripheralWater - availableWater;
    const errPoolS = centralSalt + peripheralSalt - availableSalt;
    const errBladderW = producedWaterTotal - (bladderWater + voidWater + involuntaryVoidWater);
    const errBladderS = producedSaltTotal - (bladderSalt + voidSalt + involuntaryVoidSalt);
    maxErrWhole = Math.max(maxErrWhole, Math.abs(errWholeW), Math.abs(errWholeS));
    maxErrPool = Math.max(maxErrPool, Math.abs(errPoolW), Math.abs(errPoolS));
    maxErrBladder = Math.max(maxErrBladder, Math.abs(errBladderW), Math.abs(errBladderS));
    assert.ok(Math.abs(errWholeW) < TOL, `t=${t} 水守恒不成立：差 ${errWholeW.toExponential(3)} mL`);
    assert.ok(Math.abs(errWholeS) < TOL, `t=${t} 盐守恒不成立：差 ${errWholeS.toExponential(3)} 点`);
    assert.ok(Math.abs(errPoolW) < TOL, `t=${t} 水跨池守恒不成立：差 ${errPoolW.toExponential(3)}`);
    assert.ok(Math.abs(errPoolS) < TOL, `t=${t} 盐跨池守恒不成立：差 ${errPoolS.toExponential(3)}`);
    assert.ok(
      Math.abs(errBladderW) < TOL && Math.abs(errBladderS) < TOL,
      `t=${t} 膀胱子账不成立：水差 ${errBladderW.toExponential(3)} 盐差 ${errBladderS.toExponential(3)}`
    );
    for (const [name, v] of Object.entries({
      giWater,
      giSalt,
      availableWater,
      availableSalt,
      bladderWater,
      bladderSalt,
    })) {
      assert.ok(v >= -TOL, `t=${t} ${name} 不得为负：${v}`);
    }

    feedbackTrace?.push({ t, adhTarget, adhNorm, centralTargetWater, centralTargetSalt });
    putRow(t, osm, urineRate, saltRate);
  }

  return {
    rows,
    mealWater,
    drinkWater,
    mealSalt: mealSaltTotal,
    streamWaterTotal, // 外部标记：从上游吸收流直接收到的水
    sweatWater,
    sweatSalt,
    producedWaterTotal,
    producedSaltTotal,
    producedPerMinute,
    voidWater,
    voidSalt,
    involuntaryVoidWater,
    involuntaryVoidSalt,
    voidsLog,
    availableWater,
    availableSalt,
    bladderWater,
    bladderSalt,
    interstitialWater,
    intracellularWater,
    cellVolumeRatio: intracellularWater / INTRACELL_ML,
    maxErrWhole,
    maxErrPool,
    maxErrBladder,
    ...(feedbackTrace && { feedbackTrace }),
  };
}

// 公开契约：被 import 时只暴露 simulate 与常量，不跑下面的自检与样例输出。
// 自检断言逐字保留；直接 node 运行时 import.meta.main 为真，行为与改动前一致。
if (import.meta.main) {
// ---- 场景 ----
const main = simulate();
const noSalt = simulate({ mealSalt: 0 });
const noVoid = simulate({ voids: [] });
const fixed = simulate({ fixedKidney: true });
const partial = simulate({ voids: [VOIDS[0]], voidFraction: 0.4 });

// 红阶段先卡一条：必须产出每分钟行
assert.ok(
  main.rows.length === STEPS + 1,
  `simulate 必须产出 t=0..${STEPS} 共 ${STEPS + 1} 行，实际 ${main.rows.length} 行`
);

// ---- 测试 1：每步守恒（水/盐/跨池/膀胱子账）----
for (const [name, s] of [
  ['主场', main],
  ['无盐同水量', noSalt],
  ['无排尿', noVoid],
  ['固定对照', fixed],
  ['部分排尿', partial],
]) {
  assert.ok(s.maxErrWhole < TOL, `${name} 全身守恒误差 ${s.maxErrWhole}`);
  assert.ok(s.maxErrPool < TOL, `${name} 跨池守恒误差 ${s.maxErrPool}`);
  assert.ok(s.maxErrBladder < TOL, `${name} 膀胱子账误差 ${s.maxErrBladder}`);
}
console.log('[测试1] 每步水盐守恒 + 跨池 + 膀胱子账：通过');

// ---- 测试 2：汗后浓度向上、喝水向下 ----
assert.ok(
  EVENTS.sweat.water / W0 > EVENTS.sweat.salt / S0,
  '前提：失水比例必须大于失盐比例'
);
const sweatRow = main.rows.find((r) => r.t === EVENTS.sweat.t);
assert.ok(
  sweatRow.osm > OSM_BASE + 0.3,
  `汗后浓度应升：基线 ${OSM_BASE}，实际 ${sweatRow.osm.toFixed(2)}`
);
const preMealRows = main.rows.filter((r) => r.t > EVENTS.sweat.t && r.t < EVENTS.meal.t);
const minPreMealOsm = Math.min(...preMealRows.map((r) => r.osm));
assert.ok(
  minPreMealOsm < sweatRow.osm - 0.3,
  `饮水后浓度应降：汗后 ${sweatRow.osm.toFixed(2)} → 饮水后最低 ${minPreMealOsm.toFixed(2)}`
);
console.log('[测试2] 汗后浓度升、饮水后降：通过');

// ---- 测试 3：咸餐同水量不同盐，高于仅水对照 ----
assert.equal(main.mealWater, noSalt.mealWater, '咸餐与仅水对照的餐水必须相同');
assert.equal(main.drinkWater, noSalt.drinkWater, '咸餐与仅水对照的饮水必须相同');
const tMealDone = EVENTS.meal.t + 8;
const mainMeal = main.rows.find((r) => r.t === tMealDone);
const nsMeal = noSalt.rows.find((r) => r.t === tMealDone);
assert.ok(
  mainMeal.availableSalt > nsMeal.availableSalt + 15,
  `咸餐盐库存应高于仅水对照：${mainMeal.availableSalt.toFixed(1)} vs ${nsMeal.availableSalt.toFixed(1)}`
);
assert.ok(
  mainMeal.osm > nsMeal.osm + 0.3,
  `咸餐浓度应高于仅水对照：${mainMeal.osm.toFixed(2)} vs ${nsMeal.osm.toFixed(2)}`
);
console.log('[测试3] 咸餐同水量不同盐，盐库存与浓度更高：通过');

// ---- 测试 4：饭后补水先降浓度，但盐库存仍抬高 ----
const afterMealPeak = Math.max(
  ...main.rows.filter((r) => r.t >= EVENTS.meal.t && r.t <= EVENTS.drink2.t).map((r) => r.osm)
);
const afterDrinkMin = Math.min(
  ...main.rows
    .filter((r) => r.t > EVENTS.drink2.t && r.t <= EVENTS.drink2.t + 25)
    .map((r) => r.osm)
);
assert.ok(
  afterDrinkMin < afterMealPeak - 0.3,
  `饭后补水应先降浓度：峰值 ${afterMealPeak.toFixed(2)} → 补水后最低 ${afterDrinkMin.toFixed(2)}`
);
const tRehyd = EVENTS.drink2.t + 25;
const mainRehyd = main.rows.find((r) => r.t === tRehyd);
const nsRehyd = noSalt.rows.find((r) => r.t === tRehyd);
assert.ok(
  mainRehyd.availableSalt > S0,
  `补水后盐库存仍应高于基线 ${S0}，实际 ${mainRehyd.availableSalt.toFixed(1)}`
);
assert.ok(
  mainRehyd.availableSalt > nsRehyd.availableSalt + 15,
  `补水后咸餐盐库存仍应高于仅水对照：${mainRehyd.availableSalt.toFixed(1)} vs ${nsRehyd.availableSalt.toFixed(1)}`
);
console.log('[测试4] 补水降浓度但盐库存仍抬高：通过');

// ---- 测试 5：无排尿只保留膀胱，不改产尿与可用水盐 ----
assert.equal(noVoid.voidWater, 0, '无排尿对照的实际排水必须为 0');
assert.equal(noVoid.voidSalt, 0, '无排尿对照的实际排盐必须为 0');
assert.deepEqual(
  main.producedPerMinute,
  noVoid.producedPerMinute,
  '无排尿对照的逐分钟产水/产盐必须与主场一致'
);
assert.ok(
  noVoid.bladderWater > main.bladderWater + 10,
  `无排尿膀胱应保留更多：${noVoid.bladderWater.toFixed(1)} vs ${main.bladderWater.toFixed(1)}`
);
near(main.availableWater, noVoid.availableWater, '排尿不改可用水');
near(main.availableSalt, noVoid.availableSalt, '排尿不改可用盐');
console.log('[测试5] 无排尿：产尿不改、仅膀胱保留：通过');

// ---- 测试 6：确认排尿只移出现有膀胱内容 ----
for (const v of main.voidsLog) {
  near(v.water, v.beforeWater, `t=${v.t} 排尿只移出当时膀胱水`);
  near(v.salt, v.beforeSalt, `t=${v.t} 排尿只移出当时膀胱盐`);
  near(v.afterWater, 0, `t=${v.t} 全排后膀胱水归零`);
  near(v.afterSalt, 0, `t=${v.t} 全排后膀胱盐归零`);
}
assert.equal(partial.voidsLog.length, 1, '部分排尿场景应只记一次排尿');
const pv = partial.voidsLog[0];
near(pv.water, pv.beforeWater * 0.4, '部分排尿按膀胱水比例移出');
near(pv.salt, pv.beforeSalt * 0.4, '部分排尿按膀胱盐比例移出');
near(pv.afterWater, pv.beforeWater * 0.6, '部分排尿后膀胱水留余量');
console.log('[测试6] 确认排尿只移出现有膀胱内容（含部分排尿）：通过');

// ---- 测试 7：动态尿量/尿盐区别于固定对照 ----
near(fixed.producedWaterTotal, 150, '固定对照累计产尿锚点');
near(fixed.producedSaltTotal, 20, '固定对照累计产盐锚点');
assert.ok(
  Math.abs(main.producedWaterTotal - fixed.producedWaterTotal) > 20,
  `动态累计产尿须区别于固定 150：实际 ${main.producedWaterTotal.toFixed(1)}`
);
assert.ok(
  Math.abs(main.producedSaltTotal - fixed.producedSaltTotal) > 2,
  `动态累计排盐须区别于固定 20：实际 ${main.producedSaltTotal.toFixed(1)}`
);
const dynRates = main.rows.map((r) => r.urineRate);
assert.ok(
  Math.max(...dynRates) - Math.min(...dynRates) > 0.5,
  '动态尿率应有起伏'
);
const fixRates = fixed.rows.map((r) => r.urineRate);
assert.ok(
  Math.max(...fixRates) - Math.min(...fixRates) < 1e-9,
  '固定对照尿率应恒定'
);
console.log('[测试7] 动态尿量/尿盐区别于固定对照：通过');

// ---- 测试 8：持续进水、从不排尿，膀胱不超容量且确实漏尿 ----
const capDrinks = Array.from({ length: 12 }, (_, i) => ({ t: 1 + i * 120, water: 200 }));
const capVoids = Array.from({ length: 11 }, (_, i) => (i + 1) * 120);
const capNoVoid = simulate({ duration: 1440, drinks: capDrinks, voids: [], fixedKidney: true });
const capPeak = Math.max(...capNoVoid.rows.map((r) => r.bladderWater));
assert.ok(
  capPeak <= BLADDER_CAP + 1e-9,
  `膀胱不得超容量：峰值 ${capPeak.toFixed(3)} mL > 上限 ${BLADDER_CAP} mL`
);
assert.ok(capNoVoid.involuntaryVoidWater > 0, '从不排尿时应有不自主漏尿');
assert.equal(capNoVoid.voidWater, 0, '没有排尿事实时自主排尿必须为 0');
console.log('[测试8] 持续进水从不排尿：膀胱不超容量且不自主漏尿：通过');

// ---- 测试 9：同一进水节奏、每 120 分钟排尿，不漏尿且峰值与改动前一致 ----
const capFrequent = simulate({ duration: 1440, drinks: capDrinks, voids: capVoids, fixedKidney: true });
assert.equal(capFrequent.involuntaryVoidWater, 0, '充分排尿时不应有不自主漏尿');
assert.equal(capFrequent.involuntaryVoidSalt, 0, '充分排尿时不应有不自主漏盐');
near(
  Math.max(...capFrequent.rows.map((r) => r.bladderWater)),
  150,
  '充分排尿时膀胱峰值与改动前一致（改动前字面量 150 mL）'
);
console.log('[测试9] 每 120 分钟排尿：不漏尿且膀胱峰值与改动前一致：通过');

// ---- 测试 10：缺省不漂移：t=0 严格等渗；无外力驱动 60 分钟后仍在 0.99–1.01 ----
const quiet60 = simulate({ duration: 60, drinks: [], meal: null, sweat: null });
assert.ok(
  Math.abs(quiet60.rows[0].cellVolumeRatio - 1) < 1e-12,
  `t=0 细胞体积比须严格为 1，实际 ${quiet60.rows[0].cellVolumeRatio}`
);
assert.ok(
  quiet60.rows[60].cellVolumeRatio > 0.99 && quiet60.rows[60].cellVolumeRatio < 1.01,
  `无外力驱动 60 分钟细胞体积比应留在 0.99–1.01，实际 ${quiet60.rows[60].cellVolumeRatio.toFixed(6)}`
);
// 字面量 run({ duration: 60 })（含默认汗/饮/餐）同样不漂
const default60 = simulate({ duration: 60 });
assert.ok(
  Math.abs(default60.rows[0].cellVolumeRatio - 1) < 1e-12,
  `t=0 细胞体积比须严格为 1，实际 ${default60.rows[0].cellVolumeRatio}`
);
assert.ok(
  default60.rows[60].cellVolumeRatio > 0.99 && default60.rows[60].cellVolumeRatio < 1.01,
  `缺省 60 分钟细胞体积比应留在 0.99–1.01，实际 ${default60.rows[60].cellVolumeRatio.toFixed(6)}`
);
console.log('[测试10] 缺省不漂移：t=0 严格为 1、60 分钟留在 0.99–1.01：通过');

// ---- 测试 11：高盐负荷 → 细胞外变浓 → 水出细胞 → 皱缩 ----
const hypertonic = simulate({
  duration: 60,
  drinks: [],
  sweat: null,
  meal: { t: 1, water: 100, salt: 300 },
});
assert.ok(
  hypertonic.rows[60].cellVolumeRatio < 0.99,
  `高盐负荷 60 分钟后细胞应皱缩（<0.99），实际 ${hypertonic.rows[60].cellVolumeRatio.toFixed(6)}`
);
console.log('[测试11] 高盐负荷细胞皱缩：通过');

// ---- 测试 12：纯水负荷 → 细胞外变稀 → 水进细胞 → 肿胀 ----
const hypotonic = simulate({
  duration: 60,
  drinks: [{ t: 1, water: 2000 }],
  meal: null,
  sweat: null,
  mealSalt: 0,
});
assert.ok(
  hypotonic.rows[60].cellVolumeRatio > 1.01,
  `纯水负荷 60 分钟后细胞应肿胀（>1.01），实际 ${hypotonic.rows[60].cellVolumeRatio.toFixed(6)}`
);
console.log('[测试12] 纯水负荷细胞肿胀：通过');

// ---- 验收读数：缺省两室/三室对照（补偿输出，不改既有输出）----
console.log('\n--- 三室细胞体积 ---');
for (const [name, s] of [
  ['缺省60', default60],
  ['无外力60', quiet60],
  ['高盐60', hypertonic],
  ['纯水60', hypotonic],
]) {
  const a = s.rows[0];
  const b = s.rows[s.rows.length - 1];
  console.log(
    `  ${name.padEnd(8)} t=0 cvr ${a.cellVolumeRatio.toFixed(6)} 间质 ${a.interstitialWater.toFixed(1)} 细胞内 ${a.intracellularWater.toFixed(1)}` +
      ` | t=60 cvr ${b.cellVolumeRatio.toFixed(6)} 间质 ${b.interstitialWater.toFixed(1)} 细胞内 ${b.intracellularWater.toFixed(1)} osm ${b.osm.toFixed(2)}`
  );
}
console.log(
  `  与缺省对照：高盐 ${hypertonic.rows[60].cellVolumeRatio.toFixed(6)} < 缺省 ${default60.rows[60].cellVolumeRatio.toFixed(6)} < 纯水 ${hypotonic.rows[60].cellVolumeRatio.toFixed(6)}`
);

// ---- 输出：事件、轨迹、对照数字 ----
console.log('\n--- 事件 ---');
for (const [k, e] of Object.entries(EVENTS)) {
  console.log(`  ${k.padEnd(7)} t=${String(e.t).padStart(3)}  水 ${e.water}  盐 ${e.salt ?? 0}`);
}
console.log(`  void              t=${VOIDS.join(',')}`);

const marks = [0, 1, 2, 10, 20, 28, 40, 50, 65, 70, 90, 110, 120];
console.log('\n t    浓度   尿率   排盐率  可用水   可用盐  胃肠水  膀胱水');
for (const r of main.rows) {
  if (!marks.includes(r.t)) continue;
  console.log(
    String(r.t).padStart(4) +
      r.osm.toFixed(2).padStart(8) +
      r.urineRate.toFixed(2).padStart(7) +
      r.saltRate.toFixed(3).padStart(8) +
      r.availableWater.toFixed(0).padStart(8) +
      r.availableSalt.toFixed(1).padStart(9) +
      r.giWater.toFixed(0).padStart(8) +
      r.bladderWater.toFixed(0).padStart(8)
  );
}

const last = main.rows[main.rows.length - 1];
console.log('\n--- 主场收尾 ---');
console.log(
  `  可用体液 水 ${main.availableWater.toFixed(1)} 盐 ${main.availableSalt.toFixed(1)}` +
    ` | 累计产尿水 ${main.producedWaterTotal.toFixed(1)} 盐 ${main.producedSaltTotal.toFixed(1)}` +
    ` | 实际排尿 水 ${main.voidWater.toFixed(1)} 盐 ${main.voidSalt.toFixed(1)}` +
    ` | 膀胱余 水 ${main.bladderWater.toFixed(1)} 盐 ${main.bladderSalt.toFixed(1)}`
);
console.log(
  `  浓度：基线 ${OSM_BASE} → 汗后 ${sweatRow.osm.toFixed(2)} → 饮水后最低 ${minPreMealOsm.toFixed(2)}` +
    ` → 餐后高 ${afterMealPeak.toFixed(2)} → 补水后低 ${afterDrinkMin.toFixed(2)} → 收尾 ${last.osm.toFixed(2)}`
);
console.log(`  守恒最大误差：全身 ${main.maxErrWhole.toExponential(2)} | 跨池 ${main.maxErrPool.toExponential(2)} | 膀胱 ${main.maxErrBladder.toExponential(2)}（容差 ${TOL}）`);

console.log('\n--- 对照 ---');
console.log(
  `  无盐同水量：餐水 ${noSalt.mealWater} 饮水 ${noSalt.drinkWater} 餐盐 0；t=${tMealDone} 盐 ${nsMeal.availableSalt.toFixed(1)} vs 咸餐 ${mainMeal.availableSalt.toFixed(1)}；t=${tRehyd} 盐 ${nsRehyd.availableSalt.toFixed(1)} vs ${mainRehyd.availableSalt.toFixed(1)}`
);
console.log(
  `  无排尿：实际排水 ${noVoid.voidWater} 排盐 ${noVoid.voidSalt}；膀胱 ${noVoid.bladderWater.toFixed(1)} vs ${main.bladderWater.toFixed(1)}；可用水盐逐点相同`
);
console.log(
  `  确认排尿：${main.voidsLog.map((v) => `t=${v.t} 水 ${v.water.toFixed(1)} 盐 ${v.salt.toFixed(1)}`).join('；')}；部分排尿 40% 水 ${pv.water.toFixed(1)} 余 ${pv.afterWater.toFixed(1)}`
);
console.log(
  `  动态 vs 固定：产尿 ${main.producedWaterTotal.toFixed(1)} vs ${fixed.producedWaterTotal.toFixed(1)} mL；排盐 ${main.producedSaltTotal.toFixed(1)} vs ${fixed.producedSaltTotal.toFixed(1)} 点；动态尿率起伏 ${(Math.max(...dynRates) - Math.min(...dynRates)).toFixed(2)} mL/min`
);
console.log('\n--- 简化 ---');
console.log('  分钟模型、单胃肠池、中心/其余按固定份额、排盐系数与 ADH 权重均为设计初值；');
console.log('  只验方向与守恒，不宣称生理校准、肾调参或动态渗透压绝对值。');
}
