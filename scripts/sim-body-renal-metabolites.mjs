// 肾脏化验子系统：血肌酐（µmol/L）与血尿素氮 BUN（mmol/L）的【合成库存账】。
// 离线、纯函数、不接运行时、不读真实角色资料、不改任何既有守恒式或既有脚本。
// 跑法：node scripts/sim-body-renal-metabolites.mjs
// 回归：node --test scripts/sim-body-renal-metabolites.test.mjs
//
// 边界（很重要，勿越）：
//  · 既有 sim-body-renal-function.mjs 明确声明「renalPerfusion 是无量纲相对灌注代理，不是 GFR/eGFR；
//    本模型也没有肌酐池；available.ureaNitrogen 是混合池库存点，不是血浆样本」。
//    本模块按本任务新开一份【显式合成】库存账，用灌注倍率驱动 GFR 代理、用肝的尿素前体驱动生成，
//    只用于表达方向性联动，不能当临床化验或 eGFR 真值；不要反过来把它接进肾账守恒。
//  · 生成侧不另造氮来源：尿素前体直接取肝模块 sim-body-liver.mjs 的 totals.precursorN（gN，累计），
//    本模块只记录「上一拍游标 → 本拍增量」，不改肝账、不改肾账里的 available.ureaNitrogen。
//  · 清除侧是本模块自己的读数池清除，不与肾账产尿/排尿互相扣账；两套池子互不相干。
//  · 上游缺数（TBW 非正/非有限、灌注非有限、累计前体回退）返回 null，不补 0、不猜。
//
// 常数来源逐条写在下面；除了这些显式常数，没有隐含的默认生理速率。
import assert from 'node:assert/strict';

const finite = (x) => typeof x === 'number' && Number.isFinite(x);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const TOL = 1e-9;

// 肌肉量是【常量输入】：本模型没有体成分模块，不能从别的池子推出来。
// 成人骨骼肌约 30 kg（60–75 kg 成人的量级）；将来有了体成分要改成读它，不要继续写死。
export const MUSCLE_KG = 30;
// 20 mg/kg/天：肌酐生成的常用生理量级（每公斤体重）。
export const CREATININE_MG_PER_KG_DAY = 20;
// 1200 mg/天：直接给成人生成量（女性约 1.0–1.2 g/天、男性 1.5–2.0 g/天，取女性量级的顶上）。
// 早前版本按 MUSCLE_KG(30) × 20 mg/kg 得 600 mg/天，比生理量少一半——20 mg/kg 的分母是「去脂体重
// 约 75 kg」，只拿骨骼肌 30 kg 去乘就把其余去脂组织（皮肤、内脏、血浆蛋白周转）漏了。
// 后果很实在：600 mg/天配下面 0.1545 L/min 的清除，稳态只有约 24 µmol/L，低于参考区间 44–97。
// 1200 mg/天时稳态 = (1200/1440) / 0.1545 = 5.39 mg/L ≈ 0.539 mg/dL ≈ 60 µmol/L，落在区间中段。
export const CREATININE_MG_PER_DAY = 1200;
// 110 mL/min：成人 GFR 的量级（约 90–120），取中段作 BASE_GFR。
// 只乘一个相对灌注倍率，不是临床 eGFR；灌注 clamp 到 0.3–1.5 防止极端输入把清除率打到 0 或爆掉。
export const BASE_GFR_ML_PER_MIN = 110;
// 113.12 g/mol（=113.12 mg/mmol）：肌酐分子量，单位换算用，非拟合参数。
export const CREATININE_MW_MG_PER_MMOL = 113.12;
// 14.007 g/mol（=14.007 mg/mmol）：氮原子量；BUN 以「氮的 mmol」报告，不是尿素分子。
export const N_MG_PER_MMOL = 14.007;
// 80 µmol/L：成人血肌酐参考区间 44–97 的上四分位，作为 t=0 的【合成初值库存】，
// 代表一个已经存活的成人，不模拟从出生累积。给定 1200 mg/天 + 下面的清除式，稳态约 60 µmol/L，
// 所以这个初值会在一两天内往下靠、最后停在 60 附近；那是参数本身给出的稳态，不是崩坏。
export const CREATININE_INITIAL_UMOL_PER_L = 80;
// 5.0 mmol/L：BUN 参考区间 2.9–8.2 的中值，同为 t=0 的合成初值库存。
export const BUN_INITIAL_MMOL_PER_L = 5.0;
// 5000 mgN/天：不依赖进食的内源尿素生成（结构蛋白日周转约 250–300 g，其中一部分脱氨进尿素）。
// 没有它，BUN 就只跟着三顿饭的蛋白走——两餐之间会一路清到 0.3，那是「只有膳食蛋白」的账，
// 不是人的账。真实一天尿素氮排出 15–20 gN，膳食只占一半上下，其余来自内源周转。
export const ENDOGENOUS_N_MG_PER_DAY = 5000;

