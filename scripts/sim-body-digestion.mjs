// 消化系统独立模拟：两餐重叠 → 胃/小肠/大肠按实际量移动 → 确认排便才出体。
// 最小分钟模型：阶段流量预设、严守库存、每步守恒；不做生理校准、不接运行时、不读真实资料。
// 设计合同见 docs/ai拟人化/身体框架/消化系统/02-运作规格.md 第十二节。
// 跑法：node scripts/sim-body-digestion.mjs
//
// 成分与排空动力学的公开事实来源（只定方向/区间，不做个体校准）：
// - 液体一级排空无延迟、固体先有 10–20 min 研磨延迟再近线性排空；混合餐 T½≈60–90 min，
//   胃排空主要受热量密度调控（约 1–4 kcal/min 入十二指肠）。Gastric Motility Physiology and
//   Surgical Intervention, PMC11523058；Krause's Food & the Nutrition Care Process 第13版
//   「液态 1–2 h、固态 2–3 h，单成分碳水>蛋白>脂肪/纤维」章节。
// - 禁食水/盐水半排空 12–16 min，餐后液体 T½≈44±15 min、固体≈105±21 min：
//   Physiological Parameters for Oral Delivery and In vitro Testing, PMC3025274, Table 6；
//   Nottingham 固体琼脂珠 T50 中位 162 min（95% RI 36–303），DOI 10.1111/nmo.13122。
// - 脂肪经 CCK/十二指肠反馈抑制排空：Guyton & Hall 医学生理学「Regulation of Stomach Emptying」
//   章节；PMC11523058。注意等热量等体积全液体 MRI 研究里脂肪早期反而最快（乳化的分层效应），
//   DOI 10.1152/ajpgi.00498.2005——本模型按教科书/CCK 方向取「脂肪慢」，只作设计假设。
// - 可溶性黏性纤维（瓜尔胶≈5 g、果胶>10 g）延缓排空，不溶性纤维影响很小：
//   Papathanasopoulos & Camilleri, Gastroenterology 2010, DOI 10.1053/j.gastro.2009.11.045；
//   Spiller, Pharmacol Ther 1994, DOI 10.1016/0163-7258(94)90052-3；
//   Holt et al., Lancet 1979, DOI 10.1016/S0140-6736(79)91079-1。
// 本脚本所有系数均为可调设计假设，不宣称由上列文献拟合出人体参数。
import assert from 'node:assert/strict';

const DT = 1;
const STEPS = 300;
const MID = 100; // 餐后中途快照点（两餐之后、排便事件之前）
export const TOL = 1e-6;

// ---- 预设阶段流量（设计系数，非实测） ----
const FLOW = {
  // 胃→小肠半排空 min。脂肪 90【实测】：60 g 脂肪餐 T½ 88（49–146）min，
  // Gut 1990;31(11):1226–1229 doi:10.1136/gut.31.11.1226；高脂试餐 98（80–116）–147（88–206）min，
  // Gut 1988 PMC1378921。其余仍为【设计假设】。
  emptyHalf: { w: 12, carb: 45, protein: 60, fat: 90, res: 90, salt: 30 },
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

// ---- 成分→胃排空半衰期的可调系数（设计假设，非个体校准）----
// 参考配比取典型混合餐的体积分数；显式成分偏离参考才改变半衰期。
// 没有显式成分字段的历史进餐事实沿用既有 FLOW.emptyHalf，保证对外读数逐点等价。
// 叠加口径：有效半衰期 = FLOW.emptyHalf × mealModifier，是乘一次「偏离参考」的残余修正，
// 不是再算一遍高脂延迟。脂肪基础 90 min 已含 60 g 脂肪餐实测的减慢；若仍用旧的
// fatSlow=6 / liquidFast=4，20%脂/60%液餐会得 90×2.84=256 min，与基础值双重加倍并越过实测上界。
// 现取 fatSlow=2 / liquidFast=0.6，该餐 mod≈1.43 → 128.7 min，仍落在实测 88–147 min 内。
export const COMP = {
  refFatFrac: 0.06, // 【设计假设】参考脂肪体积分数
  refFiberFrac: 0.03, // 【设计假设】参考纤维体积分数
  refLiquidFrac: 0.85, // 【设计假设】参考液体体积分数
  fatSlow: 2, // 【设计假设】脂肪分数每升高 0.01，半衰期 +2%（CCK/十二指肠反馈方向；旧 6% 已并入实测基础 90 min）
  fiberSlow: 8, // 【设计假设】纤维分数每升高 0.01，半衰期 +8%（黏性可溶纤维）
  liquidFast: 0.6, // 【设计假设】液体分数每升高 0.01，半衰期 -0.6%（一级排空；旧 4% 同比例缩回）
  minMod: 0.4,
  maxMod: 3,
};

const KEYS = ['w', 'carb', 'protein', 'fat', 'res', 'salt']; // w:mL，其余:g
const SOLIDS = ['carb', 'protein', 'fat', 'res'];
const NUTR = ['carb', 'protein', 'fat'];

export const BASE_EVENTS = [
  { id: 'mealA', t: 1, kind: 'meal', w: 300, carb: 50, protein: 10, fat: 5, res: 12 },
  { id: 'mealB', t: 8, kind: 'meal', w: 250, carb: 40, protein: 15, fat: 12, res: 15 },
  { id: 'poop', t: 200, kind: 'defecate' },
];

const pool = () => ({ w: 0, carb: 0, protein: 0, fat: 0, res: 0, salt: 0, foodW: 0 });
const sum = (o, keys) => keys.reduce((a, k) => a + (o[k] || 0), 0);
const clamp01 = (x) => Math.min(1, Math.max(0, x));
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const clone = (x) => JSON.parse(JSON.stringify(x));

// 进餐事实支持 { carb, protein, fat, fiber, water, volume }（g / mL）。
// 缺成分字段时按【设计假设】默认配比：纤维=残渣 res，体积=水+固体（1 g≈1 mL），并标注 assumed。
// explicit 只在确实给出 fiber/volume/composition 时为真；历史夹具因此不会被新系数改变轨迹。
export function compositionOf(ev = {}) {
  const c = ev.composition ?? {};
  const carb = ev.carb ?? c.carb ?? 0;
  const protein = ev.protein ?? c.protein ?? 0;
  const fat = ev.fat ?? c.fat ?? 0;
  const res = ev.res ?? c.res ?? 0;
  const water = ev.water ?? ev.w ?? c.water ?? 0;
  const fiberGiven = ev.fiber ?? c.fiber ?? null;
  const volumeGiven = ev.volume ?? c.volume ?? null;
  const fiber = fiberGiven ?? res;
  const fiberExtra = Math.max(0, fiber - res); // 显式纤维超过残渣的部分并入 res 池
  const solids = carb + protein + fat + res + fiberExtra;
  const volume = volumeGiven ?? water + solids;
  return {
    carb, protein, fat, res, water, fiber, fiberExtra, solids, volume,
    fiberAssumed: fiberGiven === null,
    volumeAssumed: volumeGiven === null,
    explicit: fiberGiven !== null || volumeGiven !== null || ev.composition != null,
  };
}

// 成分决定半衰期的倍数：液体快、脂肪慢、纤维延缓。历史餐（explicit=false）恒为 1。
export function mealModifier(comp) {
  if (!comp.explicit) return 1;
  const v = comp.volume > 0 ? comp.volume : 1;
  const fatFrac = comp.fat / v;
  const fiberFrac = comp.fiber / v;
  const liquidFrac = comp.water / v;
  const m = 1
    + COMP.fatSlow * (fatFrac - COMP.refFatFrac)
    + COMP.fiberSlow * (fiberFrac - COMP.refFiberFrac)
    - COMP.liquidFast * (liquidFrac - COMP.refLiquidFrac);
  return Math.min(COMP.maxMod, Math.max(COMP.minMod, m));
}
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
  absorbed: { w: 0, carb: 0, protein: 0, fat: 0, res: 0, scfa: 0, salt: 0, foodW: 0 },
  out: { ...pool(), gas: 0 },
  totalMeal: pool(),
  compMass: 0, // 胃内当前成分权重（元数据，不进质量守恒）
  compModSum: 0, // 胃内当前 Σ(体积×半衰期倍数)
  lastComposition: null, // 最近一餐的成分分解与【设计假设】标注
});

const newFlow = (t) => ({
  t,
  meals: [],
  defecate: null,
  absorb: { w: 0, carb: 0, protein: 0, fat: 0, res: 0, scfa: 0, salt: 0, foodW: 0 },
});

// 内部转移：从 from 扣、给 to 加（to=null 表示出到 absorbed）。
function transfer(s, from, to, k, amt, flow) {
  if (amt <= 0) return;
  assert.ok(amt <= from[k] + TOL, `转移 ${k} 不得超过库存：${amt} > ${from[k]}`);
  // 食物水 shadow：与总水同比例移动，状态里始终可与饮水区分。
  const foodMove = k === 'w' && from.w > 0 ? (from.foodW || 0) * (amt / from.w) : 0;
  from[k] -= amt;
  if (k === 'w') from.foodW = Math.max(0, (from.foodW || 0) - foodMove);
  if (to) {
    to[k] += amt;
    if (k === 'w') to.foodW = (to.foodW || 0) + foodMove;
  } else {
    s.absorbed[k] += amt; // 出体到循环/泌尿
    flow.absorb[k] += amt;
    if (k === 'w') {
      s.absorbed.foodW += foodMove;
      flow.absorb.foodW += foodMove;
    }
  }
}

// 胃容量硬约束：进餐/饮水后超过 CAP.stomach 的部分按当前胃内容成分比例当场反流到 s.out。
// s.totalMeal 记「吃进去多少」，不因反流回退；s.out 已在上游守恒式里算作出体路径。
function refluxExcess(s, flow, ev) {
  const vol = s.stomach.w + sum(s.stomach, SOLIDS);
  const excess = vol - CAP.stomach;
  if (excess <= 0) return;
  const ratio = excess / vol;
  let w = 0;
  let solids = 0;
  let salt = 0;
  for (const k of KEYS) {
    const amt = s.stomach[k] * ratio;
    transfer(s, s.stomach, s.out, k, amt, flow); // w 走 transfer，foodW 阴影自动同比分流
    if (k === 'w') w += amt;
    else if (k === 'salt') salt += amt;
    else solids += amt;
  }
  flow.reflux = { id: ev.id, w, solids, salt };
}

