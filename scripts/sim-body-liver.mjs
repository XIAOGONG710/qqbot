// 独立肝肾碳氮分流模拟：复用消化的新增吸收蛋白构造游离氨基酸碳氮当量（显式假设）；
// 组织保留 / 肝脱氨 / 循环余量三分流；乳酸从肌糖原结余转出（肌肉产乳酸不依赖肝，断肝照产）；
// 肝回收乳酸与氨基酸碳产糖，入血/储存/氧化互斥，转化费走独立能量余额；
// 尿素氮经 sim-body-renal-ledger 真跑「肝→产尿→部分/完整确认排尿」，唯一一套肾账闭合。
// TDD：断言先于实现写好。合同见 docs/ai拟人化/身体框架/能量储备/02-运作规格.md 第十一节。
// 数字全是【设计推演】显式比例，明确非生理、非临床；不接运行时、不读真实资料、不改消化脚本。
// 跑法：node scripts/sim-body-liver.mjs
import assert from 'node:assert/strict';
import { run as runDigestion, BASE_EVENTS, near as nearDig } from './sim-body-digestion.mjs';
import {
  run as runRenal, applyEvent, validate, near as nearRenal, START,
} from './sim-body-renal-ledger.mjs';

const DURATION = 300;
const ACTIVITY_WINDOWS = [[80, 110]]; // 活动分钟；其余休息
const activityAt = (t) => (ACTIVITY_WINDOWS.some(([a, b]) => t >= a && t < b) ? 1 : 0);
const near = nearDig; // 1e-6：碳/氮/能量浮点累计容差；肾账自身用 nearRenal 的 1e-9

// 显式 toy 系数（量纲自洽，非生理值）
export const P = Object.freeze({
  AA_C_PER_PROTEIN_G: 0.4,   // g 碳 / g 吸收蛋白
  AA_N_PER_PROTEIN_G: 0.2,   // g 氮 / g 吸收蛋白
  TISSUE_SHARE: 0.5,         // 组织保留份额
  LIVER_SHARE: 0.3,          // 肝分流份额（脱氨碳骨架 + 尿素前体氮）
  SURPLUS_SHARE: 0.2,        // 循环游离余量份额（只进不出）
  LACTATE_RATE_C: 0.5,       // g 碳/min，活动分钟从肌糖原结余转出
  LAC_TO_GLC: 0.6,           // 乳酸碳 → 葡萄糖碳
  LAC_TO_OX: 0.2,            // 乳酸碳 → 直接氧化（与上互斥）
  AA_TO_GLC: 0.5,            // 氨基酸碳骨架 → 葡萄糖碳
  GLC_C_PER_G: 0.4,          // g 碳 / g 葡萄糖当量
  BLOOD_SHARE: 0.5,          // 葡萄糖碳入血
  STORE_SHARE: 0.3,          // 葡萄糖碳储存
  OX_SHARE: 0.2,             // 葡萄糖碳氧化出账
  OX_ENERGY_PER_LAC_C: 2,    // kcal / g 直接氧化乳酸碳
  GLC_COST_PER_G: 0.5,       // kcal / g 产糖转化费
  MUSCLE_C0: 120,            // g 碳当量：肌糖原结余起点【设计】
  ENERGY0: 200,              // kcal：独立能量余额起点【设计】。脂肪氧化供能已从血糖模型接进来（fatEnergyInPerMin），
                             // 真修后不再靠大存量撑着；若 200 仍被花成负数，说明接的入账不够，回去调脂肪氧化参数，不调这里。
  REABSORB_N_SHARE: 0.2,     // 肾回吸氮份额（内部转移，非新增）
  VOID_FRACTION: 0.5,        // 部分确认排尿比例
});

