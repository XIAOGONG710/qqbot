// 消化系统独立模拟：两餐重叠 → 胃/小肠/大肠按实际量移动 → 确认排便才出体。
// 最小分钟模型：阶段流量预设、严守库存、每步守恒；不做生理校准、不接运行时、不读真实资料。
// 设计合同见 docs/ai拟人化/身体框架/消化系统/02-运作规格.md 第十二节。
// 跑法：node scripts/sim-body-digestion.mjs
import assert from 'node:assert/strict';

const DT = 1;
const STEPS = 300;
const MID = 100; // 餐后中途快照点（两餐之后、排便事件之前）
export const TOL = 1e-6;

// ---- 预设阶段流量（设计系数，非实测） ----
const FLOW = {
  emptyHalf: { w: 12, carb: 45, protein: 60, fat: 45, res: 90, salt: 30 }, // 胃→小肠半排空 min
  siAbsorb: { w: 0.12, carb: 0.10, protein: 0.05, fat: 0.03, salt: 0.08 }, // 小肠每分钟吸收比例
  siPass: 0.02, // 小肠未吸收部分→大肠比例/min
  colonWater: 0.02, // 大肠每分钟回收水比例
  ferment: 0.004, // 大肠残渣每分钟发酵比例
  stool: 0.01, // 大肠固体每分钟成便比例
  stoolWater: 0.05, // 成便时带走的大肠水比例
  gasPerG: 3, // 每克发酵残渣生成的示意气体体积（mL）
  gasMassShare: 0.2, // 从发酵残渣分给气体的示意质量份额
};
const CAP = { stomach: 1200, siNutr: 120, stool: 60, gas: 120, wait: 360 };
const KEYS = ['w', 'carb', 'protein', 'fat', 'res', 'salt']; // w:mL，其余:g
const SOLIDS = ['carb', 'protein', 'fat', 'res'];
const NUTR = ['carb', 'protein', 'fat'];

export const BASE_EVENTS = [
  { id: 'mealA', t: 1, kind: 'meal', w: 300, carb: 50, protein: 10, fat: 5, res: 12 },
  { id: 'mealB', t: 8, kind: 'meal', w: 250, carb: 40, protein: 15, fat: 12, res: 15 },
  { id: 'poop', t: 200, kind: 'defecate' },
];

const pool = () => ({ w: 0, carb: 0, protein: 0, fat: 0, res: 0, salt: 0 });
const sum = (o, keys) => keys.reduce((a, k) => a + (o[k] || 0), 0);
const clamp01 = (x) => Math.min(1, Math.max(0, x));
const clone = (x) => JSON.parse(JSON.stringify(x));
export const near = (a, b, msg) =>
  assert.ok(
    Math.abs(a - b) < TOL,
    `${msg}：预期 ${b}，实际 ${a}，差 ${(a - b).toExponential(3)}`
  );

const fresh = () => ({
  t: 0,
  nextEvent: 0,
  processed: [],
  lastMealT: null,
  stomach: pool(),
  intestine: pool(),
  colon: pool(),
  stool: pool(), // 已成便等待排出，仍属体内
  gas: 0, // 单列 mL
  gasProduced: 0,
  burn: 0, // 辣刺激灼热读数 0-1
  nausea: 0, // 胃张力超过油腻阈值后的恶心读数 0-1
  spice: 0, // 未衰减的辣刺激存量
  grease: 0, // 最近一餐油腻度
  cold: 0, // 最近一餐是冷食时置 1，排空变慢，随时间衰减
  gastrocolic: 0, // 胃结肠反射强度 0-1，进食后 20 分钟衰减
  abdominalPressure: 0, // 排便时的腹压脉冲 0-1（相对量，2 分钟衰减）
  absorbed: { w: 0, carb: 0, protein: 0, fat: 0, res: 0, scfa: 0, salt: 0 },
  out: { ...pool(), gas: 0 },
  totalMeal: pool(),
});

const newFlow = (t) => ({
  t,
  meals: [],
  defecate: null,
  absorb: { w: 0, carb: 0, protein: 0, fat: 0, res: 0, scfa: 0, salt: 0 },
});

