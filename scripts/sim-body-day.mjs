// 第 11 项：全天独立联合模拟（只读验证，不接运行时、不读真实资料）。
// 联合覆盖：消化逐分钟吸收、肾账体液、血糖/活动/疲劳、睡眠确认事实、事实去重与迟到回放。
// 禁止伪称全身联通；此处只证明「已验收的流量与状态从检查点接到同一份快照」。
// 跑法：node scripts/sim-body-day.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { run as runDigestion } from './sim-body-digestion.mjs';
import {
  applyEvent as renalApply, initial as renalInitial,
  validate as renalValidate, START as RENAL_START,
} from './sim-body-renal-ledger.mjs';
import {
  newState as glucoseNewState, advance as glucoseAdvance, P as GLU,
} from './sim-body-glucose.mjs';
import {
  advance as liverAdvance, newState as liverInitial, newTotals as liverTotals, P as LIVER,
} from './sim-body-liver.mjs';
import { simulate as circSim } from './sim-body-circulation.mjs';
import { simulate as respSim } from './sim-body-respiration.mjs';
import {
  initial as reproductiveInitial, advance as reproductiveAdvance, readouts as reproductiveReadouts,
} from './sim-body-reproductive.mjs';
import { simulate as thermSim, emptyLedger, P as THERM } from './sim-body-thermal-motion.mjs';
import { advanceS } from './sim-body-sleep-phase.mjs';
import { runIllness } from './sim-body-recovery.mjs';
import { adaptRun } from './sim-body-adaptation.mjs';
import { appearanceRun } from './sim-body-sensory.mjs';
import {
  initial as endocrineInitial, advance as endocrineAdvance, readouts as endocrineReadouts,
} from './sim-body-endocrine.mjs';
import {
  initial as neuralInitial, advance as neuralAdvance, readouts as neuralReadouts,
} from './sim-body-neural.mjs';

// ---------------------------------------------------------------------------
// 时间：发生时刻等译为分钟序。非整秒细节另记缺口，不假装精度。
// ---------------------------------------------------------------------------
const DAY1 = '2026-12-02';
const DAY2 = '2026-12-03';
const T0 = Date.parse(`${DAY1}T00:00:00+08:00`);
const at = (day, hhmm) => {
  const [h, m] = hhmm.split(':').map(Number);
  const t = Date.parse(`${day}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00+08:00`);
  return Math.floor((t - T0) / 60000);
};
const END = at(DAY2, '08:00');
const MORNING_CUTS = new Set([481, 485, 486, 487]);
const MILESTONES = [600, 960, 1380]; // 安全检查点：早餐吸收尾、午后走路后、入睡时

// ---------------------------------------------------------------------------
// 事实：三类确认/消息严格分开；投递序(seq)与发生序(at)分开存放。
// ---------------------------------------------------------------------------
const K = {
  MEAL: '进餐', DRINK: '饮水', ACT: '活动', POSE: '姿势', ILL: '生病',
  SLEEP: '确认入睡', WAKE: '确认醒来', MSG: '消息', POOP: '排便', VOID: '排尿',
};
const F = (id, kind, min, extra = {}) => ({ id, kind, at: min, ...extra });
const FACTS = [
  F('meal-breakfast', K.MEAL, at(DAY1, '07:30'),
    { hhmm: '07:30', water: 300, carb: 50, protein: 10, fat: 5, res: 12, salt: 5, temp: 60, spiciness: 0, greasiness: 0.25 }),
  F('rise', K.POSE, at(DAY1, '07:33'), { phase: '起身', posture: '站' }),
  F('sit-breakfast', K.POSE, at(DAY1, '07:50'), { phase: '坐下', posture: '静坐' }),
  F('stairs-on-1', K.ACT, at(DAY1, '08:00'), { phase: '开始', action: '爬楼', intensity: 2 }),
  F('stairs-off-1', K.ACT, at(DAY1, '08:30'), { phase: '停止', action: '爬楼', intensity: 0 }),
  F('stairs-on-2', K.ACT, at(DAY1, '08:45'), { phase: '开始', action: '爬楼', intensity: 2 }),
  F('stairs-off-2', K.ACT, at(DAY1, '09:15'), { phase: '停止', action: '爬楼', intensity: 0 }),
  F('sit-after-stairs', K.POSE, at(DAY1, '09:16'), { phase: '坐下', posture: '静坐' }),
  // 发生时刻带 30s：降级为分钟序，并记为模拟缺口。
  F('drink-afternoon', K.DRINK, at(DAY1, '14:00'), { hhmm: '14:00', second: 30, water: 500 }),
  F('walk-on', K.ACT, at(DAY1, '14:30'), { phase: '开始', action: '走路', intensity: 1 }),
  F('walk-off', K.ACT, at(DAY1, '15:30'), { phase: '停止', action: '走路', intensity: 0 }),
  F('sit-after-walk', K.POSE, at(DAY1, '15:31'), { phase: '坐下', posture: '静坐' }),
  F('poop', K.POOP, at(DAY1, '20:00')),
  F('void', K.VOID, at(DAY1, '20:10'), { fraction: 0.5 }),
  F('lie', K.POSE, at(DAY1, '23:00'), { phase: '躺下', posture: '躺' }),
  F('sleep', K.SLEEP, at(DAY1, '23:00')),
  F('message-night', K.MSG, at(DAY1, '23:30'), { text: '（合成消息）' }),
  F('wake', K.WAKE, at(DAY2, '07:32')),
  F('rise-2', K.POSE, at(DAY2, '07:33'), { phase: '起身', posture: '站' }),
];
const lateDrink = F('drink-late', K.DRINK, at(DAY1, '13:00'), { hhmm: '13:00', water: 500 });
const lateWake = F('wake-late', K.WAKE, at(DAY2, '07:00'));

// ---------------------------------------------------------------------------
// 基础工具
// ---------------------------------------------------------------------------
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const clone = (x) => JSON.parse(JSON.stringify(x));
const stable = (x) => {
  if (x === null || typeof x !== 'object') return JSON.stringify(x);
  if (Array.isArray(x)) return `[${x.map(stable).join(',')}]`;
  return `{${Object.keys(x).sort().map((k) => `${JSON.stringify(k)}:${stable(x[k])}`).join(',')}}`;
};
const canonFact = (f) => {
  const { seq, ...rest } = f;
  return stable(rest);
};
const sameFact = (a, b) => canonFact(a) === canonFact(b);

const byOccurrence = (a, b) => a.at - b.at || (a.second ?? 0) - (b.second ?? 0)
  || (a.seq ?? Infinity) - (b.seq ?? Infinity) || a.id.localeCompare(b.id);

function precisionGap(fact) {
  if (!fact.second || fact.kind === K.ACT) return [];
  return [{
    id: fact.id,
    note: `发生时刻 ${fact.hhmm} 的非整秒 ${fact.second}s 按分钟取整，这是本模拟缺口`,
  }];
}

// 事实入账：同 id 幂等；同 id 不同内容冲突拒绝。投递序 seq 与发生序 at 分开。
function ingest(snap, fact) {
  assert.ok(fact && typeof fact.id === 'string' && fact.id.length > 0, '事实须有稳定 id');
  const canon = canonFact(fact);
  if (Object.prototype.hasOwnProperty.call(snap.factIds, fact.id)) {
    if (snap.factIds[fact.id] !== canon) throw new Error(`事实同 ID 冲突：${fact.id}`);
    return false;
  }
  const copy = { ...fact, seq: snap.facts.length };
  snap.facts.push(copy);
  snap.factIds[copy.id] = canonFact(copy);
  snap.gaps.push(...precisionGap(fact));
  return true;
}