// ===========================================================================
// 红灯：断言先于实现写好（simulate 为提升的函数声明，红灯段可先行调用）
// ===========================================================================
if (import.meta.main) {
const digest = runDigestion({ events: BASE_EVENTS, until: DURATION });
const main = simulate({ flows: digest.flows });

// 测试 1：真实消化流水逐分钟碳守恒（肌糖原结余在账）+ 氮只做分流恒等
assert.equal(main.rows.length, DURATION, `须产出 t=1..${DURATION}`);
for (let t = 1; t <= DURATION; t++) {
  const r = main.rows[t - 1];
  const flow = digest.flows[t - 1];
  assert.equal(r.t, t, `t=${t} 行时刻错位`);
  near(r.cIn, flow.absorb.protein * P.AA_C_PER_PROTEIN_G, `t=${t} 碳=吸收蛋白×比例`);
  near(r.nIn, flow.absorb.protein * P.AA_N_PER_PROTEIN_G, `t=${t} 氮=吸收蛋白×比例`);
  near(r.muscleBefore - r.muscleGlycogenC, r.lactateMade, `t=${t} 肌糖原减少=乳酸产出`);
  near(r.dCarbon, r.cIn, `t=${t} 逐分钟碳守恒（含肌糖原结余，乳酸非外部摄入）`);
  near(r.tissueN + r.precursorN + r.surplusN, r.nIn, `t=${t} 氮分流恒等`);
  for (const [k, v] of Object.entries({ ...r.pools, aaCircN: r.aaCircN })) {
    assert.ok(v >= -1e-6, `t=${t} ${k} 不得为负：${v}`);
  }
}
near(main.totals.cIn, digest.state.absorbed.protein * P.AA_C_PER_PROTEIN_G, '累计碳=消化累计吸收蛋白×比例');
near(main.totals.nIn, digest.state.absorbed.protein * P.AA_N_PER_PROTEIN_G, '累计氮=消化累计吸收蛋白×比例');
assert.ok(main.totals.lactateMade > 0, '主场须有乳酸产出');
assert.ok(main.totals.glucoseC > 0, '主场须有肝产糖');
near(main.state.muscleGlycogenC, P.MUSCLE_C0 - main.totals.lactateMade, '肌糖原结余=起点−乳酸产出');
console.log('[测试1] 真实流水逐分钟碳守恒（含肌糖原结余）+ 氮分流恒等：通过');

// 测试 2：肝三分流 0.5/0.3/0.2；乳酸产糖与氧化互斥；独立能量只由互斥氧化收益减转化费
assert.ok(main.totals.bloodC > 0 && main.totals.storeC > 0 && main.totals.oxidizedGlc > 0, '三分流均须为正');
near(main.totals.bloodC / main.totals.glucoseC, P.BLOOD_SHARE, '入血份额');
near(main.totals.storeC / main.totals.glucoseC, P.STORE_SHARE, '储存份额');
near(main.totals.oxidizedGlc / main.totals.glucoseC, P.OX_SHARE, '氧化份额');
for (const r of main.rows) {
  const availableLac = r.lactatePoolBefore + r.lactateMade;
  if (availableLac <= 0) continue;
  near(r.lacToGlc / availableLac, P.LAC_TO_GLC, `t=${r.t} 乳酸产糖份额`);
  near(r.lacToOx / availableLac, P.LAC_TO_OX, `t=${r.t} 乳酸直接氧化份额`);
  near((r.lacToGlc + r.lacToOx) / availableLac, P.LAC_TO_GLC + P.LAC_TO_OX,
    `t=${r.t} 产糖与氧化是不相交的两份，同份乳酸不走两条`);
}
const fatEnergyIn = 0.45; // kcal/min，自测注入的每分钟脂肪氧化供能（0.05 g/min × 9 kcal/g）
const fatFed = simulate({ flows: digest.flows, fatEnergyInPerMin: fatEnergyIn });
const expectedEnergyDelta = fatFed.rows.reduce(
  (a, r) => a + r.lacToOx * P.OX_ENERGY_PER_LAC_C - r.glucoseG * P.GLC_COST_PER_G + fatEnergyIn, 0
);
near(fatFed.state.energyReserve - P.ENERGY0, expectedEnergyDelta, '能量增量=互斥乳酸氧化收益−产糖转化费+脂肪氧化供能');
assert.ok(fatFed.state.energyReserve > main.state.energyReserve, '脂肪供能抬高独立能量余额');
assert.ok(main.state.energyReserve >= 0, '能量余额非负');
near(main.totals.lacToGlc + main.totals.lacToOx + main.state.lactateCarbon,
  main.totals.lactateMade, '乳酸去向守恒：产糖+氧化+留池=产出');
console.log('[测试2] 肝三分流 + 互斥氧化 + 独立能量：通过');

// 测试 3：真肾账本——肝→产尿→部分/完整排尿；尿素与膳食氮在唯一一套账闭合
validate(main.renal);
nearRenal(main.renal.available.water, START.water, '肾账水未被本场景改动');
nearRenal(main.renal.available.salt, START.salt, '肾账盐未被本场景改动');
nearRenal(
  START.ureaNitrogen + main.totals.precursorN,
  main.renal.available.ureaNitrogen + main.renal.bladder.nitrogen + main.renal.external.void.nitrogen,
  '尿素总账闭合'
);
nearRenal(
  main.totals.nIn,
  main.renal.tissue.nitrogen
    + (main.renal.available.nitrogen - START.nitrogen)
    + main.renal.gi.nitrogen
    + main.renal.bladder.nitrogen
    + main.renal.external.void.nitrogen,
  '膳食氮总账闭合（游离余量不重复计）'
);
// 镜像只核对、不另建账：游离余量氮 = 肾账可用非尿素氮相对基线的增量
near(
  main.state.aaCirculating.n,
  main.renal.available.nitrogen - main.renal.available.ureaNitrogen - (START.nitrogen - START.ureaNitrogen),
  '游离余量氮镜像=肾账非尿素氮增量'
);
// 重吸收不是新增：外部膳食氮只按 meal 记一次
nearRenal(main.renal.external.meal.nitrogen, main.totals.nIn, '外部膳食氮只记一次，回吸不新增');
console.log('[测试3] 真肾账本 + 尿素/膳食氮唯一账闭合：通过');

// 测试 4：断肝对照——肌糖原仍转乳酸，但无脱氨/产糖/能量，乳酸累积
const noLiver = simulate({ flows: digest.flows, connectLiver: false, connectVoid: false });
near(noLiver.totals.lactateMade, main.totals.lactateMade, '断肝仍产乳酸（同一流水、同一活动窗口）');
near(noLiver.totals.glucoseC, 0, '断肝无产糖');
near(noLiver.totals.precursorN, 0, '断肝无新尿素前体');
near(noLiver.state.lactateCarbon, noLiver.totals.lactateMade, '断肝乳酸只进不出，全部留池');
assert.ok(noLiver.state.lactateCarbon > main.state.lactateCarbon, '断肝乳酸池高于主场（肝回收被切断）');
near(noLiver.state.energyReserve, P.ENERGY0, '断肝能量余额不动');
near(noLiver.state.muscleGlycogenC, P.MUSCLE_C0 - noLiver.totals.lactateMade, '断肝肌糖原结余照减');
validate(noLiver.renal);
nearRenal(
  noLiver.totals.nIn,
  noLiver.renal.tissue.nitrogen
    + (noLiver.renal.available.nitrogen - START.nitrogen)
    + noLiver.renal.gi.nitrogen
    + noLiver.renal.bladder.nitrogen
    + noLiver.renal.external.void.nitrogen,
  '断肝膳食氮仍闭合'
);
console.log('[测试4] 断肝仍产乳酸、无产糖/无新尿素、乳酸累积、氮闭合：通过');

// 测试 5：无排尿对照——膀胱持有尿素，外部排尿为零，两本总账仍闭合
const noVoid = simulate({ flows: digest.flows, connectVoid: false });
nearRenal(noVoid.renal.external.void.nitrogen, 0, '无排尿外部排尿氮为零');
assert.ok(noVoid.renal.bladder.nitrogen > 0, '无排尿膀胱持有尿素氮');
nearRenal(
  START.ureaNitrogen + noVoid.totals.precursorN,
  noVoid.renal.available.ureaNitrogen + noVoid.renal.bladder.nitrogen + noVoid.renal.external.void.nitrogen,
  '无排尿尿素总账闭合'
);
nearRenal(
  noVoid.totals.nIn,
  noVoid.renal.tissue.nitrogen
    + (noVoid.renal.available.nitrogen - START.nitrogen)
    + noVoid.renal.gi.nitrogen
    + noVoid.renal.bladder.nitrogen
    + noVoid.renal.external.void.nitrogen,
  '无排尿膳食氮总账闭合'
);
validate(noVoid.renal);
console.log('[测试5] 无排尿对照：通过');

// 测试 6：重复排尿去重——同 id 幂等、不同 id 排空；两次合计=一次全排；能量不重算
const partialEvent = main.events.find((e) => e.id === 'void-partial');
const fullEvent = main.events.find((e) => e.id === 'void-full');
assert.ok(partialEvent && fullEvent, '主场须含部分/完整排尿事件');
const partial = applyEvent(noVoid.renal, partialEvent);
const replaySame = applyEvent(partial, partialEvent);
assert.equal(replaySame, partial, '同 id 重投幂等');
const voidRest = applyEvent(partial, fullEvent);
const voidDirect = applyEvent(noVoid.renal, fullEvent);
nearRenal(voidRest.external.void.nitrogen, voidDirect.external.void.nitrogen, '两次排尿合计=一次全排');
nearRenal(voidRest.bladder.nitrogen, 0, '第二次不同 id 排空余量');
near(main.state.energyReserve, noVoid.state.energyReserve, '排尿不改能量：收益/转化费不重算');
validate(voidRest);
console.log('[测试6] 重复排尿去重：通过');

// ---------------------------------------------------------------------------
// 输出：真实运行读数（由流水算出，不是写死曲线）
// ---------------------------------------------------------------------------
console.log('\n--- 主场：真实消化流水 → 碳氮分流 → 肝产糖 → 肾账排尿 ---');
console.log(`  吸收蛋白 ${digest.state.absorbed.protein.toFixed(3)} g → 碳 ${main.totals.cIn.toFixed(3)} gC / 氮 ${main.totals.nIn.toFixed(3)} gN`);
console.log(`  组织保留 碳 ${main.totals.tissueC.toFixed(3)} / 氮 ${main.totals.tissueN.toFixed(3)}；肝脱氨前体氮 ${main.totals.precursorN.toFixed(3)}`);
console.log(`  循环游离余量 碳 ${main.state.aaCirculating.c.toFixed(3)} / 氮 ${main.state.aaCirculating.n.toFixed(3)}`);
console.log(`  乳酸产出 ${main.totals.lactateMade.toFixed(3)} gC（肌糖原结余 ${P.MUSCLE_C0} → ${main.state.muscleGlycogenC.toFixed(3)}）；乳酸池余 ${main.state.lactateCarbon.toFixed(3)}`);
console.log(`  肝产糖碳 ${main.totals.glucoseC.toFixed(3)} gC = ${main.totals.glucoseG.toFixed(3)} g 葡萄糖（乳酸 ${main.totals.lacToGlc.toFixed(3)} + 氨基酸碳 ${main.totals.aaToGlc.toFixed(3)}）`);
console.log(`    └ 去向 入血 ${main.totals.bloodC.toFixed(3)} / 储存 ${main.totals.storeC.toFixed(3)} / 氧化 ${main.totals.oxidizedGlc.toFixed(3)} gC（0.5/0.3/0.2）；乳酸直接氧化 ${main.totals.lacToOx.toFixed(3)} gC`);
console.log(`  独立能量 ${P.ENERGY0} → ${main.state.energyReserve.toFixed(3)} kcal（Δ ${main.totals.dEnergy.toFixed(3)}）`);

console.log('\n--- 守恒残差（验算容差 1e-6；肾账 1e-9）---');
const carbonResidual = main.rows.reduce((a, r) => Math.max(a, Math.abs(r.dCarbon - r.cIn)), 0);
const ureaLhs = START.ureaNitrogen + main.totals.precursorN;
const ureaRhs = main.renal.available.ureaNitrogen + main.renal.bladder.nitrogen + main.renal.external.void.nitrogen;
const dietLhs = main.totals.nIn;
const dietRhs = main.renal.tissue.nitrogen + (main.renal.available.nitrogen - START.nitrogen)
  + main.renal.gi.nitrogen + main.renal.bladder.nitrogen + main.renal.external.void.nitrogen;
console.log(`  逐分钟碳（含肌糖原结余）最大残差 ${carbonResidual.toExponential(2)}`);
console.log(`  尿素总账 ${ureaLhs.toFixed(3)} = ${ureaRhs.toFixed(3)}  残差 ${(ureaLhs - ureaRhs).toExponential(2)}`);
console.log(`  膳食氮总账 ${dietLhs.toFixed(3)} = ${dietRhs.toFixed(3)}  残差 ${(dietLhs - dietRhs).toExponential(2)}`);

console.log('\n--- 肾账本事件流（唯一一套氮账，重吸收只在内部回流）---');
for (const e of main.events) {
  console.log(`  ${e.id.padEnd(14)} ${e.kind.padEnd(12)} ${e.nitrogen !== undefined ? `氮 ${e.nitrogen.toFixed(3)}` : ''}`);
}
console.log(`  肾 validate() 通过；膀胱余氮 ${main.renal.bladder.nitrogen.toFixed(3)}，外部排尿氮 ${main.renal.external.void.nitrogen.toFixed(3)}`);

console.log('\n--- 对照（同一消化流水）---');
const line = (name, s) => console.log(
  `  ${name.padEnd(8)} 乳酸产 ${s.totals.lactateMade.toFixed(3)}  池余 ${s.state.lactateCarbon.toFixed(3)}`
  + `  产糖 ${s.totals.glucoseC.toFixed(3)}  能量 ${s.state.energyReserve.toFixed(3)}`
  + `  前体N ${s.totals.precursorN.toFixed(3)}  膀胱N ${s.renal.bladder.nitrogen.toFixed(3)}`
  + `  排尿N ${s.renal.external.void.nitrogen.toFixed(3)}`
);
line('主场', main);
line('断肝', noLiver);
line('无排尿', noVoid);

console.log('\n--- 说明 ---');
console.log('  乳酸来自肌糖原结余，断肝仍产但不被肝回收；前体氮与游离余量只在肾账各计一次；');
console.log('  kidney.reabsorb 是滤液内部回流不是新增；肌糖原结余计入整体碳守恒；数字为 toy 设计值、非生理非临床。');

}

