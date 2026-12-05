// 吸收联动独立模拟：把消化系统每分钟「已吸收」的水/碳水真正喂给泌尿水盐与 toy 血糖池。
// 不是并行样例：下游的输入逐分钟来自上游消化流水，同一分钟只投递一次（收据去重）。
// TDD：先写断言（红灯），再填实现（绿灯）。不接运行时、不读真实资料、不做生理校准。
// 设计合同见 docs/ai拟人化/身体框架/消化系统/02-运作规格.md 第十三节。
import assert from 'node:assert/strict';
import {
  run,
  BASE_EVENTS,
  near,
  TOL as DIG_TOL,
} from './sim-body-digestion.mjs';
import {
  simulate,
  W0,
  STEPS as WS_STEPS,
  TOL as WS_TOL,
} from './sim-body-watersalt.mjs';

const DURATION = WS_STEPS; // 120，与泌尿子系统分钟数对齐
const TOL = Math.max(DIG_TOL, WS_TOL);
const CARB_TO_GLUCOSE = 1; // 显式 toy：1 g 吸收碳水 -> 1 g 葡萄糖当量
const UPTAKE_RATE = 0.05; // toy 摄取比例，非生理参数
const STREAMS = { WATER: 'digest.w', CARB: 'digest.carb' };

const deep = (x) => JSON.parse(JSON.stringify(x));
const absorbSum = (flows, k) => flows.reduce((a, f) => a + f.absorb[k], 0);
const peakT = (arr) => arr.reduce((bi, v, i, a) => (v > a[bi] ? i : bi), 0) + 1;

// ===========================================================================
// 红灯：断言先于实现写好。跑 node scripts/sim-body-absorption.mjs 应先失败。
// ===========================================================================
const digest = run({ events: BASE_EVENTS, until: DURATION });
const ledger = newLedger();
const glucose = newGlucose();
deliverAll(ledger, glucose, digest.flows);
const ws = simulate({ absorbStream: ledger.delivered.w, mealSalt: 0 });

// ---- 测试 1：真实联动，每分钟恰好喂一次 ----
assert.ok(absorbSum(digest.flows, 'w') > 0, '上游确有水吸收');
assert.ok(absorbSum(digest.flows, 'carb') > 0, '上游确有碳水吸收');
for (let t = 1; t <= DURATION; t++) {
  near(ledger.delivered.w[t - 1], digest.flows[t - 1].absorb.w, `t=${t} 水恰好喂一次`);
  near(ledger.delivered.carb[t - 1], digest.flows[t - 1].absorb.carb, `t=${t} 碳水恰好喂一次`);
}
near(ledger.delivered.w.reduce((a, b) => a + b, 0), digest.state.absorbed.w, '上游放出的水全部进入收据');
near(ws.streamWaterTotal, digest.state.absorbed.w, '下游收到的水等于上游放出的水');
assert.equal(ws.drinkWater, 0, '吸收流路径跳过自身饮水');
assert.equal(ws.mealWater, 0, '吸收流路径跳过自身餐水');
assert.equal(ws.rows.at(-1).giWater, 0, '吸收流路径胃肠为空（无自身胃肠吸收）');
console.log('[测试1] 真实联动：每分钟消化吸收量恰好喂下游一次：通过');

// ---- 测试 2：重复原始餐 + 重复投递 ----
const dupDigest = run({
  events: [
    ...BASE_EVENTS,
    { ...BASE_EVENTS[0], id: 'mealA' }, // 同 id 重复进餐
    { ...BASE_EVENTS[2], id: 'poop' }, // 同 id 重复排便
  ],
  until: DURATION,
});
near(dupDigest.state.absorbed.w, digest.state.absorbed.w, '重复餐不增加上游水吸收');
near(dupDigest.state.absorbed.carb, digest.state.absorbed.carb, '重复餐不增加上游碳水吸收');
const dupLedger = newLedger();
const dupGlucose = newGlucose();
deliverAll(dupLedger, dupGlucose, dupDigest.flows);
near(dupGlucose.carbIn, glucose.carbIn, '重复餐不增加下游碳水');
near(simulate({ absorbStream: dupLedger.delivered.w, mealSalt: 0 }).streamWaterTotal, ws.streamWaterTotal, '重复餐不增加下游水');

