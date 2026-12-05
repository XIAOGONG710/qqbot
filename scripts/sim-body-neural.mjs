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
};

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

// 一步：输入是别的系统送来的读数（只读），输出只有神经自己的张力与估计。
export function step(s, {
  stress = null, hr = null, spo2 = null, coreTemp = null, glucose = null,
  asleep = null, motorCommand = null, session = null, gutAfferent = null,
  sleepDebt = null, brainSupply = null, osmolality = null, bladderWater = null, hunger = null, exertionFeedback = null,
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
  const symTarget = clamp(0.3 + stressIn * 0.5 + (100 - spo2In) * 0.02 + (coreIn - 37) * 0.2, 0.05, 1);
  const parTarget = clamp(0.5 - stressIn * 0.35 + (next.asleep ? 0.1 : 0), 0.05, 1);
  next.sym += (symTarget - next.sym) * rateFor(P.TAU_SYM) * DT;
  next.par += (parTarget - next.par) * rateFor(P.TAU_PAR) * DT;

  // ---- 快反应：急性张力项（秒级，1 分钟步内按 stress 陡升陡落） ----
  next.fast = stressIn >= 0.8 ? clamp(next.fast + 0.6 * DT, 0, 1) : clamp(next.fast - 0.4 * DT, 0, 1);
  // 觉醒度 = 清醒基线 + 交感-副交感差 + 急性项。没有基线时静息算出来是负数被截成 0，
  // 白天（sym≈0.3、par≈0.5）就恒为 0——醒着的人不该是 0。
  const awakeBase = next.asleep ? 0.1 : 0.45;
  // Independent design proxies: low substrate and low perfusion limit alertness.
  const glucoseLimit = glucose == null ? 0 : clamp((4 - glucose) / 4, 0, 1) * 0.3;
  const perfusionLimit = brainSupply == null ? 0 : clamp((0.8 - brainSupply) / 0.8, 0, 1) * 0.4;
  next.arousal = clamp(awakeBase + (next.sym - next.par) + next.fast
    - Math.max(glucoseLimit, perfusionLimit), 0, 1);

  // ---- 睡眠债：醒着累积、睡着消解；认知残留只缓慢回落 ----
  if (sleepDebt != null) {
    next.sleepDebt = clamp(sleepDebt, 0, 2);
  } else if (next.asleep) {
    next.sleepDebt = clamp(next.sleepDebt * Math.exp(-DT / P.TAU_ASLEEP), 0, 2);
  } else {
    next.sleepDebt = clamp(next.sleepDebt + (1 - next.sleepDebt) * (1 - Math.exp(-DT / P.TAU_AWAKE)), 0, 2);
  }
  next.cognitiveResidue *= Math.exp(-DT / P.TAU_RESIDUE);
  if (!next.asleep && next.sleepDebt > 0.75) next.cognitiveResidue = clamp(next.cognitiveResidue + DT / P.TAU_AWAKE, 0, 0.5);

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

  next.t = s.t + DT;
  return next;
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
}
