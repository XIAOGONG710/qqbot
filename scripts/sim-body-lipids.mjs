// 血脂与肝酶化验子系统：TG / TC / LDL / HDL（mmol/L）与 ALT / AST（U/L）。
// 纯函数、离线、不读真实角色资料、不改任何既有守恒式或既有脚本。
// 跑法：node scripts/sim-body-lipids.mjs
// 回归：node --test scripts/sim-body-lipids.test.mjs
//
// 边界（很重要，勿越）：
//  · 血脂四项不是库存账：TG 直接读 day 消化账当刻的 fat 吸收速率，TC 读既有脂肪池，
//    LDL/HDL 是经验拆分。它们没有自己的池子，也不往任何池子扣账。
//  · ALT/AST 是【肝能量应激代理】，不是肝细胞损伤。模型里没有肝细胞坏死机制，
//    真要有 ALT/AST 升高需要坏死模型；现在这个读数只能表达「她饿久了、肝在硬撑」，
//    不能当肝病指标、不能做诊断。能量储备读既有肝模块的 state.energyReserve。
//  · 上游缺数一律 null：不填 0、不拿常数冒充算出来的。
//
// 常数来源逐条写在下面；LDL/HDL 的比例是经验拆分，不是算出来的。
import { P as GLU } from './sim-body-glucose.mjs';
import { P as LIVER } from './sim-body-liver.mjs';
import { run as runDigestion } from './sim-body-digestion.mjs';

const finite = (x) => typeof x === 'number' && Number.isFinite(x);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// 1.1 mmol/L：空腹甘油三酯中值（空腹参考约 0.4–1.7），取常用空腹基线。
export const TG_BASE_MMOL_L = 1.1;
// 2.2 mmol/L：餐后抬升幅度【设计】。取这个值使一顿足量脂肪餐的峰值落在 3 mmol/L 量级，
// 与临床餐后 TG 可升到 2–4 的量级一致；不是从本模型标定出来的。
export const TG_POSTPRANDIAL_RISE_MMOL_L = 2.2;
// 0.1 g/min：脂肪吸收速率参考值。来源逐层写清：
//   sim-body-digestion.mjs 的 FLOW.siAbsorb.fat = 0.03/min（小肠每分钟吸收 3% 的肠内脂肪）；
//   按一顿参考餐 30 g 脂肪喂进该消化账，肠内脂肪峰值约 3.3 g，0.03 × 3.3 ≈ 0.1 g/min。
//   用「参考餐峰值」而不是早餐的 0.016 g/min 作参考，是为了让高脂餐 4 小时后掉的吸收速率
//   （约 0.026 g/min）落到 clamp 的线性段，读数才会真的回落，而不是一直顶在 1。
export const FAT_INFLUX_REF_G_PER_MIN = 0.1;

// 4.5 mmol/L：总胆固醇常用空腹中值（成人参考约 3–5.2），取中段作基线。
export const TC_BASE_MMOL_L = 4.5;
// 12000 g：脂肪池起点，直接复用 sim-body-glucose.mjs 的 P.FAT0（60 kg、体脂 20% 的设计初值），
// 不在本模块另写一份。
export const FAT0_G = GLU.FAT0;
// 0.5 / 0.85 / 1.15：方向性近似的增益与限幅。脂肪池每少 10%，TC 只动 5%，
// 限幅 ±15% 防止小池子把胆固醇推到离谱量级——这是近似，不是生理机制或实测标定。
// 注意：任务书括号写「脂肪动员多时胆固醇略降」，但它给出的显式式子
// (FAT0 − fatStore)/FAT0×0.5+1 在 fatStore 下降时是【升】。本模块以实现式子为准，
// 并把这处文字与式子的方向矛盾标在这里，不偷偷改符号。
export const TC_GAIN = 0.5;
export const TC_CLAMP_LO = 0.85;
export const TC_CLAMP_HI = 1.15;

// 0.62 / 0.22：LDL-C / HDL-C 占 TC 的经验比例（分别约 60% / 20%），
// 是人群常见拆分口径，不是从本模型任何池子算出来的；两者之和 0.84 < 1，余量是 VLDL 等未建模部分。
export const LDL_SHARE_OF_TC = 0.62;
export const HDL_SHARE_OF_TC = 0.22;

