#!/usr/bin/env node
// 内分泌/生殖关键参数敏感性扫描：只扫描，不改默认参数、不改任何已存在文件。
// 28 天合成周期（seed 0，供血用显式 0 的合成夹具；真实缺供血时为 unknown/null），
// 6 个关键参数 × 7 个倍率点（0.5–2.0×）。
// 扫描实现自带对齐校验：默认参数下 7 项输出须逐项等于 sim-body-reproductive.mjs 的读数，
// 否则直接报错，避免扫描用的副本与原模型悄悄漂移。
// 默认参数对象 P 只在开头快照、结尾核对，全程不写回。

import assert from 'node:assert/strict';
import { P as REPRO_P, initial, advance } from './sim-body-reproductive.mjs';
import { P as ENDO_P, initial as endoInitial, step as endoStep } from './sim-body-endocrine.mjs';

const JSON_MODE = process.argv.includes('--json');
const CYCLE = 28;
const SEED = 0;
const MULTIPLIERS = [0.5, 0.75, 1.0, 1.25, 1.5, 1.75, 2.0];
const BASE_IDX = MULTIPLIERS.indexOf(1.0);

const DEFAULT_SNAPSHOT = Object.freeze({ ...REPRO_P });

// 扫描副本：命名常数与原脚本逐项对齐；BBT_RISE_MIN/AMP/CAP 来自源码里的
// 0.3 + 0.4 * shiftU 与 clamp(...,0,0.7)（sim-body-reproductive.mjs:116-117），
// 原脚本没有把它们提成命名常数，这里按字面值复刻，不写回原脚本。
const BASE = Object.freeze({
  E_BASE: 20, E_PEAK: 450, SIGMA_E: 3,
  P_BASE: 0.4, P_PEAK: 13.5, SIGMA_P: 4,
  LH_BASE: 5, L_SURGE: 40, L_SIGMA: 0.7, L_THRESHOLD: 20,
  BBT_RISE_MIN: 0.3, BBT_RISE_AMP: 0.4, BBT_RISE_CAP: 0.7,
  G_PEAK: 4.5, K_C: 0.34, K_P: 1.0, RESTING_FLOW: 50,
});
for (const k of ['E_PEAK', 'P_PEAK', 'G_PEAK', 'K_C', 'K_P', 'RESTING_FLOW']) {
  assert.equal(BASE[k], DEFAULT_SNAPSHOT[k], `扫描副本 ${k} 须与原脚本当前默认值一致`);
}

const OUTPUTS = [
  { key: 'estrogenPeak', label: '雌激素峰d13', doc: '雌激素峰 (d13, pg/mL)', digits: 1 },
  { key: 'progesteronePeak', label: '孕酮峰d21', doc: '孕酮峰 (d21, ng/mL)', digits: 2 },
  { key: 'bbtRise', label: '升温d16', doc: '升温幅度 (d16, °C)', digits: 2 },
  { key: 'painD1', label: '痛经d1', doc: '痛经 d1 (0–100)', digits: 1 },
  { key: 'painD2', label: '痛经d2', doc: '痛经 d2 (0–100)', digits: 1 },
  { key: 'painD10', label: '痛经d10', doc: '痛经 d10 (0–100)', digits: 1 },
  { key: 'painD2Flow70', label: '痛经d2@70', doc: '痛经 d2@供血70 (0–100)', digits: 1 },
];
const PARAMETERS = [
  { key: 'E_PEAK', desc: '雌激素峰幅（450 pg/mL）' },
  { key: 'P_PEAK', desc: '孕酮峰幅（13.5 ng/mL）' },
  { key: 'G_PEAK', desc: '经血 PGF2a 峰（4.5 ng/mL）' },
  { key: 'K_C', desc: 'PGF2a→收缩增益（0.34）' },
  { key: 'K_P', desc: '缺血→疼痛增益（1.0）' },
  { key: 'BBT_RISE_MIN', desc: '排卵后升温基线（0.3 °C）' },
];

const gauss = (d, c, s) => Math.exp(-(((d - c) / s) ** 2));
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const r1 = (x) => +x.toFixed(1);
const r2 = (x) => +x.toFixed(2);