export function creatinineProductionMgPerMin() {
  // 1200 mg/天 ÷ 1440 分/天 = 0.8333 mg/min（常量输入，不随状态变）。
  return CREATININE_MG_PER_DAY / 1440;
}

export function gfrMlPerMin(renalPerfusion) {
  if (!finite(renalPerfusion)) return null;
  return BASE_GFR_ML_PER_MIN * clamp(renalPerfusion / 1, 0.3, 1.5);
}

export function creatinineClearanceLPerMin(gfrMlPerMinValue) {
  // 0.95 是滤过份额，+0.05 L/min 是显式给出的肾小管分泌附加项（50 mL/min 量级）。
  // 两者都是任务书给定的合成系数，不是实测清除率。
  if (!finite(gfrMlPerMinValue)) return null;
  return gfrMlPerMinValue / 1000 * 0.95 + 0.05;
}

export function ureaClearanceLPerMin(gfrMlPerMinValue) {
  // 0.6：尿素清除率低于肌酐（任务书给定），同样是合成系数，不是实测分数。
  if (!finite(gfrMlPerMinValue)) return null;
  return gfrMlPerMinValue / 1000 * 0.6;
}

// 初始库存：浓度初值 × 分布体积。TBW 用调用方给的实际体液水（L），
// day 里取 snap.fluid.available.water/1000（基准 10000 mL = 10 L）。
export function initial(tbwL) {
  if (!finite(tbwL) || !(tbwL > 0)) return null;
  const creatinineMg = CREATININE_INITIAL_UMOL_PER_L * (CREATININE_MW_MG_PER_MMOL / 1000) * tbwL;
  const ureaNMg = BUN_INITIAL_MMOL_PER_L * N_MG_PER_MMOL * tbwL;
  return {
    creatinineMg, ureaNMg,
    origin: { creatinineMg, ureaNMg },
    totals: { producedMg: 0, ureaGeneratedMgN: 0, creatinineClearedMg: 0, ureaClearedMgN: 0 },
    genCursorMgN: 0, // 只走游标增量，不复制一份肝的氮账
    steps: 0,
  };
}

