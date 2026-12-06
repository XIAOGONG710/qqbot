#!/usr/bin/env node
// 合成生殖系统：28 天四段相位、LH 峰判定排卵、20% 不升温、PGF2a→收缩→缺血的痛经链。
// 状态与公式按 docs/ai拟人化/身体框架/生殖系统/02-运作规格.md；激素真值归内分泌，本系统只推对照值。
// N9（用户 2026-12-05 解冻）：四条信号改为「外部输入优先、内建曲线兜底」的输入接口；
// 接口清单仍保留在 flags.pendingSignals，并用 source=external/builtin/unknown 标明当前是哪一路在驱动。
// N11（用户 2026-12-06）：供血缺源不再冒充 0；灌注/缺血与经期痛经记 null（unknown），
// 显式 0 与正数仍按原公式算，非经期痛仍为 0。周期、激素与动作等下游不变。
// 公开结构依据：
//  - GnRH 脉冲频率与 LH/FSH：Thompson & Kaiser, Mol Cell Endocrinol 2014;385:28-35,
//    DOI 10.1016/j.mce.2013.09.012（高频偏 LH、低频偏 FSH）；Marshall et al. 2001,
//    DOI 10.1016/s0303-7207(01)00611-6（卵泡期频率升高先抬 LH、黄体期变慢偏 FSH）。
//  - 卵巢激素负反馈：默沙东诊疗手册《女性生殖内分泌学》（雌/孕激素通常负反馈抑制促性腺激素）；
//    PMC10516609（雌二醇/孕酮经 kisspeptin 抑制 GnRH 脉冲频率）。
// 以下脉冲频率/增益均为【设计】合成刻度，非个体测量或临床数值；月经四段激素曲线数值不动。

import assert from 'node:assert/strict';

export const P = {
  CYCLE_DEFAULT: 28,
  DAY_MS: 86400000,

  // 激素曲线：峰位与宽度按规格第四节；幅度见 02 规格的「设计标定」
  E_BASE: 20,
  E_PEAK: 450,
  SIGMA_E: 3,
  P_BASE: 0.4,
  P_PEAK: 13.5,
  SIGMA_P: 4,
  FSH_BASE: 4.7,
  F_SMALL: 2,
  F_SIGMA: 2,
  LH_BASE: 5,
  L_SURGE: 40,
  L_SIGMA: 0.7,
  L_THRESHOLD: 20,

  // 基础体温：卵泡期 36.2–36.5 取中；升温 0.3–0.7，常见 0.3–0.5
  BBT_BASE: 36.4,

  // 黄体期调制：都是 0–1 量纲，设计值
  S_SEROTONIN: 0.35,
  Q_SLEEP: 0.25,

  // 痛经：经血 PGF2a 中位 4.5 ng/mL、k_c 0.34 per (ng/mL)、满刻度 3.0
  G_PEAK: 4.5,
  K_C: 0.34,
  K_P: 1.0,
  RESTING_FLOW: 50,

  // N9 解冻新增：脉冲发生器（pulses/day，【设计】刻度）。卵泡期快、黄体期慢，与周期相位关联。
  PULSE_MENSTRUAL: 12,
  PULSE_FOLLICULAR: 16,
  PULSE_OVULATION: 24,
  PULSE_LUTEAL: 8,
  // 卵巢激素对 GnRH 脉冲的最大抑制比例（输入归一到 0–1，设计值）
  K_OVARIAN_FB: 0.6,
  PULSE_RATIO_MIN: 0.25,
  PULSE_RATIO_MAX: 4,
};

export const PENDING = [
  { name: 'gnrh_pulse', from: '神经', reason: '下丘脑 GnRH 脉冲：外部频率或内建相位曲线' },
  { name: 'gonadotropin_level', from: '内分泌', reason: 'FSH/LH 驱动：外部增益或内建曲线' },
  { name: 'genital_blood_flow', from: '循环', reason: '生殖器官供血：外部读数或缺源标 unknown' },
  { name: 'ovarian_hormone_feedback', from: '内分泌', reason: '性激素负反馈：外部抑制或内建按 0 自检' },
];

const gauss = (d, center, sigma) => Math.exp(-(((d - center) / sigma) ** 2));
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

