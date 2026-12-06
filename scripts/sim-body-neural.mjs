#!/usr/bin/env node
// 神经系统独立模拟：控制面——读全部、写一部分，只发张力与运动指令，不写任何下游数值。
//
// 验证的是「自主两套独立、睡眠债偿还不对称、内感受带误差、快反应秒级」这四件
// 规格里写明的事（01-概览 第二节），不是生理校准。
import assert from 'node:assert/strict';

const DT = 1; // 分钟

export const P = {
  // 睡眠债：醒着累积、睡着消解。规格要求「消解慢于累积」——熬夜一小时要多睡
  // 不止一小时才还清（01-概览 事实4）。τ_down(18h) > τ_up(12h)。
  TAU_AWAKE: 12 * 60, // 醒着升 S 的时间常数（分钟）
  TAU_ASLEEP: 18 * 60, // 睡着降 S 的时间常数（分钟）
  TAU_RESIDUE: 3 * 1440, // 认知残留只缓慢回落
  // 自主张力
  TAU_SYM: 2, TAU_PAR: 3,
  // 内感受噪声
  NOISE: 0.06,
  FEAR_GAIN: 0.15,
  // P2：身体里悬着的两个信号接进神经——低血糖只推交感，血清素波动只压清醒基线。
  K_HYPO_SYM: 0.25,
  K_SERO_AROUSAL: 0.05,
  // 发烧时那种全身不痛快的嗜睡：只压清醒时的觉醒度，不动交感（交感那条已由免疫→循环承担）
  K_IMMUNE_AROUSAL: 0.06,
};

const SEC_PER_MIN = 60; // 一分钟内整秒子步数
const DT_SEC = 1 / SEC_PER_MIN; // 子步长（分钟）
// 上面的 TAU_* 以分钟表达。急性张力按 1 秒子步推进，时间常数改用秒：
// secTau 由「60 个整秒严格复合回原整分钟欧拉步」反解，故默认参数下分钟边界读数不变。
const secTau = (tauMin) => SEC_PER_MIN / -Math.log(1 - Math.log(2) / tauMin);
export const TAU_SYM_SEC = secTau(P.TAU_SYM);
export const TAU_PAR_SEC = secTau(P.TAU_PAR);
export const TAU_AWAKE_SEC = P.TAU_AWAKE * SEC_PER_MIN;
export const TAU_ASLEEP_SEC = P.TAU_ASLEEP * SEC_PER_MIN;
export const TAU_RESIDUE_SEC = P.TAU_RESIDUE * SEC_PER_MIN;
const secRate = (tauSec) => 1 - Math.exp(-1 / tauSec);

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const rateFor = (halfLife) => Math.log(2) / halfLife;

// 确定性噪声：用时刻的正弦混合，同一输入可复现（不宣称是真实心搏变异性）
function noiseOf(t, seed = 0) {
  return Math.sin(t * 0.37 + seed) * 0.5 + Math.sin(t * 0.11 + seed * 2) * 0.3 + Math.sin(t * 0.017) * 0.2;
}

export function initial() {
  return {
    t: 0,
    sym: 0.3, // 交感基线（0–1，不是「副交感的补数」）
    par: 0.5, // 副交感基线（0–1）
    motorCommand: 0,
    sleepDebt: 0.3,
    cognitiveResidue: 0,
    asleep: false,
    fast: 0, // 急性张力项（秒级，用分钟步近似）
    arousal: 0,
    interoception: null,
    log: [],
  };
}