// ---------------------------------------------------------------------------
// 第 12 步：七个系统在同一份快照里按各自粒度推进（只读验证，不制造新事实）。
// 循环/呼吸/体温按秒推 60 步/分钟；睡眠相位按分钟；免疫按小时；适应按天；
// 外观每 15 分钟投影一次。读数进快照，但下游尚未被这些读数驱动。
// ---------------------------------------------------------------------------
const THERM_PHASES = [
  { from: at(DAY1, '00:00'), to: at(DAY1, '08:00') - 1, env: 22, effort: 0 },
  { from: at(DAY1, '08:00'), to: at(DAY1, '08:30') - 1, env: 18, effort: THERM.CLIMB },
  { from: at(DAY1, '08:30'), to: at(DAY1, '08:45') - 1, env: 22, effort: 0 },
  { from: at(DAY1, '08:45'), to: at(DAY1, '09:15') - 1, env: 18, effort: THERM.CLIMB },
  { from: at(DAY1, '09:15'), to: at(DAY1, '14:30') - 1, env: 22, effort: 0 },
  { from: at(DAY1, '14:30'), to: at(DAY1, '15:30') - 1, env: 20, effort: THERM.WALK },
  { from: at(DAY1, '15:30'), to: at(DAY1, '23:00') - 1, env: 22, effort: 0 },
  { from: at(DAY1, '23:00'), to: END, env: 22, effort: 0, clothing: true },
];

function initialBody() {
  return {
    circulation: circSim({ until: 0 }).state,
    respiration: respSim({ duration: 0 }).state,
    thermal: {
      t: 0,
      core: THERM.T_CORE0 * THERM.C_CORE,
      skin: THERM.T_SKIN0 * THERM.C_SKIN,
      waterBody: THERM.WATER0,
      waterSkin: 0,
      fuel: THERM.FUEL0,
      shivering: false,
      fatigue: 0,
      led: emptyLedger(),
      evapTotal: 0,
      dripTotal: 0,
      secTotal: 0,
      evapHeatTotal: 0,
    },
    sleepPhase: { S: 0.8, phaseOffset: 0, fatigue: 0.3, at: null },
    immune: { course: 0, tempTarget: 37, appetite: 1, staminaCap: 1, energy: 1, seen: [] },
    adaptation: { age: 1, adaptation: 0, fatigue: 0, reserve: 0.8, trainedToday: false, seen: [], log: [] },
    sensory: { appearance: null },
    endocrine: endocrineInitial(),
    neural: neuralInitial(),
    reproductive: reproductiveInitial(0, -1),
    readouts: {},
  };
}

function stepBody(snap, t) {
  const b = snap.body;
  const intensity = snap.activity.intensity;
  const act = Math.min(1, intensity / 2);
  const posture = intensity > 0 ? '走动' : (snap.pose.standing ? '站' : '静坐');
  // 本分钟内的起身：姿势事实的秒级时刻落在本分钟，只在这一分钟触发一次等量转移。
  const rising = snap.pose.changed && snap.pose.changed.at === t && snap.pose.changed.phase === '起身';
  const standAt = rising ? (t - 1) * 60 + 1 : 0;

  // 循环：本分钟 60 秒，姿势与活动由已结算的实际量决定
  const circ = circSim({
    from: b.circulation, until: t * 60, standAt, dayMode: true,
    activityOf: () => act, postureOf: () => posture,
  });
  b.circulation = circ.state;

  // 呼吸：同一分钟的循环流水作联验输入
  const circMap = new Map(circ.rows.map((r) => [r.t, r]));
  const resp = respSim({
    from: b.respiration, duration: t * 60, circulationOf: (sec) => circMap.get(sec),
    walkingOf: () => intensity > 0,
  });
  b.respiration = resp.state;
  b.lastResp = resp.rows[resp.rows.length - 1];

  // 体温：日尺度分支（1 步 = 1 分钟，稳态趋近），按当前分钟取场景段
  const ph = THERM_PHASES.find((p) => t >= p.from && t <= p.to);
  const therm = thermSim({
    from: b.thermal, dayMode: true,
    phases: [{ from: t, to: t, env: ph.env, effort: ph.effort ?? 0, clothing: ph.clothing ?? false }],
  });
  b.thermal = therm.state;

  // 睡眠相位：按清醒/睡眠确认状态推进 1 分钟
  b.sleepPhase.S = advanceS(b.sleepPhase.S, [{
    from: (t - 1) / 60, to: t / 60,
    state: snap.sleep.state === 'asleep' ? 'sleep' : 'awake',
  }]);

  // 免疫：每小时推进 1 小时；病程事实按 onset 进入 course，缺席时保持健康读数
  if (t % 60 === 0) {
    const ill = snap.facts
      .filter((f) => f.kind === K.ILL && f.at <= t)
      .map((f) => ({ id: f.id, onset: f.onset }));
    b.immune = runIllness(1, ill, b.immune);
  }
  // 适应：入睡时刻推进 1 天长期适应
  if (t === at(DAY1, '23:00')) b.adaptation = adaptRun(b.adaptation, [{ type: 'tick', days: 1 }]);
  // 外观：每 15 分钟投影一次，读体温/交感/汗余额
  if (t % 15 === 0) {
    const app = appearanceRun({
      sympathetic_tone: 0.5 + 0.5 * act,
      core_temperature: b.thermal.core / THERM.C_CORE,
      skin_sweat: b.thermal.waterSkin, // 读真实皮肤水余额
      eye_redness: Math.max(0, Math.min(100, 30 + 70 * b.sleepPhase.S)), // 读睡眠债
    }, { minutes: 15 });
    b.sensory.appearance = app.rows[app.rows.length - 1];
  }

  const lastCirc = circ.rows[circ.rows.length - 1];
  const lastResp = resp.rows[resp.rows.length - 1];
  if (t % 60 === 0) {
    // 循环→泌尿：动脉血 pH 读数（慢变量），每小时喂给肾账
    snap.fluid = renalApply(snap.fluid, { id: `bloodph-${t}`, kind: 'bloodPh', ph: lastResp.pH });
  }

  // 内分泌与神经：每 5 分钟推 5 步（全天运行超过 30 s，按任务书降频）。
  // 输入全取当天已有的读数/事实，不新增事实类型。血糖用能量模块的 glucosePool
  // （本联合模拟里 1 g≈1 mmol/L 的合成映射，非临床换算）；渗透压用现有体液可用水
  // 相对初值的偏离合成；应激用活动强度与疲劳合成；小时由 t 换算。
  if (t % 5 === 0) {
    const glucose = snap.energy.circulation.glucosePool;
    const osmolality = clamp(290 + (RENAL_START.water - snap.fluid.available.water) / 100, 280, 320);
    const stress = clamp(act * 0.6 + snap.fatigue * 0.4, 0, 1);
    const hour = (t / 60) % 24;
    const input = {
      glucose, stress, osmolality, asleep: snap.sleep.state === 'asleep', hour,
      proteinInflux: b.gut ? b.gut.proteinInflux : 0,
      fatInflux: b.gut ? b.gut.fatInflux : 0,
    };
    b.endocrine = endocrineAdvance(b.endocrine, input, 5);
    b.neural = neuralAdvance(b.neural, {
      stress, hr: lastCirc.hr, spo2: lastResp.spo2,
      coreTemp: b.thermal.core / THERM.C_CORE,
      asleep: snap.sleep.state === 'asleep', motorCommand: act,
      gutAfferent: b.gut ? b.gut.vagalAfferent : 0,
    }, 5);
  }
  const er = endocrineReadouts(b.endocrine);
  const nr = neuralReadouts(b.neural);
  if (t % 1440 === 0) b.reproductive = reproductiveAdvance(b.reproductive, t * 60000, {});
  const rp = reproductiveReadouts(b.reproductive);

  b.readouts = {
    cytokineAppetiteSuppress: +(b.immune.course * 50).toFixed(2), // 91：免疫→消化，pg/mL 量级
    hr: lastCirc.hr,
    map: lastCirc.map,
    brainFlow: lastCirc.brainFlow,
    spo2: lastResp.spo2,
    paCO2: lastResp.paco2,
    tidal: resp.state.tidal,
    coreTemp: b.thermal.core / THERM.C_CORE,
    skinTemp: b.thermal.skin / THERM.C_SKIN,
    sleepDebt: b.sleepPhase.S,
    immuneCourse: b.immune.course,
    adaptation: b.adaptation.adaptation,
    pallor: b.sensory.appearance ? b.sensory.appearance.pallor : null,
    bloodPh: snap.fluid.compensationPh,
    venousPo2: lastResp.venousPo2,
    venousSo2: lastResp.venousSo2,
    insulin: er.insulin,
    cortisol: er.cortisol,
    arousal: nr.arousal,
    sleepDebtNeural: nr.sleepDebt,
    cycleDay: rp.cycleDay,
    cyclePhase: rp.phase,
    dysmenorrheaPain: rp.dysmenorrheaPain,
    serotoninDip: rp.serotoninDip,
    bbtShift: rp.bbtShift,
  };
}

