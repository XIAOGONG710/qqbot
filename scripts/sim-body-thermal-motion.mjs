// 独立运动/体温短时模拟：两条连续状态链（冷风走→进屋坐；闷热爬楼→休息→再试），按秒推进。
// 双热池 core/skin：内部输热 q 在核心减、皮肤加（等量）；代谢产热只进核心一次。
// 冷皮肤抑制皮肤血流并驱动发抖（滞回、真耗 fuel）；进屋后皮肤先暖、发抖滞后撤、核心回落。
// 水账 body→skin(分泌)→环境(蒸发/滴落)：蒸发带潜热、滴落只带水，分泌与蒸发不双扣。
// 动作账按事件 id 幂等，位移与产热只按实际完成努力 effort·cap 出账，残余热/疲劳限幅，失败不增位移。
// 合同见 docs/ai拟人化/身体框架/运动系统/02-运作规格.md 第十三节。系数全为合成设定。
// 跑法：node scripts/sim-body-thermal-motion.mjs
import assert from 'node:assert/strict';

export const P = Object.freeze({
  C_CORE: 40, C_SKIN: 10, T_CORE0: 37, T_SKIN0: 33,
  BLOOD_COND: 0.5, COLD_VASO: 0.4,          // 冷皮肤抑制皮肤血流（血管收缩）
  SHIVER_ON: 31, SHIVER_OFF: 31.8,          // 发抖滞回阈值（皮肤温度 °C）
  SHIVER_HEAT: 2, SHIVER_FUEL: 0.4, FUEL0: 40,
  CONV: 0.06, WIND_MULT: 2.2, CLOTH_MULT: 0.5,
  SWEAT_GAIN: 0.4, SWEAT_CORE0: 36.8, SWEAT_EFFORT: 0.5,
  EVAP_BASE: 1.2, EVAP_WIND_MULT: 1.8, EVAP_HUMID_MULT: 0.25, EVAP_CLOTH_MULT: 0.5,
  LATENT: 1.5, SKIN_WATER_CAP: 4, WATER0: 100,
  WALK: 0.5, CLIMB: 1, STEP: 1, ACT_HEAT: 4, FUEL_ACT: 0.2,
  FATIGUE_UP: 0.015, FATIGUE_DOWN: 0.006,
  HEAT_LIMIT: 39.5, HEAT_MARGIN: 0.8,
  DAY_EVAP_COOL_PER_ML: 0.015, // 合成日尺度蒸发降温 °C/mL
  DAY_TAU: 30, DAY_EFFORT_HEAT: 0.6, // 日尺度（dayMode）稳态趋近的时间常数（分钟）与活动升温幅度
});
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const near = (a, b, msg, tol = 1e-9) => assert.ok(Math.abs(a - b) < tol, `${msg}: ${a} vs ${b}`);

// Both time scales expose the same core-temperature unit (°C).
export function heatCapacity(coreTemp) {
  return clamp((P.HEAT_LIMIT - coreTemp) / P.HEAT_MARGIN, 0, 1);
}

// ===========================================================================
// 实现：纯函数，按秒推进；双热池 + 水账 + 动作账各自守恒
// ===========================================================================
export function emptyLedger() {
  return { seen: [], displacement: 0, effortTotal: 0, duplicate: false };
}

export function applyMove(ledger, ev) {
  if (ledger.seen.includes(ev.id)) return { ...ledger, duplicate: true };
  const capable = ev.feasible === false ? 0 : clamp(ev.cap, 0, 1);
  const dist = clamp(ev.requested * capable, 0, ev.requested);
  const effort = (ev.effort ?? 0) * capable;
  return {
    seen: [...ledger.seen, ev.id],
    displacement: ledger.displacement + dist,
    effortTotal: ledger.effortTotal + effort,
    duplicate: false,
  };
}