// 一步 = 1 个整秒子步：输入是别的系统送来的读数（只读），输出只有神经自己的张力与估计。
function stepSecond(s, {
  stress = null, hr = null, spo2 = null, coreTemp = null, glucose = null,
  asleep = null, motorCommand = null, session = null, gutAfferent = null,
  sleepDebt = null, brainSupply = null, osmolality = null, bladderWater = null, hunger = null, exertionFeedback = null,
  hypoglycemia = null, serotoninDip = null, immuneCourse = null,
} = {}) {
  const next = { ...s, log: s.log.slice(-19) };
  if (asleep != null) next.asleep = !!asleep;
  if (motorCommand != null) next.motorCommand = clamp(motorCommand, 0, 1);
  if (gutAfferent != null) next.gutAfferent = gutAfferent;

  // The day simulator separates the pre-feedback stress from reported exertion.
  // Older callers that pass a single stress reading retain their original path.
  const stressIn = exertionFeedback == null
    ? stress ?? 0.2
    : clamp((stress ?? 0.2) + 0.4 * clamp(exertionFeedback, 0, 1), 0, 1);
  const spo2In = spo2 ?? 98;
  const coreIn = coreTemp ?? 37;

  // ---- 自主两套独立：交感与副交感各自有目标，不是互补 ----
  // 低血糖是脑干反应：只加交感张力，不碰副交感与睡眠债；缺省加 0，逐位不变。
  const hypoDrive = hypoglycemia == null ? 0 : P.K_HYPO_SYM * clamp(hypoglycemia, 0, 1);
  const symTarget = clamp(0.3 + stressIn * 0.5 + (100 - spo2In) * 0.02 + (coreIn - 37) * 0.2 + hypoDrive, 0.05, 1);
  const parTarget = clamp(0.5 - stressIn * 0.35 + (next.asleep ? 0.1 : 0), 0.05, 1);
  next.sym += (symTarget - next.sym) * secRate(TAU_SYM_SEC);
  next.par += (parTarget - next.par) * secRate(TAU_PAR_SEC);

  // ---- 快反应：急性张力项（1 秒子步内按 stress 陡升陡落） ----
  next.fast = stressIn >= 0.8 ? clamp(next.fast + 0.6 * DT_SEC, 0, 1) : clamp(next.fast - 0.4 * DT_SEC, 0, 1);
  // 觉醒度 = 清醒基线 + 交感-副交感差 + 急性项。没有基线时静息算出来是负数被截成 0，
  // 白天（sym≈0.3、par≈0.5）就恒为 0——醒着的人不该是 0。
  const awakeBase = next.asleep ? 0.1 : 0.45;
  // Independent design proxies: low substrate and low perfusion limit alertness.
  const glucoseLimit = glucose == null ? 0 : clamp((4 - glucose) / 4, 0, 1) * 0.3;
  const perfusionLimit = brainSupply == null ? 0 : clamp((0.8 - brainSupply) / 0.8, 0, 1) * 0.4;
  // 血清素波动只压清醒时的静息觉醒度；睡着时睡眠结构不归它管，缺省减 0 逐位不变。
  const seroDrop = next.asleep || serotoninDip == null ? 0 : P.K_SERO_AROUSAL * clamp(serotoninDip, 0, 1);
  // 免疫细胞因子（病程 0–1）只压清醒时的觉醒度；睡着时不重复扣，缺省减 0 逐位不变。
  const immuneDrop = next.asleep || immuneCourse == null ? 0 : P.K_IMMUNE_AROUSAL * clamp(immuneCourse, 0, 1);
  next.arousal = clamp(awakeBase + (next.sym - next.par) + next.fast
    - Math.max(glucoseLimit, perfusionLimit) - seroDrop - immuneDrop, 0, 1);

  // ---- 睡眠债：醒着累积、睡着消解；认知残留只缓慢回落 ----
  if (sleepDebt != null) {
    next.sleepDebt = clamp(sleepDebt, 0, 2);
  } else if (next.asleep) {
    next.sleepDebt = clamp(next.sleepDebt * Math.exp(-1 / TAU_ASLEEP_SEC), 0, 2);
  } else {
    next.sleepDebt = clamp(next.sleepDebt + (1 - next.sleepDebt) * (1 - Math.exp(-1 / TAU_AWAKE_SEC)), 0, 2);
  }
  next.cognitiveResidue *= Math.exp(-1 / TAU_RESIDUE_SEC);
  if (!next.asleep && next.sleepDebt > 0.75) next.cognitiveResidue = clamp(next.cognitiveResidue + DT_SEC / P.TAU_AWAKE, 0, 0.5);

  // ---- 内感受：对读数的估计带误差，且压力会放大（不是真实值） ----
  if (hr != null) {
    const gain = 1 + stressIn * P.FEAR_GAIN;
    const est = hr * gain * (1 + P.NOISE * noiseOf(next.t, 1));
    next.interoception = {
      hr: est, glucose, coreTemp: coreIn,
      thirst: osmolality == null ? null : clamp((osmolality - 290) / 25, 0, 1),
      voidUrge: bladderWater == null ? null : clamp((bladderWater - 180) / 320, 0, 1),
      hunger,
    };
  }

  next.t = s.t + DT_SEC;
  return next;
}