function initialSnapshot() {
  const energy = {
    ...glucoseNewState(),
    totals: { mealIn: 0, liverOut: 0, storage: 0, utilization: 0 },
  };
  return {
    t: 0,
    facts: [], // 事实全集（回放按 at 排序使用；seq 保留投递序）
    factIds: {},
    gaps: [],
    digestion: runDigestion({ events: [], until: 0 }).state,
    fluid: renalInitial(),
    energy,
    liver: { state: liverInitial(), totals: liverTotals() },
    activity: { action: null, intensity: 0, minutes: 0, byAction: {}, climbed: 0 },
    morningResults: {},
    fatigue: 0,
    sleep: { state: 'awake', confirmedAt: null, debt: 0.8 },
    pose: { standing: false, changedAt: null, changed: null },
    totals: { sweat: 0, urine: 0, void: 0 },
    body: initialBody(),
    version: 0,
    coverage: {
      integrated: ['消化逐分钟吸收', '肾账体液', '血糖/活动/疲劳', '睡眠确认事实',
        '循环', '呼吸', '运动与体温', '神经/内感受/外观', '时间节律/睡眠相位', '免疫', '生殖与长期适应'],
      notIntegrated: [],
      claim: '七个系统读数已进同一份快照，91 一·五 的六条耦合已接线驱动；其余下游仍未被读数驱动，不宣称全身已联通',
    },
  };
}

// 同一份摄入事实登记胃肠库存，消化流水决定何时离开胃肠。
function digestionEvents(snap) {
  return snap.facts.flatMap((f) => {
    const event = { id: f.id, t: f.at };
    switch (f.kind) {
      case K.MEAL:
        return [{ ...event, kind: 'meal', w: f.water, carb: f.carb, protein: f.protein,
          fat: f.fat, res: f.res, salt: f.salt ?? 0, temp: f.temp ?? 37,
          spiciness: f.spiciness ?? 0, greasiness: f.greasiness ?? 0 }];
      case K.DRINK:
        return [{ ...event, kind: 'drink', w: f.water }];
      case K.POOP:
        return [{ ...event, kind: 'defecate' }];
      default:
        return [];
    }
  }).sort((a, b) => a.t - b.t);
}

function settleActivity(activity, due) {
  const changes = due.filter((fact) => fact.kind === K.ACT)
    .sort((a, b) => (a.second ?? 0) - (b.second ?? 0));
  let previous = 0;
  let doseSeconds = 0;
  let activeSeconds = 0;
  for (const fact of [...changes, { second: 60 }]) {
    const second = fact.second ?? 0;
    assert.ok(Number.isInteger(second) && second >= 0 && (fact.kind ? second < 60 : second === 60));
    const elapsed = second - previous;
    doseSeconds += elapsed * activity.intensity;
    if (elapsed > 0 && activity.intensity > 0) {
      activeSeconds += elapsed;
      const action = activity.action;
      activity.byAction[action] = (activity.byAction[action] ?? 0) + elapsed / 60;
      if (action === '爬楼') activity.climbed += elapsed * activity.intensity / 4;
    }
    if (fact.kind && fact.phase === '开始') {
      activity.action = fact.action;
      activity.intensity = fact.intensity;
    } else if (fact.kind) {
      assert.equal(activity.action, fact.action, '停止的活动须与开始匹配');
      activity.action = null;
      activity.intensity = 0;
    }
    previous = second;
  }
  const dose = doseSeconds / 60;
  activity.minutes += dose;
  return { dose, activeFraction: activeSeconds / 60 };
}