// 内建脉冲频率随相位走：卵泡期快（LH 偏向）、黄体期慢（孕酮负反馈），与周期相位关联。
export function builtinGnrhPulse(phase) {
  if (phase === 'menstrual') return P.PULSE_MENSTRUAL;
  if (phase === 'follicular') return P.PULSE_FOLLICULAR;
  if (phase === 'ovulation') return P.PULSE_OVULATION;
  return P.PULSE_LUTEAL;
}

// 输入接口边界：缺输入返回 null，交给内建曲线；给了必须是有限非负数。
function finiteOrNull(value, label) {
  if (value == null) return null;
  assert.ok(Number.isFinite(value) && value >= 0, `${label} 须为有限非负数`);
  return value;
}

// gonadotropin_level 可为标量（同时缩放 FSH/LH），也可为 { fsh?, lh? }；缺省分量取 1。
function gonadotropinDriveOf(input) {
  if (input == null) return { fsh: 1, lh: 1 };
  if (typeof input === 'number') {
    assert.ok(Number.isFinite(input) && input >= 0, 'gonadotropin_level 须为有限非负数');
    return { fsh: input, lh: input };
  }
  assert.ok(typeof input === 'object' && !Array.isArray(input), 'gonadotropin_level 须为数或对象');
  const fsh = input.fsh ?? 1;
  const lh = input.lh ?? 1;
  assert.ok(Number.isFinite(fsh) && fsh >= 0 && Number.isFinite(lh) && lh >= 0,
    'gonadotropin_level.fsh/.lh 须为有限非负数');
  return { fsh, lh };
}

export function phaseOf(d, cycleLength = P.CYCLE_DEFAULT) {
  // 周期长度不是 28 天时按比例缩放到 28 天口径，四段不重不漏
  const nd = ((d - 1) % cycleLength + cycleLength) % cycleLength;
  const s = (nd / cycleLength) * 28 + 1;
  if (s <= 5) return 'menstrual';
  if (s <= 13) return 'follicular';
  if (s < 15) return 'ovulation';
  return 'luteal';
}

export function cycleDayAt(now, cycleStart, cycleLength) {
  const elapsed = Math.floor((now - cycleStart) / P.DAY_MS);
  return ((elapsed % cycleLength) + cycleLength) % cycleLength + 1;
}

export function initial(seed = 0, cycleStart = 0) {
  return {
    version: 1,
    lastAdvance: cycleStart - 1,
    cycleStart,
    cycleLength: P.CYCLE_DEFAULT,
    cycleIndex: 0,
    seed,
    phase: 'menstrual',
    cycleDay: 1,
    ovulationConfirmed: false,
    bbtResponds: ((seed % 100) + 100) % 100 < 80,
    gonadotropinDrive: { fsh: P.FSH_BASE, lh: P.LH_BASE },
    estrogenPhase: 0,
    progesteronePhase: 0,
    bbtShift: 0,
    pgf2a: 0,
    // 初始落在经期且无供血读数：痛经未知（null），非经期仍为 0
    dysmenorrheaPain: null,
    serotoninDip: 0,
    sleepQualityPenalty: 0,
    // N9：四条输入接口的当前来源与中间量（默认全是内建曲线，保持原行为）
    gnrhDrive: {
      builtinPerDay: P.PULSE_MENSTRUAL, perDay: P.PULSE_MENSTRUAL,
      effectivePerDay: P.PULSE_MENSTRUAL, ovarianSuppression: 0, lhGain: 1, fshGain: 1,
    },
    gonadotropinInput: { fsh: 1, lh: 1 },
    perfusionNorm: null,
    ischemia: null,
    flags: { anomalies: [], pendingSignals: PENDING.map((p) => ({ ...p })) },
  };
}