const keyT = 30;
const beforeW = dupLedger.delivered.w[keyT - 1];
const beforeCarb = dupGlucose.carbIn;
const same = deliver(dupLedger, STREAMS.WATER, keyT, dupDigest.flows[keyT - 1].absorb.w);
assert.ok(same.ok && same.duplicate && !same.rejected, '同载荷重复投递为 no-op');
near(dupLedger.delivered.w[keyT - 1], beforeW, 'no-op 不改下游水量');
const conflict = deliver(dupLedger, STREAMS.WATER, keyT, beforeW + 1);
assert.ok(!conflict.ok && conflict.rejected, '冲突重复投递被拒绝');
near(dupLedger.delivered.w[keyT - 1], beforeW, '拒绝的投递不改下游水量');
near(dupGlucose.carbIn, beforeCarb, '重复投递不改血糖进项');
console.log('[测试2] 重复原始餐与重复投递（no-op / 冲突拒绝）：通过');

// ---- 测试 3：检查点/重放不重复 ----
const CP = 60;
const digestiveCheckpoint = run({ events: BASE_EVENTS, until: CP });
const restoredDigest = run({ events: BASE_EVENTS, from: deep(digestiveCheckpoint.state), until: DURATION });
const resumedFlows = [...digestiveCheckpoint.flows, ...restoredDigest.flows];
assert.deepEqual(resumedFlows, digest.flows, '从消化检查点恢复的吸收流水逐点一致');
const cpLedger = newLedger();
const cpGlucose = newGlucose();
deliverAll(cpLedger, cpGlucose, digestiveCheckpoint.flows);
const resumedLedger = restoreLedger(serializeLedger(cpLedger));
const resumedGlucose = deep(cpGlucose);
deliverAll(resumedLedger, resumedGlucose, resumedFlows, CP + 1, DURATION);
assert.deepEqual(resumedLedger.delivered, ledger.delivered, '续跑下游水量逐点一致');
assert.deepEqual(resumedGlucose, glucose, '续跑血糖池逐点一致');
assert.deepEqual([...resumedLedger.receipts.keys()].sort(), [...ledger.receipts.keys()].sort(), '收据集合一致');
const replay = deliver(resumedLedger, STREAMS.CARB, 30, digest.flows[29].absorb.carb);
assert.ok(replay.ok && replay.duplicate, '恢复后重投旧分钟为 no-op');
assert.deepEqual(resumedLedger.delivered, ledger.delivered, '重投不改账');
assert.deepEqual(simulate({ absorbStream: resumedLedger.delivered.w, mealSalt: 0 }), ws, '按恢复后的吸收流水重算水盐逐点一致');
const beforeReplay = serializeLedger(resumedLedger);
const conflictingFlows = deep(resumedFlows);
conflictingFlows[29].absorb.protein += 1;
assert.throws(() => deliverAll(resumedLedger, resumedGlucose, conflictingFlows, 30, 30), /吸收载荷冲突/);
assert.equal(serializeLedger(resumedLedger), beforeReplay, '营养冲突时水和碳水收据均不改变');
assert.deepEqual(resumedGlucose, glucose, '营养冲突时下游余额不改变');
console.log('[测试3] 检查点/重放：收据不重复、轨迹一致：通过');

// ---- 测试 4：阶段 timing 由上游决定 ----
const peakWaterT = peakT(ledger.delivered.w);
const peakCarbT = peakT(ledger.delivered.carb);
assert.equal(peakWaterT, peakT(digest.flows.map((f) => f.absorb.w)), '水峰值分钟等于上游水峰值分钟');
assert.equal(peakCarbT, peakT(digest.flows.map((f) => f.absorb.carb)), '碳水峰值分钟等于上游碳水峰值分钟');
assert.ok(peakCarbT > 8, '碳水峰值晚于末餐 t=8（胃排空延迟）');
assert.equal(peakT(glucose.influx), peakCarbT, '血糖进项峰值与吸收碳水峰值同分钟');
console.log('[测试4] 阶段 timing：下游峰值跟随上游吸收分钟：通过');

// ---- 测试 5：无胃吸收时下游为零 ----
const emptyDigest = run({ events: [], until: DURATION });
const emptyLedger = newLedger();
const emptyGlucose = newGlucose();
deliverAll(emptyLedger, emptyGlucose, emptyDigest.flows);
near(emptyLedger.delivered.w.reduce((a, b) => a + b, 0), 0, '无胃吸收：下游水为零');
near(emptyGlucose.carbIn, 0, '无胃吸收：血糖进项为零');
near(emptyGlucose.pool, 0, '无胃吸收：血糖池为零');
near(emptyGlucose.uptake, 0, '无胃吸收：摄取为零');
near(simulate({ absorbStream: emptyLedger.delivered.w, mealSalt: 0 }).streamWaterTotal, 0, '无胃吸收：泌尿流标记为零');
console.log('[测试5] 无胃吸收时下游全零：通过');