// 分钟步进：先发生序取事实，再走各子系统流量，每一步守恒由各子系统自身断言。
function settleTo(snap, target, opts = {}) {
  while (snap.t < target) {
    if (opts.shouldAbort && opts.shouldAbort(snap, snap.t + 1)) return false;
    const t = snap.t + 1;
    const due = snap.facts.filter((f) => f.at === t).sort((a, b) => a.seq - b.seq);

    // 1) 真实逐分钟消化吸收（复用 sim-body-digestion.run）
    const devents = digestionEvents(snap);
    const cursor = devents.findIndex((e) => e.t > snap.t);
    snap.digestion.nextEvent = cursor < 0 ? devents.length : cursor;
    const digest = runDigestion({
      events: devents, from: snap.digestion, until: t,
      drive: () => ({
        sympathetic: Math.max(0, Math.min(1, snap.body.neural.sym)),
        vagal: snap.activity.intensity > 0 ? 0.55 : 0.35,
      }),
    });
    snap.digestion = digest.state;
    const flow = digest.flows[0];
    const drow = digest.rows[digest.rows.length - 1];
    if (drow) {
      snap.body.gut = {
        proteinInflux: drow.proteinInflux,
        fatInflux: drow.fatInflux,
        vagalAfferent: drow.vagalAfferent,
      };
    }
    assert.ok(flow && flow.t === t, `t=${t} 消化流水缺失`);

    // 2) 外部进餐饮水只从事实记一次（肾账 applyEvent 自带 id 幂等）
    for (const f of due) {
      if (f.kind === K.MEAL) {
        snap.fluid = renalApply(snap.fluid, {
          id: `renal-${f.id}`, kind: 'meal', water: f.water, salt: f.salt, nitrogen: f.protein * LIVER.AA_N_PER_PROTEIN_G,
        });
      } else if (f.kind === K.DRINK) {
        snap.fluid = renalApply(snap.fluid, { id: `renal-${f.id}`, kind: 'drink', water: f.water });
      } else if (f.kind === K.VOID) {
        snap.fluid = renalApply(snap.fluid, { id: `renal-${f.id}`, kind: 'void', fraction: f.fraction });
      }
    }
    if (flow.defecate) {
      snap.fluid = renalApply(snap.fluid, {
        id: `renal-${flow.defecate.id}`, kind: 'defecate',
        water: Math.min(flow.defecate.w, snap.fluid.gi.water),
        salt: Math.min(flow.defecate.salt, snap.fluid.gi.salt),
        nitrogen: flow.defecate.protein * LIVER.AA_N_PER_PROTEIN_G,
      });
    }
    // 只处理本分钟新增的内部转移。min 消除两个库存计算顺序造成的舍入差。
    if (flow.absorb.w > 0 || flow.absorb.salt > 0) {
      snap.fluid = renalApply(snap.fluid, {
        id: `digest-${t}`, kind: 'absorb',
        water: Math.min(flow.absorb.w, snap.fluid.gi.water),
        salt: Math.min(flow.absorb.salt, snap.fluid.gi.salt),
      });
    }
    const gut = ['stomach', 'intestine', 'colon', 'stool'];
    for (const [digestKey, ledgerKey] of [['w', 'water'], ['salt', 'salt']]) {
      const inventory = gut.reduce((sum, pool) => sum + snap.digestion[pool][digestKey], 0);
      assert.ok(Math.abs(inventory - snap.fluid.gi[ledgerKey]) < 1e-7, `t=${t} 胃肠${ledgerKey}交接库存不一致`);
      assert.ok(Math.abs(snap.digestion.out[digestKey] - snap.fluid.external.defecate[ledgerKey]) < 1e-7,
        `t=${t} 排便${ledgerKey}只按消化流水外排`);
    }
    // 活动事实可在分钟内切段，各分钟账本接收时间加权后的实际剂量。
    const { dose: intensity, activeFraction } = settleActivity(snap.activity, due);
    // 肝碳分流使用真实吸收；氮入账只写同一份肾账。
    const split = liverAdvance(snap.liver.state, flow, t, () => activeFraction, true, snap.liver.totals, { exportGlucose: true });
    if (split.nIn > 1e-12) {
      snap.fluid = renalApply(snap.fluid, { id: `amino-${t}`, kind: 'absorb',
        nitrogen: Math.min(split.nIn, snap.fluid.gi.nitrogen) });
      snap.fluid = renalApply(snap.fluid, { id: `tissue-${t}`, kind: 'tissueRetain', nitrogen: split.tissueN });
      snap.fluid = renalApply(snap.fluid, { id: `urea-${t}`, kind: 'liver', nitrogen: split.precursorN });
    }
    const fluid = snap.fluid;
    const gutProtein = gut.reduce((sum, pool) => sum + snap.digestion[pool].protein, 0);
    assert.ok(Math.abs(fluid.gi.nitrogen - gutProtein * LIVER.AA_N_PER_PROTEIN_G) < 1e-7,
      `t=${t} 蛋白吸收和排便按同一份消化流水移交氮`);
    const urea = fluid.available.ureaNitrogen + fluid.bladder.nitrogen + fluid.external.void.nitrogen;
    assert.ok(Math.abs(urea - RENAL_START.ureaNitrogen - snap.liver.totals.precursorN) < 1e-7,
      `t=${t} 尿素氮只由肝生成，滤过在同一份肾账转移`);
    assert.ok(Math.abs(fluid.tissue.nitrogen - snap.liver.totals.tissueN) < 1e-7,
      `t=${t} 组织保留氮只交接一次`);

    // 肾产尿同样是内部转移（available → bladder），确认排尿才出体。
    if (snap.fluid.available.water > 20) {
      const fw = Math.min(snap.fluid.available.water * 0.0008, 2);
      const fs = Math.min(snap.fluid.available.salt * 0.0008, 0.2);
      const fn = Math.min(snap.fluid.available.ureaNitrogen * 0.0004, 0.01);
      snap.fluid = renalApply(snap.fluid, {
        id: `kidney-${t}`, kind: 'kidney',
        filter: { water: fw, salt: fs, nitrogen: fn },
        reabsorb: { water: fw * 0.5, salt: fs * 0.8, nitrogen: fn * 0.5 },
      });
      snap.totals.urine += fw * 0.5;
    }

    // 4) 糖/能量：复用 glucose.advance，活动实际量进 utilization。
    const sugar = glucoseAdvance(snap.energy, flow, t, () => intensity, true, true, snap.energy.totals, {
      lactateIn: split.lacToGlc * LIVER.BLOOD_SHARE / LIVER.GLC_C_PER_G,
      aminoIn: split.aaToGlc * LIVER.BLOOD_SHARE / LIVER.GLC_C_PER_G,
      toStorage: split.storeC / LIVER.GLC_C_PER_G,
    });
    const receivedC = (sugar.lactateIn + sugar.aminoIn + sugar.directStorage + sugar.storageOverflow)
      * LIVER.GLC_C_PER_G;
    assert.ok(Math.abs(receivedC - split.exportedC) < 1e-9, `t=${t} 肝移出碳当量等于糖池收到`);

    // 5) 疲劳与睡眠债（睡眠确认状态先用于本分钟递推，确认在分钟后落账）。
    if (snap.sleep.state === 'asleep') {
      snap.fatigue = Math.max(0, snap.fatigue - 0.002);
      snap.sleep.debt *= Math.exp(-1 / 1080);
    } else {
      snap.fatigue = Math.min(1, snap.fatigue + 0.0001 + intensity * 0.0015);
      snap.sleep.debt += (1 - snap.sleep.debt) / 720;
    }

    // 6) 睡眠确认与消息：三种不同类型；消息绝不确认醒来。
    for (const f of due) {
      if (f.kind === K.SLEEP) {
        // 重复/迟到确认不翻转状态：只在真正醒着时落账入睡。
        if (snap.sleep.state === 'awake') {
          snap.sleep.state = 'asleep';
          snap.sleep.confirmedAt = t;
        }
      } else if (f.kind === K.WAKE) {
        // 迟到更正把醒来提前；原时刻的重复确认成为幂等空操作。
        if (snap.sleep.state === 'asleep') {
          snap.sleep.state = 'awake';
          snap.sleep.confirmedAt = t;
        }
      } else if (f.kind === K.MSG) {
        // 消息是独立类型：既不确认入睡也不确认醒来，只作为事实留痕。
      } else if (f.kind === K.POSE) {
        // 姿势事实：只改当前姿态，起身的秒级转移由 stepBody 在本分钟触发。
        snap.pose.standing = f.phase === '起身';
        snap.pose.changedAt = t;
        snap.pose.changed = { phase: f.phase, at: t, posture: f.posture };
      }
    }
    // 7) 身体读数：循环/呼吸/体温/睡眠相位/免疫/适应/外观（分钟级投影）
    stepBody(snap, t);

    // 7b) 出汗：dayMode 下体温账只报温度、不结算水，汗水量由活动实际量给出（单一来源）。
    if (intensity > 0 && snap.fluid.available.water > 2 && snap.fluid.available.salt > 0.02) {
      const sw = Math.min(intensity * 1.5, snap.fluid.available.water);
      const ss = Math.min(intensity * 0.1, snap.fluid.available.salt);
      snap.fluid = renalApply(snap.fluid, { id: `sweat-${t}`, kind: 'sweat', water: sw, salt: ss });
      snap.totals.sweat += sw;
    }

    // 7c) 呼吸不显性失水：从可用体液出体，与体温账蒸发分开记。
    const lastRespRow = snap.body.lastResp;
    if (lastRespRow && (lastRespRow.insensibleWater ?? 0) > 0) {
      snap.fluid = renalApply(snap.fluid, {
        id: `insensible-${t}`, kind: 'insensible', water: lastRespRow.insensibleWater,
      });
    }

    // 活动窗口是 [t, t+1)，在右端发布已结算读数。
    if (MORNING_CUTS.has(t + 1)) {
      snap.morningResults[t + 1] = {
        climbed: snap.activity.climbed, water: snap.fluid.available.water,
        spent: snap.energy.totals.utilization,
        glucose: snap.energy.circulation.glucosePool, glycogen: snap.energy.reserve.liverGlycogen,
        lactateIn: snap.energy.totals.lactateIn, aminoIn: snap.energy.totals.aminoIn,
      };
    }
    snap.t = t;
    if (opts.onMinute) opts.onMinute(snap, t);
  }
  return true;
}

// 从检查点按发生序重放事实到 target。facts 为全集，含 at <= checkpoint.t 的前缀。
function buildFull(checkpoint, facts, target, opts = {}) {
  const snap = clone(checkpoint);
  snap.facts = [...facts].sort(byOccurrence);
  snap.factIds = {};
  snap.gaps = snap.facts.flatMap(precisionGap);
  for (const f of snap.facts) {
    assert.ok(!Object.prototype.hasOwnProperty.call(snap.factIds, f.id), `重放事实 id 重复：${f.id}`);
    snap.factIds[f.id] = canonFact(f);
  }
  const ok = settleTo(snap, target, opts);
  return { ok, snapshot: snap };
}

// 安全检查点必须是事实前缀、且早于全部待回放事实。
function findReplayBase(facts, history, eventAt) {
  return history
    .filter((h) => h.t < eventAt
      && h.facts.every((f, i) => f.at <= h.t && facts[i] && sameFact(f, facts[i]))
      && facts.slice(h.facts.length).every((f) => f.at > h.t))
    .sort((a, b) => b.t - a.t)[0];
}

function publish(state, snapshot) {
  const next = clone(snapshot);
  next.version = state.public.version + 1;
  state.public = next; // 完整结果一次性换版
  return next;
}