// 连续若干整秒子步；不足一分钟的段只推实际秒数。t 按秒数归一，避免 1/60 累加漂移。
export function advanceSeconds(s, input = {}, seconds = SEC_PER_MIN) {
  let next = s;
  for (let i = 0; i < seconds; i++) next = stepSecond(next, input);
  return { ...next, t: s.t + seconds / SEC_PER_MIN };
}

// 按发生秒切段：每段有自己的输入与实际秒数（睡醒、活动起止照此口径）。
export function advanceSegments(s, segments = []) {
  let next = s;
  for (const { seconds, input } of segments) next = advanceSeconds(next, input, seconds);
  return next;
}

// 对外仍按分钟：1 分钟 = 60 个整秒。
export function step(s, input = {}) {
  return advanceSeconds(s, input, SEC_PER_MIN);
}

export function advance(s, input = {}, minutes = 1) {
  for (let i = 0; i < minutes; i++) s = step(s, input);
  return s;
}

export function readouts(s) {
  return {
    sympathetic: s.sym,
    parasympathetic: s.par,
    arousal: s.arousal,
    sleepDebt: s.sleepDebt,
    cognitiveResidue: s.cognitiveResidue,
    motorCommand: s.motorCommand,
    perceivedHr: s.interoception ? s.interoception.hr : null,
    gutAfferent: s.gutAfferent ?? 0,
  };
}