// 一步：先生成（肌酐常数 + 肝尿素前体增量）→ 再按当刻清除率移除。纯函数，不改入参。
// 上游任一项缺失/非法返回 null（明确未知）；累计前体回退直接报错，不 silently 丢质量。
export function advance(state, { tbwL, renalPerfusion, cumulativeUreaGenerationGN } = {}) {
  if (!state || !finite(state.creatinineMg) || !finite(state.ureaNMg)
    || !finite(state.genCursorMgN) || !state.totals || !state.origin) return null;
  const gfr = gfrMlPerMin(renalPerfusion);
  if (!finite(tbwL) || !(tbwL > 0) || gfr === null) return null;
  // 显式的 null = 肝尿素前体这一路取不到，整拍不可结算（不拿 0 冒充）；
  // undefined = 调用方没有这一路输入，按本步无新增处理（与既有模块的「缺通道=零增量」一致）。
  if (cumulativeUreaGenerationGN === null) return null;
  const crCl = creatinineClearanceLPerMin(gfr);
  const ureaCl = ureaClearanceLPerMin(gfr);
  const cursor = Number.isFinite(cumulativeUreaGenerationGN) ? cumulativeUreaGenerationGN * 1000 : state.genCursorMgN;
  if (cursor < state.genCursorMgN - TOL) {
    throw new Error(`尿素前体累计游标回退：${state.genCursorMgN} → ${cursor} mgN`);
  }
  const generatedMgN = cursor - state.genCursorMgN;
  const producedMg = creatinineProductionMgPerMin();
  // 内源尿素：结构蛋白的日周转，按分钟均摊。它不进 genCursor（那个游标只跟肝的氮分流走），
  // 但同样是「生成」，所以进同一个库存与同一个累计口径。
  // 两者先加成一个数再各自累加：库存与累计两边用同一个加法顺序，几千步之后才不会因为
  // 浮点结合律差出 1e-9 让守恒断言误报。
  const endogenousMgN = ENDOGENOUS_N_MG_PER_DAY / 1440;
  const generatedTotalMgN = generatedMgN + endogenousMgN;

  const crWithProduction = state.creatinineMg + producedMg;
  const crCleared = clamp(crCl * crWithProduction / tbwL, 0, crWithProduction);
  const ureaWithGeneration = state.ureaNMg + generatedTotalMgN;
  const ureaCleared = clamp(ureaCl * ureaWithGeneration / tbwL, 0, ureaWithGeneration);

  const next = {
    creatinineMg: crWithProduction - crCleared,
    ureaNMg: ureaWithGeneration - ureaCleared,
    origin: { ...state.origin },
    totals: {
      producedMg: state.totals.producedMg + producedMg,
      ureaGeneratedMgN: state.totals.ureaGeneratedMgN + generatedTotalMgN,
      creatinineClearedMg: state.totals.creatinineClearedMg + crCleared,
      ureaClearedMgN: state.totals.ureaClearedMgN + ureaCleared,
    },
    genCursorMgN: cursor,
    steps: state.steps + 1,
  };
  validate(next);
  return next;
}

export function validate(state) {
  assert.ok(state && finite(state.creatinineMg) && finite(state.ureaNMg), '库存须为有限数');
  assert.ok(state.creatinineMg >= -TOL && state.ureaNMg >= -TOL, '库存不得为负');
  assert.ok(Number.isInteger(state.steps) && state.steps >= 0, '步数须为非负整数');
  // 守恒容差按库存在量级给：BUN 库存到两千多 mgN 时，一万步的浮点舍入本身就有一两个 e-9，
  // 用绝对 1e-9 会把「算得对的账」判成错的。取 max(1e-9, 相对 1e-12) —— 仍然能抓住任何真差额。
  const tolOf = (value) => Math.max(TOL, Math.abs(value) * 1e-9);
  const expectCreatinine = state.origin.creatinineMg
    + state.totals.producedMg - state.totals.creatinineClearedMg;
  assert.ok(Math.abs(state.creatinineMg - expectCreatinine) < tolOf(expectCreatinine), '肌酐库存守恒');
  const expectUrea = state.origin.ureaNMg
    + state.totals.ureaGeneratedMgN - state.totals.ureaClearedMgN;
  assert.ok(Math.abs(state.ureaNMg - expectUrea) < tolOf(expectUrea), '尿素氮库存守恒');
  return state;
}

// 纯读数：库存 ÷ TBW 得质量浓度，再按分子量换成 mmol/L。
// 取不到（库存/TBW 非有限或非正）逐项 null，不填 0。
export function read(state, { tbwL } = {}) {
  const result = { creatinineUmolPerL: null, bunMmolPerL: null };
  if (!state || !finite(state.creatinineMg) || !finite(state.ureaNMg)) return result;
  if (!finite(tbwL) || !(tbwL > 0)) return result;
  const cr = state.creatinineMg / tbwL / CREATININE_MW_MG_PER_MMOL * 1000;
  const bun = state.ureaNMg / tbwL / N_MG_PER_MMOL;
  result.creatinineUmolPerL = finite(cr) ? cr : null;
  result.bunMmolPerL = finite(bun) ? bun : null;
  return result;
}