// 迟到更正：从安全点重算；旧公开快照全程保留；回放中被新事实打断则草稿作废。
function applyLate(state, lateFacts, opts = {}) {
  const oldPublic = state.public;
  const known = new Map(state.snapshot.facts.map((fact) => [fact.id, fact]));
  const pending = new Map();
  for (const fact of [...state.pendingQueue, ...lateFacts]) {
    const existing = known.get(fact.id) ?? pending.get(fact.id);
    if (existing && !sameFact(existing, fact)) throw new Error(`事实同 ID 冲突：${fact.id}`);
    if (!existing) pending.set(fact.id, fact);
  }
  if (pending.size === 0) return { published: false, reason: 'duplicate', oldPublic };
  const allFacts = [...known.values(), ...pending.values()].sort(byOccurrence);
  const firstPendingAt = Math.min(...Array.from(pending.values(), (f) => f.at));
  const keepPending = () => {
    const merged = new Map(state.pendingQueue.map((fact) => [fact.id, fact]));
    for (const [id, fact] of pending) if (!merged.has(id)) merged.set(id, fact);
    state.pendingQueue = [...merged.values()];
  };
  const base = findReplayBase(allFacts, state.history, firstPendingAt);
  if (!base) {
    keepPending();
    return { published: false, reason: 'no-checkpoint', oldPublic };
  }
  const built = buildFull(base, allFacts, state.snapshot.t, opts);
  if (!built.ok) {
    keepPending();
    return { published: false, reason: 'aborted', oldPublic };
  }
  assert.equal(state.public, oldPublic, '回放期间旧公开快照不得改变');
  const next = publish(state, built.snapshot);
  state.snapshot = built.snapshot;
  state.pendingQueue = [];
  return { published: true, reason: 'ok', public: next, oldPublic };
}

// ---------------------------------------------------------------------------
// 独立进程重启：JSON 序列化仅模拟进程重启，不是实盘持久化。
// ---------------------------------------------------------------------------
const [restartFlag, statePath, resultPath] = process.argv.slice(2);
if (restartFlag === '--day-restart') {
  const saved = JSON.parse(readFileSync(statePath, 'utf8'));
  const built = buildFull(saved.checkpoint, saved.facts, saved.target);
  assert.ok(built.ok, '子进程重放须完成');
  const out = clone(built.snapshot);
  out.version = saved.version + 1;
  writeFileSync(resultPath, JSON.stringify({ public: out }));
  console.log(`[子进程] PID=${process.pid} | 从 t=${saved.checkpoint.t} 检查点按发生序重放到 t=${saved.target}`
    + ` | 公开版本 ${saved.version}→${out.version}（JSON 重启模拟，非实盘持久化）`);
  process.exit(0);
}

// ---------------------------------------------------------------------------
// 红阶段：断言先于输出（本文件自包含，故与实现同文件，仍先断言后打印样例）。
// ---------------------------------------------------------------------------

// 基线：一次无重启、按发生序投入。
const baselineFacts = [...FACTS].sort(byOccurrence);
const baseSnap = initialSnapshot();
const deliveryOrder = [];
for (const f of FACTS) {
  if (ingest(baseSnap, f)) deliveryOrder.push(f.id);
}
const history = [];
const erAt = new Map(); // 测试 14 的采样点，直接挂在基线这一趟上，不额外全跑一天
let fatigueAtWalkEnd = 0;
settleTo(baseSnap, END, {
  onMinute: (s, t) => {
    if (t === 960) fatigueAtWalkEnd = s.fatigue;
    if ([440, 510, 570, 1380, 1920].includes(t)) {
      erAt.set(t, {
        insulin: s.body.readouts.insulin,
        cortisol: s.body.readouts.cortisol,
        arousal: s.body.readouts.arousal,
        sleepDebtNeural: s.body.readouts.sleepDebtNeural,
        sleepPhaseS: s.body.sleepPhase.S,
      });
    }
    if (MILESTONES.includes(t)) {
      const cp = clone(s);
      cp.facts = cp.facts.filter((f) => f.at <= t);
      history.push(cp);
    }
  },
});

// ---- 测试 1：真实逐分钟吸收、四路守恒、水量守恒 ----
assert.equal(baseSnap.t, END, '基线须结算到次日醒来之后');
assert.equal(baseSnap.energy.totals.mealIn, baseSnap.digestion.absorbed.carb,
  '餐糖合计=消化真实逐分钟吸收碳水（1g 碳水→1g 葡萄糖当量）');
renalValidate(baseSnap.fluid);
const waterLhs = RENAL_START.water + baseSnap.fluid.external.drink.water + baseSnap.fluid.external.meal.water;
const waterRhs = baseSnap.fluid.gi.water + baseSnap.fluid.available.water + baseSnap.fluid.bladder.water
  + baseSnap.fluid.external.sweat.water + baseSnap.fluid.external.void.water
  + baseSnap.fluid.external.defecate.water + baseSnap.fluid.external.insensible.water;
assert.ok(Math.abs(waterLhs - waterRhs) < 1e-6, `水量守恒：${waterLhs} vs ${waterRhs}`);
assert.equal(baseSnap.fluid.external.meal.water, 300, '早餐水只计一次');
assert.equal(baseSnap.fluid.external.drink.water, 500, '午后饮水只计一次');
const glucoseTotals = baseSnap.energy.totals;
assert.ok(glucoseTotals.lactateIn > 0 && glucoseTotals.aminoIn > 0, '两种产糖都实际进入血池');
const exportedC = (glucoseTotals.lactateIn + glucoseTotals.aminoIn
  + glucoseTotals.directStorage + glucoseTotals.storageOverflow) * LIVER.GLC_C_PER_G;
assert.ok(Math.abs(exportedC - baseSnap.liver.totals.bloodC - baseSnap.liver.totals.storeC) < 1e-7);
assert.equal(baseSnap.liver.state.glucoseBloodC, 0, '已交接的入血份额不再留在肝模型');
assert.equal(baseSnap.liver.state.glucoseStoreC, 0, '储存份额只进入唯一糖原池');
const endBlood = GLU.B0 + glucoseTotals.mealIn + glucoseTotals.lactateIn + glucoseTotals.aminoIn
  + glucoseTotals.storageOverflow + glucoseTotals.liverOut - glucoseTotals.storage - glucoseTotals.utilization;
const endGlycogen = GLU.G0 + glucoseTotals.storage + glucoseTotals.directStorage - glucoseTotals.liverOut;
assert.ok(Math.abs(endBlood - baseSnap.energy.circulation.glucosePool) < 1e-7, '血糖累计来源和去向闭合');
assert.ok(Math.abs(endGlycogen - baseSnap.energy.reserve.liverGlycogen) < 1e-7, '肝糖原累计进出闭合');
// 独立满仓对照隔离储存份额：无餐糖、无糖原释放，溢出进入血中一次。
const fullReserve = glucoseNewState();
fullReserve.reserve.liverGlycogen = GLU.G_MAX;
const fullResult = glucoseAdvance(fullReserve, { t: 1, absorb: { carb: 0 } }, 1,
  () => 0, true, true, { mealIn: 0, liverOut: 0, storage: 0, utilization: 0 },
  { toStorage: 2 });
assert.equal(fullResult.storageOverflow, 2);
assert.equal(fullResult.directStorage, 0);
assert.equal(fullResult.mealIn + fullResult.liverOut, 0);
assert.equal(fullResult.glucosePool + fullResult.utilization, GLU.B0 + 2);
console.log('[测试1] 真实逐分钟吸收、糖碳守恒、水量守恒：通过');

// ---- 测试 2：早餐/饮水重复投递不额外计；同 ID 冲突拒绝 ----
const dupSnap = initialSnapshot();
for (const f of [...FACTS, { ...FACTS[0] }, { ...FACTS.find((x) => x.id === 'drink-afternoon') }]) {
  ingest(dupSnap, f);
}
settleTo(dupSnap, END);
assert.deepEqual(dupSnap.fluid.external, baseSnap.fluid.external, '重复外部事件不额外进餐饮水');
assert.equal(dupSnap.energy.totals.mealIn, baseSnap.energy.totals.mealIn, '重复早餐不额外餐糖');
assert.equal(dupSnap.digestion.totalMeal.carb, baseSnap.digestion.totalMeal.carb, '重复早餐不额外入胃');
assert.equal(dupSnap.facts.length, FACTS.length, '重复事实被去重');
const conflictSnap = initialSnapshot();
ingest(conflictSnap, FACTS[0]);
assert.throws(() => ingest(conflictSnap, { ...FACTS[0], carb: 999 }), /同 ID 冲突/, '同 ID 不同内容须拒绝');
console.log('[测试2] 早餐/饮水重复投递不额外计、同 ID 冲突拒绝：通过');