export function simulate({ phases, ventilation = null, initialFuel = P.FUEL0, from = null, dayMode = false } = {}) {
  const vent = (ph) => (ventilation === null ? (ph.wind ?? false) : ventilation);
  let core = from ? from.core : P.T_CORE0 * P.C_CORE;
  let skin = from ? from.skin : P.T_SKIN0 * P.C_SKIN;
  let waterBody = from ? from.waterBody : P.WATER0;
  let waterSkin = from ? from.waterSkin : 0;
  let fuel = from ? from.fuel : initialFuel;
  let shivering = from ? from.shivering : false;
  let fatigue = from ? from.fatigue : 0;
  let led = from ? from.led : emptyLedger();
  let evapTotal = from ? from.evapTotal : 0;
  let dripTotal = from ? from.dripTotal : 0;
  let secTotal = from ? from.secTotal : 0;
  let evapHeatTotal = from ? from.evapHeatTotal : 0;
  const rows = [];
  const end = phases.at(-1).to;
  const t0 = from ? from.t : 0;

  // 日尺度分支：1 步 = 1 分钟，按稳态一阶趋近，不复用秒级热池（秒级散热参数会在几分钟内把核心温度压穿）。
  // 语义与秒级分支一致：读数只进快照、水账守恒、动作账按 id 幂等，不制造新事实。
  if (dayMode) {
    let coreT = core / P.C_CORE, skinT = skin / P.C_SKIN;
    const rows = [];
    for (let t = t0 + 1; t <= end; t++) {
      const ph = phases.find((p) => t >= p.from && t <= p.to);
      const effort = ph.effort ?? 0;
      const env = ph.env;
      const clothing = ph.clothing ?? false;
      const target = (ph.coreTarget ?? P.T_CORE0) + P.DAY_EFFORT_HEAT * effort
        + (clothing ? 0.15 : 0) + (env > 28 ? 0.25 : 0) + (env < 15 ? -0.25 : 0);
      coreT += (target - coreT) * (1 - Math.exp(-1 / P.DAY_TAU));
      skinT += (coreT - 3 + 0.1 * (env - 22) - skinT) * 0.25;
      if (!shivering && coreT < 36.4) shivering = true;
      if (shivering && coreT > 36.7) shivering = false;
      if (shivering) {
        coreT += 0.005;
        fatigue = clamp(fatigue + P.FATIGUE_UP, 0, 1);
      } else {
        fatigue = clamp(fatigue - P.FATIGUE_DOWN, 0, 1);
      }
      const externalSweat = ph.sweatWaterAvailable != null;
      const sweat = externalSweat
        ? 3 * effort + 0.5 * Math.max(0, coreT - 37.5)
        : Math.max(0, coreT - P.SWEAT_CORE0) * P.SWEAT_GAIN * 60 + P.SWEAT_EFFORT * effort * 60;
      const sec = Math.min(externalSweat ? ph.sweatWaterAvailable : waterBody, sweat);
      if (!externalSweat) waterBody -= sec;
      waterSkin += sec;
      secTotal += sec;
      const evap = Math.min(waterSkin, P.EVAP_BASE * 60 * (clothing ? P.EVAP_CLOTH_MULT : 1));
      waterSkin -= evap; evapTotal += evap;
      evapHeatTotal += P.LATENT * evap;
      if (externalSweat) coreT -= P.DAY_EVAP_COOL_PER_ML * evap;
      const drip = Math.max(0, waterSkin - P.SKIN_WATER_CAP);
      waterSkin -= drip; dripTotal += drip;
      if (effort > 0) {
        led = applyMove(led, { id: `move-t${t}`, effort, requested: effort * P.STEP, cap: 1, feasible: true });
      }
      rows.push({ t, effort, env, clothing, Tcore: coreT, Tskin: skinT, shivering, sec, evap, drip, fatigue });
    }
    return {
      rows,
      state: {
        t: end, core: coreT * P.C_CORE, skin: skinT * P.C_SKIN, waterBody, waterSkin,
        fuel: from ? from.fuel : initialFuel, shivering, fatigue, led,
        evapTotal, dripTotal, secTotal, evapHeatTotal,
      },
    };
  }

  for (let t = t0 + 1; t <= end; t++) {
    const ph = phases.find((p) => t >= p.from && t <= p.to);
    const effort = ph.effort;
    const wind = vent(ph), clothing = ph.clothing ?? false, humid = ph.humid ?? false;
    const coreBefore = core, skinBefore = skin, waterBodyBefore = waterBody, waterSkinBefore = waterSkin, fuelBefore = fuel;
    const Tcore = core / P.C_CORE, Tskin = skin / P.C_SKIN;

    // 发抖滞回：低于 SHIVER_ON 开，高于 SHIVER_OFF 才关（看状态，不单步归位）
    if (!shivering && Tskin < P.SHIVER_ON) shivering = true;
    if (shivering && Tskin > P.SHIVER_OFF) shivering = false;

    // 动作账：按 id 幂等；位移与产热只按实际完成努力出账，残余热/疲劳限幅
    const shiverUse = shivering ? Math.min(P.SHIVER_FUEL, fuel) : 0;
    const thermalCap = clamp(1 - fatigue, 0, 1) * heatCapacity(Tcore);
    const fuelCap = effort > 0 ? (fuel - shiverUse) / (P.FUEL_ACT * effort) : 1;
    const cap = ph.noGo ? 0 : Math.min(thermalCap, fuelCap);
    const d0 = led.displacement, e0 = led.effortTotal;
    if (effort > 0) {
      led = applyMove(led, {
        id: `move-t${t}`, effort, requested: effort * P.STEP, cap, feasible: true,
      });
    }
    const dist = led.displacement - d0;
    const actualEffort = led.effortTotal - e0;
    fatigue = clamp(fatigue + (actualEffort > 0 ? P.FATIGUE_UP * actualEffort : -P.FATIGUE_DOWN), 0, 1);

    // 代谢产热只进核心一次；发抖真耗 fuel 并向核心产热
    const shiverHeat = P.SHIVER_HEAT * shiverUse / P.SHIVER_FUEL;
    const met = P.ACT_HEAT * actualEffort + shiverHeat;
    core += met;
    fuel -= shiverUse + P.FUEL_ACT * actualEffort;

    // 内部输热：同一笔 q 在核心减、皮肤加；冷皮肤抑制皮肤血流
    const cond = P.BLOOD_COND * (Tskin < P.SHIVER_ON ? P.COLD_VASO : 1);
    const q = cond * (Tcore - Tskin);
    core -= q; skin += q;

    // 环境对流：温/风/衣着决定热流（正=入皮肤）
    const conv = P.CONV * (wind ? P.WIND_MULT : 1) * (clothing ? P.CLOTH_MULT : 1) * (ph.env - Tskin);
    skin += conv;

    // 汗液两段：分泌 body→skin；蒸发/滴落 skin→环境（湿/风/衣着决定蒸发）
    const sweatDemand = Math.max(0, (Tcore - P.SWEAT_CORE0) * P.SWEAT_GAIN) + P.SWEAT_EFFORT * actualEffort;
    const sec = Math.min(waterBody, sweatDemand);
    waterBody -= sec; waterSkin += sec; secTotal += sec;
    const evapCap = P.EVAP_BASE * (wind ? P.EVAP_WIND_MULT : 1) * (humid ? P.EVAP_HUMID_MULT : 1) * (clothing ? P.EVAP_CLOTH_MULT : 1);
    const evap = Math.min(waterSkin, evapCap);
    waterSkin -= evap; evapTotal += evap;
    const evapHeat = P.LATENT * evap;
    skin -= evapHeat; evapHeatTotal += evapHeat;
    const drip = Math.max(0, waterSkin - P.SKIN_WATER_CAP);
    waterSkin -= drip; dripTotal += drip;

    rows.push({
      t, effort, wind, clothing, humid, requested: effort * P.STEP, dist,
      shivering, shiverHeat, fuelBefore, fuelAfter: fuel, fuel, Tcore, Tskin, cond, q,
      coreBefore, coreAfter: core, skinBefore, skinAfter: skin,
      met, conv, evapHeat,
      sec, evap, drip, waterBodyBefore, waterBodyAfter: waterBody,
      waterSkinBefore, waterSkinAfter: waterSkin,
      secTotal, evapTotal, dripTotal, evapHeatTotal,
      displacement: led.displacement, cap, fatigue,
    });
  }
  return {
    rows,
    state: {
      t: end, core, skin, waterBody, waterSkin, fuel, shivering, fatigue, led,
      evapTotal, dripTotal, secTotal, evapHeatTotal,
    },
  };
}