// ---- 测试 6：联合水账与营养账 ----
const gutW = digest.state.stomach.w + digest.state.intestine.w + digest.state.colon.w + digest.state.stool.w;
const externalIn = W0 + digest.state.totalMeal.w; // 不把 absorbed.w 当外部进项
const inventory = gutW + digest.state.out.w + ws.availableWater + ws.bladderWater + ws.sweatWater + ws.voidWater;
near(externalIn, inventory, '联合水账：吸收转移为内部，不重复计外部');
near(glucose.carbIn, digest.state.absorbed.carb, '碳水进项等于上游吸收碳水');
near(glucose.pool + glucose.uptake, glucose.carbIn, '血糖池 + 摄取等于碳水进项（1g→1g）');
near(glucose.protein, digest.state.absorbed.protein, '蛋白单独记账');
near(glucose.fat, digest.state.absorbed.fat, '脂肪单独记账');
near(glucose.scfa, digest.state.absorbed.scfa, 'SCFA 单独记账');
assert.ok(glucose.protein > 0 && glucose.fat > 0 && glucose.scfa > 0, '其余营养存在但未进血糖');
assert.ok(
  Math.abs(glucose.pool + glucose.uptake - (digest.state.absorbed.carb + digest.state.absorbed.protein + digest.state.absorbed.fat + digest.state.absorbed.scfa)) > 1,
  '血糖不等于全部营养汇总'
);
const variant = newGlucose();
for (let t = 1; t <= DURATION; t++) {
  const f = digest.flows[t - 1];
  feedGlucose(variant, { carb: f.absorb.carb, protein: 0, fat: 0, scfa: 0 });
}
near(variant.pool, glucose.pool, '其余营养不进血糖：池一致');
near(variant.uptake, glucose.uptake, '其余营养不进血糖：摄取一致');
console.log('[测试6] 联合水账与营养账精确、其余营养分账：通过');

// ---- 测试 7：食物水单独一条流进体液账，与饮水可分 ----
const foodMeal = { id: 'fw-meal', t: 1, kind: 'meal', w: 300, carb: 50, protein: 10, fat: 5, res: 12 };
const foodOnly = run({ events: [foodMeal], until: DURATION });
const drinkOnly = run({ events: [{ id: 'fw-drink', t: 1, kind: 'drink', w: 300 }], until: DURATION });
assert.equal(foodOnly.state.totalMeal.foodW, 300, '餐水 300 mL 记入食物水分账');
assert.equal(drinkOnly.state.totalMeal.foodW, 0, '饮水不得记入食物水分账');
assert.ok(foodOnly.state.absorbed.foodW > 0, '食物水须进入吸收流（体液账入口）');
assert.equal(drinkOnly.state.absorbed.foodW, 0, '纯饮水场景食物水吸收必须为零');
const foodAndDrink = run({ events: [foodMeal, { id: 'fw-drink2', t: 2, kind: 'drink', w: 500 }], until: DURATION });
assert.ok(foodAndDrink.state.absorbed.foodW > 0
  && foodAndDrink.state.absorbed.foodW < foodAndDrink.state.absorbed.w,
  '餐+饮场景食物水只是吸收水的子集，可被区分');
const wsFood = simulate({ absorbStream: foodOnly.flows.map((f) => f.absorb.foodW), mealSalt: 0 });
const wsDrink = simulate({ absorbStream: drinkOnly.flows.map((f) => f.absorb.w - f.absorb.foodW), mealSalt: 0 });
near(wsFood.streamWaterTotal, foodOnly.state.absorbed.foodW, '食物水流水全部进入泌尿体液账');
near(wsDrink.streamWaterTotal, drinkOnly.state.absorbed.w, '饮水流水全部进入泌尿体液账');
assert.ok(wsFood.streamWaterTotal > 0 && wsDrink.streamWaterTotal > 0, '两路水都必须实际到账');
near(wsFood.streamWaterTotal + wsDrink.streamWaterTotal,
  foodOnly.state.absorbed.w + drinkOnly.state.absorbed.w, '食物水+饮水=两路吸收水之和');