// 痛经链：经血 PGF2a → 收缩 → 缺血 → 疼痛，0–100 截断；非月经期 pgf2a=0。
// flow 缺省按 0 供血扫描，这是显式 0 的合成夹具，不是真实缺供血的 null。
function painAtDay(d, p, flow = null) {
  const pgf2a = d <= 5 ? p.G_PEAK * gauss(d, 2, 1.5) : 0;
  const contraction = p.K_C * pgf2a;
  const perfusion = flow == null ? 0 : Math.max(0, flow) / p.RESTING_FLOW;
  const ischemia = Math.max(0, contraction - perfusion);
  return r1(clamp(100 * p.K_P * ischemia, 0, 100));
}

function simulate(p) {
  const shiftU = (((SEED * 2654435761) >>> 0) % 1000) / 1000;
  const bbtResponds = ((SEED % 100) + 100) % 100 < 80;
  let ovulationConfirmed = false;
  const out = {
    estrogenPeak: -Infinity,
    progesteronePeak: -Infinity,
    bbtRise: 0,
    painD1: 0, painD2: 0, painD10: 0,
    painD2Flow70: painAtDay(2, p, 70),
  };
  for (let d = 1; d <= CYCLE; d++) {
    out.estrogenPeak = Math.max(out.estrogenPeak, r1(p.E_BASE + p.E_PEAK * gauss(d, 13, p.SIGMA_E)));
    out.progesteronePeak = Math.max(out.progesteronePeak, r2(p.P_BASE + p.P_PEAK * gauss(d, 21, p.SIGMA_P)));
    const lh = p.LH_BASE + p.L_SURGE * gauss(d, 14, p.L_SIGMA);
    if (lh > p.L_THRESHOLD && d >= 13 && d <= 15) ovulationConfirmed = true;
    const wantShift = ovulationConfirmed && bbtResponds && d >= 14
      ? p.BBT_RISE_MIN + p.BBT_RISE_AMP * shiftU : 0;
    out.bbtRise = Math.max(out.bbtRise, r2(clamp(wantShift, 0, p.BBT_RISE_CAP)));
    const pain = painAtDay(d, p);
    if (d === 1) out.painD1 = pain;
    if (d === 2) out.painD2 = pain;
    if (d === 10) out.painD10 = pain;
  }
  return out;
}

// 用原脚本逐日推进取参考读数，证明扫描副本没有跑偏。
// 供血传显式 0 的合成夹具：扫描需要数值基线，真实缺供血时原脚本返回 null/unknown。
function referenceOutputs() {
  const T0 = Date.UTC(2026, 11, 1);
  const out = {
    estrogenPeak: -Infinity, progesteronePeak: -Infinity, bbtRise: 0,
    painD1: 0, painD2: 0, painD10: 0, painD2Flow70: 0,
  };
  let s = initial(SEED, T0);
  for (let i = 0; i < CYCLE; i++) {
    s = advance(s, T0 + i * REPRO_P.DAY_MS, { genital_blood_flow: 0 });
    out.estrogenPeak = Math.max(out.estrogenPeak, s.estrogenPhase);
    out.progesteronePeak = Math.max(out.progesteronePeak, s.progesteronePhase);
    out.bbtRise = Math.max(out.bbtRise, s.bbtShift);
    if (s.cycleDay === 1) out.painD1 = s.dysmenorrheaPain;
    if (s.cycleDay === 2) out.painD2 = s.dysmenorrheaPain;
    if (s.cycleDay === 10) out.painD10 = s.dysmenorrheaPain;
  }
  let f = initial(SEED, T0);
  for (let i = 0; i <= 1; i++) f = advance(f, T0 + i * REPRO_P.DAY_MS, { genital_blood_flow: 70 });
  out.painD2Flow70 = f.dysmenorrheaPain;
  return out;
}

const ref = referenceOutputs();
const baselineOutputs = simulate(BASE);
const matched = [];
for (const o of OUTPUTS) {
  assert.equal(baselineOutputs[o.key], ref[o.key], `默认 ${o.key} 须与原脚本一致：${baselineOutputs[o.key]} vs ${ref[o.key]}`);
  matched.push(o.key);
}