// 单步：把状态推到 now。四路输入缺省时用内置曲线兜底自检，接口仍在 pendingSignals 并标 source=builtin；
// 唯独供血缺源标 unknown，灌注/缺血与经期痛经记 null，不冒充 0 供血。
export function advance(s, now, inputs = {}) {
  if (now <= s.lastAdvance) return s;

  const dt = now - s.lastAdvance;
  const offDays = Math.floor(dt / P.DAY_MS);
  const elapsed = Math.floor((now - s.cycleStart) / P.DAY_MS);
  const cycleIndex = Math.floor(elapsed / s.cycleLength);
  const cycleDay = ((elapsed % s.cycleLength) + s.cycleLength) % s.cycleLength + 1;
  const phase = phaseOf(cycleDay, s.cycleLength);
  const d = cycleDay;
  const sameCycle = cycleIndex === s.cycleIndex;

  // N9：四条输入接口统一在这里解析。接口清单仍在 pendingSignals（冻结护栏按名字校验），
  // 用 source 区分外部驱动、内建兜底与供血缺源（unknown）；不冒充真输入。
  const pulseIn = finiteOrNull(inputs.gnrh_pulse, 'gnrh_pulse');
  const flowIn = finiteOrNull(inputs.genital_blood_flow, 'genital_blood_flow');
  const feedbackIn = finiteOrNull(inputs.ovarian_hormone_feedback, 'ovarian_hormone_feedback');
  const suppression = feedbackIn == null ? 0 : clamp(feedbackIn, 0, 1);
  const driveIn = inputs.gonadotropin_level == null ? null : gonadotropinDriveOf(inputs.gonadotropin_level);

  const pending = PENDING.map((p) => ({ ...p }));
  const mark = (name, driven, drivenReason, missingReason, missingSource = 'builtin') => {
    const p = pending.find((x) => x.name === name);
    p.source = driven ? 'external' : missingSource;
    p.reason = driven ? drivenReason : missingReason;
  };
  mark('gnrh_pulse', pulseIn != null, '外部脉冲频率已驱动', '缺输入：退回内建相位曲线自检');
  mark('gonadotropin_level', driveIn != null, '外部促性腺激素驱动已驱动', '缺输入：用内建曲线自检，不冒充真输入');
  mark('genital_blood_flow', flowIn != null, '外部供血读数已驱动',
    '缺供血读数：灌注/缺血/经期痛经为未知（null），不冒充 0 供血', 'unknown');
  mark('ovarian_hormone_feedback', feedbackIn != null, '外部性激素反馈已驱动', '缺输入：负反馈按 0 自检，脉冲相位仍走内建曲线');

  const builtinPulse = builtinGnrhPulse(phase);
  const perDay = pulseIn ?? builtinPulse;
  // 负反馈方向：卵巢激素↑ → 有效脉冲频率↓ → LH↓（FSH 相对↑）。
  const effectivePerDay = perDay * (1 - P.K_OVARIAN_FB * suppression);
  const pulseRatio = builtinPulse > 0 ? effectivePerDay / builtinPulse : 1;
  const lhPulseGain = clamp(pulseRatio, P.PULSE_RATIO_MIN, P.PULSE_RATIO_MAX);
  const fshPulseGain = 1 / lhPulseGain; // 高频偏 LH、低频偏 FSH；缺省时两者恰为 1，曲线逐位不变
  const drive = driveIn ?? { fsh: 1, lh: 1 };

  const estrogen = P.E_BASE + P.E_PEAK * gauss(d, 13, P.SIGMA_E);
  const progesterone = P.P_BASE + P.P_PEAK * gauss(d, 21, P.SIGMA_P);
  const fsh = (P.FSH_BASE + P.F_SMALL * gauss(d, 5, P.F_SIGMA)) * fshPulseGain * drive.fsh;
  const lh = (P.LH_BASE + P.L_SURGE * gauss(d, 14, P.L_SIGMA)) * lhPulseGain * drive.lh;

  const rawOvulation = lh > P.L_THRESHOLD && d >= 13 && d <= 15;
  const ovulationConfirmed = sameCycle ? (s.ovulationConfirmed || rawOvulation) : rawOvulation;
  const shiftU = (((s.seed * 2654435761) >>> 0) % 1000) / 1000;
  const wantShift = ovulationConfirmed && s.bbtResponds && d >= 14 ? 0.3 + 0.4 * shiftU : 0;
  const bbtShift = clamp(wantShift, 0, 0.7);

  const pgf2a = phase === 'menstrual' ? P.G_PEAK * gauss(d, 2, 1.5) : 0;
  const contraction = P.K_C * pgf2a;
  // 供血由循环侧读数或显式输入驱动。缺源记 unknown：灌注/缺血为 null，经期痛为 null；
  // 显式 0 与正数都按原公式算（ perfusion = flow / resting_flow，ischemia = max(0, contraction − perfusion)）。
  // 非经期即便缺源也不痛，痛经仍为 0；上游 PGF2α 与收缩不改写。
  const supplyKnown = flowIn != null;
  const perfusionNorm = supplyKnown ? flowIn / P.RESTING_FLOW : null;
  const ischemia = supplyKnown ? Math.max(0, contraction - perfusionNorm) : null;
  const rawPain = supplyKnown ? 100 * P.K_P * ischemia : null;
  const pain = rawPain == null
    ? (phase === 'menstrual' ? null : 0)
    : clamp(rawPain, 0, 100);

  const lutealProgress = phase === 'luteal' ? clamp((d - 14) / (s.cycleLength - 14), 0, 1) : 0;
  const serotoninDip = P.S_SEROTONIN * lutealProgress;
  const sleepQualityPenalty = P.Q_SLEEP * lutealProgress;

  const anomalies = [];
  if (rawPain != null && rawPain > 100) anomalies.push({ kind: '疼痛越界', detail: `raw ${rawPain.toFixed(2)} 截断到 100` });
  if (wantShift > 0.7) anomalies.push({ kind: '升温越界', detail: `raw ${wantShift.toFixed(2)} 截断到 0.7` });
  if (offDays > 3) anomalies.push({ kind: '时间跳变', detail: `离线 ${offDays} 天，按天续上周期` });
  if (!rawOvulation && d === 14 && s.cycleLength === P.CYCLE_DEFAULT) anomalies.push({ kind: '排卵峰未确认', detail: `d=14 LH=${lh.toFixed(1)} 未过阈值` });

  return {
    ...s,
    lastAdvance: now,
    cycleIndex,
    cycleDay: d,
    phase,
    ovulationConfirmed,
    gonadotropinDrive: { fsh: +fsh.toFixed(2), lh: +lh.toFixed(2) },
    estrogenPhase: +estrogen.toFixed(1),
    progesteronePhase: +progesterone.toFixed(2),
    bbtShift: +bbtShift.toFixed(2),
    pgf2a: +pgf2a.toFixed(2),
    contraction: +contraction.toFixed(2),
    dysmenorrheaPain: pain == null ? null : +pain.toFixed(1),
    serotoninDip: +serotoninDip.toFixed(2),
    sleepQualityPenalty: +sleepQualityPenalty.toFixed(2),
    gnrhDrive: {
      builtinPerDay: builtinPulse,
      perDay,
      effectivePerDay: +effectivePerDay.toFixed(4),
      ovarianSuppression: suppression,
      lhGain: +lhPulseGain.toFixed(4),
      fshGain: +fshPulseGain.toFixed(4),
    },
    gonadotropinInput: { fsh: drive.fsh, lh: drive.lh },
    perfusionNorm: supplyKnown ? +perfusionNorm.toFixed(4) : null,
    ischemia: supplyKnown ? +ischemia.toFixed(4) : null,
    flags: { ...s.flags, anomalies: [...s.flags.anomalies, ...anomalies], pendingSignals: pending },
  };
}