// ---- 测试 3：活动的实际量驱动糖利用、出汗与疲劳；爬楼中途停下/重新开始 ----
const noActFacts = FACTS.filter((f) => f.kind !== K.ACT);
const noActSnap = initialSnapshot();
for (const f of noActFacts) ingest(noActSnap, f);
let fatigueNoActAtWalkEnd = 0;
settleTo(noActSnap, END, { onMinute: (s, t) => { if (t === 960) fatigueNoActAtWalkEnd = s.fatigue; } });
assert.equal(noActSnap.energy.totals.lactateIn, 0, '无活动对照没有乳酸产糖进项');
assert.ok(noActSnap.energy.totals.aminoIn > 0, '无活动时餐后氨基酸仍可进肝产糖');
assert.ok(baseSnap.energy.totals.utilization > noActSnap.energy.totals.utilization, '实走/爬楼累计利用更高');
assert.ok(baseSnap.totals.sweat > noActSnap.totals.sweat, '活动实际量驱动出汗');
assert.ok(fatigueAtWalkEnd > fatigueNoActAtWalkEnd, '走路结束时刻活动实际量驱动疲劳');
assert.equal(baseSnap.activity.byAction['爬楼'], 60, '爬楼 08:00-08:30 与 08:45-09:15 共 60 分钟（停后重启）');
assert.equal(baseSnap.activity.byAction['走路'], 60, '下午走路 60 分钟');
assert.equal(baseSnap.activity.minutes, 60 * 2 + 60 * 1, '实际活动量=强度×分钟');
console.log('[测试3] 爬楼停下/重启、下午走路：实际量驱动利用/出汗/疲劳：通过');

// ---- 测试 4：消息不确认醒来 ----
const noMsgSnap = initialSnapshot();
for (const f of FACTS.filter((f) => f.kind !== K.MSG)) ingest(noMsgSnap, f);
settleTo(noMsgSnap, END);
assert.deepEqual(baseSnap.sleep, noMsgSnap.sleep, '消息前后睡眠确认状态、确认时刻、睡眠债完全一致');
assert.equal(baseSnap.sleep.state, 'awake', '基线最终已确认醒来');
assert.equal(baseSnap.sleep.confirmedAt, at(DAY2, '07:32'), '醒来由确认醒来事实落账');
console.log('[测试4] 消息不确认醒来（睡眠确认状态逐字一致）：通过');

// ---- 测试 5：非整秒发生时刻降级为分钟并记为缺口 ----
assert.ok(baseSnap.gaps.some((g) => g.id === 'drink-afternoon' && /非整秒/.test(g.note)), '非整秒须标作模拟缺口');
console.log('[测试5] 发生时刻译为分钟序、非整秒标作缺口：通过');

// ---- 测试 6：无重启按发生序 = 乱序投递 = 迟到回放 = JSON 重启，最终公开快照一致 ----
const state = { snapshot: baseSnap, history, pendingQueue: [], public: clone(baseSnap) };
state.public.version = 1;
publish(state, baseSnap); // version=2 的基线公开快照

// 乱序投递：醒来先于入睡、消息先于早餐；发生序仍由 at 决定。
const scrambled = [...FACTS].sort((a, b) => b.at - a.at);
const scrSnap = initialSnapshot();
for (const f of scrambled) ingest(scrSnap, f);
settleTo(scrSnap, END);
assert.deepEqual(scrSnap.facts.map((f) => f.id), scrambled.map((f) => f.id), '投递序与发生序分开保存');
const stripSeq = (snap) => ({
  ...snap,
  facts: [...snap.facts].sort((a, b) => a.at - b.at).map(({ seq, ...f }) => f),
  factIds: {},
});
const withoutSeq = (snap) => ({ ...stripSeq(snap), version: state.public.version });
assert.deepEqual(withoutSeq(scrSnap), withoutSeq(state.public),
  '乱序投递按发生序结算后与无重启一致（投递序 seq 除外）');

// 迟到事实的对照：从一开始就把迟到事实按发生序投入。
const allWithLate = [...FACTS, lateDrink, lateWake].sort(byOccurrence);
const lateSnap = initialSnapshot();
for (const f of allWithLate) ingest(lateSnap, f);
settleTo(lateSnap, END);
const lateExpected = clone(lateSnap);
lateExpected.version = state.public.version + 1;

const lateState = { snapshot: baseSnap, history, pendingQueue: [], public: clone(state.public) };
const r1 = applyLate(lateState, [lateDrink, lateWake]);
assert.equal(r1.published, true, '有可用检查点时迟到更正须换版');
assert.equal(lateState.public.version, lateExpected.version, '迟到更正版本号递增');
assert.deepEqual(stripSeq(lateState.public), stripSeq(lateExpected), '迟到回放=无重启按发生序投入（投递序 seq 除外）');
assert.equal(lateState.snapshot.fluid.external.drink.water, 1000, '迟到饮水计入外部饮水');
assert.equal(lateState.snapshot.sleep.confirmedAt, at(DAY2, '07:00'), '迟到醒来改写确认时刻');
console.log('[测试6] 无重启/乱序投递/迟到回放最终公开快照一致：通过');

// 回放期间新事实插入：草稿作废，旧公开快照保持可读；凭持久化事实+安全点重启续跑。
let injected = false;
const interruptState = { snapshot: baseSnap, history, pendingQueue: [], public: clone(state.public) };
const interrupted = applyLate(interruptState, [lateDrink], {
  shouldAbort: (_s, t) => {
    if (t === 700 && !injected) {
      injected = true;
      interruptState.pendingQueue.push(lateWake);
    }
    return interruptState.pendingQueue.length > 0;
  },
});
assert.equal(interrupted.published, false, '回放中被新事实打断须丢弃草稿');
assert.equal(interrupted.reason, 'aborted');
assert.equal(interruptState.public, interrupted.oldPublic, '旧公开快照对象未被换版');
assert.deepEqual(interruptState.public, state.public, '回放期间旧结果保持不变');
assert.deepEqual(interruptState.pendingQueue, [lateWake, lateDrink], '迟到事实与新事实都留待续跑');

// 持久化事实+安全点：JSON 序列化模拟进程重启。
function restartReplay(replay) {
  const restartDir = mkdtempSync(join(tmpdir(), 'day-restart-'));
  const rStatePath = join(restartDir, 'state.json');
  const rResultPath = join(restartDir, 'result.json');
  try {
    const persistedFacts = [...replay.snapshot.facts, ...replay.pendingQueue]
      .sort(byOccurrence);
    writeFileSync(rStatePath, JSON.stringify({
      checkpoint: findReplayBase(persistedFacts, replay.history, Math.min(...replay.pendingQueue.map((f) => f.at))),
      facts: persistedFacts,
      target: replay.snapshot.t,
      version: replay.public.version,
    }));
    const child = spawnSync(process.execPath, [
      fileURLToPath(import.meta.url), '--day-restart', rStatePath, rResultPath,
    ], { encoding: 'utf8', stdio: ['ignore', 'inherit', 'pipe'], timeout: 15000 });
    assert.equal(child.status, 0, child.error?.message ?? child.stderr);
    const { public: restarted } = JSON.parse(readFileSync(rResultPath, 'utf8'));
    return restarted;
  } finally {
    for (const file of [rStatePath, rResultPath]) rmSync(file, { force: true });
    rmdirSync(restartDir);
  }
}
const restarted = restartReplay(interruptState);
assert.deepEqual(stripSeq(restarted), stripSeq(lateExpected), 'JSON 重启模拟后公开快照与无重启一致（投递序 seq 除外）');
assert.notEqual(restarted, interruptState.public, '重启结果是新换版对象');
console.log('[测试7] 回放中新事实丢弃草稿、旧公开快照不变、JSON 重启续跑一致：通过');