assert.ok(foodOnly.flows.every((f) => f.absorb.foodW <= f.absorb.w + TOL), '食物水流水不得超过总水流水');
console.log(`[测试7] 食物水 ${wsFood.streamWaterTotal.toFixed(1)} mL / 饮水 ${wsDrink.streamWaterTotal.toFixed(1)} mL 分账入体液账：通过`);

// ---- 测试 8：成分动力学改变下游 timing，食物水流仍守恒 ----
const fiberMeal = { ...foodMeal, id: 'fw-fiber', composition: { fiber: 40, volume: 377 } };
const fiberDigest = run({ events: [fiberMeal], until: DURATION });
const firstTen = (arr) => arr.slice(0, 10).reduce((a, b) => a + b, 0);
assert.ok(firstTen(fiberDigest.flows.map((f) => f.absorb.foodW))
  < firstTen(foodOnly.flows.map((f) => f.absorb.foodW)),
  '高纤维餐前 10 分钟进入体液账的食物水应更少（排空延缓）');
const fiberLedger = newLedger();
const fiberGlucose = newGlucose();
deliverAll(fiberLedger, fiberGlucose, fiberDigest.flows);
near(fiberLedger.delivered.w.reduce((a, b) => a + b, 0), fiberDigest.state.absorbed.w,
  '高纤维餐吸收水仍全部投递到下游');
near(simulate({ absorbStream: fiberLedger.delivered.w, mealSalt: 0 }).streamWaterTotal,
  fiberDigest.state.absorbed.w, '高纤维餐下游体液账仍守恒');
assert.equal(fiberDigest.state.lastComposition.fiberAssumed, false, '显式纤维不得标为设计假设');
assert.equal(foodOnly.state.lastComposition.fiberAssumed, true, '缺纤维的历史餐须标注设计假设');
assert.equal(foodOnly.state.lastComposition.mod, 1, '历史餐半衰期倍数保持 1，对外读数不受影响');
console.log('[测试8] 成分改变下游 timing、收据与体液账仍守恒：通过');

// ---- 输出 ----
console.log('\n--- 真实联动（消化 → 泌尿 / 血糖）---');
console.log(
  `  上游 ${DURATION}min 吸收：水 ${digest.state.absorbed.w.toFixed(2)} mL，碳水 ${digest.state.absorbed.carb.toFixed(2)} g，` +
    `蛋白 ${digest.state.absorbed.protein.toFixed(2)} g，脂肪 ${digest.state.absorbed.fat.toFixed(2)} g，SCFA ${digest.state.absorbed.scfa.toFixed(3)} g`
);
console.log(
  `  下游泌尿：流标记 ${ws.streamWaterTotal.toFixed(2)} mL，可用水 ${ws.availableWater.toFixed(1)} mL，膀胱 ${ws.bladderWater.toFixed(1)} mL，` +
    `汗 ${ws.sweatWater.toFixed(0)} mL，排尿 ${ws.voidWater.toFixed(1)} mL，守恒误差 ${ws.maxErrWhole.toExponential(2)}`
);
console.log(
  `  血糖 toy：进项 ${glucose.carbIn.toFixed(2)} g，池 ${glucose.pool.toFixed(2)} g，摄取 ${glucose.uptake.toFixed(2)} g，` +
    `水峰值 t=${peakWaterT}，碳水/血糖峰值 t=${peakCarbT}`
);
console.log(
  `  联合水账：外部 ${externalIn.toFixed(2)} = 库存 ${inventory.toFixed(2)}（容差 ${TOL}；吸收 ${digest.state.absorbed.w.toFixed(2)} mL 为内部转移，未计入外部）`
);
console.log(
  `  收据 ${ledger.receipts.size} 条，按 stream+time 去重；检查点 t=${CP} 续跑逐点一致；重复投递 no-op / 冲突拒绝。`
);

// ===========================================================================
// 实现
// ===========================================================================
function receiptKey(stream, t) {
  return `${stream}@${t}`;
}

function newLedger() {
  return {
    receipts: new Map(), // key `${stream}@${t}` -> { stream, t, payload }，稳定收据
    packets: [],
    delivered: { w: [], carb: [] }, // 索引 t-1：下游每分钟实收
    log: [], // 投递记录：{ stream, t, duplicate, rejected }
  };
}

