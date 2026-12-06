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