// 扫描：每个参数只在本地副本上改一个键，倍率点 0.5–2.0×，共 7 点。
const cells = PARAMETERS.map((par) => {
  const points = MULTIPLIERS.map((m) => {
    const local = { ...BASE, [par.key]: +(BASE[par.key] * m).toFixed(6) };
    return { multiplier: m, paramValue: local[par.key], outputs: simulate(local) };
  });
  const sensitivities = OUTPUTS.map((o) => {
    const vals = points.map((pt) => pt.outputs[o.key]);
    const baseline = points[BASE_IDX].outputs[o.key];
    const min = Math.min(...vals);
    const max = Math.max(...vals);
    const minMult = points[vals.indexOf(min)].multiplier;
    const maxMult = points[vals.indexOf(max)].multiplier;
    // 相对幅度 = (最大−最小)/|1.0× 基线|；基线为 0 且恒为 0 记 0%，基线为 0 但会变则记 null。
    const spreadPct = baseline === 0
      ? (vals.every((v) => v === 0) ? 0 : null)
      : +(((max - min) / Math.abs(baseline)) * 100).toFixed(1);
    const extreme = spreadPct === null ? vals.some((v) => v !== 0) : spreadPct > 50;
    return { key: o.key, label: o.doc, baseline, min, max, minMult, maxMult, spreadPct, extreme };
  });
  return { parameter: par, points, sensitivities };
});

// 结尾核对：源模块导出的默认参数对象一个键都没被写回。
for (const k of Object.keys(DEFAULT_SNAPSHOT)) {
  assert.equal(REPRO_P[k], DEFAULT_SNAPSHOT[k], `默认参数 ${k} 被写回`);
}
const defaultsUnchanged = true;

const get = (pk, ok) => cells.find((c) => c.parameter.key === pk).sensitivities.find((s) => s.key === ok);
const fmt = (v, digits = 2) => Number.isFinite(v) ? v.toFixed(digits) : 'n/a';
const pct = (s) => s.spreadPct === null ? 'n/a' : `${s.spreadPct.toFixed(1)}%${s.extreme ? '*' : ''}`;
const dispWidth = (s) => [...s].reduce((w, ch) => w + (/[\u2E80-\uFFFF]/.test(ch) ? 2 : 1), 0);
const pad = (s, w) => s + ' '.repeat(Math.max(0, w - dispWidth(s)));
const row = (cols, widths) => cols.map((c, i) => pad(c, widths[i])).join('  ').trimEnd();

const findings = [
  {
    param: 'G_PEAK', output: 'painD1',
    why: 'PGF2a 峰 0.5× 时疼痛从 98.1 掉到 49.1（约 −50%），2× 时顶到 100 截断；K_P、K_C 扫描同样命中。',
  },
  {
    param: 'P_PEAK', output: 'progesteronePeak',
    why: '孕酮峰幅 0.5×→7.15、2×→27.40，基线 13.90 被上下拉开 145.7%；E_PEAK 对雌激素峰同理。',
  },
];

// ---- task-N1：HPA/HPT 新参数的敏感性扫描 ----
// 只扫描，不写回默认参数；确认新增益不会把任何读数推到饱和。
// K_FB_PIT 默认 0，倍率扫描无意义，改用 0.2 作为探针基准（非默认值）。
const ENDO_PARAMS = [
  { key: 'K_FB', desc: '皮质醇→CRH 负反馈增益（设计假设 0.4）' },
  { key: 'K_FB_PIT', desc: '皮质醇→ACTH 短环增益（探针基准 0.2，默认 0）', probe: 0.2 },
  { key: 'K_T3_FB', desc: 'T3→TRH 负反馈增益（设计假设 0.2）' },
  { key: 'K_T4_FB', desc: 'T4→TSH 负反馈增益（设计假设 0.2）' },
  { key: 'K_TRH_COLD', desc: '冷暴露→TRH 驱动（设计假设 1）' },
];
const ENDO_TRACK = ['cortisol', 'crh', 'acth', 'trh', 'tsh', 't3', 't4'];
const ENDO_SNAPSHOT = Object.freeze({ ...ENDO_P });