function newGlucose() {
  return {
    pool: 0, // 葡萄糖当量池 (g)
    uptake: 0, // 独立摄取累计 (g)
    influx: [], // 每分钟进血 (g)
    carbIn: 0, // 累计吸收碳水进项 (g)
    protein: 0,
    fat: 0,
    scfa: 0,
  };
}

// 同一 stream+time 只生效一次：相同载荷 no-op，不同载荷拒绝且不改账。
function deliver(ledger, stream, t, payload) {
  assert.ok(stream === STREAMS.WATER || stream === STREAMS.CARB, `未知流：${stream}`);
  assert.ok(Number.isInteger(t) && t >= 1, '收据时刻须为正整数分钟');
  assert.ok(Number.isFinite(payload) && payload >= 0, '收据载荷须为有限非负数');
  const key = receiptKey(stream, t);
  if (ledger.receipts.has(key)) {
    const prev = ledger.receipts.get(key);
    if (prev.payload !== payload) {
      ledger.log.push({ stream, t, duplicate: true, rejected: true });
      return { ok: false, duplicate: true, rejected: true };
    }
    ledger.log.push({ stream, t, duplicate: true, rejected: false });
    return { ok: true, duplicate: true, rejected: false };
  }
  ledger.receipts.set(key, { stream, t, payload });
  const slot = stream === STREAMS.WATER ? ledger.delivered.w : ledger.delivered.carb;
  slot[t - 1] = (slot[t - 1] || 0) + payload;
  ledger.log.push({ stream, t, duplicate: false, rejected: false });
  return { ok: true, duplicate: false, rejected: false };
}

function serializeLedger(ledger) {
  return JSON.stringify({
    receipts: [...ledger.receipts.entries()],
    packets: ledger.packets,
    delivered: ledger.delivered,
    log: ledger.log,
  });
}

function restoreLedger(txt) {
  const o = JSON.parse(txt);
  return { receipts: new Map(o.receipts), packets: o.packets, delivered: o.delivered, log: o.log };
}

// 把消化流水逐分钟投递到收据账，再喂给血糖池；已结算过的分钟不再喂。
function deliverAll(ledger, glucose, flows, fromT = 1, toT = flows.length) {
  for (let t = fromT; t <= toT; t++) {
    const f = flows[t - 1];
    assert.equal(f.t, t, `流水时刻错位：${f.t} vs ${t}`);
    const parts = ['w', 'carb', 'protein', 'fat', 'scfa'].map((key) => f.absorb[key]);
    assert.ok(parts.every((n) => Number.isFinite(n) && n >= 0), `t=${t} 吸收量须为有限非负数`);
    const payload = JSON.stringify(parts);
    const previous = ledger.packets[t - 1];
    if (previous !== undefined) {
      assert.equal(previous, payload, `t=${t} 吸收载荷冲突`);
      continue;
    }
    assert.equal(t, glucose.influx.length + 1, '新增流水须按分钟接续');
    assert.ok(!ledger.receipts.has(receiptKey(STREAMS.WATER, t))
      && !ledger.receipts.has(receiptKey(STREAMS.CARB, t)), `t=${t} 吸收包不可部分提交`);
    const rw = deliver(ledger, STREAMS.WATER, t, f.absorb.w);
    const rc = deliver(ledger, STREAMS.CARB, t, f.absorb.carb);
    assert.ok(rw.ok && rc.ok, `t=${t} 投递不得被拒绝`);
    assert.ok(!rw.duplicate && !rc.duplicate, `t=${t} 水与碳水收据状态须一致`);
    feedGlucose(glucose, {
      carb: f.absorb.carb,
      protein: f.absorb.protein,
      fat: f.absorb.fat,
      scfa: f.absorb.scfa,
    });
    ledger.packets[t - 1] = payload;
  }
}

// toy 血糖池：只吃已吸收碳水，1 g -> 1 g 葡萄糖当量；摄取独立，其余营养只分账。
function feedGlucose(g, { carb, protein, fat, scfa }) {
  const influx = carb * CARB_TO_GLUCOSE;
  g.carbIn += carb;
  g.pool += influx;
  g.influx.push(influx);
  g.protein += protein;
  g.fat += fat;
  g.scfa += scfa;
  const u = Math.min(g.pool, g.pool * UPTAKE_RATE);
  g.pool -= u;
  g.uptake += u;
  return u;
}