// ===========================================================================
// 绿灯：实现（函数声明提升，红灯段可先行调用）
// ===========================================================================
export function newState() {
  return {
    tissueC: 0,
    aaCirculating: { c: 0, n: 0 },
    muscleGlycogenC: P.MUSCLE_C0,
    lactateCarbon: 0,
    aaCarbonPool: 0,
    glucoseBloodC: 0,
    glucoseStoreC: 0,
    oxidizedCarbon: 0,
    energyReserve: P.ENERGY0,
  };
}

// 碳池快照：肌糖原结余在账，乳酸不是外部输入；用于逐分钟碳守恒
function pools(s) {
  return {
    muscle: s.muscleGlycogenC,
    tissue: s.tissueC,
    aaCircC: s.aaCirculating.c,
    aaPool: s.aaCarbonPool,
    lactate: s.lactateCarbon,
    blood: s.glucoseBloodC,
    store: s.glucoseStoreC,
    oxidized: s.oxidizedCarbon,
  };
}

export function newTotals() {
  return {
    cIn: 0, nIn: 0, tissueC: 0, tissueN: 0, precursorN: 0, surplusC: 0, surplusN: 0,
    lactateMade: 0, aaToGlc: 0, lacToGlc: 0, lacToOx: 0, glucoseC: 0, glucoseG: 0,
    bloodC: 0, storeC: 0, oxidizedGlc: 0, dEnergy: 0,
  };
}