function endoRun() {
  let s = endoInitial({ pancreatic: false });
  const peak = Object.fromEntries(ENDO_TRACK.map((k) => [k, -Infinity]));
  const floorHits = Object.fromEntries(ENDO_TRACK.map((k) => [k, 0]));
  for (let i = 1; i <= 1440; i++) {
    s = endoStep(s, {
      hour: (i / 60) % 24,
      stress: i % 240 < 60 ? 0.8 : 0,
      cold: i > 720 ? 1 : 0,
    });
    for (const k of ENDO_TRACK) {
      peak[k] = Math.max(peak[k], s[k]);
      if (k !== 'cortisol' && s[k] <= 0.0100000001) floorHits[k]++;
    }
  }
  return { peak, floorHits };
}

const endoCells = ENDO_PARAMS.map((par) => {
  const base = par.probe ?? ENDO_SNAPSHOT[par.key];
  const points = MULTIPLIERS.map((m) => {
    ENDO_P[par.key] = +(base * m).toFixed(6);
    try { return { multiplier: m, value: ENDO_P[par.key], ...endoRun() }; }
    finally { ENDO_P[par.key] = ENDO_SNAPSHOT[par.key]; }
  });
  return { parameter: par, points };
});

// 默认参数逐键核对，确认扫描没写回源模块。
for (const k of Object.keys(ENDO_SNAPSHOT)) {
  assert.equal(ENDO_P[k], ENDO_SNAPSHOT[k], `内分泌默认参数 ${k} 被写回`);
}

// 饱和判据：读数有限、不触 0.01 下限、峰值不超过基线的合理倍数。
for (const cell of endoCells) {
  for (const pt of cell.points) {
    const where = `${cell.parameter.key} ${pt.multiplier}×`;
    for (const k of ENDO_TRACK) {
      assert.ok(Number.isFinite(pt.peak[k]), `${where} 的 ${k} 非有限`);
      assert.equal(pt.floorHits[k], 0, `${where} 的 ${k} 触到 0.01 下限（饱和）`);
    }
    assert.ok(pt.peak.cortisol < ENDO_P.BASE.cortisol * 4, `${where} 皮质醇峰值超出基线 4 倍`);
    assert.ok(pt.peak.t3 < ENDO_P.BASE.t3 * 4, `${where} T3 峰值超出基线 4 倍`);
    assert.ok(pt.peak.t4 < ENDO_P.BASE.t4 * 3, `${where} T4 峰值超出基线 3 倍`);
  }
}

const endoPeakRange = (key) => {
  const vals = endoCells.flatMap((c) => c.points.map((p) => p.peak[key]));
  return { key, min: Math.min(...vals), max: Math.max(...vals) };
};
const endoSaturation = ENDO_TRACK.map(endoPeakRange);