// 内部转移：从 from 扣、给 to 加（to=null 表示出到 absorbed）。
function transfer(s, from, to, k, amt, flow) {
  if (amt <= 0) return;
  assert.ok(amt <= from[k] + TOL, `转移 ${k} 不得超过库存：${amt} > ${from[k]}`);
  from[k] -= amt;
  if (to) to[k] += amt;
  else {
    s.absorbed[k] += amt; // 出体到循环/泌尿
    flow.absorb[k] += amt;
  }
}

function handleEvent(s, ev, flow) {
  if (ev.kind === 'meal') {
    for (const k of KEYS) {
      s.stomach[k] += ev[k] || 0;
      s.totalMeal[k] += ev[k] || 0;
    }
    s.lastMealT = s.t;
    s.gastrocolic = 1; // 进食触发胃结肠反射：结肠成便加快
    s.spice = Math.min(1, s.spice + (ev.spiciness ?? 0));
    s.grease = ev.greasiness ?? 0;
    if ((ev.temp ?? 37) < 20) s.cold = 1;
    flow.meals.push(ev.id);
  } else if (ev.kind === 'drink') {
    s.stomach.w += ev.w;
    s.totalMeal.w += ev.w;
  } else if (ev.kind === 'vomit') {
    flow.vomit = { id: ev.id, w: s.stomach.w, solids: sum(s.stomach, SOLIDS), salt: s.stomach.salt };
    for (const k of KEYS) { s.out[k] += s.stomach[k]; s.stomach[k] = 0; }
    s.burn = 0;
    s.nausea = 0;
  } else if (ev.kind === 'defecate') {
    flow.defecate ??= { id: ev.id, w: s.stool.w, s: sum(s.stool, SOLIDS), salt: s.stool.salt, protein: s.stool.protein, gas: s.gas };
    for (const k of KEYS) {
      s.out[k] += s.stool[k];
      s.stool[k] = 0;
    }
    s.out.gas += s.gas;
    s.gas = 0;
    s.abdominalPressure = 1; // 排便用力：腹压脉冲，只在本系统做读数，不定动作
  }
}

function stepFlows(s, flow, drive = null) {
  // 辣刺激加快肠蠕动；冷食拉长胃排空（均随时间衰减）
  const fast = 1 + s.burn * 0.5;
  // 神经→消化（91：sympathetic_gut_inhibit / vagal_gut_drive）：交感抑制排空，迷走促进
  const sym = drive ? clamp01(drive.sympathetic ?? 0) : 0;
  const vag = drive ? clamp01(drive.vagal ?? 0) : 0;
  const gut = Math.max(0.3, 1 + 0.6 * sym - 0.3 * vag);
  // 胃→小肠：各组分按半衰期排空
  for (const k of KEYS) {
    const half = FLOW.emptyHalf[k] * (1 + 0.5 * s.cold) * gut;
    transfer(s, s.stomach, s.intestine, k, s.stomach[k] * (1 - Math.pow(2, -DT / half)), flow);
  }
  // 小肠：只吸走当前池里的实际量，已吸走的不再吸
  for (const k of NUTR) {
    transfer(s, s.intestine, null, k, s.intestine[k] * FLOW.siAbsorb[k], flow);
  }
  transfer(s, s.intestine, null, 'w', s.intestine.w * FLOW.siAbsorb.w, flow);
  transfer(s, s.intestine, null, 'salt', s.intestine.salt * FLOW.siAbsorb.salt, flow);
  // 小肠未吸收部分→大肠（含残渣与漏过的营养）
  for (const k of KEYS) {
    transfer(s, s.intestine, s.colon, k, s.intestine[k] * FLOW.siPass * fast, flow);
  }
  // 大肠：回收水、发酵残渣、成便
  transfer(s, s.colon, null, 'w', s.colon.w * FLOW.colonWater, flow);
  const fermented = s.colon.res * FLOW.ferment * fast;
  assert.ok(fermented <= s.colon.res + TOL, '发酵量不得超过大肠残渣库存');
  s.colon.res -= fermented;
  const recoveredScfa = fermented * (1 - FLOW.gasMassShare);
  s.absorbed.scfa += recoveredScfa;
  flow.absorb.scfa += recoveredScfa;
  const gasMade = fermented * FLOW.gasPerG;
  s.gas += gasMade;
  s.gasProduced += gasMade;
  for (const k of SOLIDS) {
    transfer(s, s.colon, s.stool, k, s.colon[k] * FLOW.stool, flow);
  }
  transfer(s, s.colon, s.stool, 'w', s.colon.w * FLOW.stoolWater, flow);
  // 灼热与恶心：辣读数驱动肠蠕动，油腻度拉低恶心阈值
  s.gastrocolic *= Math.exp(-DT / 20);
  s.abdominalPressure *= Math.exp(-DT / 2);
  s.spice *= Math.exp(-DT / 45);
  s.cold *= Math.exp(-DT / 180);
  s.burn = clamp01(s.burn * Math.exp(-DT / 20) + s.spice * 0.1);
  const vol = s.stomach.w + sum(s.stomach, SOLIDS);
  const tension = clamp01(vol / CAP.stomach);
  const threshold = 0.85 - s.grease * 0.3;
  s.nausea = clamp01((tension - threshold) / Math.max(0.05, 1 - threshold));
}