// ---- 测试 8：联合覆盖声明，禁止伪称全身联通 ----
assert.deepEqual(state.public.coverage.integrated,
  ['消化逐分钟吸收', '肾账体液', '血糖/活动/疲劳', '睡眠确认事实',
    '循环', '呼吸', '运动与体温', '神经/内感受/外观', '时间节律/睡眠相位', '免疫', '生殖与长期适应']);
// 消化→神经（vagal_afferent）与免疫→消化（cytokine_appetite_suppress）已进快照
assert.ok(baseSnap.body.gut && baseSnap.body.gut.vagalAfferent > 0, '消化→神经传入已进快照');
assert.ok(baseSnap.body.readouts.cytokineAppetiteSuppress === 0, '健康日免疫食欲抑制为 0');
assert.equal(state.public.coverage.notIntegrated.length, 0, '第 4-10 项系统不再列为未接入');
assert.match(state.public.coverage.claim, /不宣称全身已联通/);
// 读数已进快照：抽查心率与核心温在合理范围，且四条路径的读数由测试 6 逐字比对覆盖
assert.ok(baseSnap.body.readouts.hr > 40 && baseSnap.body.readouts.hr < 120, '心率读数在合理范围');
assert.ok(Math.abs(baseSnap.body.readouts.coreTemp - 37) < 1, '核心温度读数在 37 附近');
// 08:00 这分钟保留 50 秒爬楼。乱序晚到后原子换版，三个读数同版。
const stopSecond = F('stop-second', K.ACT, 480, { second: 25, phase: '停止', action: '爬楼' });
const resumeSecond = F('resume-second', K.ACT, 480, { second: 35, phase: '开始', action: '爬楼', intensity: 2 });
const newEffort = F('new-effort', K.ACT, 486, { phase: '开始', action: '爬楼', intensity: 1 });
const secondExpected = initialSnapshot();
for (const fact of [...FACTS, stopSecond, resumeSecond, newEffort]) ingest(secondExpected, fact);
settleTo(secondExpected, END);
const beforeStairs = buildFull(initialSnapshot(), baseSnap.facts.filter((fact) => fact.at < 480), 479).snapshot;
assert.ok(beforeStairs.energy.totals.aminoIn > 0, '重启检查点已有一部分已入账的氨基酸来源产糖');
const secondState = { snapshot: baseSnap, history: [beforeStairs, ...history], pendingQueue: [], public: clone(baseSnap) };
const secondInterrupted = applyLate(secondState, [stopSecond], {
  shouldAbort: (_snap, t) => {
    if (t !== 482) return false;
    secondState.pendingQueue.push(resumeSecond, newEffort);
    return true;
  },
});
assert.equal(secondInterrupted.reason, 'aborted');
assert.equal(secondState.public, secondInterrupted.oldPublic);
const restoredSecond = clone(secondState);
assert.equal(applyLate(restoredSecond, [stopSecond]).published, true);
assert.deepEqual(restoredSecond.public.morningResults, secondExpected.morningResults);
assert.equal(baseSnap.morningResults[481].climbed - restoredSecond.public.morningResults[481].climbed, 5);
assert.ok(restoredSecond.public.morningResults[481].spent < baseSnap.morningResults[481].spent);
assert.ok(restoredSecond.public.morningResults[481].water > baseSnap.morningResults[481].water);
assert.equal(restoredSecond.public.fluid.external.drink.water, baseSnap.fluid.external.drink.water);
assert.equal(restoredSecond.public.activity.byAction['走路'], baseSnap.activity.byAction['走路']);
assert.equal(applyLate(restoredSecond, [stopSecond, resumeSecond, newEffort]).reason, 'duplicate');
assert.equal(restoredSecond.public.facts.filter((fact) => fact.id === newEffort.id).length, 1);
assert.equal(restoredSecond.public.morningResults[487].climbed - restoredSecond.public.morningResults[486].climbed, 15);
const secondRestarted = restartReplay(secondState);
assert.ok(stable(stripSeq(secondRestarted)) === stable(stripSeq(restoredSecond.public)),
  '秒级迟到和新增事实经独立进程重启，产糖、糖原和各时刻读数与内存恢复一致');
assert.ok(secondRestarted.morningResults[481].lactateIn < baseSnap.morningResults[481].lactateIn);
assert.equal(secondRestarted.energy.totals.mealIn, secondRestarted.digestion.absorbed.carb);
console.log('[秒级回放] 08:01、08:05、08:06、08:07 同版校正，迟到与新增事实各入账一次：通过');

console.log('[测试8] 联合覆盖与未接入系统区分、不伪称全身联通：通过');

// ---- 测试 9：读数随昼夜变化（睡眠债夜间下降） ----
const roSnap = initialSnapshot();
for (const f of FACTS) ingest(roSnap, f);
let debtAtBed = null;
settleTo(roSnap, END, {
  onMinute: (s, t) => {
    if (t === at(DAY1, '23:00')) debtAtBed = s.body.sleepPhase.S;
  },
});
assert.ok(debtAtBed > roSnap.body.sleepPhase.S,
  `夜间睡眠债须下降：入睡 ${debtAtBed.toFixed(4)} → 醒来后 ${roSnap.body.sleepPhase.S.toFixed(4)}`);
console.log('[测试9] 夜间睡眠债下降：通过');

// ---- 测试 10：姿势事实驱动循环起身路径（等量转移 + 反射代偿） ----
const poseSnap = initialSnapshot();
for (const f of FACTS) ingest(poseSnap, f);
const hrTrack = new Map();
settleTo(poseSnap, at(DAY1, '07:45'), {
  onMinute: (s, m) => hrTrack.set(m, s.body.readouts.hr),
});
const avgHr = (from, to) => {
  let sum = 0;
  for (let m = from; m <= to; m++) sum += hrTrack.get(m);
  return sum / (to - from + 1);
};
const riseAt = at(DAY1, '07:33');
assert.ok(avgHr(riseAt, riseAt + 4) > avgHr(riseAt - 5, riseAt - 1),
  `起身后反射代偿须让心率上升：起身前 ${avgHr(riseAt - 5, riseAt - 1).toFixed(2)} → 起身后 ${avgHr(riseAt, riseAt + 4).toFixed(2)}`);
console.log('[测试10] 姿势事实驱动起身：通过');

// ---- 测试 11：病程事实驱动免疫读数（没有病程事实时保持健康） ----
const illSnap = initialSnapshot();
for (const f of FACTS) ingest(illSnap, f);
ingest(illSnap, F('fever-onset', K.ILL, at(DAY1, '18:00'), { onset: 0.9 }));
settleTo(illSnap, at(DAY1, '21:00'));
assert.equal(baseSnap.body.immune.course, 0, '健康日无病程读数');
assert.ok(illSnap.body.immune.course > 0.5, `病程读数须进入 course：${illSnap.body.immune.course.toFixed(3)}`);
assert.ok(illSnap.body.immune.tempTarget > 37.5, `设定点须上调：${illSnap.body.immune.tempTarget.toFixed(2)}`);
assert.ok(illSnap.body.immune.appetite < 0.9, `食欲须下降：${illSnap.body.immune.appetite.toFixed(2)}`);
console.log('[测试11] 病程事实驱动免疫读数：通过');

// ---- 测试 12：餐盐随消化吸收交接（胃肠盐下降、外部进项如实、肾账守恒） ----
assert.equal(baseSnap.fluid.external.meal.salt, 5, '餐盐须如实记入外部进项');
assert.ok(baseSnap.fluid.gi.salt < 5, `餐盐须从胃肠吸收：${baseSnap.fluid.gi.salt}`);
renalValidate(baseSnap.fluid);
console.log('[测试12] 餐盐随吸收交接：通过');