if (JSON_MODE) {
  process.stdout.write(JSON.stringify({
    task: '.tmp/task-F-endocrine.md',
    cycleDays: CYCLE, seed: SEED, multipliers: MULTIPLIERS,
    referenceCheck: { ok: true, matched },
    baselineOutputs,
    outputs: OUTPUTS.map((o) => ({ key: o.key, label: o.doc, digits: o.digits })),
    parameters: cells.map((c) => ({
      key: c.parameter.key, desc: c.parameter.desc, baseValue: BASE[c.parameter.key],
      points: c.points,
      sensitivities: c.sensitivities,
    })),
    findings: findings.map((f) => ({ ...f, data: get(f.param, f.output) })),
    defaultsUnchanged,
    endocrine: {
      parameters: endoCells.map((c) => ({
        key: c.parameter.key, desc: c.parameter.desc,
        base: c.parameter.probe ?? ENDO_SNAPSHOT[c.parameter.key],
        points: c.points.map((p) => ({ multiplier: p.multiplier, value: p.value, peak: p.peak, floorHits: p.floorHits })),
      })),
      peakRanges: endoSaturation,
      saturationCheck: 'pass（全部读数有限、未触 0.01 下限、峰值未超基线倍数）',
      defaultsUnchanged: true,
    },
  }, null, 2) + '\n');
} else {
  console.log('内分泌/生殖关键参数敏感性扫描（28 天，seed 0，供血显式 0 合成夹具）');
  console.log(`基线：雌激素峰 ${fmt(baselineOutputs.estrogenPeak, 1)} pg/mL、孕酮峰 ${fmt(baselineOutputs.progesteronePeak, 2)} ng/mL、` +
    `升温 +${fmt(baselineOutputs.bbtRise, 2)} °C、痛经 d1 ${fmt(baselineOutputs.painD1, 1)} / d2 ${fmt(baselineOutputs.painD2, 1)} / d10 ${fmt(baselineOutputs.painD10, 1)}、` +
    `d2@供血70 ${fmt(baselineOutputs.painD2Flow70, 1)}`);
  console.log(`✔ 自检 ok ${matched.length}/${OUTPUTS.length}：扫描实现与 sim-body-reproductive.mjs 默认输出逐项一致，默认参数未写回`);
  console.log('');

  console.log('## 敏感度表（相对幅度 = (最大−最小)/|1.0× 基线|，* = >50% 极度敏感）');
  const widths = [24, ...OUTPUTS.map((o) => o.label.length + 2)];
  console.log(row(['参数', ...OUTPUTS.map((o) => o.label)], widths));
  for (const c of cells) {
    console.log(row([`${c.parameter.key} (${BASE[c.parameter.key]})`, ...c.sensitivities.map(pct)], widths));
  }
  console.log('');

  console.log('## 参数 × 输出 极值对比（相对幅度 > 0 的全部项）');
  const ew = [16, 24, 10, 14, 14, 12];
  console.log(row(['参数', '输出', '基线', '最小(倍率)', '最大(倍率)', '相对幅度'], ew));
  for (const c of cells) {
    for (const s of c.sensitivities) {
      if (!s.spreadPct) continue;
      const d = OUTPUTS.find((o) => o.key === s.key).digits;
      console.log(row([
        c.parameter.key, s.label, fmt(s.baseline, d),
        `${fmt(s.min, d)} (${s.minMult}×)`, `${fmt(s.max, d)} (${s.maxMult}×)`, pct(s),
      ], ew));
    }
  }
  console.log('');

  console.log('## 不该当硬断言的输出（相对变化 > 50%）');
  for (const f of findings) {
    const s = get(f.param, f.output);
    const d = OUTPUTS.find((o) => o.key === s.key).digits;
    console.log(`- ${s.label} × ${f.param}：基线 ${fmt(s.baseline, d)}，${s.minMult}×→${fmt(s.min, d)}、${s.maxMult}×→${fmt(s.max, d)}，相对幅度 ${s.spreadPct}%。${f.why}`);
  }
  const d2 = get('G_PEAK', 'painD2');
  const d2f = get('G_PEAK', 'painD2Flow70');
  console.log(`- 补充：痛经 d2 在 1.0× 已是 100 的截断上限，相对幅度只有 ${d2.spreadPct}%，看似稳其实是饱和；` +
    `同参数下 d2@供血70 从 ${d2f.min}（${d2f.minMult}×）跳到 ${d2f.max}（${d2f.maxMult}×），相对幅度 ${d2f.spreadPct}% —— 截断读数不能当硬断言。`);
  console.log('');
  console.log(`默认参数写回检查：${defaultsUnchanged ? '未写回（P 逐键核对一致）' : '异常'}`);

  console.log('');
  console.log('## task-N1：HPA/HPT 新增益敏感性（0.5–2.0×，全天应激脉冲 + 后半程冷暴露）');
  const ew2 = [18, 12, 14, 14, 14, 14, 14, 14];
  console.log(row(['参数', '倍率', ...ENDO_TRACK], ew2));
  for (const c of endoCells) {
    for (const p of c.points) {
      console.log(row([`${c.parameter.key} (${(c.parameter.probe ?? ENDO_SNAPSHOT[c.parameter.key]).toFixed(2)})`, `${p.multiplier}×`,
        ...ENDO_TRACK.map((k) => p.peak[k].toFixed(k === 'cortisol' ? 1 : 4))], ew2));
    }
  }
  console.log(`✔ 饱和检查：${endoCells.length} 个参数 × ${MULTIPLIERS.length} 个倍率 = ${endoCells.length * MULTIPLIERS.length} 组，`
    + `读数全部有限、未触 0.01 下限、峰值未超基线倍数`);
  for (const s of endoSaturation) console.log(`  ${s.key} 峰值范围 ${fmt(s.min, 3)} – ${fmt(s.max, 3)}`);
  console.log('  内分泌默认参数写回检查：未写回（ENDO_P 逐键核对一致）');
}