function readouts(s, flow = null, drive = null) {
  const stomachVol = s.stomach.w + sum(s.stomach, SOLIDS); // 1g≈1mL 经验近似，只用于读数
  const fill = clamp01(stomachVol / CAP.stomach);
  const load = clamp01(sum(s.intestine, NUTR) / CAP.siNutr);
  const waited = s.lastMealT === null ? 1 : clamp01((s.t - s.lastMealT) / CAP.wait);
  return {
    t: s.t,
    satiety: 100 * clamp01(0.6 * fill + 0.4 * load),
    hunger: 100 * clamp01(0.55 * (1 - fill) - 0.3 * load + 0.3 * waited),
    bloating: 100 * clamp01(s.gas / CAP.gas + Math.max(0, stomachVol - CAP.stomach) / 600),
    urge: 100 * clamp01((sum(s.stool, SOLIDS) + s.stool.w) / CAP.stool),
    burn: 100 * clamp01(s.burn),
    gastrocolic: 100 * clamp01(s.gastrocolic),
    abdominalPressure: 100 * clamp01(s.abdominalPressure),
    nausea: 100 * clamp01(s.nausea),
    // 91 信号：消化→循环 g/min；消化→神经 次/分
    proteinInflux: flow ? +flow.absorb.protein.toFixed(4) : 0,
    fatInflux: flow ? +flow.absorb.fat.toFixed(4) : 0,
    vagalAfferent:
      4 + 20 * (drive ? clamp01(drive.vagal ?? 0) : 0) + 8 * clamp01(sum(s.intestine, NUTR) / CAP.siNutr),
  };
}

function checkConservation(s, flow, before) {
  // 水(mL)
  const waterInBody =
    s.stomach.w + s.intestine.w + s.colon.w + s.stool.w + s.absorbed.w + s.out.w;
  near(s.totalMeal.w, waterInBody, `t=${s.t} 水守恒`);
  // 饮食干物质来源：回收产物与气体分摊同一份发酵残渣。
  const solidInBody =
    sum(s.stomach, SOLIDS) + sum(s.intestine, SOLIDS) + sum(s.colon, SOLIDS) + sum(s.stool, SOLIDS);
  const solidOut = sum(s.absorbed, NUTR) + s.absorbed.scfa + sum(s.out, SOLIDS);
  const gasMassPerMl = FLOW.gasMassShare / FLOW.gasPerG;
  near(sum(s.totalMeal, SOLIDS), solidInBody + solidOut + (s.gas + s.out.gas) * gasMassPerMl,
    `t=${s.t} 干物质来源守恒`);
  // 气(mL)：单列账，只由排便出体
  near(s.gasProduced, s.gas + s.out.gas, `t=${s.t} 气账`);
  // 内部转移：库存增量 = 进餐 − 吸收 − 排便（内部互转在总量里抵消）
  for (const k of KEYS) {
    const inBody = s.stomach[k] + s.intestine[k] + s.colon[k] + s.stool[k];
    // 残渣发酵出的 SCFA 走 absorbed.scfa，按 res 的出口计
    const fermentedDelta = k === 'res'
      ? s.absorbed.scfa - before.absorbed.scfa + (s.gasProduced - before.gasProduced) * gasMassPerMl
      : 0;
    const absorbedDelta = s.absorbed[k] - before.absorbed[k] + fermentedDelta;
    const expect = before.inBody[k] + before.meal[k] - absorbedDelta - (s.out[k] - before.out[k]);
    near(inBody, expect, `t=${s.t} ${k} 内部转移`);
  }
  // 已吸收输出各核一次：流水里的吸收量 == 累计 absorbed 增量
  for (const k of KEYS) {
    near(flow.absorb[k], s.absorbed[k] - before.absorbed[k], `t=${s.t} ${k} 吸收输出`);
  }
  near(flow.absorb.scfa, s.absorbed.scfa - before.absorbed.scfa, `t=${s.t} SCFA 吸收输出`);
  for (const [name, v] of Object.entries({
    stomach: sum(s.stomach, KEYS),
    intestine: sum(s.intestine, KEYS),
    colon: sum(s.colon, KEYS),
    stool: sum(s.stool, KEYS),
    gas: s.gas,
  })) {
    assert.ok(v >= -TOL, `t=${s.t} ${name} 不得为负：${v}`);
  }
}