// 22 U/L：ALT 成人参考中值（男 9–50、女 7–40，取女性中值 22 作统一基线）。
export const ALT_BASE_U_L = 22;
// 0.9：AST 基线取 ALT 的九成（19.8 U/L，在男女参考区间内），经验比例。
export const AST_ALT_RATIO = 0.9;
// 0.4 / 0.5：肝能量应激到 ALT / AST 的代理增益。能量储备从 200 掉到 0 时
// ALT 最多 +40%、AST 最多 +50%，即 30.8 / 29.7 U/L——仍在参考区间内。
// 这是「肝在硬撑」的表达，不是细胞损伤导致的漏酶；增益是设计值，不是临床剂量反应。
export const ALT_STRESS_GAIN = 0.4;
export const AST_STRESS_GAIN = 0.5;
// 200 kcal：肝独立能量余额起点，直接复用 sim-body-liver.mjs 的 P.ENERGY0，不另写一份。
export const LIVER_ENERGY0_KCAL = LIVER.ENERGY0;

export function hepaticStressOf(energyReserveKcal) {
  if (!finite(energyReserveKcal)) return null;
  return clamp((LIVER_ENERGY0_KCAL - energyReserveKcal) / LIVER_ENERGY0_KCAL, 0, 1);
}

// 甘油三酯：只取决于当刻脂肪吸收速率。速率取不到 → null；0 是显式零，给基础值。
export function tgMmolPerL(fatInfluxGPerMin) {
  if (!finite(fatInfluxGPerMin) || fatInfluxGPerMin < 0) return null;
  const out = TG_BASE_MMOL_L
    + TG_POSTPRANDIAL_RISE_MMOL_L * clamp(fatInfluxGPerMin / FAT_INFLUX_REF_G_PER_MIN, 0, 1);
  return finite(out) ? out : null;
}

// 总胆固醇 + LDL/HDL 经验拆分。脂肪池取不到 → null。
export function lipidPanel({ fatStoreG } = {}) {
  if (!finite(fatStoreG)) {
    return { tcMmolPerL: null, ldlMmolPerL: null, hdlMmolPerL: null };
  }
  const factor = clamp((FAT0_G - fatStoreG) / FAT0_G * TC_GAIN + 1, TC_CLAMP_LO, TC_CLAMP_HI);
  const tc = TC_BASE_MMOL_L * factor;
  return {
    tcMmolPerL: tc,
    ldlMmolPerL: tc * LDL_SHARE_OF_TC,
    hdlMmolPerL: tc * HDL_SHARE_OF_TC,
  };
}

// ALT/AST：读肝能量储备，不是读肝细胞损伤。储备取不到 → null（不补 0、不装成健康）。
export function liverEnzymes({ energyReserveKcal } = {}) {
  const stress = hepaticStressOf(energyReserveKcal);
  if (stress === null) return { altUL: null, astUL: null, hepaticStress: null };
  return {
    altUL: ALT_BASE_U_L * (1 + ALT_STRESS_GAIN * stress),
    astUL: ALT_BASE_U_L * AST_ALT_RATIO * (1 + AST_STRESS_GAIN * stress),
    hepaticStress: stress,
  };
}

export function readouts({ fatInfluxGPerMin, fatStoreG, energyReserveKcal } = {}) {
  const panel = lipidPanel({ fatStoreG });
  const enzymes = liverEnzymes({ energyReserveKcal });
  return {
    tgMmolPerL: tgMmolPerL(fatInfluxGPerMin),
    tcMmolPerL: panel.tcMmolPerL,
    ldlMmolPerL: panel.ldlMmolPerL,
    hdlMmolPerL: panel.hdlMmolPerL,
    altUL: enzymes.altUL,
    astUL: enzymes.astUL,
  };
}