export function readouts(s) {
  return {
    cycleDay: s.cycleDay,
    phase: s.phase,
    estrogenPhase: s.estrogenPhase,
    progesteronePhase: s.progesteronePhase,
    bbtShift: s.bbtShift,
    pgf2a: s.pgf2a,
    dysmenorrheaPain: s.dysmenorrheaPain,
    serotoninDip: s.serotoninDip,
    sleepQualityPenalty: s.sleepQualityPenalty,
    ovulationConfirmed: s.ovulationConfirmed,
  };
}

export function simulateMeta() {
  return {
    source: 'docs/ai拟人化/身体框架/生殖系统/02-运作规格.md',
    pending: PENDING.map((p) => p.name),
  };
}

if (import.meta.main) {
  const DAY = P.DAY_MS;
  const T0 = Date.UTC(2026, 11, 1);
  // 日志安全格式化：未知（null）按原文打印，不调用 toFixed。
  const f = (v, digits = 1) => Number.isFinite(v) ? v.toFixed(digits) : String(v);
  const run = (seed = 0, from = 0, to = 28, inputs = {}) => {
    let s = initial(seed, T0);
    for (let i = from; i <= to; i++) s = advance(s, T0 + i * DAY, inputs);
    return s;
  };

  // 1. 四段相位：28 天逐天判，1–5 月经、6–13 卵泡、14 排卵、15–28 黄体
  const phases = [];
  for (let i = 0; i < 28; i++) phases.push(phaseOf(i + 1));
  assert.deepEqual(phases, [
    ...Array(5).fill('menstrual'),
    ...Array(8).fill('follicular'),
    'ovulation',
    ...Array(14).fill('luteal'),
  ], '四段相位：1–5 / 6–13 / 14 / 15–28');
  console.log('相位：1–5 月经、6–13 卵泡、14 排卵、15–28 黄体');

  // 2. 激素峰：雌激素第 13 天、孕酮第 21 天
  let s = initial(0, T0);
  const E = [];
  const Pg = [];
  for (let i = 0; i < 28; i++) {
    s = advance(s, T0 + i * DAY);
    E.push(s.estrogenPhase);
    Pg.push(s.progesteronePhase);
  }
  assert.equal(E.indexOf(Math.max(...E)), 12, '雌激素峰在第 13 天');
  assert.equal(Pg.indexOf(Math.max(...Pg)), 20, '孕酮峰在第 21 天');
  console.log(`激素峰：雌激素 ${E[12].toFixed(1)} pg/mL（第 13 天），孕酮 ${Pg[20].toFixed(2)} ng/mL（第 21 天）`);

  // 3. 20% 例外：bbtResponds=false 时升温 0，但排卵照样由 LH 峰确认
  const noBbt = run(99, 0, 16);
  assert.equal(noBbt.bbtResponds, false, 'seed=99 落进不升温的 20%');
  assert.equal(noBbt.ovulationConfirmed, true, '不升温不影响排卵判定');
  assert.equal(noBbt.bbtShift, 0, '不升温周期 bbtShift=0');
  assert.equal(noBbt.phase, 'luteal', '黄体期照常算');
  const bbt = run(0, 0, 16);
  assert.ok(bbt.bbtShift >= 0.3 && bbt.bbtShift <= 0.7, '升温在 0.3–0.7');
  console.log(`体温：升温周期 d16 +${bbt.bbtShift} °C；不升温周期 d16 +${noBbt.bbtShift} °C，排卵仍确认`);

  // 4. 痛经因果链：第 1–2 天 PGF2a 高 → 收缩高 → 缺血 → 疼痛 > 50；非经期 0；供血降疼痛升
  // 此处要数值读数，用显式 0 供血的合成夹具（真实缺供血时为 unknown/null，见第 8 组）。
  const d1 = run(0, 0, 0, { genital_blood_flow: 0 });
  const d2 = run(0, 0, 1, { genital_blood_flow: 0 });
  const d10 = run(0, 0, 9);
  assert.ok(d1.pgf2a > 0 && d1.dysmenorrheaPain > 50, `d1 疼痛 ${d1.dysmenorrheaPain} > 50`);
  assert.ok(d2.pgf2a > d1.pgf2a && d2.dysmenorrheaPain >= d1.dysmenorrheaPain, 'd2 峰值更高');
  assert.equal(d10.pgf2a, 0);
  assert.equal(d10.dysmenorrheaPain, 0, '非月经期疼痛归零');
  const lowFlow = run(0, 0, 1, { genital_blood_flow: 70 });
  assert.ok(lowFlow.dysmenorrheaPain < d2.dysmenorrheaPain, '供血越高缺血越轻，疼痛越低');
  console.log(`痛经：d1 ${f(d1.dysmenorrheaPain)}、d2 ${f(d2.dysmenorrheaPain)}（0–100），d10 归零；供血 70 时 d2 降到 ${f(lowFlow.dysmenorrheaPain)}`);

  // 5. 黄体期调制：第 21 天血清素下落与睡眠惩罚都 > 0，卵泡期没有
  const luteal = run(0, 0, 21);
  const follicular = run(0, 0, 8);
  assert.ok(luteal.serotoninDip > 0, '黄体期血清素下落');
  assert.ok(luteal.sleepQualityPenalty > 0, '黄体期睡眠惩罚');
  assert.equal(follicular.serotoninDip, 0);
  assert.equal(follicular.sleepQualityPenalty, 0);
  console.log(`黄体调制：d21 血清素 -${luteal.serotoninDip}、睡眠惩罚 ${luteal.sleepQualityPenalty}；d8 全 0`);

  // 6. 暂挂可验证：四条信号都在 pendingSignals，状态里没有越权写激素真值或设定点
  assert.equal(luteal.flags.pendingSignals.length, 4, '四条暂挂信号都记着');
  assert.ok(!('estrogen_level' in luteal), '不写雌激素真值');
  assert.ok(!('progesterone_level' in luteal), '不写孕酮真值');
  assert.ok(!('setpoint' in luteal), '不写体温设定点');
  console.log(`暂挂：${luteal.flags.pendingSignals.map((p) => p.name).join('、')}；无激素真值、无设定点写入`);

  // 7. N9 解冻：四路信号可由外部事实驱动，内建曲线仍是缺输入时的默认。
  // 结构依据：Thompson & Kaiser 2014 (DOI 10.1016/j.mce.2013.09.012) 高频偏 LH；
  // 默沙东《女性生殖内分泌学》与 PMC10516609 的雌/孕激素负反馈方向。
  const at = (day, inputs = {}) => run(0, 0, day, inputs);
  // [1] 脉冲频率升高 → LH 上升、FSH 下降（同相位、同天对照）
  const slowPulse = at(7, { gnrh_pulse: 8 });
  const fastPulse = at(7, { gnrh_pulse: 24 });
  assert.ok(fastPulse.gonadotropinDrive.lh > slowPulse.gonadotropinDrive.lh,
    `脉冲 24/d 时 LH 须高于 8/d：${fastPulse.gonadotropinDrive.lh} vs ${slowPulse.gonadotropinDrive.lh}`);
  assert.ok(fastPulse.gonadotropinDrive.fsh < slowPulse.gonadotropinDrive.fsh,
    '脉冲频率升高时 FSH 须下降（高频偏 LH、低频偏 FSH）');
  // [2] 卵巢激素负反馈：性激素升高 → 有效脉冲下降 → LH 下降
  const fbLow = at(7, { gnrh_pulse: 16, ovarian_hormone_feedback: 0 });
  const fbHigh = at(7, { gnrh_pulse: 16, ovarian_hormone_feedback: 1 });
  assert.ok(fbHigh.gnrhDrive.effectivePerDay < fbLow.gnrhDrive.effectivePerDay, '负反馈使有效脉冲频率下降');
  assert.ok(fbHigh.gonadotropinDrive.lh < fbLow.gonadotropinDrive.lh, '负反馈使 LH 下降');
  // [3] 供血升高 → 缺血减轻 → 疼痛下降；上游 PGF2α 与收缩不被改写。
  // 基线用显式 0 供血的合成夹具取数值（真实缺供血时是 null，见第 8 组）。
  const noFlow = at(1, { genital_blood_flow: 0 });
  const withFlow = at(1, { genital_blood_flow: 80 });
  assert.ok(withFlow.perfusionNorm > noFlow.perfusionNorm, '供血读数进入灌注归一');
  assert.ok(withFlow.ischemia < noFlow.ischemia, '供血升高使缺血减轻');
  assert.ok(withFlow.dysmenorrheaPain < noFlow.dysmenorrheaPain, '缺血减轻使疼痛下降');
  assert.equal(withFlow.pgf2a, noFlow.pgf2a, '供血不得改写 PGF2α 上游');
  assert.equal(withFlow.contraction, noFlow.contraction, '供血不得改写收缩强度');
  // [4] 缺输入退回内建曲线并标 builtin（供血缺源标 unknown）；四路都有输入时标 external；接口清单不丢
  const builtin = at(21);
  assert.equal(builtin.gnrhDrive.perDay, builtinGnrhPulse('luteal'), '缺输入时脉冲走内建黄体期曲线');
  assert.equal(builtin.gnrhDrive.ovarianSuppression, 0, '缺输入时负反馈按 0 自检');
  assert.deepEqual(builtin.flags.pendingSignals.map((p) => p.source),
    ['builtin', 'builtin', 'unknown', 'builtin'], '缺输入三条标内建兜底、供血标 unknown');
  assert.deepEqual(builtin.flags.pendingSignals.map((p) => p.name),
    ['gnrh_pulse', 'gonadotropin_level', 'genital_blood_flow', 'ovarian_hormone_feedback'], '四条接口清单不丢');
  const driven = at(21, {
    gnrh_pulse: 12, gonadotropin_level: 1.1, genital_blood_flow: 60, ovarian_hormone_feedback: 0.5,
  });
  assert.deepEqual(driven.flags.pendingSignals.map((p) => p.source),
    Array(4).fill('external'), '四路都有外部输入时标 external');
  // [5] 脉冲与周期相位关联；显式喂入与内建同值，对外读数逐字相同（默认等价）
  assert.ok(builtinGnrhPulse('follicular') > builtinGnrhPulse('luteal'), '卵泡期脉冲快于黄体期');
  assert.equal(builtin.gonadotropinDrive.lh, 5, '默认黄体期 LH 仍取内建曲线值');
  assert.ok(builtin.bbtShift > 0, '默认黄体期仍升温');
  assert.equal(at(1).dysmenorrheaPain, null, '缺供血默认 d2 痛经为未知（null）');
  const explicitDefault = at(1, {
    gnrh_pulse: builtinGnrhPulse('menstrual'), gonadotropin_level: 1,
    genital_blood_flow: 0, ovarian_hormone_feedback: 0,
  });
  assert.deepEqual(readouts(explicitDefault), readouts(noFlow), '显式喂入与显式 0 供血夹具的对外读数逐字相同');
  console.log(`解冻接口：脉冲 ${slowPulse.gnrhDrive.perDay}→${fastPulse.gnrhDrive.perDay}/d 使 LH ${slowPulse.gonadotropinDrive.lh}→${fastPulse.gonadotropinDrive.lh}；`
    + `负反馈 1.0 使有效脉冲 ${fbLow.gnrhDrive.effectivePerDay}→${fbHigh.gnrhDrive.effectivePerDay}/d；`
    + `供血 80 mL/min 使 d2 缺血 ${f(noFlow.ischemia, 4)}→${f(withFlow.ischemia, 4)}、疼痛 ${f(noFlow.dysmenorrheaPain)}→${f(withFlow.dysmenorrheaPain)}`);
  console.log('N9 新增断言：脉冲↑→LH↑、负反馈→脉冲↓/LH↓、供血↑→缺血↓/痛↓、缺输入退回内建（供血标 unknown），共 19 条');

  // 8. 三态：缺供血标 unknown（灌注/缺血/经期痛为 null）、显式 0 与正数都按原公式。
  {
    const missing = at(1); // 第 2 天，经期，无供血输入
    assert.equal(missing.perfusionNorm, null, '缺供血时灌注归一为 null');
    assert.equal(missing.ischemia, null, '缺供血时缺血为 null');
    assert.equal(missing.dysmenorrheaPain, null, '经期缺供血时痛经为 null（未知）');
    assert.equal(missing.flags.pendingSignals.find((p) => p.name === 'genital_blood_flow').source,
      'unknown', '缺供血来源标 unknown');
    assert.equal(at(8).dysmenorrheaPain, 0, '非经期缺供血时痛经仍为 0');
    const zero = at(1, { genital_blood_flow: 0 });
    assert.equal(zero.perfusionNorm, 0, '显式 0 供血灌注为 0');
    assert.equal(zero.ischemia, +zero.contraction.toFixed(4), '显式 0 供血缺血等于收缩');
    assert.equal(zero.dysmenorrheaPain, 100, '显式 0 供血按原公式痛经满刻度');
    const positive = at(1, { genital_blood_flow: 70 });
    assert.equal(positive.perfusionNorm, 1.4, '正数供血按静息 50 mL/min 归一');
    assert.ok(positive.ischemia < zero.ischemia, '正数供血缺血更轻');
    assert.ok(positive.dysmenorrheaPain < zero.dysmenorrheaPain, '正数供血痛经更低');
    // 归因改为 unknown / null 不改变周期、激素和动作等下游。
    assert.equal(missing.cycleDay, zero.cycleDay, '缺供血不改变周期日');
    assert.equal(missing.phase, zero.phase, '缺供血不改变相位');
    assert.equal(missing.gonadotropinDrive.lh, zero.gonadotropinDrive.lh, '缺供血不改变激素驱动');
    assert.equal(missing.estrogenPhase, zero.estrogenPhase, '缺供血不改变雌激素');
    assert.equal(missing.bbtShift, zero.bbtShift, '缺供血不改变体温');
    assert.equal(missing.serotoninDip, zero.serotoninDip, '缺供血不改变黄体调制');
    const init = initial(0, T0);
    assert.equal(init.perfusionNorm, null, '初始灌注未知');
    assert.equal(init.ischemia, null, '初始缺血未知');
    assert.equal(init.dysmenorrheaPain, null, '初始经期痛未知');
    console.log(`三态：缺供血 null/unknown（经期痛 null、非经期 0）；显式 0 → 痛 ${f(zero.dysmenorrheaPain)}；`
      + `供血 70 → 灌注 ${f(positive.perfusionNorm, 2)}、缺血 ${f(positive.ischemia, 2)}、痛 ${f(positive.dysmenorrheaPain)}`);
  }

  console.log('生殖系统自检：8 组断言通过');
}