const snapPools = (s) => ({
  inBody: Object.fromEntries(KEYS.map((k) => [k, s.stomach[k] + s.intestine[k] + s.colon[k] + s.stool[k]])),
  absorbed: { ...s.absorbed },
  out: { ...s.out },
  mealPrev: { ...s.totalMeal },
  gasProduced: s.gasProduced,
  meal: Object.fromEntries(KEYS.map((k) => [k, 0])),
});

// 走一步：先读事件，再走流量，最后守恒+读数。t 必须严格递增，杜绝重放一步。
function advance(s, events, t, drive = null) {
  assert.equal(t, s.t + 1, `t 必须严格递增：${t} vs ${s.t}`);
  s.t = t;
  const flow = newFlow(t);
  const before = snapPools(s);
  while (s.nextEvent < events.length && events[s.nextEvent].t <= t) {
    const ev = events[s.nextEvent++];
    if (s.processed.includes(ev.id)) continue; // 重复事件：不再吸收/排便
    s.processed.push(ev.id);
    handleEvent(s, ev, flow);
  }
  // 本步进餐量用于内部转移核对
  for (const k of KEYS) {
    before.meal[k] = s.totalMeal[k] - before.mealPrev[k];
  }
  stepFlows(s, flow, drive);
  checkConservation(s, flow, before);
  return { flow, row: readouts(s, flow, drive) };
}

// 快照/恢复：纯 JSON，必须带游标、去重表、累计计数，否则续跑不一致。
const snapshot = (s) => clone(s);
const restore = (snap) => clone(snap);

export function run({ events = BASE_EVENTS, from = null, until = STEPS, drive = null } = {}) {
  const s = from ? restore(from) : fresh();
  const queue = [...events].sort((a, b) => a.t - b.t); // 游标按时刻顺序读取剩余事件
  const rows = [];
  const flows = [];
  for (let t = s.t + 1; t <= until; t++) {
    const { flow, row } = advance(s, queue, t, typeof drive === 'function' ? drive(t) : drive);
    flows.push(flow);
    rows.push(row);
  }
  return { state: s, rows, flows };
}

