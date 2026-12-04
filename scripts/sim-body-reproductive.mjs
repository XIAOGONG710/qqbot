#!/usr/bin/env node
// 合成生殖系统：28 天四段相位、LH 峰判定排卵、20% 不升温、PGF2a→收缩→缺血的痛经链。
// 状态与公式按 docs/ai拟人化/身体框架/生殖系统/02-运作规格.md；激素真值归内分泌，本系统只推对照值。
// 暂挂输入（gnrh_pulse / gonadotropin_level / genital_blood_flow）一律记 flags.pendingSignals，不拿示例曲线冒充真输入。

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
};

export const PENDING = [
  { name: 'gnrh_pulse', from: '神经', reason: '暂挂：下丘脑 GnRH 脉冲未接入' },
  { name: 'gonadotropin_level', from: '内分泌', reason: '暂挂：FSH/LH 驱动未接入' },
  { name: 'genital_blood_flow', from: '循环', reason: '暂挂：生殖器官供血未接入，缺血按 0 供血偏重' },
  { name: 'ovarian_hormone_feedback', from: '内分泌', reason: '暂挂：性激素对 HPA 的负反馈未接入' },
];

const gauss = (d, center, sigma) => Math.exp(-(((d - center) / sigma) ** 2));
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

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
    dysmenorrheaPain: 0,
    serotoninDip: 0,
    sleepQualityPenalty: 0,
    flags: { anomalies: [], pendingSignals: PENDING.map((p) => ({ ...p })) },
  };
}

// 单步：把状态推到 now。输入缺省时用内置曲线跑自检，并把该输入记成暂挂。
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

  const pending = PENDING.map((p) => ({ ...p }));
  if (inputs.genital_blood_flow == null) pending.find((p) => p.name === 'genital_blood_flow').reason = '缺输入：按 0 供血处理（缺血偏重）';
  if (inputs.gnrh_pulse == null) pending.find((p) => p.name === 'gnrh_pulse').reason = '缺输入：用内置示例曲线自检，不冒充真输入';
  if (inputs.gonadotropin_level == null) pending.find((p) => p.name === 'gonadotropin_level').reason = '缺输入：用内置示例曲线自检，不冒充真输入';

  const estrogen = P.E_BASE + P.E_PEAK * gauss(d, 13, P.SIGMA_E);
  const progesterone = P.P_BASE + P.P_PEAK * gauss(d, 21, P.SIGMA_P);
  const fsh = P.FSH_BASE + P.F_SMALL * gauss(d, 5, P.F_SIGMA);
  const lh = P.LH_BASE + P.L_SURGE * gauss(d, 14, P.L_SIGMA);

  const rawOvulation = lh > P.L_THRESHOLD && d >= 13 && d <= 15;
  const ovulationConfirmed = sameCycle ? (s.ovulationConfirmed || rawOvulation) : rawOvulation;
  const shiftU = (((s.seed * 2654435761) >>> 0) % 1000) / 1000;
  const wantShift = ovulationConfirmed && s.bbtResponds && d >= 14 ? 0.3 + 0.4 * shiftU : 0;
  const bbtShift = clamp(wantShift, 0, 0.7);

  const pgf2a = phase === 'menstrual' ? P.G_PEAK * gauss(d, 2, 1.5) : 0;
  const contraction = P.K_C * pgf2a;
  const perfusionNorm = inputs.genital_blood_flow != null ? Math.max(0, inputs.genital_blood_flow) / P.RESTING_FLOW : 0;
  const ischemia = Math.max(0, contraction - perfusionNorm);
  const rawPain = 100 * P.K_P * ischemia;
  const pain = clamp(rawPain, 0, 100);

  const lutealProgress = phase === 'luteal' ? clamp((d - 14) / (s.cycleLength - 14), 0, 1) : 0;
  const serotoninDip = P.S_SEROTONIN * lutealProgress;
  const sleepQualityPenalty = P.Q_SLEEP * lutealProgress;

  const anomalies = [];
  if (rawPain > 100) anomalies.push({ kind: '疼痛越界', detail: `raw ${rawPain.toFixed(2)} 截断到 100` });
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
    dysmenorrheaPain: +pain.toFixed(1),
    serotoninDip: +serotoninDip.toFixed(2),
    sleepQualityPenalty: +sleepQualityPenalty.toFixed(2),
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
  const d1 = run(0, 0, 0);
  const d2 = run(0, 0, 1);
  const d10 = run(0, 0, 9);
  assert.ok(d1.pgf2a > 0 && d1.dysmenorrheaPain > 50, `d1 疼痛 ${d1.dysmenorrheaPain} > 50`);
  assert.ok(d2.pgf2a > d1.pgf2a && d2.dysmenorrheaPain >= d1.dysmenorrheaPain, 'd2 峰值更高');
  assert.equal(d10.pgf2a, 0);
  assert.equal(d10.dysmenorrheaPain, 0, '非月经期疼痛归零');
  const lowFlow = run(0, 0, 1, { genital_blood_flow: 70 });
  assert.ok(lowFlow.dysmenorrheaPain < d2.dysmenorrheaPain, '供血越高缺血越轻，疼痛越低');
  console.log(`痛经：d1 ${d1.dysmenorrheaPain}、d2 ${d2.dysmenorrheaPain}（0–100），d10 归零；供血 70 时 d2 降到 ${lowFlow.dysmenorrheaPain}`);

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

  console.log('生殖系统自检：6 组断言通过');
}