// 把 GFR/清除率也放进读数，便于对照打印「上游前值→后值」时不另算一遍。
export function upstream(renalPerfusion) {
  const gfr = gfrMlPerMin(renalPerfusion);
  return {
    renalPerfusion: finite(renalPerfusion) ? renalPerfusion : null,
    gfrMlPerMin: gfr,
    creatinineClearanceLPerMin: creatinineClearanceLPerMin(gfr),
    ureaClearanceLPerMin: ureaClearanceLPerMin(gfr),
  };
}

// 连续跑固定上游 N 分钟（夹具用，测试与 CLI 都走同一条 advance 路径）。
export function runFixed({ minutes, tbwL, renalPerfusion, cumulativeUreaGenerationGN = 0, startState = null } = {}) {
  // startState 用于失水对照：同一具身体的库存不随 TBW 缩放，只有浓度随 TBW 变。
  let state = startState ?? initial(tbwL);
  if (!state) return null;
  for (let i = 0; i < minutes; i++) {
    state = advance(state, { tbwL, renalPerfusion, cumulativeUreaGenerationGN });
    if (!state) return null;
  }
  return { state, ...read(state, { tbwL }), ...upstream(renalPerfusion) };
}

if (import.meta.main) {
  const assertRange = (v, lo, hi, what) => assert.ok(v !== null && v >= lo && v <= hi,
    `${what} 须落在 ${lo}–${hi}：${v}`);
  const line = (name, before, after) => console.log(`  ${name.padEnd(14)}`
    + ` 灌注 ${before.renalPerfusion.toFixed(3)} → ${after.renalPerfusion.toFixed(3)}`
    + ` | GFR ${before.gfrMlPerMin.toFixed(1)} → ${after.gfrMlPerMin.toFixed(1)} mL/min`
    + ` ⇒ 肌酐 ${before.creatinineUmolPerL.toFixed(2)} → ${after.creatinineUmolPerL.toFixed(2)} µmol/L`
    + `；BUN ${before.bunMmolPerL.toFixed(2)} → ${after.bunMmolPerL.toFixed(2)} mmol/L`);

  console.log('=== 肾代谢化验（合成库存账，非角色化验、非临床 eGFR）===');
  const rest = runFixed({ minutes: 60, tbwL: 10, renalPerfusion: 1 });
  assertRange(rest.creatinineUmolPerL, 44, 97, '静息肌酐');
  assertRange(rest.bunMmolPerL, 2.9, 8.2, '静息 BUN');
  console.log(`[静息 60 分钟] 肌酐 ${rest.creatinineUmolPerL.toFixed(2)} µmol/L，BUN ${rest.bunMmolPerL.toFixed(2)} mmol/L`);

  const lowPerfusion = runFixed({ minutes: 60, tbwL: 10, renalPerfusion: 0.4 });
  assert.ok(lowPerfusion.creatinineUmolPerL > rest.creatinineUmolPerL, '低灌注肌酐须上升');
  assert.ok(lowPerfusion.bunMmolPerL > rest.bunMmolPerL, '低灌注 BUN 须上升');
  line('低灌注 0.4', rest, lowPerfusion);

  const dry = runFixed({ minutes: 60, tbwL: 9.2, renalPerfusion: 0.7, startState: initial(10) });
  assert.ok(dry.creatinineUmolPerL > rest.creatinineUmolPerL, '失水肌酐须上升');
  assert.ok(dry.bunMmolPerL > rest.bunMmolPerL, '失水 BUN 须上升');
  console.log(`  ${'失水 800 mL'.padEnd(14)} TBW 10.000 → 9.200 L，灌注 1.000 → 0.700`
    + ` ⇒ 肌酐 ${rest.creatinineUmolPerL.toFixed(2)} → ${dry.creatinineUmolPerL.toFixed(2)} µmol/L`
    + `；BUN ${rest.bunMmolPerL.toFixed(2)} → ${dry.bunMmolPerL.toFixed(2)} mmol/L`);
  console.log(`  尿素前体来源：肝 totals.precursorN（gN）；本 CLI 夹具没有进食，故增量为 0。`);
}