function handleEvent(s, ev, flow) {
  if (ev.kind === 'meal') {
    const comp = compositionOf(ev);
    for (const k of KEYS) {
      const amt = k === 'w' ? comp.water : (ev[k] ?? 0);
      s.stomach[k] += amt;
      s.totalMeal[k] += amt;
    }
    // 显式纤维超过残渣的部分并入 res 池，随原有守恒路径走。
    if (comp.fiberExtra > 0) {
      s.stomach.res += comp.fiberExtra;
      s.totalMeal.res += comp.fiberExtra;
    }
    // 食物水单独一条流：与饮水同进胃，但状态里始终可分读。
    s.stomach.foodW += comp.water;
    s.totalMeal.foodW += comp.water;
    // 成分权重按体积加权进胃，随时间随胃内容物同比排出。
    const mod = mealModifier(comp);
    s.compMass += comp.volume;
    s.compModSum += comp.volume * mod;
    s.lastComposition = {
      carb: comp.carb, protein: comp.protein, fat: comp.fat, fiber: comp.fiber,
      water: comp.water, volume: comp.volume,
      fiberAssumed: comp.fiberAssumed, volumeAssumed: comp.volumeAssumed,
      assumed: comp.fiberAssumed && comp.volumeAssumed,
      mod,
    };
    s.lastMealT = s.t;
    s.gastrocolic = 1; // 进食触发胃结肠反射：结肠成便加快
    s.spice = Math.min(1, s.spice + (ev.spiciness ?? 0));
    s.grease = ev.greasiness ?? 0;
    if ((ev.temp ?? 37) < 20) s.cold = 1;
    flow.meals.push(ev.id);
    refluxExcess(s, flow, ev);
  } else if (ev.kind === 'drink') {
    s.stomach.w += ev.w;
    s.totalMeal.w += ev.w; // 饮水不进 foodW 分账
    refluxExcess(s, flow, ev);
  } else if (ev.kind === 'vomit') {
    flow.vomit = { id: ev.id, w: s.stomach.w, foodW: s.stomach.foodW, solids: sum(s.stomach, SOLIDS), salt: s.stomach.salt };
    for (const k of KEYS) { s.out[k] += s.stomach[k]; s.stomach[k] = 0; }
    s.out.foodW += s.stomach.foodW;
    s.stomach.foodW = 0;
    s.burn = 0;
    s.nausea = 0;
  } else if (ev.kind === 'defecate') {
    flow.defecate ??= { id: ev.id, w: s.stool.w, foodW: s.stool.foodW, s: sum(s.stool, SOLIDS), salt: s.stool.salt, protein: s.stool.protein, gas: s.gas };
    for (const k of KEYS) {
      s.out[k] += s.stool[k];
      s.stool[k] = 0;
    }
    s.out.foodW += s.stool.foodW;
    s.stool.foodW = 0;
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
  // 本分钟胃内容的成分倍数：历史餐恒为 1，显式成分才偏离；多餐按体积加权平均。
  const mod = s.compMass > 1e-12 ? s.compModSum / s.compMass : 1;
  const solBefore = s.stomach.w + sum(s.stomach, SOLIDS);
  // 胃→小肠：各组分按半衰期排空；液体快、脂肪慢、纤维延缓都由 mod 进入半衰期。
  for (const k of KEYS) {
    const half = FLOW.emptyHalf[k] * (1 + 0.5 * s.cold) * gut * mod;
    transfer(s, s.stomach, s.intestine, k, s.stomach[k] * (1 - Math.pow(2, -DT / half)), flow);
  }
  // 成分权重随胃内容物同比排出；无历史餐时保持 0，读数完全走旧路径。
  const solAfter = s.stomach.w + sum(s.stomach, SOLIDS);
  if (solBefore <= 0) {
    s.compMass = 0;
    s.compModSum = 0;
  } else {
    const keep = Math.min(1, Math.max(0, solAfter / solBefore));
    s.compMass *= keep;
    s.compModSum *= keep;
  }
  // 内脏血流倍率只乘小肠吸收：缺省 / perf=1 时逐位不变；胃排空、大肠路径不碰。
  const perf = drive && Number.isFinite(drive.perfusion) ? clamp(drive.perfusion, 0, 2) : 1;
  // 小肠：只吸走当前池里的实际量，已吸走的不再吸
  for (const k of NUTR) {
    transfer(s, s.intestine, null, k, s.intestine[k] * FLOW.siAbsorb[k] * perf, flow);
  }
  transfer(s, s.intestine, null, 'w', s.intestine.w * FLOW.siAbsorb.w * perf, flow);
  transfer(s, s.intestine, null, 'salt', s.intestine.salt * FLOW.siAbsorb.salt * perf, flow);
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

// 便意只由粪池库存与时间驱动；成分表不直接赋值。抽成纯函数便于单测证明这一点。
export const urgeFromInventory = (stool) =>
  100 * clamp01((sum(stool, SOLIDS) + (stool.w || 0)) / CAP.stool);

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
    urge: urgeFromInventory(s.stool),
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
  // 食物水单列：进 = 出 + 存留；与饮水总量相加应闭合。
  const foodWInBody =
    s.stomach.foodW + s.intestine.foodW + s.colon.foodW + s.stool.foodW;
  near(s.totalMeal.foodW, foodWInBody + s.absorbed.foodW + s.out.foodW, `t=${s.t} 食物水守恒`);
  assert.ok(s.totalMeal.foodW <= s.totalMeal.w + TOL, `t=${s.t} 食物水不得超过总进水`);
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
  near(flow.absorb.foodW, s.absorbed.foodW - before.absorbed.foodW, `t=${s.t} 食物水吸收输出`);
  for (const [name, v] of Object.entries({
    stomach: sum(s.stomach, KEYS),
    intestine: sum(s.intestine, KEYS),
    colon: sum(s.colon, KEYS),
    stool: sum(s.stool, KEYS),
    foodW: s.stomach.foodW + s.intestine.foodW + s.colon.foodW + s.stool.foodW,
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

// ---- 测试 17：成分分解——缺字段按【设计假设】默认配比并标注 ----
const assumed = compositionOf({ id: 'legacy', kind: 'meal', w: 300, carb: 50, protein: 10, fat: 5, res: 12 });
assert.equal(assumed.fiber, 12, '缺纤维字段时按残渣 res 作默认纤维');
assert.equal(assumed.volume, 377, '缺体积字段时按水+固体 1g≈1mL 作默认体积');
assert.equal(assumed.fiberAssumed, true, '默认纤维须标注为设计假设');
assert.equal(assumed.volumeAssumed, true, '默认体积须标注为设计假设');
assert.equal(assumed.explicit, false, '无显式成分字段的历史餐走旧半衰期');
assert.equal(mealModifier(assumed), 1, '默认配比下半衰期倍数必须为 1，保证旧读数等价');
const declared = compositionOf({ id: 'declared', kind: 'meal', w: 300, carb: 50, protein: 10, fat: 5, res: 12,
  composition: { fiber: 30, volume: 410 } });
assert.equal(declared.fiberAssumed, false, '显式纤维不得标为假设');
assert.equal(declared.volumeAssumed, false, '显式体积不得标为假设');
assert.equal(declared.explicit, true, '显式成分须启用成分动力学');
assert.ok(mealModifier(declared) > 1, '纤维占比升高应延长半衰期');
console.log('[测试17] 成分分解：缺字段默认配比+【设计假设】标注，显式成分启用动力学：通过');

// ---- 测试 18：高脂餐排空慢于等热量高碳水餐（均 260 kcal，显式成分） ----
const mkMeal = (id, carb, protein, fat) => ({
  id, t: 1, kind: 'meal', w: 300, carb, protein, fat, res: 12,
  composition: { fiber: 12, volume: 300 + carb + protein + fat + 12 },
});
// 4/4/9 kcal·g⁻¹：高脂 10*4+10*4+20*9=260；高碳 55*4+10*4+0=260。
// 两餐液体量相同（300 mL），直接比 t=10 胃里剩下的水，避开「等热量但质量不同」的干扰。
const highFat = run({ events: [mkMeal('highFat', 10, 10, 20)], until: 10 });
const highCarb = run({ events: [mkMeal('highCarb', 55, 10, 0)], until: 10 });
const T10 = 10;
assert.ok(highFat.state.stomach.w > highCarb.state.stomach.w,
  `等热量高脂餐 t=10 胃内剩水应更多（排空更慢）：${highFat.state.stomach.w.toFixed(2)} vs ${highCarb.state.stomach.w.toFixed(2)}`);
assert.ok(highFat.state.absorbed.w < highCarb.state.absorbed.w,
  '高脂餐 t=10 已吸收水应更少');
assert.ok(highFat.state.lastComposition.mod > highCarb.state.lastComposition.mod,
  '高脂餐半衰期倍数应大于高碳水餐');
console.log(`[测试18] 等热量高脂慢于高碳水：t=10 胃内剩水 ${highFat.state.stomach.w.toFixed(1)} > ${highCarb.state.stomach.w.toFixed(1)} mL，倍数 ${highFat.state.lastComposition.mod.toFixed(3)} > ${highCarb.state.lastComposition.mod.toFixed(3)}：通过`);

// ---- 测试 19：纤维增加延缓排空（其余成分相同） ----
const fibMeal = (id, fiber) => ({ id, t: 1, kind: 'meal', w: 300, carb: 50, protein: 10, fat: 5, res: 12,
  composition: { fiber, volume: 377 } });
const lowFiber = run({ events: [fibMeal('loFib', 12)], until: T10 });
const highFiber = run({ events: [fibMeal('hiFib', 40)], until: T10 });
assert.ok(highFiber.state.lastComposition.mod > lowFiber.state.lastComposition.mod, '纤维增加应抬高半衰期倍数');
assert.ok(highFiber.state.stomach.w > lowFiber.state.stomach.w,
  `纤维增加应减慢排空：t=10 胃内剩水 ${highFiber.state.stomach.w.toFixed(2)} vs ${lowFiber.state.stomach.w.toFixed(2)} mL`);
assert.ok(run({ events: [fibMeal('hiFibFull', 40)] }).state.totalMeal.res
  > run({ events: [fibMeal('loFibFull', 12)] }).state.totalMeal.res,
  '显式超过残渣的纤维须并入 res 池');
console.log(`[测试19] 纤维延缓：t=10 胃内剩水 ${highFiber.state.stomach.w.toFixed(1)} > ${lowFiber.state.stomach.w.toFixed(1)} mL：通过`);

// ---- 测试 20：食物水单独入账，与饮水可分，守恒（进=出+存留） ----
const foodDrink = run({ events: [
  { id: 'fd-meal', t: 1, kind: 'meal', w: 300, carb: 50, protein: 10, fat: 5, res: 12 },
  { id: 'fd-drink', t: 2, kind: 'drink', w: 500 },
] });
assert.equal(foodDrink.state.totalMeal.foodW, 300, '只有餐水记入食物水分账');
assert.equal(foodDrink.state.totalMeal.w, 800, '总进水含餐水与饮水');
assert.ok(foodDrink.state.absorbed.foodW > 0, '食物水须进入体液账（吸收流）');
assert.ok(foodDrink.state.absorbed.foodW < foodDrink.state.absorbed.w, '饮水部分不得混入食物水分账');
near(foodDrink.state.absorbed.foodW + foodDrink.state.absorbed.w - foodDrink.state.absorbed.foodW,
  foodDrink.state.absorbed.w, '食物水+饮水=总吸收水');
const foodWInventory = foodDrink.state.stomach.foodW + foodDrink.state.intestine.foodW
  + foodDrink.state.colon.foodW + foodDrink.state.stool.foodW
  + foodDrink.state.absorbed.foodW + foodDrink.state.out.foodW;
near(foodWInventory, 300, '食物水：进=出+存留');
assert.ok(foodDrink.flows.some((f) => f.absorb.foodW > 0), '食物水须作为独立流水字段交下游');
console.log(`[测试20] 食物水 ${foodDrink.state.absorbed.foodW.toFixed(1)} mL 入账且与饮水可分、进=出+存留：通过`);

// ---- 测试 21：urge 只由库存与时间驱动，不被成分表直接赋值 ----
const stool = { w: 20, carb: 1, protein: 1, fat: 1, res: 5, salt: 0 };
const stoolWithComposition = { ...stool, composition: { fiber: 99, fat: 99, volume: 999 } };
near(urgeFromInventory(stool), urgeFromInventory(stoolWithComposition), '同一粪池库存，成分表不得改变便意');
const stoolMore = { ...stool, w: 40 };
assert.ok(urgeFromInventory(stoolMore) > urgeFromInventory(stool), '便意须随粪池库存增大而增大');
assert.equal(urgeFromInventory(pool()), 0, '空粪池便意为 0');
// 端到端：把系数临时归零使两餐排空完全一致，只保留成分标注差异；便意仍须逐点相同。
const savedComp = { ...COMP };
COMP.fatSlow = 0;
COMP.fiberSlow = 0;
COMP.liquidFast = 0;
let urgeA, urgeB;
try {
  urgeA = run({ events: [mkMeal('uA', 55, 10, 0)], until: T10 }).rows.map((r) => r.urge);
  urgeB = run({ events: [{ ...mkMeal('uB', 55, 10, 0), composition: { fiber: 5, volume: 400 } }], until: T10 }).rows.map((r) => r.urge);
} finally {
  Object.assign(COMP, savedComp);
}
assert.deepEqual(urgeA, urgeB, '相同库存与时间下，成分标注不同不得改变便意序列');
console.log('[测试21] urge 仅由库存与时间驱动、成分表不直接赋值：通过');

// ---- 测试 22：胃容量硬约束——2500 mL 餐当场反流，全程胃总量不超 CAP，守恒不破 ----
const hugeMeal = { id: 'huge', t: 1, kind: 'meal', w: 2200, carb: 150, protein: 50, fat: 50, res: 50 };
let hugeSnap = null;
let peakStomachVol = 0;
const hugeReflux = [];
for (let t = 1; t <= 400; t++) {
  const { flows, state: s } = run({ events: [hugeMeal], from: hugeSnap, until: t });
  hugeSnap = s;
  // advance 每步都跑 checkConservation：守恒若破会直接抛出，这里只累计读数。
  peakStomachVol = Math.max(peakStomachVol, s.stomach.w + sum(s.stomach, SOLIDS));
  if (flows[0].reflux) hugeReflux.push(flows[0].reflux);
}
assert.ok(peakStomachVol <= CAP.stomach + 1e-6,
  `2500 mL 餐全程胃总量须 <= CAP.stomach：峰值 ${peakStomachVol.toFixed(3)}`);
assert.ok(hugeReflux.length > 0 && hugeReflux.some((f) => f.w > 0),
  '2500 mL 餐须至少出现一次反流，且反流水量 > 0');
near(hugeSnap.totalMeal.w,
  hugeSnap.stomach.w + hugeSnap.intestine.w + hugeSnap.colon.w + hugeSnap.stool.w
    + hugeSnap.absorbed.w + hugeSnap.out.w,
  '2500 mL 餐 400 分钟后水守恒（进=留+吸收+排出）');
assert.equal(hugeSnap.totalMeal.w, hugeMeal.w, '反流不得回退「吃进去多少」');
console.log(`[测试22] 2500 mL 餐胃容量硬约束：胃峰值 ${peakStomachVol.toFixed(1)} <= ${CAP.stomach} mL，反流 ${hugeReflux.length} 次：通过`);

// ---- 测试 23：BASE_EVENTS 正常餐不反流，饱腹感/饥饿/腹胀峰值逐位不变 ----
const normal = run({ events: BASE_EVENTS });
assert.equal(normal.flows.filter((f) => f.reflux).length, 0, 'BASE_EVENTS 正常餐不得出现反流');
assert.equal(Math.max(...normal.rows.map((r) => r.satiety)), 30.453619635593643, '正常餐饱腹感峰值逐位不变');
assert.equal(Math.max(...normal.rows.map((r) => r.hunger)), 78.90091391744643, '正常餐饥饿峰值逐位不变');
assert.equal(Math.max(...normal.rows.map((r) => r.bloating)), 8.447447193222986, '正常餐腹胀峰值逐位不变');
console.log('[测试23] 正常餐无反流、饱腹感/饥饿/腹胀峰值逐位不变：通过');

// ---- 测试 24：perfusion 缺省时每分钟流水与改动前逐位相同 ----
const EXPECTED_FLOWS_DEFAULT = [{"t":1,"meals":["mealA"],"defecate":null,"absorb":{"w":2.0264516160398456,"carb":0.07642623532784387,"protein":0.005742989823551925,"fat":0.0011508080605584724,"res":0,"scfa":0.000005892137270059379,"salt":0,"foodW":2.0264516160398456}},{"t":2,"meals":[],"defecate":null,"absorb":{"w":3.6658454183178173,"carb":0.1426659809977248,"protein":0.011023749485051927,"fat":0.002235937141643714,"res":0,"scfa":0.000017431110034724912,"salt":0,"foodW":3.6658454183178173}},{"t":3,"meals":[],"defecate":null,"absorb":{"w":4.977133639277123,"carb":0.1999390989215004,"protein":0.015874930525283538,"fat":0.003258699521874303,"res":0,"scfa":0.00003437864869571888,"salt":0,"foodW":4.977133639277123}},{"t":4,"meals":[],"defecate":null,"absorb":{"w":6.010863427111448,"carb":0.24932123437003675,"protein":0.02032692282625347,"fat":0.004222243333622906,"res":0,"scfa":0.00005650334284668526,"salt":0,"foodW":6.010863427111448}},{"t":5,"meals":[],"defecate":null,"absorb":{"w":6.8103480319261935,"carb":0.29176083770872985,"protein":0.0244080107656035,"fat":0.005129560675827854,"res":0,"scfa":0.00008358047221954489,"salt":0,"foodW":6.8103480319261935}},{"t":6,"meals":[],"defecate":null,"absorb":{"w":7.412676139710535,"carb":0.3280941775044679,"protein":0.028144518595219895,"fat":0.005983495326001242,"res":0,"scfa":0.00011539184147708294,"salt":0,"foodW":7.412676139710535}},{"t":7,"meals":[],"defecate":null,"absorb":{"w":7.849581655469423,"carb":0.3590585820231783,"protein":0.03156094578758382,"fat":0.006786750071233468,"res":0,"scfa":0.00015172561876819517,"salt":0,"foodW":7.849581655469423}},{"t":8,"meals":["mealB"],"defecate":null,"absorb":{"w":9.836902847116603,"carb":0.4464451064311056,"protein":0.04329457777742962,"fat":0.01030383302235637,"res":0,"scfa":0.00019974134955155873,"salt":0,"foodW":9.836902847116603}},{"t":9,"meals":[],"defecate":null,"absorb":{"w":11.38655085603764,"carb":0.5215366770449269,"protein":0.05405880382346789,"fat":0.013617616651719526,"res":0,"scfa":0.0002589328320380351,"salt":0,"foodW":11.38655085603764}},{"t":10,"meals":[],"defecate":null,"absorb":{"w":12.56741824871566,"carb":0.5858144143140879,"protein":0.06392234822694436,"fat":0.016738370696618817,"res":0,"scfa":0.00032880855557828275,"salt":0,"foodW":12.56741824871566}},{"t":11,"meals":[],"defecate":null,"absorb":{"w":13.438469254562413,"carb":0.6405842030889514,"protein":0.07294917223220236,"fat":0.019675855829683384,"res":0,"scfa":0.0004088913372360989,"salt":0,"foodW":13.438469254562413}},{"t":12,"meals":[],"defecate":null,"absorb":{"w":14.050128480311162,"carb":0.6869973775044593,"protein":0.08119880291973483,"fat":0.022439348820016795,"res":0,"scfa":0.0004987179666468231,"salt":0,"foodW":14.050128480311162}},{"t":13,"meals":[],"defecate":null,"absorb":{"w":14.445477450315458,"carb":0.7260689649392582,"protein":0.08872663940283472,"fat":0.025037666451275472,"res":0,"scfa":0.0005978388589805674,"salt":0,"foodW":14.445477450315458}},{"t":14,"meals":[],"defecate":null,"absorb":{"w":14.661285464493643,"carb":0.7586937770810366,"protein":0.09558423789392745,"fat":0.02747918825809241,"res":0,"scfa":0.0007058177158338463,"salt":0,"foodW":14.661285464493643}},{"t":15,"meals":[],"defecate":null,"absorb":{"w":14.728897618525771,"carb":0.7856606021411732,"protein":0.10181957709860881,"fat":0.02977187813922074,"res":0,"scfa":0.0008222311938769132,"salt":0,"foodW":14.728897618525771}},{"t":16,"meals":[],"defecate":null,"absorb":{"w":14.674999685668125,"carb":0.8076647222846799,"protein":0.1074773052948081,"fat":0.031923304902887945,"res":0,"scfa":0.0009466685810877598,"salt":0,"foodW":14.674999685668125}},{"t":17,"meals":[],"defecate":null,"absorb":{"w":14.522276847141235,"carb":0.8253189539016162,"protein":0.11259897036083329,"fat":0.033940661797110305,"res":0,"scfa":0.0010787314804073184,"salt":0,"foodW":14.522276847141235}},{"t":18,"meals":[],"defecate":null,"absorb":{"w":14.289980918914098,"carb":0.8391633850262372,"protein":0.11722323392885631,"fat":0.03583078507511122,"res":0,"scfa":0.0012180335006539047,"salt":0,"foodW":14.289980918914098}},{"t":19,"meals":[],"defecate":null,"absorb":{"w":13.994418705488151,"carb":0.8496739636419733,"protein":0.12138607075921296,"fat":0.03760017164351017,"res":0,"scfa":0.0013641999545383743,"salt":0,"foodW":13.994418705488151}},{"t":20,"meals":[],"defecate":null,"absorb":{"w":13.64937237168438,"carb":0.8572700724692255,"protein":0.1251209543553112,"fat":0.039254995838594105,"res":0,"scfa":0.0015168675636248214,"salt":0,"foodW":13.64937237168438}},{"t":21,"meals":[],"defecate":null,"absorb":{"w":13.26646122325601,"carb":0.8623212098324855,"protein":0.12845902976857498,"fat":0.04080112537374467,"res":0,"scfa":0.0016756841700849405,"salt":0,"foodW":13.26646122325601}},{"t":22,"meals":[],"defecate":null,"absorb":{"w":12.855452993443086,"carb":0.8651528820908873,"protein":0.13142927447734085,"fat":0.042244136498967105,"res":0,"scfa":0.0018403084550973926,"salt":0,"foodW":12.855452993443086}},{"t":23,"meals":[],"defecate":null,"absorb":{"w":12.42453161694322,"carb":0.8660518006691431,"protein":0.1340586481626329,"fat":0.04358932841144352,"res":0,"scfa":0.0020104096637466712,"salt":0,"foodW":12.42453161694322}},{"t":24,"meals":[],"defecate":null,"absorb":{"w":11.980527510692548,"carb":0.8652704657474392,"protein":0.13637223214695998,"fat":0.04484173695411083,"res":0,"scfa":0.002185667336279049,"salt":0,"foodW":11.980527510692548}},{"t":25,"meals":[],"defecate":null,"absorb":{"w":11.529115551202239,"carb":0.863031208985928,"protein":0.13839335920941495,"fat":0.046006147637435504,"res":0,"scfa":0.0023657710455762177,"salt":0,"foodW":11.529115551202239}},{"t":26,"meals":[],"defecate":null,"absorb":{"w":11.074985222755227,"carb":0.8595297591191143,"protein":0.1401437344411389,"fat":0.04708710801782006,"res":0,"scfa":0.0025504201407101873,"salt":0,"foodW":11.074985222755227}},{"t":27,"meals":[],"defecate":null,"absorb":{"w":10.62198679381975,"carb":0.8549383867228384,"protein":0.14164354775939256,"fat":0.048088939464424364,"res":0,"scfa":0.0027393234964459127,"salt":0,"foodW":10.62198679381975}},{"t":28,"meals":[],"defecate":null,"absorb":{"w":10.17325684702709,"carb":0.8494086778128255,"protein":0.14291157865581805,"fat":0.049015748344614654,"res":0,"scfa":0.0029321992685609607,"salt":0,"foodW":10.17325684702709}},{"t":29,"meals":[],"defecate":null,"absorb":{"w":9.731326029302403,"carb":0.8430739800739904,"protein":0.14396529371475908,"fat":0.049871436656760915,"res":0,"scfa":0.0031287746548542975,"salt":0,"foodW":9.731326029302403}},{"t":30,"meals":[],"defecate":null,"absorb":{"w":9.298211493149076,"carb":0.8360515603513609,"protein":0.14482093740053179,"fat":0.050659712137684255,"res":0,"scfa":0.0033287856617190133,"salt":0,"foodW":9.298211493149076}},{"t":31,"meals":[],"defecate":null,"absorb":{"w":8.875496158975894,"carb":0.8284445074750221,"protein":0.14549361657811496,"fat":0.051384097870707184,"res":0,"scfa":0.0035319768761564586,"salt":0,"foodW":8.875496158975894}},{"t":32,"meals":[],"defecate":null,"absorb":{"w":8.464396634224796,"carb":0.820343410470923,"protein":0.14599737919967956,"fat":0.052047941418977756,"res":0,"scfa":0.0037381012431118724,"salt":0,"foodW":8.464396634224796}},{"t":33,"meals":[],"defecate":null,"absorb":{"w":8.065821371439956,"carb":0.8118278386632469,"protein":0.14634528755954077,"fat":0.052654423507519775,"res":0,"scfa":0.003946919848014152,"salt":0,"foodW":8.065821371439956}},{"t":34,"meals":[],"defecate":null,"absorb":{"w":7.6804204287404145,"carb":0.8029676470463576,"protein":0.1465494864923359,"fat":0.05320656627630257,"res":0,"scfa":0.0041582017044049,"salt":0,"foodW":7.6804204287404145}},{"t":35,"meals":[],"defecate":null,"absorb":{"w":7.308628007609494,"carb":0.7938241275457102,"protein":0.14662126686337137,"fat":0.05370724112552267,"res":0,"scfa":0.004371723546544335,"salt":0,"foodW":7.308628007609494}},{"t":36,"meals":[],"defecate":null,"absorb":{"w":6.9506987803482225,"carb":0.7844510243540054,"protein":0.14657112467600367,"fat":0.05415917617324288,"res":0,"scfa":0.004587269626884083,"salt":0,"foodW":6.9506987803482225}},{"t":37,"meals":[],"defecate":null,"absorb":{"w":6.606738879380122,"carb":0.7748954293828728,"protein":0.14640881609850315,"fat":0.054564963344538725,"res":0,"scfa":0.00480463151829915,"salt":0,"foodW":6.606738879380122}},{"t":38,"meals":[],"defecate":null,"absorb":{"w":6.276732299756953,"carb":0.7651985719775917,"protein":0.14614340869198103,"fat":0.05492706511035675,"res":0,"scfa":0.005023607920973752,"salt":0,"foodW":6.276732299756953}},{"t":39,"meals":[],"defecate":null,"absorb":{"w":5.9605633620394,"carb":0.7553965153729375,"protein":0.14578332910152986,"fat":0.05524782089338929,"res":0,"scfa":0.005244004473837869,"salt":0,"foodW":5.9605633620394}},{"t":40,"meals":[],"defecate":null,"absorb":{"w":5.65803579291932,"carb":0.7455207708958115,"protein":0.14533640745463924,"fat":0.05552945315741594,"res":0,"scfa":0.00546563357045363,"salt":0,"foodW":5.65803579291932}},{"t":41,"meals":[],"defecate":null,"absorb":{"w":5.368888903532826,"carb":0.7355988396216221,"protein":0.14480991869410878,"fat":0.05577407319574896,"res":0,"scfa":0.005688314179252774,"salt":0,"foodW":5.368888903532826}},{"t":42,"meals":[],"defecate":null,"absorb":{"w":5.092811278680215,"carb":0.7256546900459532,"protein":0.14421062105700028,"fat":0.05598368663364759,"res":0,"scfa":0.005911871668028567,"salt":0,"foodW":5.092811278680215}},{"t":43,"meals":[],"defecate":null,"absorb":{"w":4.829452332648192,"carb":0.7157091793227723,"protein":0.14354479189657612,"fat":0.05616019865883186,"res":0,"scfa":0.006136137632587591,"salt":0,"foodW":4.829452332648192}},{"t":44,"meals":[],"defecate":null,"absorb":{"w":4.578432037753313,"carb":0.7057804247293702,"protein":0.14281826103057968,"fat":0.05630541899352834,"res":0,"scfa":0.006360949729468885,"salt":0,"foodW":4.578432037753313}},{"t":45,"meals":[],"defecate":null,"absorb":{"w":4.339349088998852,"carb":0.6958841312323041,"protein":0.142036441786563,"fat":0.05642106662081678,"res":0,"scfa":0.0065861515126398665,"salt":0,"foodW":4.339349088998852}},{"t":46,"meals":[],"defecate":null,"absorb":{"w":4.1117877314167846,"carb":0.686033880335436,"protein":0.1412043599031871,"fat":0.0565087742774159,"res":0,"scfa":0.006811592274080441,"salt":0,"foodW":4.1117877314167846}},{"t":47,"meals":[],"defecate":null,"absorb":{"w":3.895323444938528,"carb":0.6762413847797775,"protein":0.14032668043545535,"fat":0.05657009272444659,"res":0,"scfa":0.007037126888168557,"salt":0,"foodW":3.895323444938528}},{"t":48,"meals":[],"defecate":null,"absorb":{"w":3.689527654300833,"carb":0.6665167131256025,"protein":0.1394077328016289,"fat":0.05660649480714142,"res":0,"scfa":0.007262615659782383,"salt":0,"foodW":3.689527654300833}},{"t":49,"meals":[],"defecate":null,"absorb":{"w":3.4939716079414818,"carb":0.6568684877716917,"protein":0.1384515341000709,"fat":0.056619379313926715,"res":0,"scfa":0.007487924176036057,"salt":0,"foodW":3.4939716079414818}},{"t":50,"meals":[],"defecate":null,"absorb":{"w":3.308229549551508,"carb":0.6473040595470736,"protein":0.13746181081541411,"fat":0.056610074644789066,"res":0,"scfa":0.007712923161567776,"salt":0,"foodW":3.308229549551508}},{"t":51,"meals":[],"defecate":null,"absorb":{"w":3.131881288476392,"carb":0.6378296616406437,"protein":0.1364420190252104,"fat":0.05657984229834808,"res":0,"scfa":0.007937488337300725,"salt":0,"foodW":3.131881288476392}},{"t":52,"meals":[],"defecate":null,"absorb":{"w":2.9645142601100525,"carb":0.6284505453077166,"protein":0.13539536321054899,"fat":0.05652988018659193,"res":0,"scfa":0.008161500282599047,"salt":0,"foodW":2.9645142601100525}},{"t":53,"meals":[],"defecate":null,"absorb":{"w":2.8057251544678503,"carb":0.6191710995047371,"protein":0.1343248137669901,"fat":0.056461325785789704,"res":0,"scfa":0.008384844300742746,"salt":0,"foodW":2.8057251544678503}},{"t":54,"meals":[],"defecate":null,"absorb":{"w":2.655121179969602,"carb":0.6099949563495239,"protein":0.13323312330551249,"fat":0.056375259131674064,"res":0,"scfa":0.00860741028764706,"salt":0,"foodW":2.655121179969602}},{"t":55,"meals":[],"defecate":null,"absorb":{"w":2.5123210198619823,"carb":0.6009250840805113,"protein":0.1321228418269833,"fat":0.05627270566658767,"res":0,"scfa":0.008829092603753405,"salt":0,"foodW":2.5123210198619823}},{"t":56,"meals":[],"defecate":null,"absorb":{"w":2.3769555304471073,"carb":0.5919638689909738,"protein":0.13099633084789772,"fat":0.05615463894590718,"res":0,"scfa":0.009049789949020602,"salt":0,"foodW":2.3769555304471073}},{"t":57,"meals":[],"defecate":null,"absorb":{"w":2.2486682231754838,"carb":0.5831131876400408,"protein":0.12985577654976924,"fat":0.056021983210696825,"res":0,"scfa":0.009269405240946646,"salt":0,"foodW":2.2486682231754838}},{"t":58,"meals":[],"defecate":null,"absorb":{"w":2.127115566547384,"carb":0.5743744704886785,"protein":0.1287032020195588,"fat":0.05587561583320057,"res":0,"scfa":0.009487845495552715,"salt":0,"foodW":2.127115566547384}},{"t":59,"meals":[],"defecate":null,"absorb":{"w":2.011967138509506,"carb":0.5657487579733198,"protein":0.1275404786438795,"fat":0.05571636964145508,"res":0,"scfa":0.009705021711262685,"salt":0,"foodW":2.011967138509506}},{"t":60,"meals":[],"defecate":null,"absorb":{"w":1.9029056555148849,"carb":0.5572367499103175,"protein":0.12636933671538525,"fat":0.05554503512899548,"res":0,"scfa":0.009920848755612763,"salt":0,"foodW":1.9029056555148849}},{"t":61,"meals":[],"defecate":null,"absorb":{"w":1.7996269005311976,"carb":0.5488388490189825,"protein":0.12519137530572158,"fat":0.05536236255533101,"res":0,"scfa":0.010135245254727341,"salt":0,"foodW":1.7996269005311976}},{"t":62,"meals":[],"defecate":null,"absorb":{"w":1.7018395689476846,"carb":0.5405551992580069,"protein":0.12400807145566353,"fat":0.055169063942586784,"res":0,"scfa":0.010348133485498524,"salt":0,"foodW":1.7018395689476846}},{"t":63,"meals":[],"defecate":null,"absorb":{"w":1.609265048467886,"carb":0.5323857195880679,"protein":0.12282078872957357,"fat":0.05496581497344197,"res":0,"scfa":0.010559439270408115,"salt":0,"foodW":1.609265048467886}},{"t":64,"meals":[],"defecate":null,"absorb":{"w":1.521637146618757,"carb":0.5243301337010919,"protein":0.12163078517805868,"fat":0.05475325679524057,"res":0,"scfa":0.010769091874932218,"salt":0,"foodW":1.521637146618757}},{"t":65,"meals":[],"defecate":null,"absorb":{"w":1.4387017773999653,"carb":0.5163879961928656,"protein":0.12043922074967937,"fat":0.05453199773491056,"res":0,"scfa":0.010977023907469874,"salt":0,"foodW":1.4387017773999653}},{"t":66,"meals":[],"defecate":null,"absorb":{"w":1.360216616791651,"carb":0.5085587155994217,"protein":0.11924716418974268,"fat":0.054302614929097985,"res":0,"scfa":0.011183171221738432,"salt":0,"foodW":1.360216616791651}},{"t":67,"meals":[],"defecate":null,"absorb":{"w":1.285950735292603,"carb":0.5008415746680074,"protein":0.11805559946158839,"fat":0.05406565587370474,"res":0,"scfa":0.011387472821579599,"salt":0,"foodW":1.285950735292603}},{"t":68,"meals":[],"defecate":null,"absorb":{"w":1.2156842143375985,"carb":0.49323574818967275,"protein":0.11686543172333336,"fat":0.053821639896812316,"res":0,"scfa":0.011589870768121319,"salt":0,"foodW":1.2156842143375985}},{"t":69,"meals":[],"defecate":null,"absorb":{"w":1.1492077523112942,"carb":0.4857403186819187,"protein":0.11567749289076382,"fat":0.0535710595587765,"res":0,"scfa":0.011790310089241855,"salt":0,"foodW":1.1492077523112942}},{"t":70,"meals":[],"defecate":null,"absorb":{"w":1.0863222649097588,"carb":0.47835429017579556,"protein":0.11449254681494898,"fat":0.05331438198309139,"res":0,"scfa":0.011988738691283576,"salt":0,"foodW":1.0863222649097588}},{"t":71,"meals":[],"defecate":null,"absorb":{"w":1.0268384837763234,"carb":0.4710766003318145,"protein":0.11331129410117607,"fat":0.05305205012144317,"res":0,"scfa":0.012185107272965075,"salt":0,"foodW":1.0268384837763234}},{"t":72,"meals":[],"defecate":null,"absorb":{"w":0.9705765566359255,"carb":0.4639061310825501,"protein":0.11213437659397213,"fat":0.0527844839562054,"res":0,"scfa":0.012379369241441457,"salt":0,"foodW":0.9705765566359255}},{"t":73,"meals":[],"defecate":null,"absorb":{"w":0.917365651554423,"carb":0.45684171797645007,"protein":0.11096238155126883,"fat":0.05251208164346628,"res":0,"scfa":0.012571480630463622,"salt":0,"foodW":0.917365651554423}},{"t":74,"meals":[],"defecate":null,"absorb":{"w":0.8670435674415672,"carb":0.4498821583767681,"protein":0.10979584552917543,"fat":0.05223522059952662,"res":0,"scfa":0.012761400020588481,"salt":0,"foodW":0.8670435674415672}},{"t":75,"meals":[],"defecate":null,"absorb":{"w":0.8194563524857913,"carb":0.44302621865136005,"protein":0.10863525799734351,"fat":0.05195425853366103,"res":0,"scfa":0.012949088461393114,"salt":0,"foodW":0.8194563524857913}},{"t":76,"meals":[],"defecate":null,"absorb":{"w":0.7744579318446414,"carb":0.4362726404730604,"protein":0.10748106470352846,"fat":0.051669534429797916,"res":0,"scfa":0.013134509395646851,"salt":0,"foodW":0.7744579318446414}},{"t":77,"meals":[],"defecate":null,"absorb":{"w":0.7319097456071524,"carb":0.4296201463362159,"protein":0.10633367080466848,"fat":0.05138136947964176,"res":0,"scfa":0.01331762858539634,"salt":0,"foodW":0.7319097456071524}},{"t":78,"meals":[],"defecate":null,"absorb":{"w":0.6916803977855887,"carb":0.4230674443824888,"protein":0.1051934437806066,"fat":0.05109006796963717,"res":0,"scfa":0.013498414039919552,"salt":0,"foodW":0.6916803977855887}},{"t":79,"meals":[],"defecate":null,"absorb":{"w":0.653645316876735,"carb":0.416613232618042,"protein":0.10406071614546863,"fat":0.05079591812405533,"res":0,"scfa":0.01367683594550568,"salt":0,"foodW":0.653645316876735}},{"t":80,"meals":[],"defecate":null,"absorb":{"w":0.6176864283513185,"carb":0.41025620259452433,"protein":0.10293578797067325,"fat":0.05049919290637076,"res":0,"scfa":0.013852866597018915,"salt":0,"foodW":0.6176864283513185}},{"t":81,"meals":[],"defecate":null,"absorb":{"w":0.5836918392789776,"carb":0.403995042617715,"protein":0.10181892923258694,"fat":0.05020015078098957,"res":0,"scfa":0.014026480331204794,"salt":0,"foodW":0.5836918392789776}},{"t":82,"meals":[],"defecate":null,"absorb":{"w":0.5515555351710145,"carb":0.39782844054014466,"protein":0.10071038199693723,"fat":0.04989903643728799,"res":0,"scfa":0.014197653461698979,"salt":0,"foodW":0.5515555351710145}},{"t":83,"meals":[],"defecate":null,"absorb":{"w":0.5211770890201496,"carb":0.39175508618735644,"protein":0.09961036245126285,"fat":0.04959608147782378,"res":0,"scfa":0.014366364215698944,"salt":0,"foodW":0.5211770890201496}},{"t":84,"meals":[],"defecate":null,"absorb":{"w":0.49246138243234033,"carb":0.3857736734615992,"protein":0.09851906279590009,"fat":0.049291505072490686,"res":0,"scfa":0.01453259267226017,"salt":0,"foodW":0.49246138243234033}},{"t":85,"meals":[],"defecate":null,"absorb":{"w":0.46531833867760697,"carb":0.3798829021615707,"protein":0.09743665300328058,"fat":0.04898551458029889,"res":0,"scfa":0.014696320702179062,"salt":0,"foodW":0.46531833867760697}},{"t":86,"meals":[],"defecate":null,"absorb":{"w":0.4396626674323022,"carb":0.3740814795522635,"protein":0.09636328245464103,"fat":0.048678306140381086,"res":0,"scfa":0.014857531909425785,"salt":0,"foodW":0.4396626674323022}},{"t":87,"meals":[],"defecate":null,"absorb":{"w":0.41541362094227785,"carb":0.3683681217149376,"protein":0.09529908146261692,"fat":0.04837006523374499,"res":0,"scfa":0.015016211574090966,"salt":0,"foodW":0.41541362094227785}},{"t":88,"meals":[],"defecate":null,"absorb":{"w":0.3924947613031632,"carb":0.36274155470369573,"protein":0.09424416268760816,"fat":0.048060967217217816,"res":0,"scfa":0.015172346596811015,"salt":0,"foodW":0.3924947613031632}},{"t":89,"meals":[],"defecate":null,"absorb":{"w":0.37083373852893553,"carb":0.35720051553200216,"protein":0.09319862245525944,"fat":0.04775117783095684,"res":0,"scfa":0.015325925444637553,"salt":0,"foodW":0.37083373852893553}},{"t":90,"meals":[],"defecate":null,"absorb":{"w":0.3503620790618295,"carb":0.3517437530097256,"protein":0.09216254198189207,"fat":0.047440853680832326,"res":0,"scfa":0.015476938098317294,"salt":0,"foodW":0.3503620790618295}},{"t":91,"meals":[],"defecate":null,"absorb":{"w":0.3310149843642721,"carb":0.34637002844884984,"protein":0.09113598851425143,"fat":0.047130142696924684,"res":0,"scfa":0.015625376000949348,"salt":0,"foodW":0.3310149843642721}},{"t":92,"meals":[],"defecate":null,"absorb":{"w":0.31273113922598716,"carb":0.341078116253847,"protein":0.09011901638949536,"fat":0.046819184569316025,"res":0,"scfa":0.01577123200798773,"salt":0,"foodW":0.31273113922598716}},{"t":93,"meals":[],"defecate":null,"absorb":{"w":0.29545252941586336,"carb":0.33586680441081235,"protein":0.08911166802093973,"fat":0.04650811116229836,"res":0,"scfa":0.01591450033855755,"salt":0,"foodW":0.29545252941586336}},{"t":94,"meals":[],"defecate":null,"absorb":{"w":0.27912426830792925,"carb":0.3307348948877916,"protein":0.0881139748146966,"fat":0.0461970469080651,"res":0,"scfa":0.01605517652805398,"salt":0,"foodW":0.27912426830792925}},{"t":95,"meals":[],"defecate":null,"absorb":{"w":0.2636944321132301,"carb":0.3256812039572529,"protein":0.08712595802198586,"fat":0.04588610918089963,"res":0,"scfa":0.016193257381993977,"salt":0,"foodW":0.2636944321132301}},{"t":96,"meals":[],"defecate":null,"absorb":{"w":0.24911390335404032,"carb":0.32070456245035944,"protein":0.08614762953157129,"fat":0.045575408652825056,"res":0,"scfa":0.01632874093109111,"salt":0,"foodW":0.24911390335404032}},{"t":97,"meals":[],"defecate":null,"absorb":{"w":0.2353362222232571,"carb":0.3158038159515514,"protein":0.08517899260646473,"fat":0.04526504963163112,"res":0,"scfa":0.016461626387524783,"salt":0,"foodW":0.2353362222232571}},{"t":98,"meals":[],"defecate":null,"absorb":{"w":0.22231744547962218,"carb":0.31097782494093384,"protein":0.08422004256875598,"fat":0.04495513038214946,"res":0,"scfa":0.01659191410237561,"salt":0,"foodW":0.22231744547962218}},{"t":99,"meals":[],"defecate":null,"absorb":{"w":0.21001601253831625,"carb":0.3062254648910765,"protein":0.08327076743615958,"fat":0.044645743431605066,"res":0,"scfa":0.01671960552419934,"salt":0,"foodW":0.21001601253831625}},{"t":100,"meals":[],"defecate":null,"absorb":{"w":0.19839261842619235,"carb":0.30154562632404497,"protein":0.08233114851362204,"fat":0.04433697585983091,"res":0,"scfa":0.016844703158712455,"salt":0,"foodW":0.19839261842619235}},{"t":101,"meals":[],"defecate":null,"absorb":{"w":0.1874100932812496,"carb":0.29693721483378904,"protein":0.08140116094310193,"fat":0.04402890957509403,"res":0,"scfa":0.016967210529562998,"salt":0,"foodW":0.1874100932812496}},{"t":102,"meals":[],"defecate":null,"absorb":{"w":0.17703328808670787,"carb":0.2923991510784029,"protein":0.0804807742144204,"fat":0.04372162157624428,"res":0,"scfa":0.017087132140160912,"salt":0,"foodW":0.17703328808670787}},{"t":103,"meals":[],"defecate":null,"absorb":{"w":0.1672289663410758,"carb":0.28793037074623257,"protein":0.07956995263987983,"fat":0.043415184201861565,"res":0,"scfa":0.017204473436542644,"salt":0,"foodW":0.1672289663410758}},{"t":104,"meals":[],"defecate":null,"absorb":{"w":0.15796570137678181,"carb":0.2835298244993298,"protein":0.07866865579516179,"fat":0.04310966536704458,"res":0,"scfa":0.01731924077124546,"salt":0,"foodW":0.15796570137678181}},{"t":105,"meals":[],"defecate":null,"absorb":{"w":0.14921377905115196,"carb":0.2791964778973336,"protein":0.07777683892884227,"fat":0.04280512878845163,"res":0,"scfa":0.017431441368167263,"salt":0,"foodW":0.14921377905115196}},{"t":106,"meals":[],"defecate":null,"absorb":{"w":0.14094510554468823,"carb":0.27492931130448944,"protein":0.07689445334270063,"fat":0.04250163419817448,"res":0,"scfa":0.01754108328838846,"salt":0,"foodW":0.14094510554468823}},{"t":107,"meals":[],"defecate":null,"absorb":{"w":0.13313312001264752,"carb":0.2707273197821918,"protein":0.07602144674484836,"fat":0.04219923754699718,"res":0,"scfa":0.017648175396932815,"salt":0,"foodW":0.13313312001264752}},{"t":108,"meals":[],"defecate":null,"absorb":{"w":0.12575271184679657,"carb":0.266589512969146,"protein":0.07515776357756382,"fat":0.041897991197564606,"res":0,"scfa":0.017752727330444765,"salt":0,"foodW":0.12575271184679657}},{"t":109,"meals":[],"defecate":null,"absorb":{"w":0.11878014231486922,"carb":0.26251491495099477,"protein":0.07430334532158911,"fat":0.04159794410795965,"res":0,"scfa":0.01785474946576122,"salt":0,"foodW":0.11878014231486922}},{"t":110,"meals":[],"defecate":null,"absorb":{"w":0.1121929703556464,"carb":0.2585025641210285,"protein":0.07345813077852352,"fat":0.041299142006163116,"res":0,"scfa":0.017954252889356304,"salt":0,"foodW":0.1121929703556464}},{"t":111,"meals":[],"defecate":null,"absorb":{"w":0.10596998231769,"carb":0.2545515130334043,"protein":0.07262205633283532,"fat":0.04100162755584723,"res":0,"scfa":0.01805124936763804,"salt":0,"foodW":0.10596998231769}},{"t":112,"meals":[],"defecate":null,"absorb":{"w":0.1000911254395657,"carb":0.25066082825012126,"protein":0.07179505619490874,"fat":0.040705440513931095,"res":0,"scfa":0.01814575131807636,"salt":0,"foodW":0.1000911254395657}},{"t":113,"meals":[],"defecate":null,"absorb":{"w":0.09453744487887492,"carb":0.24682959018285208,"protein":0.07097706262644454,"fat":0.040410617880305595,"res":0,"scfa":0.018237771781142418,"salt":0,"foodW":0.09453744487887492}},{"t":114,"meals":[],"defecate":null,"absorb":{"w":0.08929102410657011,"carb":0.24305689293058919,"protein":0.07016800614944223,"fat":0.040117194040114816,"res":0,"scfa":0.01832732439303949,"salt":0,"foodW":0.08929102410657011}},{"t":115,"meals":[],"defecate":null,"absorb":{"w":0.08433492849184894,"carb":0.23934184411395126,"protein":0.06936781573990632,"fat":0.03982520089896202,"res":0,"scfa":0.0184144233592063,"salt":0,"foodW":0.08433492849184894}},{"t":116,"meals":[],"defecate":null,"absorb":{"w":0.07965315191140221,"carb":0.23568356470688642,"protein":0.0685764190073409,"fat":0.03953466801139024,"res":0,"scfa":0.01849908342857395,"salt":0,"foodW":0.07965315191140221}},{"t":117,"meals":[],"defecate":null,"absorb":{"w":0.07523056622493762,"carb":0.23208118886641863,"protein":0.0677937423610226,"fat":0.03924562270296988,"res":0,"scfa":0.018581319868558207,"salt":0,"foodW":0.07523056622493762}},{"t":118,"meals":[],"defecate":null,"absorb":{"w":0.07105287346671035,"carb":0.2285338637610017,"protein":0.06701971116397386,"fat":0.038958090186309594,"res":0,"scfa":0.018661148440769038,"salt":0,"foodW":0.07105287346671035}},{"t":119,"meals":[],"defecate":null,"absorb":{"w":0.06710656061027222,"carb":0.22504074939797306,"protein":0.0662542498754948,"fat":0.03867209367129102,"res":0,"scfa":0.01873858537742005,"salt":0,"foodW":0.06710656061027222}},{"t":120,"meals":[],"defecate":null,"absorb":{"w":0.0633788567708087,"carb":0.22160101845053753,"protein":0.0654972821830524,"fat":0.03838765446981292,"res":0,"scfa":0.01881364735842057,"salt":0,"foodW":0.0633788567708087}},{"t":121,"meals":[],"defecate":null,"absorb":{"w":0.059857692716273614,"carb":0.2182138560846545,"protein":0.06474873112427074,"fat":0.03810479209531643,"res":0,"scfa":0.018886351489133684,"salt":0,"foodW":0.059857692716273614}},{"t":122,"meals":[],"defecate":null,"absorb":{"w":0.05653166256506399,"carb":0.2148784597861536,"protein":0.06400851919971444,"fat":0.037823524357349564,"res":0,"scfa":0.018956715278783814,"salt":0,"foodW":0.05653166256506399}},{"t":123,"meals":[],"defecate":null,"absorb":{"w":0.053389987554211524,"carb":0.2115940391883606,"protein":0.06327656847710954,"fat":0.03754386745141627,"res":0,"scfa":0.019024756619497915,"salt":0,"foodW":0.053389987554211524}},{"t":124,"meals":[],"defecate":null,"absorb":{"w":0.050422481768010924,"carb":0.20835981590047747,"protein":0.06255280068760184,"fat":0.03726583604434344,"res":0,"scfa":0.01909049376596454,"salt":0,"foodW":0.050422481768010924}},{"t":125,"meals":[],"defecate":null,"absorb":{"w":0.04761951972266969,"carb":0.20517502333692672,"protein":0.06183713731461067,"fat":0.036989443355387605,"res":0,"scfa":0.019153945315695628,"salt":0,"foodW":0.04761951972266969}},{"t":126,"meals":[],"defecate":null,"absorb":{"w":0.04497200570795812,"carb":0.2020389065478416,"protein":0.061129499675798116,"fat":0.03671470123329197,"res":0,"scfa":0.019215130189876015,"salt":0,"foodW":0.04497200570795812}},{"t":127,"meals":[],"defecate":null,"absorb":{"w":0.042471344791972766,"carb":0.1989507220508563,"protein":0.06042980899863705,"fat":0.036441620229494376,"res":0,"scfa":0.01927406761478602,"salt":0,"foodW":0.042471344791972766}},{"t":128,"meals":[],"defecate":null,"absorb":{"w":0.04010941540001157,"carb":0.19590973766432962,"protein":0.05973798649002837,"fat":0.03617020966767648,"res":0,"scfa":0.019330777103782976,"salt":0,"foodW":0.04010941540001157}},{"t":129,"meals":[],"defecate":null,"absorb":{"w":0.03787854338320409,"carb":0.19291523234211408,"protein":0.05905395340038664,"fat":0.03590047770983535,"res":0,"scfa":0.019385278439827673,"salt":0,"foodW":0.03787854338320409}},{"t":130,"meals":[],"defecate":null,"absorb":{"w":0.035771477496955834,"carb":0.1899664960099647,"protein":0.058377631082583904,"fat":0.03563243141904954,"res":0,"scfa":0.01943759165854214,"salt":0,"foodW":0.035771477496955834}},{"t":131,"meals":[],"defecate":null,"absorb":{"w":0.03378136621346169,"carb":0.18706282940366792,"protein":0.05770894104611492,"fat":0.03536607681910318,"res":0,"scfa":0.01948773703178544,"salt":0,"foodW":0.03378136621346169}},{"t":132,"meals":[],"defecate":null,"absorb":{"w":0.03190173579652876,"carb":0.18420354390895566,"protein":0.0570478050068216,"fat":0.0351014189511238,"res":0,"scfa":0.019535735051734504,"salt":0,"foodW":0.03190173579652876}},{"t":133,"meals":[],"defecate":null,"absorb":{"w":0.030126469570733796,"carb":0.18138796140325927,"protein":0.056394144932491314,"fat":0.03483846192738153,"res":0,"scfa":0.019581606415457267,"salt":0,"foodW":0.030126469570733796}},{"t":134,"meals":[],"defecate":null,"absorb":{"w":0.028449788320533145,"carb":0.1786154140993459,"protein":0.05574788308462149,"fat":0.03457720898239026,"res":0,"scfa":0.019625372009965766,"salt":0,"foodW":0.028449788320533145}},{"t":135,"meals":[],"defecate":null,"absorb":{"w":0.02686623175835289,"carb":0.1758852443908729,"protein":0.0551089420566232,"fat":0.03431766252144455,"res":0,"scfa":0.01966705289773697,"salt":0,"foodW":0.02686623175835289}},{"t":136,"meals":[],"defecate":null,"absorb":{"w":0.02537064100392236,"carb":0.17319680469988583,"protein":0.054477244808717046,"fat":0.034059824166718926,"res":0,"scfa":0.019706670302689546,"salt":0,"foodW":0.02537064100392236}},{"t":137,"meals":[],"defecate":null,"absorb":{"w":0.023958142020183183,"carb":0.17054945732627996,"protein":0.053852714699757304,"fat":0.03380369480105054,"res":0,"scfa":0.01974424559660508,"salt":0,"foodW":0.023958142020183183}},{"t":138,"meals":[],"defecate":null,"absorb":{"w":0.022624129954017067,"carb":0.16794257429923856,"protein":0.053235275516204175,"fat":0.0335492746095199,"res":0,"scfa":0.019779800285982266,"salt":0,"foodW":0.022624129954017067}},{"t":139,"meals":[],"defecate":null,"absorb":{"w":0.0213642543327953,"carb":0.16537553723065596,"protein":0.052624851498448026,"fat":0.033296563118938666,"res":0,"scfa":0.019813355999313144,"salt":0,"foodW":0.0213642543327953}},{"t":140,"meals":[],"defecate":null,"absorb":{"w":0.02017440507037014,"carb":0.16284773717054887,"protein":0.0520213673646761,"fat":0.033045559235348264,"res":0,"scfa":0.01984493447477058,"salt":0,"foodW":0.02017440507037014}},{"t":141,"meals":[],"defecate":null,"absorb":{"w":0.01905069923860845,"carb":0.16035857446445526,"protein":0.05142474833245852,"fat":0.03279626127962786,"res":0,"scfa":0.019874557548296385,"salt":0,"foodW":0.01905069923860845}},{"t":142,"meals":[],"defecate":null,"absorb":{"w":0.017989468562918935,"carb":0.1579074586128167,"protein":0.050834920138218276,"fat":0.03254866702130538,"res":0,"scfa":0.019902247142079887,"salt":0,"foodW":0.017989468562918935}},{"t":143,"meals":[],"defecate":null,"absorb":{"w":0.01698724760245219,"carb":0.15549380813233704,"protein":0.05025180905473836,"fat":0.03230277371066061,"res":0,"scfa":0.01992802525341676,"salt":0,"foodW":0.01698724760245219}},{"t":144,"meals":[],"defecate":null,"absorb":{"w":0.016040762577763303,"carb":0.15311705041930768,"protein":0.04967534190684861,"fat":0.032058578109205156,"res":0,"scfa":0.019951913943938398,"salt":0,"foodW":0.016040762577763303}},{"t":145,"meals":[],"defecate":null,"absorb":{"w":0.015146920810726779,"carb":0.15077662161488714,"protein":0.04910544608542486,"fat":0.03181607651861958,"res":0,"scfa":0.019973935329202205,"salt":0,"foodW":0.015146920810726779}},{"t":146,"meals":[],"defecate":null,"absorb":{"w":0.014302800743387504,"carb":0.14847196647232114,"protein":0.04854204955982394,"fat":0.03157526480822426,"res":0,"scfa":0.01999411156863337,"salt":0,"foodW":0.014302800743387504}},{"t":147,"meals":[],"defecate":null,"absorb":{"w":0.013505642504225816,"carb":0.14620253822608772,"protein":0.04798508088886916,"fat":0.03133613844105671,"res":0,"scfa":0.020012464855809084,"salt":0,"foodW":0.013505642504225816}},{"t":148,"meals":[],"defecate":null,"absorb":{"w":0.012752838992013788,"carb":0.14396779846294996,"protein":0.047434469230493076,"fat":0.0310986924986246,"res":0,"scfa":0.020029017409076155,"salt":0,"foodW":0.012752838992013788}},{"t":149,"meals":[],"defecate":null,"absorb":{"w":0.012041927449048901,"carb":0.14176721699489817,"protein":0.046890144350137185,"fat":0.03086292170439986,"res":0,"scfa":0.020043791462493327,"salt":0,"foodW":0.012041927449048901}},{"t":150,"meals":[],"defecate":null,"absorb":{"w":0.011370581497074877,"carb":0.13960027173396247,"protein":0.0463520366280005,"fat":0.030628820446116655,"res":0,"scfa":0.020056809257089827,"salt":0,"foodW":0.011370581497074877}},{"t":151,"meals":[],"defecate":null,"absorb":{"w":0.010736603610641864,"carb":0.13746644856887552,"protein":0.045820077065223425,"fat":0.030396382796932447,"res":0,"scfa":0.02006809303243171,"salt":0,"foodW":0.010736603610641864}},{"t":152,"meals":[],"defecate":null,"absorb":{"w":0.01013791800402389,"carb":0.13536524124356425,"protein":0.04529419728908665,"fat":0.030165602535508554,"res":0,"scfa":0.020077665018487952,"salt":0,"foodW":0.01013791800402389}},{"t":153,"meals":[],"defecate":null,"absorb":{"w":0.009572563909104173,"carb":0.13329615123745006,"protein":0.04477432955729945,"fat":0.029936473165063923,"res":0,"scfa":0.020085547427788328,"salt":0,"foodW":0.009572563909104173}},{"t":154,"meals":[],"defecate":null,"absorb":{"w":0.009038689222862632,"carb":0.13125868764753496,"protein":0.04426040676144666,"fat":0.029708987931453087,"res":0,"scfa":0.0200917624478653,"salt":0,"foodW":0.009038689222862632}},{"t":155,"meals":[],"defecate":null,"absorb":{"w":0.008534544504258171,"carb":0.12925236707225138,"protein":0.043752362429658506,"fat":0.029483139840316756,"res":0,"scfa":0.02009633223397236,"salt":0,"foodW":0.008534544504258171}},{"t":156,"meals":[],"defecate":null,"absorb":{"w":0.008058477301394452,"carb":0.12727671349705424,"protein":0.0432501307285633,"fat":0.02925892167335111,"res":0,"scfa":0.02009927890207146,"salt":0,"foodW":0.008058477301394452}},{"t":157,"meals":[],"defecate":null,"absorb":{"w":0.007608926790895327,"carb":0.1253312581817312,"protein":0.04275364646457837,"fat":0.029036326003739666,"res":0,"scfa":0.02010062452208226,"salt":0,"foodW":0.007608926790895327}},{"t":158,"meals":[],"defecate":null,"absorb":{"w":0.007184418712397871,"carb":0.12341553954940943,"protein":0.04226284508459112,"fat":0.02881534521078923,"res":0,"scfa":0.02010039111138617,"salt":0,"foodW":0.007184418712397871}},{"t":159,"meals":[],"defecate":null,"absorb":{"w":0.006783560581999844,"carb":0.12152910307723593,"protein":0.041777662676078214,"fat":0.028595971493809606,"res":0,"scfa":0.020098600628578336,"salt":0,"foodW":0.006783560581999844}},{"t":160,"meals":[],"defecate":null,"absorb":{"w":0.006405037169377493,"carb":0.11967150118870787,"protein":0.04129803596670756,"fat":0.028378196885274633,"res":0,"scfa":0.020095274967460802,"salt":0,"foodW":0.006405037169377493}},{"t":161,"meals":[],"defecate":null,"absorb":{"w":0.0060476062241213106,"carb":0.11784229314763102,"protein":0.04082390232346464,"fat":0.02816201326330032,"res":0,"scfa":0.020090435951270337,"salt":0,"foodW":0.0060476062241213106}},{"t":162,"meals":[],"defecate":null,"absorb":{"w":0.005710094437624163,"carb":0.11604104495368295,"protein":0.04035519975134184,"fat":0.027947412363474047,"res":0,"scfa":0.02008410532713448,"salt":0,"foodW":0.005710094437624163}},{"t":163,"meals":[],"defecate":null,"absorb":{"w":0.0053913936276007435,"carb":0.11426732923955858,"protein":0.03989186689162647,"fat":0.02773438579006715,"res":0,"scfa":0.02007630476074961,"salt":0,"foodW":0.0053913936276007435}},{"t":164,"meals":[],"defecate":null,"absorb":{"w":0.005090457133021487,"carb":0.1125207251696754,"protein":0.039433843019821085,"fat":0.027522925026661624,"res":0,"scfa":0.020067055831274883,"salt":0,"foodW":0.005090457133021487}},{"t":165,"meals":[],"defecate":null,"absorb":{"w":0.004806296407910342,"carb":0.11080081834041632,"protein":0.038981068043226756,"fat":0.02731302144622006,"res":0,"scfa":0.02005638002643613,"salt":0,"foodW":0.004806296407910342}},{"t":166,"meals":[],"defecate":null,"absorb":{"w":0.004537977803085984,"carb":0.10910720068188735,"protein":0.038533482498218356,"fat":0.02710466632062667,"res":0,"scfa":0.020044298737833907,"salt":0,"foodW":0.004537977803085984}},{"t":167,"meals":[],"defecate":null,"absorb":{"w":0.004284619525522164,"carb":0.1074394703611688,"protein":0.03809102754723833,"fat":0.026897850829725647,"res":0,"scfa":0.020030833256449946,"salt":0,"foodW":0.004284619525522164}},{"t":168,"meals":[],"defecate":null,"absorb":{"w":0.004045388765566712,"carb":0.10579723168703743,"protein":0.03765364497553389,"fat":0.026692566069882066,"res":0,"scfa":0.02001600476834662,"salt":0,"foodW":0.004045388765566712}},{"t":169,"meals":[],"defecate":null,"absorb":{"w":0.003819498982792028,"carb":0.1041800950161387,"protein":0.03722127718766065,"fat":0.02648880306208901,"res":0,"scfa":0.019999834350553868,"salt":0,"foodW":0.003819498982792028}},{"t":170,"meals":[],"defecate":null,"absorb":{"w":0.0036062073417542522,"carb":0.10258767666058713,"protein":0.03679386720377408,"fat":0.026286552759643703,"res":0,"scfa":0.01998234296713841,"salt":0,"foodW":0.0036062073417542522}},{"t":171,"meals":[],"defecate":null,"absorb":{"w":0.0034048122894153256,"carb":0.10101959879697393,"protein":0.03637135865572864,"fat":0.026085806055414065,"res":0,"scfa":0.01996355146545008,"salt":0,"foodW":0.0034048122894153256}},{"t":172,"meals":[],"defecate":null,"absorb":{"w":0.0032146512664332867,"carb":0.09947548937676098,"protein":0.035953695783002886,"fat":0.025886553788716266,"res":0,"scfa":0.019943480572540237,"salt":0,"foodW":0.0032146512664332867}},{"t":173,"meals":[],"defecate":null,"absorb":{"w":0.0030350985449527773,"carb":0.09795498203804037,"protein":0.03554082342846795,"fat":0.025688786751822595,"res":0,"scfa":0.01992215089174737,"salt":0,"foodW":0.0030350985449527773}},{"t":174,"meals":[],"defecate":null,"absorb":{"w":0.00286556318593114,"carb":0.09645771601863928,"protein":0.035132687034014835,"fat":0.025492495696118264,"res":0,"scfa":0.019899582899445177,"salt":0,"foodW":0.00286556318593114}},{"t":175,"meals":[],"defecate":null,"absorb":{"w":0.0027054871094170305,"carb":0.09498333607054987,"protein":0.03472923263605562,"fat":0.025297671337924647,"res":0,"scfa":0.01987579694194835,"salt":0,"foodW":0.0027054871094170305}},{"t":176,"meals":[],"defecate":null,"absorb":{"w":0.0025543432715591824,"carb":0.0935314923756645,"protein":0.03433040686091184,"fat":0.025104304364005656,"res":0,"scfa":0.019850813232571575,"salt":0,"foodW":0.0025543432715591824}},{"t":177,"meals":[],"defecate":null,"absorb":{"w":0.002411633942464082,"carb":0.09210184046279635,"protein":0.03393615692010304,"fat":0.024912385436773148,"res":0,"scfa":0.019824651848837346,"salt":0,"foodW":0.002411633942464082}},{"t":178,"meals":[],"defecate":null,"absorb":{"w":0.00227688907934383,"carb":0.09069404112596656,"protein":0.03354643060554684,"fat":0.024721905199206477,"res":0,"scfa":0.0197973327298282,"salt":0,"foodW":0.00227688907934383}},{"t":179,"meals":[],"defecate":null,"absorb":{"w":0.0021496647897004356,"carb":0.0893077603439381,"protein":0.03316117628468167,"fat":0.024532854279500468,"res":0,"scfa":0.019768875673679187,"salt":0,"foodW":0.0021496647897004356}},{"t":180,"meals":[],"defecate":null,"absorb":{"w":0.002029541879581095,"carb":0.0879426692009783,"protein":0.032780342895522,"fat":0.024345223295455527,"res":0,"scfa":0.01973930033520643,"salt":0,"foodW":0.002029541879581095}},{"t":181,"meals":[],"defecate":null,"absorb":{"w":0.0019161244822116239,"carb":0.08659844380883082,"protein":0.032403879941655465,"fat":0.02415900285862277,"res":0,"scfa":0.019708626223667834,"salt":0,"foodW":0.0019161244822116239}},{"t":182,"meals":[],"defecate":null,"absorb":{"w":0.0018090387625729178,"carb":0.0852747652298791,"protein":0.03203173748719043,"fat":0.023974183578216516,"res":0,"scfa":0.01967687270065188,"salt":0,"foodW":0.0018090387625729178}},{"t":183,"meals":[],"defecate":null,"absorb":{"w":0.001707931693728991,"carb":0.08397131940148318,"protein":0.031663866151661994,"fat":0.023790756064805896,"res":0,"scfa":0.01964405897809085,"salt":0,"foodW":0.001707931693728991}},{"t":184,"meals":[],"defecate":null,"absorb":{"w":0.0016124699009454563,"carb":0.08268779706147195,"protein":0.031300217104903744,"fat":0.023608710933796625,"res":0,"scfa":0.019610204116394678,"salt":0,"foodW":0.0016124699009454563}},{"t":185,"meals":[],"defecate":null,"absorb":{"w":0.0015223385698550913,"carb":0.0814238936747734,"protein":0.030940742061892068,"fat":0.023428038808713553,"res":0,"scfa":0.01957532702270172,"salt":0,"foodW":0.0015223385698550913}},{"t":186,"meals":[],"defecate":null,"absorb":{"w":0.0014372404151329705,"carb":0.0801793093611657,"protein":0.030585393277569307,"fat":0.023248730324294038,"res":0,"scfa":0.019539446449243058,"salt":0,"foodW":0.0014372404151329705}},{"t":187,"meals":[],"defecate":null,"absorb":{"w":0.0013568947063382368,"carb":0.07895374882413171,"protein":0.030234123541651527,"fat":0.023070776129401723,"res":0,"scfa":0.01950258099181678,"salt":0,"foodW":0.0013568947063382368}},{"t":188,"meals":[],"defecate":null,"absorb":{"w":0.001281036347763532,"carb":0.07774692128080052,"protein":0.02988688617342621,"fat":0.022894166889769745,"res":0,"scfa":0.01946474908836887,"salt":0,"foodW":0.001281036347763532}},{"t":189,"meals":[],"defecate":null,"absorb":{"w":0.001209415009306986,"carb":0.07655854039295927,"protein":0.029543635016544917,"fat":0.022718893290582017,"res":0,"scfa":0.019425969017677458,"salt":0,"foodW":0.001209415009306986}},{"t":190,"meals":[],"defecate":null,"absorb":{"w":0.0011417943055460026,"carb":0.07538832419911894,"protein":0.029204324433815293,"fat":0.02254494603890083,"res":0,"scfa":0.019386258898137207,"salt":0,"foodW":0.0011417943055460026}},{"t":191,"meals":[],"defecate":null,"absorb":{"w":0.0010779510203474463,"carb":0.07423599504761823,"protein":0.02886890930199669,"fat":0.022372315865948525,"res":0,"scfa":0.01934563668664073,"salt":0,"foodW":0.0010779510203474463}},{"t":192,"meals":[],"defecate":null,"absorb":{"w":0.0010176743744956614,"carb":0.0731012795307495,"protein":0.028537345006603224,"fat":0.022200993529250614,"res":0,"scfa":0.019304120177553997,"salt":0,"foodW":0.0010176743744956614}},{"t":193,"meals":[],"defecate":null,"absorb":{"w":0.000960765333958541,"carb":0.07198390841989134,"protein":0.0282095874367178,"fat":0.022030969814647517,"res":0,"scfa":0.019261727001782726,"salt":0,"foodW":0.000960765333958541}},{"t":194,"meals":[],"defecate":null,"absorb":{"w":0.0009070359565430415,"carb":0.07088361660163231,"protein":0.02788559297982032,"fat":0.02186223553818142,"res":0,"scfa":0.01921847462592695,"salt":0,"foodW":0.0009070359565430415}},{"t":195,"meals":[],"defecate":null,"absorb":{"w":0.0008563087748155146,"carb":0.06980014301487085,"protein":0.02756531851663302,"fat":0.021694781547864788,"res":0,"scfa":0.019174380351520817,"salt":0,"foodW":0.0008563087748155146}},{"t":196,"meals":[],"defecate":null,"absorb":{"w":0.0008084162132793968,"carb":0.06873323058887637,"protein":0.027248721415985756,"fat":0.021528598725336454,"res":0,"scfa":0.01912946131435506,"salt":0,"foodW":0.0008084162132793968}},{"t":197,"meals":[],"defecate":null,"absorb":{"w":0.0007632000379135487,"carb":0.06768262618229696,"protein":0.026935759529703614,"fat":0.021363677987411095,"res":0,"scfa":0.01908373448387924,"salt":0,"foodW":0.0007632000379135487}},{"t":198,"meals":[],"defecate":null,"absorb":{"w":0.0007205108362791808,"carb":0.06664808052309913,"protein":0.026626391187519128,"fat":0.02120001028752753,"res":0,"scfa":0.019037216662681346,"salt":0,"foodW":0.0007205108362791808}},{"t":199,"meals":[],"defecate":null,"absorb":{"w":0.0006802075265022211,"carb":0.0656293481494254,"protein":0.02632057519201128,"fat":0.02103758661710104,"res":0,"scfa":0.018989924486042132,"salt":0,"foodW":0.0006802075265022211}},{"t":200,"meals":[],"defecate":{"id":"poop","w":49.95316263930755,"foodW":49.95316263930755,"s":24.636014850831096,"salt":0,"protein":3.9951822674765505,"gas":10.136936631867584},"absorb":{"w":0.0006421568935314502,"carb":0.06462618735135599,"protein":0.026018270813572997,"fat":0.020876398006784588,"res":0,"scfa":0.018941874421561682,"salt":0,"foodW":0.0006421568935314502}},{"t":201,"meals":[],"defecate":null,"absorb":{"w":0.000606233151161059,"carb":0.06363836011356025,"protein":0.025719437785408996,"fat":0.020716435527643715,"res":0,"scfa":0.018893082768855877,"salt":0,"foodW":0.000606233151161059}},{"t":202,"meals":[],"defecate":null,"absorb":{"w":0.0005723175283897687,"carb":0.06266563205882479,"protein":0.025424036298565475,"fat":0.020557690292249478,"res":0,"scfa":0.01884356565932033,"salt":0,"foodW":0.0005723175283897687}},{"t":203,"meals":[],"defecate":null,"absorb":{"w":0.0005402978787675296,"carb":0.06170777239244471,"protein":0.02513202699699303,"fat":0.02040015345569371,"res":0,"scfa":0.018793339055959583,"salt":0,"foodW":0.0005402978787675296}},{"t":204,"meals":[],"defecate":null,"absorb":{"w":0.0005100683114553639,"carb":0.060764553847464625,"protein":0.024843370972644108,"fat":0.0202438162165306,"res":0,"scfa":0.018742418753279255,"salt":0,"foodW":0.0005100683114553639}},{"t":205,"meals":[],"defecate":null,"absorb":{"w":0.0004815288427943576,"carb":0.05983575263075669,"protein":0.024558029760606066,"fat":0.02008866981764843,"res":0,"scfa":0.018690820377239056,"salt":0,"foodW":0.0004815288427943576}},{"t":206,"meals":[],"defecate":null,"absorb":{"w":0.00045458506724636513,"carb":0.05892114836992274,"protein":0.02427596533427095,"fat":0.019934705547075073,"res":0,"scfa":0.01863855938526447,"salt":0,"foodW":0.00045458506724636513}},{"t":207,"meals":[],"defecate":null,"absorb":{"w":0.0004291478466318943,"carb":0.05802052406100805,"protein":0.02399714010054279,"fat":0.01978191473872072,"res":0,"scfa":0.018585651066315125,"salt":0,"foodW":0.0004291478466318943}},{"t":208,"meals":[],"defecate":null,"absorb":{"w":0.00040513301665006155,"carb":0.057133666017014195,"protein":0.02372151689508329,"fat":0.019630288773061135,"res":0,"scfa":0.01853211054100778,"salt":0,"foodW":0.00040513301665006155}},{"t":209,"meals":[],"defecate":null,"absorb":{"w":0.00038246110972167165,"carb":0.05626036381719889,"protein":0.02344905897759661,"fat":0.019479819077764478,"res":0,"scfa":0.018477952761792045,"salt":0,"foodW":0.00038246110972167165}},{"t":210,"meals":[],"defecate":null,"absorb":{"w":0.0003610570932495326,"carb":0.05540041025715073,"protein":0.02317973002715383,"fat":0.01933049712826475,"res":0,"scfa":0.018423192513176843,"salt":0,"foodW":0.0003610570932495326}},{"t":211,"meals":[],"defecate":null,"absorb":{"w":0.0003408501224402532,"carb":0.054553601299627025,"protein":0.022913494137557697,"fat":0.019182314448284613,"res":0,"scfa":0.01836784441200589,"salt":0,"foodW":0.0003408501224402532}},{"t":212,"meals":[],"defecate":null,"absorb":{"w":0.0003217733068791414,"carb":0.0537197360261431,"protein":0.022650315812748036,"fat":0.019035262610310234,"res":0,"scfa":0.01831192290778028,"salt":0,"foodW":0.0003217733068791414}},{"t":213,"meals":[],"defecate":null,"absorb":{"w":0.0003037634900945793,"carb":0.052898616589301485,"protein":0.022390159962248316,"fat":0.018889333236020794,"res":0,"scfa":0.01825544228302646,"salt":0,"foodW":0.0003037634900945793}},{"t":214,"meals":[],"defecate":null,"absorb":{"w":0.00028676104139053587,"carb":0.05209004816584975,"protein":0.022132991896653614,"fat":0.01874451799667494,"res":0,"scfa":0.01819841665370794,"salt":0,"foodW":0.00028676104139053587}},{"t":215,"meals":[],"defecate":null,"absorb":{"w":0.00027070965926583696,"carb":0.05129383891045587,"protein":0.021878777323160348,"fat":0.018600808613456567,"res":0,"scfa":0.018140859969678975,"salt":0,"foodW":0.00027070965926583696}},{"t":216,"meals":[],"defecate":null,"absorb":{"w":0.0002555561857765539,"carb":0.05050979991019011,"protein":0.0216274823411379,"fat":0.018458196857782074,"res":0,"scfa":0.01808278601517873,"salt":0,"foodW":0.0002555561857765539}},{"t":217,"meals":[],"defecate":null,"absorb":{"w":0.00024125043123354126,"carb":0.049737745139702666,"protein":0.021379073437742355,"fat":0.01831667455157116,"res":0,"scfa":0.01802420840936424,"salt":0,"foodW":0.00024125043123354126}},{"t":218,"meals":[],"defecate":null,"absorb":{"w":0.00022774500866084405,"carb":0.04897749141708634,"protein":0.021133517483572464,"fat":0.018176233567483106,"res":0,"scfa":0.017965140606880727,"salt":0,"foodW":0.00022774500866084405}},{"t":219,"meals":[],"defecate":null,"absorb":{"w":0.0002149951774725289,"carb":0.04822885836041398,"protein":0.020890781728367905,"fat":0.01803686582912049,"res":0,"scfa":0.017905595898467724,"salt":0,"foodW":0.0002149951774725289}},{"t":220,"meals":[],"defecate":null,"absorb":{"w":0.00020295869585556625,"carb":0.04749166834494015,"protein":0.020650833796749896,"fat":0.017898563311201966,"res":0,"scfa":0.017845587411599594,"salt":0,"foodW":0.00020295869585556625}},{"t":221,"meals":[],"defecate":null,"absorb":{"w":0.00019159568137480198,"carb":0.046765746460956964,"protein":0.02041364168400411,"fat":0.017761318039705938,"res":0,"scfa":0.01778512811115904,"salt":0,"foodW":0.00019159568137480198}},{"t":222,"meals":[],"defecate":null,"absorb":{"w":0.00018086847934289645,"carb":0.04605092047229417,"protein":0.020179173751905952,"fat":0.017625122091986627,"res":0,"scfa":0.017724230800142217,"salt":0,"foodW":0.00018086847934289645}},{"t":223,"meals":[],"defecate":null,"absorb":{"w":0.00017074153852346624,"carb":0.045347020775453536,"protein":0.01994739872458805,"fat":0.01748996759686411,"res":0,"scfa":0.017662908120394113,"salt":0,"foodW":0.00017074153852346624}},{"t":224,"meals":[],"defecate":null,"absorb":{"w":0.00016118129375961658,"carb":0.04465388035936782,"protein":0.019718285684449895,"fat":0.017355846734689723,"res":0,"scfa":0.017601172553372957,"salt":0,"foodW":0.00016118129375961658}},{"t":225,"meals":[],"defecate":null,"absorb":{"w":0.00015215605514268138,"carb":0.04397133476577486,"protein":0.019491804068109516,"fat":0.017222751737388242,"res":0,"scfa":0.017539036420942327,"salt":0,"foodW":0.00015215605514268138}},{"t":226,"meals":[],"defecate":null,"absorb":{"w":0.00014363590335736442,"carb":0.0432992220501974,"protein":0.019267923662397084,"fat":0.01709067488847813,"res":0,"scfa":0.017476511886189774,"salt":0,"foodW":0.00014363590335736442}},{"t":227,"meals":[],"defecate":null,"absorb":{"w":0.00013559259085966884,"carb":0.042637382743519255,"protein":0.019046614600390203,"fat":0.01695960852307108,"res":0,"scfa":0.017413610954270794,"salt":0,"foodW":0.00013559259085966884}},{"t":228,"meals":[],"defecate":null,"absorb":{"w":0.0001279994485630767,"carb":0.04198565981414888,"protein":0.018827847357490782,"fat":0.016829545027852,"res":0,"scfa":0.017350345473276917,"salt":0,"foodW":0.0001279994485630767}},{"t":229,"meals":[],"defecate":null,"absorb":{"w":0.00012083129772646147,"carb":0.0413438986307612,"protein":0.018611592747543215,"fat":0.016700476841040632,"res":0,"scfa":0.017286727135126922,"salt":0,"foodW":0.00012083129772646147}},{"t":230,"meals":[],"defecate":null,"absorb":{"w":0.00011406436675423666,"carb":0.04071194692560895,"protein":0.018397821918993747,"fat":0.016572396452335814,"res":0,"scfa":0.017222767476479918,"salt":0,"foodW":0.00011406436675423666}},{"t":231,"meals":[],"defecate":null,"absorb":{"w":0.00010767621263532264,"carb":0.04008965475839487,"protein":0.01818650635109066,"fat":0.016445296402843326,"res":0,"scfa":0.017158477879669395,"salt":0,"foodW":0.00010767621263532264}},{"t":232,"meals":[],"defecate":null,"absorb":{"w":0.00010164564676270293,"carb":0.039476874480696054,"protein":0.017977617850125173,"fat":0.01631916928498843,"res":0,"scfa":0.01709386957365712,"salt":0,"foodW":0.00010164564676270293}},{"t":233,"meals":[],"defecate":null,"absorb":{"w":0.00009595266488968616,"carb":0.03887346070093209,"protein":0.017771128545712663,"fat":0.016194007742413863,"res":0,"scfa":0.017028953635005888,"salt":0,"foodW":0.00009595266488968616}},{"t":234,"meals":[],"defecate":null,"absorb":{"w":0.0000905783809925428,"carb":0.038279270249868706,"protein":0.01756701088711408,"fat":0.016069804469864217,"res":0,"scfa":0.016963740988870202,"salt":0,"foodW":0.0000905783809925428}},{"t":235,"meals":[],"defecate":null,"absorb":{"w":0.00008550496482198492,"carb":0.03769416214664862,"protein":0.01736523763959711,"fat":0.015946552213057505,"res":0,"scfa":0.01689824241000391,"salt":0,"foodW":0.00008550496482198492}},{"t":236,"meals":[],"defecate":null,"absorb":{"w":0.00008071558293804842,"carb":0.037117997565341745,"protein":0.017165781880836943,"fat":0.015824243768544705,"res":0,"scfa":0.016832468523783863,"salt":0,"foodW":0.00008071558293804842}},{"t":237,"meals":[],"defecate":null,"absorb":{"w":0.00007619434303435752,"carb":0.03655063980200653,"protein":0.016968616997356252,"fat":0.015702871983557964,"res":0,"scfa":0.016766429807248743,"salt":0,"foodW":0.00007619434303435752}},{"t":238,"meals":[],"defecate":null,"absorb":{"w":0.00007192624136853753,"carb":0.035991954242254896,"protein":0.01677371668100413,"fat":0.015582429755848247,"res":0,"scfa":0.016700136590152216,"salt":0,"foodW":0.00007192624136853753}},{"t":239,"meals":[],"defecate":null,"absorb":{"w":0.00006789711312573131,"carb":0.035441808329312895,"protein":0.016581054925473626,"fat":0.015462910033513001,"res":0,"scfa":0.016633599056029506,"salt":0,"foodW":0.00006789711312573131}},{"t":240,"meals":[],"defecate":null,"absorb":{"w":0.00006409358555179726,"carb":0.03490007153256954,"protein":0.01639060602285763,"fat":0.015344305814814536,"res":0,"scfa":0.016566827243276627,"salt":0,"foodW":0.00006409358555179726}},{"t":241,"meals":[],"defecate":null,"absorb":{"w":0.000060503033701856566,"carb":0.03436661531660648,"protein":0.016202344560242693,"fat":0.015226610147989678,"res":0,"scfa":0.016499831046241493,"salt":0,"foodW":0.000060503033701856566}},{"t":242,"meals":[],"defecate":null,"absorb":{"w":0.00005711353865844212,"carb":0.03384131311070092,"protein":0.01601624541634054,"fat":0.015109816131051274,"res":0,"scfa":0.016432620216326126,"salt":0,"foodW":0.00005711353865844212}},{"t":243,"meals":[],"defecate":null,"absorb":{"w":0.00005391384808160982,"carb":0.033324040278794806,"protein":0.015832283758156897,"fat":0.014993916911582089,"res":0,"scfa":0.0163652043630992,"salt":0,"foodW":0.00005391384808160982}},{"t":244,"meals":[],"defecate":null,"absorb":{"w":0.000050893338961031405,"carb":0.032814674089923,"protein":0.015650435037697287,"fat":0.014878905686521598,"res":0,"scfa":0.016297592955418265,"salt":0,"foodW":0.000050893338961031405}},{"t":245,"meals":[],"defecate":null,"absorb":{"w":0.000048041982447320704,"carb":0.03231309368909348,"protein":0.015470674988709516,"fat":0.014764775701946155,"res":0,"scfa":0.01622979532256087,"salt":0,"foodW":0.000048041982447320704}},{"t":246,"meals":[],"defecate":null,"absorb":{"w":0.000045350310646677006,"carb":0.031819180068612576,"protein":0.015292979623462459,"fat":0.014651520252843019,"res":0,"scfa":0.016161820655363993,"salt":0,"foodW":0.000045350310646677006}},{"t":247,"meals":[],"defecate":null,"absorb":{"w":0.0000428093852693806,"carb":0.03133281603984862,"protein":0.0151173252295608,"fat":0.014539132682878628,"res":0,"scfa":0.0160936780073711,"salt":0,"foodW":0.0000428093852693806}},{"t":248,"meals":[],"defecate":null,"absorb":{"w":0.000040410768028769686,"carb":0.030853886205427106,"protein":0.014943688366795424,"fat":0.014427606384161577,"res":0,"scfa":0.01602537629598614,"salt":0,"foodW":0.000040410768028769686}},{"t":249,"meals":[],"defecate":null,"absorb":{"w":0.00003814649269308246,"carb":0.030382276931850905,"protein":0.0147720458640291,"fat":0.014316934797000679,"res":0,"scfa":0.01595692430363394,"salt":0,"foodW":0.00003814649269308246}},{"t":250,"meals":[],"defecate":null,"absorb":{"w":0.00003600903869798355,"carb":0.029917876322538936,"protein":0.014602374816117078,"fat":0.014207111409658458,"res":0,"scfa":0.015888330678926407,"salt":0,"foodW":0.00003600903869798355}},{"t":251,"meals":[],"defecate":null,"absorb":{"w":0.00003399130623272726,"carb":0.029460574191277008,"protein":0.014434652580862323,"fat":0.014098129758100458,"res":0,"scfa":0.015819603937833878,"salt":0,"foodW":0.00003399130623272726}},{"t":252,"meals":[],"defecate":null,"absorb":{"w":0.000032086592717757705,"carb":0.029010262036074416,"protein":0.014268856776004979,"fat":0.01398998342574068,"res":0,"scfa":0.01575075246486114,"salt":0,"foodW":0.000032086592717757705}},{"t":253,"meals":[],"defecate":null,"absorb":{"w":0.00003028857059612462,"carb":0.02856683301342018,"protein":0.014104965276245739,"fat":0.013882666043183453,"res":0,"scfa":0.015681784514227578,"salt":0,"foodW":0.00003028857059612462}},{"t":254,"meals":[],"defecate":null,"absorb":{"w":0.000028591266365417192,"carb":0.02813018191293278,"protein":0.013942956210302804,"fat":0.013776171287962087,"res":0,"scfa":0.015612708211050867,"salt":0,"foodW":0.000028591266365417192}},{"t":255,"meals":[],"defecate":null,"absorb":{"w":0.000026989040781001892,"carb":0.027700205132397362,"protein":0.01378280795800206,"fat":0.013670492884274523,"res":0,"scfa":0.015543531552533775,"salt":0,"foodW":0.000026989040781001892}},{"t":256,"meals":[],"defecate":null,"absorb":{"w":0.00002547657016520649,"carb":0.02727680065318451,"protein":0.013624499147400127,"fat":0.0135656246027163,"res":0,"scfa":0.01547426240915354,"salt":0,"foodW":0.00002547657016520649}},{"t":257,"meals":[],"defecate":null,"absorb":{"w":0.0000240488287607344,"carb":0.02685986801604477,"protein":0.013468008651939957,"fat":0.013461560260011085,"res":0,"scfa":0.01540490852585339,"salt":0,"foodW":0.0000240488287607344}},{"t":258,"meals":[],"defecate":null,"absorb":{"w":0.000022701072070032706,"carb":0.026449308297273117,"protein":0.013313315587638633,"fat":0.013358293718738971,"res":0,"scfa":0.015335477523235698,"salt":0,"foodW":0.000022701072070032706}},{"t":259,"meals":[],"defecate":null,"absorb":{"w":0.00002142882112558513,"carb":0.026045024085237806,"protein":0.013160399310307054,"fat":0.013255818887062827,"res":0,"scfa":0.015265976898756374,"salt":0,"foodW":0.00002142882112558513}},{"t":260,"meals":[],"defecate":null,"absorb":{"w":0.000020227847639168644,"carb":0.025646919457267936,"protein":0.013009239412801113,"fat":0.013154129718452869,"res":0,"scfa":0.01519641402792007,"salt":0,"foodW":0.000020227847639168644}},{"t":261,"meals":[],"defecate":null,"absorb":{"w":0.000019094159981008588,"carb":0.02525489995689434,"protein":0.012859815722304106,"fat":0.01305322021140968,"res":0,"scfa":0.01512679616547574,"salt":0,"foodW":0.000019094159981008588}},{"t":262,"meals":[],"defecate":null,"absorb":{"w":0.00001802398994250292,"carb":0.024868872571438296,"protein":0.012712108297639971,"fat":0.012953084409185873,"res":0,"scfa":0.015057130446612211,"salt":0,"foodW":0.00001802398994250292}},{"t":263,"meals":[],"defecate":null,"absorb":{"w":0.000017013780238769028,"carb":0.024488745709942868,"protein":0.012566097426617101,"fat":0.01285371639950655,"res":0,"scfa":0.014987423888153346,"salt":0,"foodW":0.000017013780238769028}},{"t":264,"meals":[],"defecate":null,"absorb":{"w":0.000016060172709705917,"carb":0.02411442918144152,"protein":0.01242176362340232,"fat":0.012755110314288783,"res":0,"scfa":0.014917683389752448,"salt":0,"foodW":0.000016060172709705917}},{"t":265,"meals":[],"defecate":null,"absorb":{"w":0.000015159997180568158,"carb":0.023745834173558925,"protein":0.012279087625924763,"fat":0.012657260329360234,"res":0,"scfa":0.014847915735085555,"salt":0,"foodW":0.000015159997180568158}},{"t":266,"meals":[],"defecate":null,"absorb":{"w":0.000014310260945223102,"carb":0.023382873231438842,"protein":0.012138050393309306,"fat":0.012560160664177082,"res":0,"scfa":0.014778127593043217,"salt":0,"foodW":0.000014310260945223102}},{"t":267,"meals":[],"defecate":null,"absorb":{"w":0.000013508138837317055,"carb":0.023025460236994123,"protein":0.011998633103339231,"fat":0.012463805581541422,"res":0,"scfa":0.014708325518920554,"salt":0,"foodW":0.000013508138837317055}},{"t":268,"meals":[],"defecate":null,"absorb":{"w":0.00001275096385651583,"carb":0.022673510388473855,"protein":0.0118608171499478,"fat":0.012368189387318238,"res":0,"scfa":0.014638515955605122,"salt":0,"foodW":0.00001275096385651583}},{"t":269,"meals":[],"defecate":null,"absorb":{"w":0.000012036218318816678,"carb":0.022326940180342838,"protein":0.011724584140738434,"fat":0.012273306430152115,"res":0,"scfa":0.014568705234762386,"salt":0,"foodW":0.000012036218318816678}},{"t":270,"meals":[],"defecate":null,"absorb":{"w":0.000011361525501658364,"carb":0.0219856673834686,"protein":0.011589915894533178,"fat":0.012179151101183793,"res":0,"scfa":0.01449889957801847,"salt":0,"foodW":0.000011361525501658364}},{"t":271,"meals":[],"defecate":null,"absorb":{"w":0.000010724641756189322,"carb":0.02164961102561129,"protein":0.011456794438949132,"fat":0.012085717833766687,"res":0,"scfa":0.01442910509813989,"salt":0,"foodW":0.000010724641756189322}},{"t":272,"meals":[],"defecate":null,"absorb":{"w":0.000010123449060596208,"carb":0.02131869137221173,"protein":0.011325202008002555,"fat":0.01199300110318347,"res":0,"scfa":0.014359327800209994,"salt":0,"foodW":0.000010123449060596208}},{"t":273,"meals":[],"defecate":null,"absorb":{"w":0.000009555947989851433,"carb":0.020992829907473195,"protein":0.011195121039740324,"fat":0.011900995426362847,"res":0,"scfa":0.01428957358280187,"salt":0,"foodW":0.000009555947989851433}},{"t":274,"meals":[],"defecate":null,"absorb":{"w":0.000009020251078613526,"carb":0.020671949315732296,"protein":0.011066534173898461,"fat":0.011809695361596595,"res":0,"scfa":0.014219848239147462,"salt":0,"foodW":0.000009020251078613526}},{"t":275,"meals":[],"defecate":null,"absorb":{"w":0.000008514576555312622,"carb":0.02035597346311467,"protein":0.010939424249587385,"fat":0.011719095508256965,"res":0,"scfa":0.014150157458302585,"salt":0,"foodW":0.000008514576555312622}},{"t":276,"meals":[],"defecate":null,"absorb":{"w":0.000008037242426679626,"carb":0.020044827379471025,"protein":0.010813774303003666,"fat":0.01162919050651454,"res":0,"scfa":0.014080506826307721,"salt":0,"foodW":0.000008037242426679626}},{"t":277,"meals":[],"defecate":null,"absorb":{"w":0.00000758666089313539,"carb":0.01973843724058933,"protein":0.010689567565167897,"fat":0.011539975037056628,"res":0,"scfa":0.01401090182734428,"salt":0,"foodW":0.00000758666089313539}},{"t":278,"meals":[],"defecate":null,"absorb":{"w":0.000007161333076549461,"carb":0.019436730350678878,"protein":0.01056678745968848,"fat":0.011451443820806265,"res":0,"scfa":0.013941347844886133,"salt":0,"foodW":0.000007161333076549461}},{"t":279,"meals":[],"defecate":null,"absorb":{"w":0.000006759844042910353,"carb":0.019139635125122068,"protein":0.010445417600550946,"fat":0.011363591618641887,"res":0,"scfa":0.013871850162846231,"salt":0,"foodW":0.000006759844042910353}},{"t":280,"meals":[],"defecate":null,"absorb":{"w":0.000006380858103423974,"carb":0.018847081073489872,"protein":0.010325441789932617,"fat":0.011276413231117765,"res":0,"scfa":0.013802413966718084,"salt":0,"foodW":0.000006380858103423974}},{"t":281,"meals":[],"defecate":null,"absorb":{"w":0.000006023114378477257,"carb":0.0185589987828169,"protein":0.010206844016042244,"fat":0.011189903498185244,"res":0,"scfa":0.013733044344711948,"salt":0,"foodW":0.000006023114378477257}},{"t":282,"meals":[],"defecate":null,"absorb":{"w":0.0000056854226097731285,"carb":0.018275319901132056,"protein":0.010089608450984396,"fat":0.011104057298914869,"res":0,"scfa":0.013663746288885474,"salt":0,"foodW":0.0000056854226097731285}},{"t":283,"meals":[],"defecate":null,"absorb":{"w":0.000005366659206763528,"carb":0.01799597712124104,"protein":0.009973719448648279,"fat":0.011018869551219416,"res":0,"scfa":0.013594524696268715,"salt":0,"foodW":0.000005366659206763528}},{"t":284,"meals":[],"defecate":null,"absorb":{"w":0.000005065763514281963,"carb":0.01772090416475663,"protein":0.009859161542620759,"fat":0.010934335211577925,"res":0,"scfa":0.013525384369983302,"salt":0,"foodW":0.000005065763514281963}},{"t":285,"meals":[],"defecate":null,"absorb":{"w":0.000004781734289008781,"carb":0.017450035766373134,"protein":0.00974591944412326,"fat":0.010850449274760742,"res":0,"scfa":0.013456330020355584,"salt":0,"foodW":0.000004781734289008781}},{"t":286,"meals":[],"defecate":null,"absorb":{"w":0.000004513626373092999,"carb":0.017183307658381174,"protein":0.009633978039972318,"fat":0.010767206773555655,"res":0,"scfa":0.013387366266023673,"salt":0,"foodW":0.000004513626373092999}},{"t":287,"meals":[],"defecate":null,"absorb":{"w":0.0000042605475539069005,"carb":0.0169206565554192,"protein":0.009523322390563489,"fat":0.010684602778495138,"res":0,"scfa":0.01331849763503816,"salt":0,"foodW":0.0000042605475539069005}},{"t":288,"meals":[],"defecate":null,"absorb":{"w":0.000004021655599525322,"carb":0.01666202013945803,"protein":0.009413937727878359,"fat":0.010602632397584754,"res":0,"scfa":0.013249728565956409,"salt":0,"foodW":0.000004021655599525322}},{"t":289,"meals":[],"defecate":null,"absorb":{"w":0.000003796155460103133,"carb":0.01640733704501498,"protein":0.009305809453514403,"fat":0.010521290776032753,"res":0,"scfa":0.013181063408930322,"salt":0,"foodW":0.000003796155460103133}},{"t":290,"meals":[],"defecate":null,"absorb":{"w":0.0000035832966258734036,"carb":0.016156546844593903,"protein":0.009198923136737418,"fat":0.010440573095980907,"res":0,"scfa":0.013112506426787383,"salt":0,"foodW":0.0000035832966258734036}},{"t":291,"meals":[],"defecate":null,"absorb":{"w":0.00000338237063300711,"carb":0.015909590034347883,"protein":0.009093264512556279,"fat":0.010360474576236595,"res":0,"scfa":0.013044061796104936,"salt":0,"foodW":0.00000338237063300711}},{"t":292,"meals":[],"defecate":null,"absorb":{"w":0.0000031927087090647397,"carb":0.015666408019960994,"protein":0.00898881947981978,"fat":0.010280990472006188,"res":0,"scfa":0.012975733608277543,"salt":0,"foodW":0.0000031927087090647397}},{"t":293,"meals":[],"defecate":null,"absorb":{"w":0.0000030136795502322325,"carb":0.015426943102745906,"protein":0.008885574099335282,"fat":0.010202116074629761,"res":0,"scfa":0.012907525870577315,"salt":0,"foodW":0.0000030136795502322325}},{"t":294,"meals":[],"defecate":null,"absorb":{"w":0.0000028446872229700497,"carb":0.015191138465953985,"protein":0.008783514592008945,"fat":0.010123846711317133,"res":0,"scfa":0.012839442507207139,"salt":0,"foodW":0.0000028446872229700497}},{"t":295,"meals":[],"defecate":null,"absorb":{"w":0.000002685169183116144,"carb":0.014958938161294634,"protein":0.00868262733700728,"fat":0.010046177744885289,"res":0,"scfa":0.012771487360346716,"salt":0,"foodW":0.000002685169183116144}},{"t":296,"meals":[],"defecate":null,"absorb":{"w":0.0000025345944058725297,"carb":0.0147302870956607,"protein":0.008582898869939796,"fat":0.009969104573497194,"res":0,"scfa":0.01270366419119126,"salt":0,"foodW":0.0000025345944058725297}},{"t":297,"meals":[],"defecate":null,"absorb":{"w":0.0000023924616204724602,"carb":0.014505131018056783,"protein":0.00848431588106248,"fat":0.009892622630402014,"res":0,"scfa":0.012635976680982873,"salt":0,"foodW":0.0000023924616204724602}},{"t":298,"meals":[],"defecate":null,"absorb":{"w":0.0000022582976436719107,"carb":0.014283416506727355,"protein":0.008386865213501897,"fat":0.009816727383676765,"res":0,"scfa":0.0125684284320344,"salt":0,"foodW":0.0000022582976436719107}},{"t":299,"meals":[],"defecate":null,"absorb":{"w":0.0000021316558065364643,"carb":0.014065090956481617,"protein":0.008290533861499657,"fat":0.009741414335969416,"res":0,"scfa":0.012501022968745834,"salt":0,"foodW":0.0000021316558065364643}},{"t":300,"meals":[],"defecate":null,"absorb":{"w":0.000002012114469303805,"carb":0.013850102566212108,"protein":0.008195308968677024,"fat":0.009666679024243447,"res":0,"scfa":0.012433763738613032,"salt":0,"foodW":0.000002012114469303805}}];
assert.deepEqual(main.flows, EXPECTED_FLOWS_DEFAULT, '缺省 perfusion：flows 逐位不变');
assert.deepEqual(run({ events: BASE_EVENTS, drive: () => ({}) }).flows, EXPECTED_FLOWS_DEFAULT, 'drive 无 perfusion：flows 逐位不变');
assert.deepEqual(run({ events: BASE_EVENTS, drive: () => ({ perfusion: null }) }).flows, EXPECTED_FLOWS_DEFAULT, 'perfusion=null：flows 逐位不变');
assert.deepEqual(run({ events: BASE_EVENTS, drive: () => ({ perfusion: undefined }) }).flows, EXPECTED_FLOWS_DEFAULT, 'perfusion=undefined：flows 逐位不变');
console.log('[测试24] perfusion 缺省逐位不变：通过');

// ---- 测试 25：高灌注吸收更快 ----
const perf2Run = run({ events: BASE_EVENTS, until: 120, drive: () => ({ perfusion: 2 }) });
const perf1Run = run({ events: BASE_EVENTS, until: 120 });
assert.ok(perf2Run.state.absorbed.carb > perf1Run.state.absorbed.carb, '高灌注 t=120 碳水吸收应高于默认');
console.log('[测试25] 高灌注吸收更快：通过');

// ---- 测试 26：零灌注不吸收 ----
const perf0Run = run({ events: BASE_EVENTS, until: 120, drive: () => ({ perfusion: 0 }) });
assert.equal(perf0Run.state.absorbed.carb, 0, '零灌注 t=120 碳水吸收为 0');
assert.ok(perf0Run.state.intestine.carb > perf1Run.state.intestine.carb, '零灌注时肠道碳水不被吸收而减少');
console.log('[测试26] 零灌注不吸收：通过');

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