// ===========================================================================
// 场景：冷/热两条链 + 对照
// ===========================================================================
const COLD = [
  { from: 1, to: 30, env: -5, wind: true, clothing: false, humid: false, effort: P.WALK },
  { from: 31, to: 90, env: 30, wind: false, clothing: true, humid: false, effort: 0 },
];
const HOT = [
  { from: 1, to: 40, env: 34, wind: false, clothing: true, humid: true, effort: P.CLIMB },
  { from: 41, to: 70, env: 34, wind: false, clothing: true, humid: true, effort: 0 },
  { from: 71, to: 100, env: 34, wind: false, clothing: true, humid: true, effort: P.CLIMB },
];
// 对照：同样三段（1..40 爬 / 41..70 休 / 71..100 再试），只把环境温度降到 18
const COOL = HOT.map((p) => ({ ...p, env: 18 }));

if (import.meta.main) {
const dayPhase = { from: 1, to: 10, effort: 0.7, env: 30 };
const sweating = simulate({ dayMode: true, phases: [{ ...dayPhase, sweatWaterAvailable: 100 }] });
const noSweat = simulate({ dayMode: true, phases: [{ ...dayPhase, sweatWaterAvailable: 0 }] });
assert.ok(sweating.state.evapTotal > 0 && noSweat.state.evapTotal === 0);
assert.ok(sweating.rows.at(-1).Tcore < noSweat.rows.at(-1).Tcore, '日尺度蒸发使核心降温');

// ===========================================================================
// 红灯：先写断言（simulate / applyMove / emptyLedger 为函数声明，可提前调用）
// ===========================================================================
const cold = simulate({ phases: COLD });
const hot = simulate({ phases: HOT });
const hotVent = simulate({ phases: HOT, ventilation: true });
const cool = simulate({ phases: COOL });
// 不可执行：同样爬楼努力，但这一段被强制无法执行（cap=0）
const BLOCKED = [{ from: 1, to: 10, env: 34, wind: false, clothing: true, humid: true, effort: P.CLIMB, noGo: true }];
const hotBlocked = simulate({ phases: BLOCKED });

// 1. 动作账：同 id 重投不重复记位移，失败/不可执行不凭空增里程
let led = emptyLedger();
const ev = { id: 'climb-t1', effort: P.CLIMB, requested: P.CLIMB * P.STEP, cap: 1, feasible: true };
led = applyMove(led, ev);
const onceDist = led.displacement;
const replayed = applyMove(led, ev);
near(replayed.displacement, onceDist, '同 id 重投不重复记位移');
assert.equal(replayed.duplicate, true, '重投标 duplicate');
assert.equal(replayed.seen.length, 1, '同 id 只记一次');
const failed = applyMove(emptyLedger(), { ...ev, id: 'climb-fail', feasible: false, cap: 1 });
near(failed.displacement, 0, '不可执行 → 位移 0');
const unable = applyMove(emptyLedger(), { ...ev, id: 'climb-hot', cap: 0 });
near(unable.displacement, 0, 'cap=0 → 位移 0，不凭空增加里程');
console.log('[测试1] 动作账幂等 + 失败/不可执行不增位移：通过');

// 2. 双热池：内部输热等量增减、热只一次入账、逐步守恒、行间首尾相接
for (const run of [cold, hot, hotVent, cool, hotBlocked]) {
  for (const r of run.rows) {
    near(r.coreAfter, r.coreBefore + r.met - r.q, `t=${r.t} 核心池守恒`, 1e-9);
    near(r.skinAfter, r.skinBefore + r.q + r.conv - r.evapHeat, `t=${r.t} 皮肤池守恒`, 1e-9);
    near(r.evapHeat, P.LATENT * r.evap, `t=${r.t} 潜热只由蒸发带出`, 1e-9);
    near((r.waterBodyAfter + r.waterSkinAfter + r.evapTotal + r.dripTotal), P.WATER0, `t=${r.t} 水守恒`, 1e-9);
    near((r.coreAfter + r.skinAfter) - (r.coreBefore + r.skinBefore),
      r.met + r.conv - r.evapHeat, `t=${r.t} 总热守恒（内部转移相消）`, 1e-9);
    assert.ok(r.coreAfter >= 0 && r.skinAfter >= 0 && r.waterSkinAfter >= 0, `t=${r.t} 库存不为负`);
  }
  for (let i = 1; i < run.rows.length; i++) {
    near(run.rows[i].coreBefore, run.rows[i - 1].coreAfter, `t=${i + 1} 核心首尾相接`);
    near(run.rows[i].skinBefore, run.rows[i - 1].skinAfter, `t=${i + 1} 皮肤首尾相接`);
    near(run.rows[i].waterSkinBefore, run.rows[i - 1].waterSkinAfter, `t=${i + 1} 皮肤水首尾相接`);
  }
}
console.log('[测试2] 双热池等量增减 + 热只一次入账 + 逐步守恒 + 行间接续：通过');

// 3. 冷链：皮肤冷 → 抑制皮肤血流 + 发抖真消耗；进屋皮肤先暖、发抖滞后撤、核心回落
const coldEnd = cold.rows[29], houseIn = cold.rows[30], houseMid = cold.rows[60], houseEnd = cold.rows.at(-1);
assert.ok(coldEnd.Tskin < P.SHIVER_ON, '冷风里皮肤降到发抖阈值以下');
assert.ok(cold.rows.some((r) => r.shivering), '冷风里发抖开启');
assert.ok(coldEnd.fuel < P.FUEL0 - 1, '发抖真实消耗 fuel');
assert.ok(coldEnd.cond < P.BLOOD_COND, '冷皮肤抑制皮肤血流');
assert.ok(coldEnd.Tcore > P.T_CORE0, '冷链末核心因发抖略高于基线');
assert.ok(houseIn.Tskin < P.SHIVER_ON, '进屋当秒皮肤仍冷');
const lagTick = cold.rows.findIndex((r) => r.t >= 31 && r.Tskin > P.SHIVER_ON && r.shivering);
assert.ok(lagTick >= 0, '皮肤越过 SHIVER_ON 后发抖仍持续（撤去滞后）');
assert.ok(cold.rows.slice(lagTick + 1).some((r) => !r.shivering && r.Tskin > P.SHIVER_OFF), '皮肤越过 SHIVER_OFF 后按状态恢复（发抖撤）');
assert.ok(houseMid.Tskin > houseIn.Tskin && houseEnd.Tskin > houseMid.Tskin, '进屋后皮肤先暖');
assert.ok(houseEnd.Tcore < coldEnd.Tcore - 0.2, '核心随后回落到低于冷链峰值');
assert.ok(cold.rows.filter((r) => r.shivering).reduce((s, r) => s + r.shiverHeat, 0) > 0, '发抖产热进核心账');
console.log('[测试3] 冷链：皮肤血流抑制 + 发抖滞后/消耗 + 皮肤先暖核心后落：通过');

// 4. 通风/不通风：有风蒸发更快、潜热带走更多、核心温度更低
const hotStill = hot.rows.at(-1), ventEnd = hotVent.rows.at(-1);
const sumEvap = (run) => run.rows.reduce((s, r) => s + r.evap, 0);
assert.ok(sumEvap(hotVent) > sumEvap(hot) + 0.5, '通风蒸发量更高');
assert.ok(ventEnd.evapHeatTotal > hotStill.evapHeatTotal + 0.5, '通风带走潜热更多');
assert.ok(ventEnd.Tcore < hotStill.Tcore, '通风核心温度更低');
assert.ok(hot.rows.some((r) => r.drip > 0), '高湿闷热有汗液滴落（蒸发受限）');
console.log('[测试4] 通风/不通风对照（蒸发量/潜热/核心温度）：通过');

// 5. 汗液两段搬运：分泌与蒸发不双扣，蒸发带潜热、滴落只带水
const waterCheck = hot.rows.every((r) =>
  Math.abs(r.waterBodyAfter - r.waterBodyBefore + r.sec) < 1e-9
  && Math.abs(r.waterSkinAfter - r.waterSkinBefore - (r.sec - r.evap - r.drip)) < 1e-9);
assert.ok(waterCheck, '分泌 body→skin、蒸发/滴落 skin→环境 是两次独立搬运，不双扣');
assert.ok(hot.rows.some((r) => r.sec > 0 && r.evap > 0), '闷热中既分泌又蒸发');
console.log('[测试5] 汗液两段搬运 + 水守恒 + 分泌/蒸发不双扣：通过');

// 6. 限幅与失败：残余热/疲劳限位移，强制不可执行的尝试不增位移；停止后从残留状态继续
const coolDist = cool.rows.at(-1).displacement, hotDist = hot.rows.at(-1).displacement;
assert.ok(coolDist > hotDist + 1, '同等努力下过热环境位移被限幅');
near(hotBlocked.rows.at(-1).displacement, 0, '强制不可执行 → 位移 0，不凭空增加里程');
assert.ok(hotBlocked.rows.some((r) => r.requested > 0), '无法执行时仍有努力请求（不是没请求）');
for (let i = 1; i < hot.rows.length; i++) {
  near(hot.rows[i].coreBefore, hot.rows[i - 1].coreAfter, `t=${i + 1} 休息/再试从残留状态继续`);
  near(hot.rows[i].fuelBefore, hot.rows[i - 1].fuelAfter, `t=${i + 1} fuel 不重置`);
}
assert.ok(hot.rows.at(-1).displacement > hot.rows[69].displacement, '再次尝试仍有部分真实位移');
console.log('[测试6] 残余热/疲劳限幅 + 失败不增位移 + 停止后残留状态延续：通过');

// 7. 确定性：同输入重复跑结果逐字相同
const coldAgain = simulate({ phases: COLD });
assert.deepEqual(coldAgain.rows, cold.rows, '同输入重复跑逐字相同');
console.log('[测试7] 确定性（同输入重复跑逐字相同）：通过');
const noFuel = simulate({ phases: COLD, initialFuel: 0 });
assert.ok(noFuel.rows.every((row) => row.met === 0 && row.dist === 0),
  '燃料耗尽时没有动作产热、发抖产热或位移');

// ===========================================================================
// 输出：真运行读数（由逐秒状态算出，不是写死的曲线）
// ===========================================================================
console.log('\n--- 冷链：冷风走 t=1..30 → 进屋坐 t=31..90（按秒）---');
console.log('   t  阶段    Tskin  Tcore   cond  发抖  fuel   皮肤水  位移');
for (const t of [1, 15, 30, 31, 40, 60, 75, 90]) {
  const r = cold.rows[t - 1];
  const phase = t <= 30 ? '冷风走' : '进屋坐';
  console.log(`  ${String(t).padStart(3)} ${phase}  ${r.Tskin.toFixed(2).padStart(6)} ${r.Tcore.toFixed(2).padStart(6)}`
    + ` ${r.cond.toFixed(2).padStart(5)}  ${r.shivering ? '开' : '关'}  ${r.fuelAfter.toFixed(1).padStart(5)}`
    + ` ${r.waterSkinAfter.toFixed(2).padStart(7)} ${r.displacement.toFixed(1).padStart(5)}`);
}

console.log('\n--- 热链：闷热爬楼 t=1..40 → 休息 t=41..70 → 再试 t=71..100（按秒）---');
console.log('   t  阶段    Tcore  皮肤水  分泌  蒸发  滴落  潜热  位移');
for (const t of [1, 20, 40, 41, 55, 70, 71, 85, 100]) {
  const r = hot.rows[t - 1];
  const phase = t <= 40 ? '爬楼' : t <= 70 ? '休息' : '再试';
  console.log(`  ${String(t).padStart(3)} ${phase}  ${r.Tcore.toFixed(2).padStart(6)} ${r.waterSkinAfter.toFixed(2).padStart(7)}`
    + ` ${r.sec.toFixed(2).padStart(5)} ${r.evap.toFixed(2).padStart(5)} ${r.drip.toFixed(2).padStart(5)}`
    + ` ${r.evapHeat.toFixed(2).padStart(5)} ${r.displacement.toFixed(1).padStart(5)}`);
}

console.log('\n--- 对照汇总 ---');
console.log(`冷链：冷末皮肤 ${cold.rows[29].Tskin.toFixed(2)}°C，进屋末 ${cold.rows.at(-1).Tskin.toFixed(2)}°C；核心 ${cold.rows[29].Tcore.toFixed(2)}→${cold.rows.at(-1).Tcore.toFixed(2)}°C，fuel ${P.FUEL0}→${cold.rows.at(-1).fuelAfter.toFixed(1)}`);
console.log(`通风：蒸发 ${sumEvap(hotVent).toFixed(1)} vs 不通风 ${sumEvap(hot).toFixed(1)}；核心末 ${hotVent.rows.at(-1).Tcore.toFixed(2)} vs ${hot.rows.at(-1).Tcore.toFixed(2)}°C`);
console.log(`限幅：凉环境位移 ${cool.rows.at(-1).displacement.toFixed(1)} vs 闷热 ${hot.rows.at(-1).displacement.toFixed(1)}；强制不可执行位移 ${hotBlocked.rows.at(-1).displacement.toFixed(1)}`);
console.log('所有系数与读数为合成设计示例，无运行时/临床含义。');
}