if (import.meta.main) {
  // ---- 测试 1：自主两套独立（交感 0.1 与副交感 0.1 同时存在，不是互补） ----
  const two = { ...initial(), sym: 0.1, par: 0.9 };
  const step1 = step(two, { stress: 0 });
  assert.ok(step1.sym > 0.1 && step1.par < 0.9, '两步张力各自朝各自目标走');
  assert.ok(step1.sym + step1.par < 1.2, '两套可以同时不低不高，不是互补到 1');

  // ---- 测试 2：睡眠债醒着累积、睡着消解 ----
  let s = initial();
  s = advance(s, { asleep: false }, 60);
  const awakeDebt = s.sleepDebt;
  assert.ok(awakeDebt > 0.3, `醒着一小时睡眠债须上升：${awakeDebt.toFixed(3)}`);
  s = advance(s, { asleep: true }, 120);
  assert.ok(s.sleepDebt < awakeDebt, `睡着两小时睡眠债须下降：${awakeDebt.toFixed(3)} → ${s.sleepDebt.toFixed(3)}`);

  // ---- 测试 3：偿还不对称（消解慢于累积，熬夜的债要多睡才还得清） ----
  assert.ok(P.TAU_ASLEEP > P.TAU_AWAKE, '消解时间常数须大于累积');
  let owed = advance(initial(), { asleep: false }, 120);
  const debtAfterStayingUp = owed.sleepDebt;
  owed = advance(owed, { asleep: true }, 120);
  assert.ok(owed.sleepDebt > 0.3, `熬夜两小时补睡两小时，债仍高于熬夜前的 0.300：${debtAfterStayingUp.toFixed(3)} → ${owed.sleepDebt.toFixed(3)}`);

  // ---- 测试 4：内感受带误差（估计值与真实值不同，但在压力下被放大） ----
  const calm = advance(initial(), { hr: 70, stress: 0 }, 2);
  const tense = advance(initial(), { hr: 70, stress: 1 }, 2);
  assert.ok(calm.interoception && Math.abs(calm.interoception.hr - 70) > 1e-9, '估计不是真实值的复读');
  assert.ok(tense.interoception.hr > calm.interoception.hr, '压力下心跳感觉更快');

  // ---- 测试 5：快反应秒级（stress 陡升后一分钟内 fast 明显抬高） ----
  const fastStart = { ...initial(), fast: 0 };
  const fast1 = advance(fastStart, { stress: 1, hr: 70 }, 1);
  assert.ok(fast1.fast > 0.4, `急性张力须在一分钟内抬起来：${fast1.fast.toFixed(2)}`);

  // ---- 测试 6：控制面不写下游（输入读数只进估计，不回写其他系统状态） ----
  const base = initial();
  const afterHr = advance(base, { hr: 120, stress: 0.2 }, 10);
  assert.equal(afterHr.t, base.t + 10, '只推进自己的时间');
  assert.ok(afterHr.interoception.hr > 100, '读数进了估计');
  assert.ok(Number.isFinite(afterHr.sym) && afterHr.sym >= 0 && afterHr.sym <= 1, '张力仍在 0–1');

  const adequate = advance(initial(), {
    glucose: 5, brainSupply: 1, osmolality: 290, bladderWater: 150, hr: 70,
  });
  const lowSupply = advance(initial(), {
    glucose: 2, brainSupply: 0.5, osmolality: 310, bladderWater: 450, hr: 70,
  });
  assert.ok(lowSupply.arousal < adequate.arousal);
  assert.ok(advance(initial(), { glucose: 2, brainSupply: 1 }).arousal < adequate.arousal);
  assert.ok(advance(initial(), { glucose: 5, brainSupply: 0.5 }).arousal < adequate.arousal);
  assert.ok(lowSupply.interoception.thirst > adequate.interoception.thirst);
  assert.ok(lowSupply.interoception.voidUrge > adequate.interoception.voidUrge);
  assert.equal(advance(initial(), { hr: 70 }).interoception.thirst, null);

  // ---- 测试 7：秒级子步（新增）----
  // 旧整分钟欧拉步，作为「改动前」的等价参照；只算要对外读的字段。
  const legacyMinute = (s, input) => {
    const next = { ...s };
    if (input.asleep != null) next.asleep = !!input.asleep;
    const stressIn = input.exertionFeedback == null ? (input.stress ?? 0.2)
      : clamp((input.stress ?? 0.2) + 0.4 * clamp(input.exertionFeedback, 0, 1), 0, 1);
    const spo2In = input.spo2 ?? 98, coreIn = input.coreTemp ?? 37;
    const symTarget = clamp(0.3 + stressIn * 0.5 + (100 - spo2In) * 0.02 + (coreIn - 37) * 0.2, 0.05, 1);
    const parTarget = clamp(0.5 - stressIn * 0.35 + (next.asleep ? 0.1 : 0), 0.05, 1);
    next.sym += (symTarget - next.sym) * rateFor(P.TAU_SYM) * DT;
    next.par += (parTarget - next.par) * rateFor(P.TAU_PAR) * DT;
    next.fast = stressIn >= 0.8 ? clamp(next.fast + 0.6 * DT, 0, 1) : clamp(next.fast - 0.4 * DT, 0, 1);
    const awakeBase = next.asleep ? 0.1 : 0.45;
    const glucoseLimit = input.glucose == null ? 0 : clamp((4 - input.glucose) / 4, 0, 1) * 0.3;
    const perfusionLimit = input.brainSupply == null ? 0 : clamp((0.8 - input.brainSupply) / 0.8, 0, 1) * 0.4;
    next.arousal = clamp(awakeBase + (next.sym - next.par) + next.fast - Math.max(glucoseLimit, perfusionLimit), 0, 1);
    if (input.sleepDebt != null) next.sleepDebt = clamp(input.sleepDebt, 0, 2);
    else if (next.asleep) next.sleepDebt = clamp(next.sleepDebt * Math.exp(-DT / P.TAU_ASLEEP), 0, 2);
    else next.sleepDebt = clamp(next.sleepDebt + (1 - next.sleepDebt) * (1 - Math.exp(-DT / P.TAU_AWAKE)), 0, 2);
    next.cognitiveResidue *= Math.exp(-DT / P.TAU_RESIDUE);
    if (!next.asleep && next.sleepDebt > 0.75) next.cognitiveResidue = clamp(next.cognitiveResidue + DT / P.TAU_AWAKE, 0, 0.5);
    next.t = s.t + DT;
    return next;
  };
  // (1) 常值输入下 60 次整秒递推与一次整分钟递推结果一致（对外读数 ≤1e-12）
  const constInput = { stress: 0.4, hr: 70, asleep: false, osmolality: 300, bladderWater: 250,
    glucose: 5, brainSupply: 1, coreTemp: 37, sleepDebt: 0.5 };
  const probe = { ...initial(), sym: 0.12, par: 0.88, fast: 0.2, cognitiveResidue: 0.1 };
  const legacy = legacyMinute(probe, constInput);
  const sixty = advanceSeconds(probe, constInput, 60);
  for (const k of ['sym', 'par', 'fast', 'arousal', 'sleepDebt', 'cognitiveResidue', 't']) {
    assert.ok(Math.abs(sixty[k] - legacy[k]) <= 1e-12,
      `60 个整秒与旧整分钟步的 ${k} 须一致：${sixty[k]} vs ${legacy[k]}`);
  }
  // (2) 非整分钟段按实际秒推：40 秒只走 40 秒，40+20 秒与整分钟一致
  const part40 = advanceSeconds(probe, constInput, 40);
  assert.ok(Math.abs(part40.t - 40 / 60) < 1e-12, `不足一分钟的段只推 40 秒：t=${part40.t}`);
  const chained = advanceSeconds(advanceSeconds(probe, constInput, 40), constInput, 20);
  assert.ok(Math.abs(chained.t - 1) < 1e-12, '40+20 秒合成整分钟');
  for (const k of ['sym', 'par', 'fast', 'arousal']) {
    assert.ok(Math.abs(chained[k] - sixty[k]) <= 1e-12, `${k} 分段推进等于整分钟推进`);
  }
  // (3) 单调输入下秒级解不越过解析解（60 秒复合到连续指数解）
  const rising = { ...initial(), sym: 0, par: 0.5, fast: 0 };
  const riseInput = { stress: 1, hr: 70, glucose: 5, brainSupply: 1 };
  const symTarget = clamp(0.3 + 0.5 + 0.04, 0.05, 1);
  const cRate = -Math.log(1 - Math.log(2) / P.TAU_SYM);
  for (const sec of [10, 20, 30, 60]) {
    const got = advanceSeconds(rising, riseInput, sec).sym;
    const analytic = symTarget + (0 - symTarget) * Math.exp(-cRate * sec / 60);
    assert.ok(Math.abs(got - analytic) < 1e-12, `第 ${sec} 秒交感贴合解析解：${got} vs ${analytic}`);
    assert.ok(got <= analytic + 1e-12, `第 ${sec} 秒秒级解不越过解析解`);
  }
  // (4) 睡醒处按发生秒切段：40 秒醒 + 20 秒睡 ≠ 任何整分钟口径，且先后有别
  const cutStart = { ...initial(), sym: 0.3, par: 0.5, fast: 0 };
  const cutInput = { stress: 0.2, hr: 70, glucose: 5, brainSupply: 1 };
  const split = advanceSegments(cutStart, [
    { seconds: 40, input: { ...cutInput, asleep: true } },
    { seconds: 20, input: { ...cutInput, asleep: false } },
  ]);
  const allAwake = advanceSeconds(cutStart, { ...cutInput, asleep: false }, 60);
  const allAsleep = advanceSeconds(cutStart, { ...cutInput, asleep: true }, 60);
  const reversed = advanceSegments(cutStart, [
    { seconds: 20, input: { ...cutInput, asleep: false } },
    { seconds: 40, input: { ...cutInput, asleep: true } },
  ]);
  assert.ok(Math.abs(split.t - 1) < 1e-12, '按发生秒切段合计仍是一分钟');
  assert.ok(Math.abs(split.arousal - allAwake.arousal) > 1e-6, '醒 40 秒睡 20 秒不等于整分钟醒');
  assert.ok(Math.abs(split.arousal - allAsleep.arousal) > 1e-6, '也不等于整分钟睡');
  assert.ok(Math.abs(split.arousal - reversed.arousal) > 1e-6, '睡醒发生的秒先后影响觉醒度');
  console.log('[测试7] 秒级子步：60 秒等价整分钟、非整分钟按实秒、不越过解析解、睡醒按发生秒切段：通过');

  console.log('[测试1] 自主两套独立：通过');
  console.log('[测试2] 睡眠债累积与消解：通过');
  console.log('[测试3] 偿还不对称：通过');
  console.log('[测试4] 内感受带误差：通过');
  console.log('[测试5] 快反应秒级：通过');
  console.log('[测试6] 控制面只读下游：通过');

  console.log('\n--- 神经控制面独立模拟（合成量，非生理校准）---');
  console.log(`  醒着一小时睡眠债 ${awakeDebt.toFixed(3)}，睡着两小时后 ${s.sleepDebt.toFixed(3)}`);
  console.log(`  安静心跳感觉 ${calm.interoception.hr.toFixed(1)}  紧张 ${tense.interoception.hr.toFixed(1)}（真实都是 70）`);
  console.log('  只核张力、睡眠债与估计的方向，不宣称真实心搏变异性或认知表现。');

  // ---- 测试 8：两个新信号都缺省时逐位不变（字面量取自改动前 300 秒输出） ----
  const unchanged = advanceSeconds(initial(), {}, 300);
  assert.equal(unchanged.arousal, 0.42450448013840614, '缺省 300 秒觉醒度逐位不变');
  assert.equal(unchanged.sym, 0.42332324866235055, '缺省 300 秒交感逐位不变');
  assert.equal(unchanged.par, 0.4488187685239444, '缺省 300 秒副交感逐位不变');
  assert.equal(unchanged.sleepDebt, 0.3048442712567793, '缺省 300 秒睡眠债逐位不变');

  // ---- 测试 9：低血糖 0.9 跑 120 秒，交感至少高 0.1，且不碰副交感/睡眠债 ----
  const hypoBase = advanceSeconds(initial(), {}, 120);
  const hypoOn = advanceSeconds(initial(), { hypoglycemia: 0.9 }, 120);
  assert.ok(hypoOn.sym - hypoBase.sym >= 0.1, `低血糖须抬高交感至少 0.1：${hypoBase.sym} → ${hypoOn.sym}`);
  assert.equal(hypoOn.par, hypoBase.par, '低血糖不碰副交感');
  assert.equal(hypoOn.sleepDebt, hypoBase.sleepDebt, '低血糖不碰睡眠债');

  // ---- 测试 10：血清素 0.8 醒着跑 120 秒，觉醒度降低、睡眠债不变；睡着时该段不生效 ----
  const seroBase = advanceSeconds(initial(), { asleep: false }, 120);
  const seroOn = advanceSeconds(initial(), { asleep: false, serotoninDip: 0.8 }, 120);
  assert.ok(seroOn.arousal < seroBase.arousal, `血清素波动须压低觉醒度：${seroBase.arousal} → ${seroOn.arousal}`);
  assert.equal(seroOn.sleepDebt, seroBase.sleepDebt, '血清素波动不碰睡眠债');
  assert.equal(seroOn.sym, seroBase.sym, '血清素波动不碰交感');
  const asleepBase = advanceSeconds(initial(), { asleep: true }, 120);
  const asleepOn = advanceSeconds(initial(), { asleep: true, serotoninDip: 0.8 }, 120);
  assert.equal(asleepOn.arousal, asleepBase.arousal, '睡着时血清素波动不生效');

  // ---- 测试 11：免疫细胞因子 0.9 醒着跑 120 秒，只压觉醒度，交感不动；睡着时不重复扣 ----
  const immuneBase = advanceSeconds(initial(), { asleep: false }, 120);
  const immuneOn = advanceSeconds(initial(), { asleep: false, immuneCourse: 0.9 }, 120);
  assert.ok(immuneOn.arousal < immuneBase.arousal, `病程须压低觉醒度：${immuneBase.arousal} → ${immuneOn.arousal}`);
  assert.equal(immuneOn.sym, immuneBase.sym, '病程不碰交感（那条已由免疫→循环承担）');
  assert.equal(immuneOn.par, immuneBase.par, '病程不碰副交感');
  assert.equal(immuneOn.sleepDebt, immuneBase.sleepDebt, '病程不碰睡眠债');
  const immuneAsleep = advanceSeconds(initial(), { asleep: true, immuneCourse: 0.9 }, 120);
  const immuneAsleepBase = advanceSeconds(initial(), { asleep: true }, 120);
  assert.equal(immuneAsleep.arousal, immuneAsleepBase.arousal, '睡着时病程不再扣一次');

  console.log('[测试8] 缺省不变：两个新信号缺省时 300 秒四项读数与改动前逐位相同：通过');
  console.log('[测试11] 病程只压清醒觉醒度：120 秒降低，交感/副交感/睡眠债不变，睡着不重复扣：通过');
  console.log('[测试9] 低血糖只推交感：120 秒抬高 ≥0.1，副交感与睡眠债不变：通过');
  console.log('[测试10] 血清素只压清醒觉醒度：120 秒降低，睡眠债/交感不变，睡着不生效：通过');
}