if (import.meta.main) {
  const near = (a, b, tol = 1e-9) => {
    if (!finite(a) || Math.abs(a - b) >= tol) throw new Error(`预期 ${b}，实际 ${a}`);
  };
  const range = (v, lo, hi, what) => {
    if (!finite(v) || v < lo || v > hi) throw new Error(`${what} 须落在 ${lo}–${hi}：${v}`);
  };

  console.log('=== 血脂与肝酶（合成读数，非角色化验、非诊断）===');
  const rest = readouts({ fatInfluxGPerMin: 0, fatStoreG: FAT0_G, energyReserveKcal: LIVER_ENERGY0_KCAL });
  range(rest.tgMmolPerL, 0.5, 1.7, '静息 TG');
  range(rest.tcMmolPerL, 3, 5.2, '静息 TC');
  range(rest.altUL, 7, 40, '静息 ALT');
  range(rest.astUL, 7, 40, '静息 AST');
  near(rest.tgMmolPerL, 1.1);
  near(rest.tcMmolPerL, 4.5);
  near(rest.ldlMmolPerL, 4.5 * 0.62);
  near(rest.hdlMmolPerL, 4.5 * 0.22);
  console.log(`[静息] TG ${rest.tgMmolPerL.toFixed(2)}，TC ${rest.tcMmolPerL.toFixed(2)}，`
    + `LDL ${rest.ldlMmolPerL.toFixed(2)}，HDL ${rest.hdlMmolPerL.toFixed(2)} mmol/L；`
    + `ALT ${rest.altUL.toFixed(2)}，AST ${rest.astUL.toFixed(2)} U/L`);

  // 高脂餐对照：脂肪吸收速率取真实消化账（参考餐 30 g 脂肪），不是手填的数。
  const highFatMeal = { id: 'cli-high-fat', t: 1, kind: 'meal',
    w: 500, carb: 30, protein: 10, fat: 30, res: 12, greasiness: 0.5 };
  const dig = runDigestion({ events: [highFatMeal], until: 300 });
  const influxAt = (minute) => dig.flows[minute - 1]?.absorb.fat ?? null;
  const peakInflux = Math.max(...dig.flows.slice(0, 120).map((f) => f.absorb.fat));
  const peakTg = tgMmolPerL(peakInflux);
  const tg4h = tgMmolPerL(influxAt(240));
  if (!(peakInflux > influxAt(240) && peakTg > rest.tgMmolPerL + 1 && tg4h < peakTg)) {
    throw new Error(`高脂餐 TG 对照不成立：${rest.tgMmolPerL} → ${peakTg} → ${tg4h}`);
  }
  console.log(`[高脂餐] 脂肪吸收 ${influxAt(1).toFixed(4)} → ${peakInflux.toFixed(4)}（峰值）`
    + ` → ${influxAt(240).toFixed(4)} g/min（4h）⇒ TG ${rest.tgMmolPerL.toFixed(2)}`
    + ` → ${peakTg.toFixed(2)} → ${tg4h.toFixed(2)} mmol/L`);

  const mobilized = lipidPanel({ fatStoreG: FAT0_G * 0.9 });
  console.log(`[脂肪池] fatStore ${FAT0_G} → ${(FAT0_G * 0.9).toFixed(0)} g`
    + ` ⇒ TC ${rest.tcMmolPerL.toFixed(2)} → ${mobilized.tcMmolPerL.toFixed(2)} mmol/L`
    + `（按任务书显式式子是升；括号里的「略降」与该式相反，见文件头注释）`);

  const stressed = liverEnzymes({ energyReserveKcal: LIVER_ENERGY0_KCAL * 0.4 });
  if (!(stressed.altUL > rest.altUL && stressed.astUL > rest.astUL)) {
    throw new Error('肝能量应激须抬 ALT/AST');
  }
  console.log(`[肝能量应激] 储备 ${LIVER_ENERGY0_KCAL} → ${LIVER_ENERGY0_KCAL * 0.4} kcal`
    + ` ⇒ ALT ${rest.altUL.toFixed(2)} → ${stressed.altUL.toFixed(2)} U/L，`
    + `AST ${rest.astUL.toFixed(2)} → ${stressed.astUL.toFixed(2)} U/L`
    + `（代理，不是肝细胞损伤）`);

  console.log('缺上游返回 null；LDL/HDL 是经验拆分，不是算出来的。');
}