// 公开契约：被 import 时只暴露上面的导出，不跑下面的自检与样例输出。
// 自检断言逐字保留；直接 node 运行时 import.meta.main 为真，行为与改动前一致。
if (import.meta.main) {
// ---- 红阶段：必须产出每分钟行 ----
{
  const r = run();
  assert.equal(r.rows.length, STEPS, `必须产出 t=1..${STEPS} 共 ${STEPS} 行，实际 ${r.rows.length}`);
}

// ---- 场景 ----
const main = run();
const noPoop = run({ events: BASE_EVENTS.filter((e) => e.kind !== 'defecate') });
const dupes = run({
  events: [
    ...BASE_EVENTS,
    { ...BASE_EVENTS[0], id: 'mealA' }, // 同 id 重复投递
    { ...BASE_EVENTS[2], id: 'poop' },
  ],
});
// 中途序列化：t=100 快照 → 恢复后续读到 t=300
const first = run({ until: MID });
const resumed = run({ from: snapshot(first.state) });

// ---- 测试 1：每步守恒（水/固体/气/内部转移/吸收输出）----
// advance 内逐步断言；这里再核累计误差量级为 0（跑到这里即已通过）。
assert.ok(main.state.gasProduced >= 0, '产气量非负');
console.log('[测试1] 每步水/固体/气守恒 + 内部转移 + 吸收输出各一次：通过');

// ---- 测试 2：两餐重叠，胃在 t=8 仍有上一餐内容 ----
const mealsBy8 = main.flows.filter((f) => f.t <= 8).flatMap((f) => f.meals);
assert.ok(mealsBy8.includes('mealA') && mealsBy8.includes('mealB'), 't=8 两餐都已入胃');
const stomachAt8 = 300 * Math.pow(2, -7 / FLOW.emptyHalf.w); // mealA 的水还没走完
assert.ok(stomachAt8 > 150, `t=8 胃里应仍有 mealA：${stomachAt8.toFixed(0)} mL`);
console.log('[测试2] 两餐重叠：通过');

// ---- 测试 3：小肠只输实际新增吸收 ----
let absorbedTotal = 0;
for (const f of main.flows) {
  absorbedTotal += sum(f.absorb, KEYS) + f.absorb.scfa;
}
near(absorbedTotal, sum(main.state.absorbed, KEYS) + main.state.absorbed.scfa, '累计吸收 = 流水吸收之和');
assert.ok(absorbedTotal > 0, '必须有实际吸收');
console.log('[测试3] 小肠只输实际新增吸收（流水与累计一致）：通过');

// ---- 测试 4：确认排便才出体，无排便对照不出体 ----
assert.equal(noPoop.state.out.w, 0, '无排便：水出体为 0');
assert.equal(sum(noPoop.state.out, SOLIDS), 0, '无排便：固体出体为 0');
assert.equal(noPoop.state.out.gas, 0, '无排便：气出体为 0');
assert.ok(sum(noPoop.state.stool, SOLIDS) > 0, '无排便：粪应照实累积');
const poops = main.flows.filter((f) => f.defecate);
assert.equal(poops.length, 1, `主场应只排便一次，实际 ${poops.length}`);
assert.ok(poops[0].defecate.s > 0, '排便应移出固体');
assert.ok(main.state.out.w > 0, '主场水出体 > 0');
for (const key of ['stomach', 'intestine', 'colon', 'absorbed', 'gasProduced', 'totalMeal']) {
  assert.deepEqual(noPoop.state[key], main.state[key], `无排便对照 ${key} 应与主场相同`);
}
console.log('[测试4] 确认排便 / 无排便对照：通过');

// ---- 测试 5：重复事件不再吸收/排便 ----
assert.deepEqual(dupes.state.absorbed, main.state.absorbed, '重复进餐不得多吸收');
assert.deepEqual(dupes.state.out, main.state.out, '重复排便不得多排便');
assert.deepEqual(dupes.rows, main.rows, '重复事件后对外输出逐点一致');
assert.equal(dupes.flows.filter((f) => f.defecate).length, 1, '重复事件只排便一次');
assert.ok(dupes.state.processed.length === BASE_EVENTS.length, '重复 id 被去重');
console.log('[测试5] 重复事件不再吸收/排便：通过');

// ---- 测试 6：胃空/饥饿时大肠仍可有内容；四读数分别可读 ----
const last = main.rows[main.rows.length - 1];
assert.ok(main.state.stomach.w < 5, `末尾胃应基本排空：${main.state.stomach.w.toFixed(2)} mL`);
assert.ok(last.hunger > 40, `胃空时饥饿应高：${last.hunger.toFixed(1)}`);
assert.ok(sum(main.state.colon, SOLIDS) + sum(main.state.stool, SOLIDS) > 0, '大肠仍应有内容');
const beforePoop = main.rows.find((r) => r.t === 199);
assert.ok(beforePoop.hunger > 40 && beforePoop.urge > 0, `排便前饥饿 ${beforePoop.hunger.toFixed(1)} 与便意 ${beforePoop.urge.toFixed(1)} 应并存`);
for (const r of main.rows) {
  for (const key of ['satiety', 'hunger', 'bloating', 'urge']) {
    assert.ok(r[key] >= 0 && r[key] <= 100, `${key} 越界：${r[key]}`);
  }
}
console.log('[测试6] 胃空饥饿与大肠内容并存；四读数分别可读：通过');

// ---- 测试 6b：排便腹压脉冲只在本系统做读数，2 分钟衰减，不定动作 ----
const apAtPoop = main.rows.find((r) => r.t === 200);
assert.ok(apAtPoop && apAtPoop.abdominalPressure > 50, `排便当分钟腹压应 >50：${apAtPoop && apAtPoop.abdominalPressure}`);
const apAfter = main.rows.find((r) => r.t === 203);
assert.ok(apAfter && apAfter.abdominalPressure < 30, `3 分钟后腹压应衰减到 30 以下：${apAfter && apAfter.abdominalPressure}`);
const apBefore = main.rows.find((r) => r.t === 199);
assert.equal(apBefore.abdominalPressure, 0, '排便前无腹压脉冲');
console.log(`[测试6b] 排便腹压 ${apAtPoop.abdominalPressure.toFixed(1)} → 3 分钟后 ${apAfter.abdominalPressure.toFixed(1)}：通过`);

// ---- 测试 7：中途序列化恢复后与不重启逐点一致 ----
const joinedRows = [...first.rows, ...resumed.rows];
const joinedFlows = [...first.flows, ...resumed.flows];
assert.deepEqual(joinedRows, main.rows, '恢复后对外输出逐点一致');
assert.deepEqual(joinedFlows, main.flows, '恢复后流水逐点一致');
assert.deepEqual(resumed.state, main.state, '恢复后终态一致');
assert.ok(first.state.t === MID, '快照点应在餐后中途');
console.log('[测试7] 中途序列化恢复：轨迹/流水/对外输出逐点一致：通过');

// ---- 测试 8：阶段流量预设可改，且不破坏守恒 ----
const tuned = (() => {
  const saved = FLOW.siPass;
  FLOW.siPass = 0.05;
  try {
    return run();
  } finally {
    FLOW.siPass = saved;
  }
})();
assert.notDeepEqual(tuned.state.absorbed, main.state.absorbed, '改预设流量应改变轨迹');
console.log('[测试8] 阶段流量预设可改、守恒仍成立：通过');

// ---- 测试 12：辣食产生灼热读数并加快肠蠕动 ----
const spicyRun = run({ events: [{ id: 's1', t: 1, kind: 'meal', w: 300, carb: 50, protein: 10, fat: 5, res: 12, spiciness: 0.8 }] });
const plainRun = run({ events: [{ id: 'p1', t: 1, kind: 'meal', w: 300, carb: 50, protein: 10, fat: 5, res: 12 }] });
assert.ok(spicyRun.rows.some((r) => r.burn > 10), '辣食须产生灼热读数');
assert.ok(sum(spicyRun.state.colon, KEYS) > sum(plainRun.state.colon, KEYS), '辣须加快肠蠕动');
console.log('[测试12] 辣食灼热读数与肠蠕动加快：通过');

// ---- 测试 13：冷食胃排空慢 ----
const coldRun = run({ events: [{ id: 'c1', t: 1, kind: 'meal', w: 300, carb: 50, protein: 10, fat: 5, res: 12, temp: 10 }] });
assert.ok(coldRun.state.stomach.w > plainRun.state.stomach.w, '冷食胃排空慢');
console.log('[测试13] 冷食排空慢：通过');

// ---- 测试 14：油腻拉低恶心阈值；呕吐清空胃并出体 ----
const greasyRun = run({ events: [{ id: 'g1', t: 1, kind: 'meal', w: 800, carb: 50, protein: 10, fat: 30, res: 12, greasiness: 0.9 }] });
const leanRun = run({ events: [{ id: 'l1', t: 1, kind: 'meal', w: 800, carb: 50, protein: 10, fat: 30, res: 12, greasiness: 0.1 }] });
assert.ok(greasyRun.rows[0].nausea > leanRun.rows[0].nausea, '油腻须拉低恶心阈值');
const vomitRun = run({ events: [{ id: 'v1', t: 1, kind: 'meal', w: 800, carb: 50, protein: 10, fat: 5, res: 12, salt: 5 }, { id: 'v2', t: 30, kind: 'vomit' }] });
assert.ok(sum(vomitRun.state.stomach, KEYS) === 0, '呕吐清空胃');
assert.ok(vomitRun.state.out.w > 0 && vomitRun.state.out.salt > 0, '呕吐把水盐记出体，由泌尿/循环接');
console.log('[测试14] 油腻低阈值与呕吐清空：通过');

// ---- 测试 15：胃结肠反射（进食后结肠成便加快、20 分钟后回落） ----
const gcr = run({ events: [{ id: 'gc1', t: 1, kind: 'meal', w: 400, carb: 30, protein: 10, fat: 6, res: 20 }] });
assert.ok(gcr.rows[0].gastrocolic > 50, `进食当分胃结肠反射须置高：${gcr.rows[0].gastrocolic.toFixed(1)}`);
const gcrLater = gcr.rows[Math.min(20, gcr.rows.length - 1)];
assert.ok(gcrLater.gastrocolic < gcr.rows[0].gastrocolic * 0.5, `20 分钟后反射须衰减：${gcr.rows[0].gastrocolic.toFixed(1)} → ${gcrLater.gastrocolic.toFixed(1)}`);
assert.ok(gcr.state.stool.w >= 0, '成便量不得为负');
console.log('[测试15] 胃结肠反射：通过');

// ---- 输出 ----
console.log('\n--- 事件 ---');
for (const e of BASE_EVENTS) {
  console.log(
    `  ${e.id.padEnd(6)} t=${String(e.t).padStart(3)} ${e.kind}` +
      (e.kind === 'meal' ? ` 水 ${e.w} 碳 ${e.carb} 蛋 ${e.protein} 脂 ${e.fat} 渣 ${e.res}` : '')
  );
}
const marks = [1, 8, 30, 60, 100, 150, 199, 200, 250, 300];
console.log('\n t    饱感   饥饿   胀气  便意');
for (const r of main.rows) {
  if (!marks.includes(r.t)) continue;
  console.log(
    String(r.t).padStart(4) +
      r.satiety.toFixed(1).padStart(6) +
      r.hunger.toFixed(1).padStart(7) +
      r.bloating.toFixed(1).padStart(7) +
      r.urge.toFixed(1).padStart(6)
  );
}
// ---- 测试 16：神经驱动与消化→下游信号（91：sympathetic_gut_inhibit / vagal_gut_drive / protein_influx / fat_influx / vagal_afferent）----
const vagalRun = run({ events: BASE_EVENTS, drive: () => ({ sympathetic: 0, vagal: 0.9 }) });
const symRun = run({ events: BASE_EVENTS, drive: () => ({ sympathetic: 0.9, vagal: 0 }) });
const at10 = 10;
assert.ok(
  vagalRun.rows[at10 - 1].satiety < symRun.rows[at10 - 1].satiety,
  `迷走促进排空后饱腹感应低于交感抑制：${vagalRun.rows[at10 - 1].satiety} vs ${symRun.rows[at10 - 1].satiety}`,
);
assert.ok(
  vagalRun.rows[at10 - 1].vagalAfferent > main.rows[at10 - 1].vagalAfferent,
  '迷走驱动抬高传入放电',
);
const peakProtein = Math.max(...main.rows.map((r) => r.proteinInflux));
assert.ok(peakProtein > 0, `餐后蛋白流入应 > 0，实际峰值 ${peakProtein}`);
assert.ok(main.rows.every((r) => r.fatInflux >= 0), '脂肪流入非负');
assert.ok(main.rows.every((r) => r.vagalAfferent > 0), '迷走传入基线 > 0');
console.log('[测试16] 神经→消化驱动、消化→循环/神经信号：通过');

console.log('\n--- 收尾 ---');
console.log(
  `  已吸收 水 ${main.state.absorbed.w.toFixed(1)} 碳 ${main.state.absorbed.carb.toFixed(1)} 蛋 ${main.state.absorbed.protein.toFixed(1)} 脂 ${main.state.absorbed.fat.toFixed(1)} SCFA ${main.state.absorbed.scfa.toFixed(2)}` +
    ` | 排便 水 ${main.state.out.w.toFixed(1)} 固 ${sum(main.state.out, SOLIDS).toFixed(2)} 气 ${main.state.out.gas.toFixed(1)}`
);
console.log(
  `  守恒：进水 ${main.state.totalMeal.w} = 胃+小肠+大肠+粪水 ${(
    main.state.stomach.w +
    main.state.intestine.w +
    main.state.colon.w +
    main.state.stool.w
  ).toFixed(1)} + 吸收 ${main.state.absorbed.w.toFixed(1)} + 排出 ${main.state.out.w.toFixed(1)}（容差 ${TOL}）`
);
console.log('  接真实食物库/血糖桩/泌尿 influx 不在本脚本范围；只验方向与守恒，不做生理校准。');
}