function simulate({ flows, activity = activityAt, connectLiver = true, connectVoid = true, fatEnergyInPerMin = 0 } = {}) {
  assert.ok(Array.isArray(flows) && flows.length > 0, '须传入消化流水');
  assert.ok(Number.isFinite(fatEnergyInPerMin) && fatEnergyInPerMin >= 0, '脂肪供能输入须为有限非负数');
  const st = newState();
  const rows = [];
  const totals = newTotals();
  for (let t = 1; t <= flows.length; t++) {
    rows.push(advance(st, flows[t - 1], t, activity, connectLiver, totals, { fatEnergyInPerMin }));
  }
  const events = renalEvents(totals, connectLiver, connectVoid);
  const renal = runRenal(events);
  return { state: st, rows, totals, events, renal };
}

export function advance(st, flow, t, activity, connectLiver, totals, { exportGlucose = false, fatEnergyInPerMin = 0 } = {}) {
  assert.equal(flow.t, t, `流水时刻错位：${flow.t} vs ${t}`);
  const before = pools(st);
  const cIn = flow.absorb.protein * P.AA_C_PER_PROTEIN_G;
  const nIn = flow.absorb.protein * P.AA_N_PER_PROTEIN_G;
  assert.ok(Number.isFinite(cIn) && cIn >= 0 && Number.isFinite(nIn) && nIn >= 0,
    `t=${t} 吸收碳氮当量须为有限非负数`);

  // 三分流：组织保留 / 肝分流 / 循环余量。断肝时肝那份退回循环余量。
  const tissueC = cIn * P.TISSUE_SHARE;
  const tissueN = nIn * P.TISSUE_SHARE;
  const liverShareC = connectLiver ? P.LIVER_SHARE : 0;
  const liverShareN = connectLiver ? P.LIVER_SHARE : 0;
  const surplusShare = connectLiver ? P.SURPLUS_SHARE : P.SURPLUS_SHARE + P.LIVER_SHARE;
  const aaPoolIn = cIn * liverShareC;
  const precursorN = nIn * liverShareN;
  const surplusC = cIn * surplusShare;
  const surplusN = nIn * surplusShare;
  near(tissueC + aaPoolIn + surplusC, cIn, `t=${t} 碳分流恒等`);
  near(tissueN + precursorN + surplusN, nIn, `t=${t} 氮分流恒等`);
  st.tissueC += tissueC;
  st.aaCirculating.c += surplusC;
  st.aaCirculating.n += surplusN;

  // 乳酸：活动分钟从肌糖原结余转出。肌肉产乳酸与肝无关，断肝也照转。
  const lactateMade = Math.min(st.muscleGlycogenC, P.LACTATE_RATE_C * Math.min(1, activity(t)));
  st.muscleGlycogenC -= lactateMade;
  st.lactateCarbon += lactateMade;

  // 肝回收：乳酸和氨基酸碳产糖；同一份乳酸只有产糖/直接氧化/留池三种互斥去向。
  let aaToGlc = 0, lacToGlc = 0, lacToOx = 0, glucoseC = 0, glucoseG = 0;
  let bloodC = 0, storeC = 0, oxidizedGlc = 0, dEnergy = 0;
  if (connectLiver) {
    st.aaCarbonPool += aaPoolIn;
    aaToGlc = st.aaCarbonPool * P.AA_TO_GLC;
    st.aaCarbonPool -= aaToGlc;

    lacToGlc = st.lactateCarbon * P.LAC_TO_GLC;
    lacToOx = st.lactateCarbon * P.LAC_TO_OX;
    st.lactateCarbon -= lacToGlc + lacToOx;
    // 同一份乳酸只会走产糖或直接氧化之一：两份是互斥的不相交份额，合计正好是消耗的池量。
    near(lacToGlc + lacToOx, before.lactate + lactateMade - st.lactateCarbon, `t=${t} 乳酸去向`);
    near(lacToGlc, (before.lactate + lactateMade) * P.LAC_TO_GLC, `t=${t} 乳酸产糖份额`);
    near(lacToOx, (before.lactate + lactateMade) * P.LAC_TO_OX, `t=${t} 乳酸氧化份额`);

    glucoseC = lacToGlc + aaToGlc;
    glucoseG = glucoseC / P.GLC_C_PER_G;
    bloodC = glucoseC * P.BLOOD_SHARE;
    storeC = glucoseC * P.STORE_SHARE;
    oxidizedGlc = glucoseC * P.OX_SHARE;
    if (!exportGlucose) {
      st.glucoseBloodC += bloodC;
      st.glucoseStoreC += storeC;
    }
    st.oxidizedCarbon += lacToOx + oxidizedGlc;

    // 产糖那份乳酸绝不再次计能量；只有互斥的 lacToOx 出能量，转化费按产糖克数支出。
    // 转化费的真实供能底子是脂肪氧化：上一分钟血糖模型算出的 fatEnergyInPerMin 在这里入账（缺省 0，行为不变）。
    dEnergy = lacToOx * P.OX_ENERGY_PER_LAC_C - glucoseG * P.GLC_COST_PER_G + fatEnergyInPerMin;
    st.energyReserve += dEnergy;
    assert.ok(st.energyReserve >= -1e-6, `t=${t} 独立能量余额为负：${st.energyReserve}`);
  }

  // 碳守恒：外部碳只有膳食 cIn；肌糖原结余在账，乳酸是内部转移而非外部摄入。
  const after = pools(st);
  const dCarbon = Object.keys(after).reduce((a, k) => a + (after[k] - before[k]), 0);
  const exportedC = exportGlucose ? bloodC + storeC : 0;
  near(dCarbon + exportedC, cIn, `t=${t} 逐分钟碳守恒（含肌糖原结余）`);

  totals.cIn += cIn;
  totals.nIn += nIn;
  totals.tissueC += tissueC;
  totals.tissueN += tissueN;
  totals.precursorN += precursorN;
  totals.surplusC += surplusC;
  totals.surplusN += surplusN;
  totals.lactateMade += lactateMade;
  totals.aaToGlc += aaToGlc;
  totals.lacToGlc += lacToGlc;
  totals.lacToOx += lacToOx;
  totals.glucoseC += glucoseC;
  totals.glucoseG += glucoseG;
  totals.bloodC += bloodC;
  totals.storeC += storeC;
  totals.oxidizedGlc += oxidizedGlc;
  totals.dEnergy += dEnergy;

  return {
    t, cIn, nIn, tissueN, precursorN, surplusN,
    lactateMade, aaToGlc, lacToGlc, lacToOx, glucoseC, glucoseG,
    bloodC, storeC, oxidizedGlc, dEnergy, exportedC,
    muscleBefore: before.muscle, muscleGlycogenC: st.muscleGlycogenC,
    lactatePoolBefore: before.lactate,
    aaCircN: st.aaCirculating.n, pools: after, dCarbon,
    cum: { ...totals },
  };
}

// 唯一一套肾账的输入事件：前体氮/游离余量只在这里各计一次，不复制肾模型。
function renalEvents(totals, connectLiver, connectVoid) {
  const N = totals.nIn;
  const events = [
    { id: 'liver-meal', kind: 'meal', nitrogen: N },
    { id: 'liver-absorb', kind: 'absorb', nitrogen: N },
    { id: 'liver-tissue', kind: 'tissueRetain', nitrogen: totals.tissueN },
  ];
  if (connectLiver && totals.precursorN > 0) {
    const reabsorbN = totals.precursorN * P.REABSORB_N_SHARE;
    events.push({ id: 'liver-urea', kind: 'liver', nitrogen: totals.precursorN });
    events.push({
      id: 'liver-kidney',
      kind: 'kidney',
      filter: { water: 0, salt: 0, nitrogen: totals.precursorN },
      reabsorb: { water: 0, salt: 0, nitrogen: reabsorbN }, // 内部回流，非新增氮
      alkali: { filtered: 0, reabsorbed: 0 },
    });
    if (connectVoid) {
      events.push({ id: 'void-partial', kind: 'void', fraction: P.VOID_FRACTION });
      events.push({ id: 'void-full', kind: 'void', fraction: 1 });
    }
  }
  return events;
}