// ---- 测试 13：循环→泌尿血 pH 慢变量（读数进肾账，生理区间） ----
assert.ok(
  baseSnap.fluid.compensationPh >= 7.35 && baseSnap.fluid.compensationPh <= 7.45,
  `血 pH 须在生理区间：${baseSnap.fluid.compensationPh}`,
);
assert.equal(baseSnap.body.readouts.bloodPh, baseSnap.fluid.compensationPh, '读数与肾账一致');
console.log('[测试13] 血 pH 慢变量进入肾账：通过');

// ---- 测试 14（新增）：内分泌与神经接入全天（采样来自基线这一趟，不额外全跑） ----
const fastingInsulin = erAt.get(440).insulin; // 07:20，早餐前
const postInsulin = Math.max(erAt.get(510).insulin, erAt.get(570).insulin); // 早餐后 60–120 分钟
assert.ok(postInsulin > fastingInsulin + 1,
  `餐后胰岛素须高于空腹：空腹 ${fastingInsulin.toFixed(1)} → 餐后 ${postInsulin.toFixed(1)} mU/L`);
assert.ok(erAt.get(1380).cortisol < erAt.get(510).cortisol,
  `夜间皮质醇须低于清晨：夜间 ${erAt.get(1380).cortisol.toFixed(1)} < 清晨 ${erAt.get(510).cortisol.toFixed(1)} nmol/L`);
for (const [t, r] of erAt) {
  assert.ok(r.arousal >= 0 && r.arousal <= 1, `t=${t} 觉醒度须在 0–1：${r.arousal}`);
}
assert.ok(erAt.get(1920).sleepDebtNeural < erAt.get(1380).sleepDebtNeural,
  `神经睡眠债夜间须下降：${erAt.get(1380).sleepDebtNeural.toFixed(4)} → ${erAt.get(1920).sleepDebtNeural.toFixed(4)}`);
assert.ok(erAt.get(1920).sleepPhaseS < erAt.get(1380).sleepPhaseS,
  `睡眠相位 S 同期同向下降：${erAt.get(1380).sleepPhaseS.toFixed(4)} → ${erAt.get(1920).sleepPhaseS.toFixed(4)}`);
console.log('[测试14] 内分泌/神经接入全天（餐后胰岛素、夜间皮质醇、觉醒度区间、睡眠债同向）：通过');

// ---- 测试 15（新增）：生殖系统按天进快照 ----
const repro = baseSnap.body.reproductive;
assert.equal(repro.cycleDay, 2, `全天跨两天，周期应到第 2 天：${repro.cycleDay}`);
assert.equal(repro.phase, 'menstrual', '前两天都在月经期');
assert.ok(repro.dysmenorrheaPain > 50, `经期第 2 天痛经应在 50 以上：${repro.dysmenorrheaPain}`);
assert.equal(baseSnap.body.readouts.dysmenorrheaPain, repro.dysmenorrheaPain, '读数与生殖状态一致');
assert.ok(!('estrogen_level' in repro), '生殖不写雌激素真值');
assert.ok(!('progesterone_level' in repro), '生殖不写孕酮真值');
assert.equal(repro.flags.pendingSignals.length, 4, '四条暂挂信号都在');
console.log('[测试15] 生殖系统按天进快照（周期第 2 天、痛经 >50、无激素真值、四条暂挂）：通过');

// ---------------------------------------------------------------------------
// 输出
// ---------------------------------------------------------------------------
console.log('\n--- 全天联合模拟（合成事实，非实盘、非生理校准）---');
console.log(`  结算 t=0..${END}（${DAY1} 00:00 → ${DAY2} 08:00） | 事实 ${baseSnap.facts.length} 条 | 投递序=${deliveryOrder.join('→')}`);
console.log(`  早餐碳水 ${baseSnap.digestion.totalMeal.carb} g → 吸收 ${baseSnap.energy.totals.mealIn.toFixed(2)} g；饮水 ${baseSnap.fluid.external.drink.water} mL + 迟到 ${lateState.snapshot.fluid.external.drink.water - baseSnap.fluid.external.drink.water} mL`);
console.log(`  血糖入账：餐糖 ${glucoseTotals.mealIn.toFixed(3)} g，乳酸 ${glucoseTotals.lactateIn.toFixed(3)} g，氨基酸 ${glucoseTotals.aminoIn.toFixed(3)} g，糖原释放 ${glucoseTotals.liverOut.toFixed(3)} g。`);
console.log(`  新生糖直接存入肝糖原 ${glucoseTotals.directStorage.toFixed(3)} g，溢出入血 ${glucoseTotals.storageOverflow.toFixed(3)} g；满仓对照溢出 2 g 一次入血。`);
console.log(`  肝肾：吸收氮 ${baseSnap.liver.totals.nIn.toFixed(3)} gN，组织保留 ${baseSnap.fluid.tissue.nitrogen.toFixed(3)} gN，新增尿素氮 ${baseSnap.liver.totals.precursorN.toFixed(3)} gN`);
console.log(`  秒级回放：08:00:25 停、08:00:35 恢复，减少 ${baseSnap.morningResults[481].climbed - secondExpected.morningResults[481].climbed} 模拟级。`);
console.log(`  水量守恒：进水 ${waterLhs.toFixed(2)} = 体内与已外排合计 ${waterRhs.toFixed(2)} mL；出汗 ${baseSnap.totals.sweat.toFixed(1)} mL，产尿 ${baseSnap.totals.urine.toFixed(1)} mL`);
console.log(`  活动 ${baseSnap.activity.minutes.toFixed(0)} 强度·分钟（爬楼 ${baseSnap.activity.byAction['爬楼']} min，走路 ${baseSnap.activity.byAction['走路']} min）：利用 ${baseSnap.energy.totals.utilization.toFixed(2)} > 不活动 ${noActSnap.energy.totals.utilization.toFixed(2)} g；走路末疲劳 ${fatigueAtWalkEnd.toFixed(4)} > ${fatigueNoActAtWalkEnd.toFixed(4)}`);
console.log(`  睡眠：确认入睡 t=${at(DAY1, '23:00')} → 消息不改状态 → 确认醒来 t=${baseSnap.sleep.confirmedAt}；睡眠债 ${baseSnap.sleep.debt.toFixed(6)}`);
const ro = baseSnap.body.readouts;
console.log(`  身体读数：心率 ${ro.hr.toFixed(1)} bpm，平均动脉压 ${ro.map.toFixed(1)} mmHg，血氧 ${ro.spo2.toFixed(1)}%，核心温 ${ro.coreTemp.toFixed(2)} °C，睡眠债 ${ro.sleepDebt.toFixed(4)}，免疫病程 ${ro.immuneCourse}，适应 ${ro.adaptation.toFixed(4)}`);
console.log(`  静脉血气：PvO2 ${ro.venousPo2.toFixed(1)} mmHg，SvO2 ${ro.venousSo2.toFixed(1)}%`);
console.log(`  生殖读数：周期第 ${ro.cycleDay} 天（${ro.cyclePhase}），痛经 ${ro.dysmenorrheaPain.toFixed(1)}/100，血清素下落 ${ro.serotoninDip.toFixed(2)}，体温偏移 +${ro.bbtShift.toFixed(2)} °C`);
console.log(`  内分泌/神经读数：胰岛素 ${ro.insulin.toFixed(1)} mU/L，皮质醇 ${ro.cortisol.toFixed(1)} nmol/L，觉醒度 ${ro.arousal.toFixed(3)}，神经睡眠债 ${ro.sleepDebtNeural.toFixed(4)}（合成量）`);
console.log(`  公开快照：基线 v${state.public.version} → 迟到更正 v${lateState.public.version}；回放中草稿作废后旧版始终可读`);
console.log(`  缺口 ${baseSnap.gaps.length} 条：${baseSnap.gaps.map((g) => g.note).join('；')}`);
console.log(`  覆盖：${state.public.coverage.integrated.join('、')}；未接入：${state.public.coverage.notIntegrated.join('、')}`);
console.log('  ' + state.public.coverage.claim + '。');
