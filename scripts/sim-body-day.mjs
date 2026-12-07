// 第 11 项：全天独立联合模拟（只读验证，不接运行时、不读真实资料）。
// 联合覆盖：消化逐分钟吸收、肾账体液、血糖/活动/疲劳、睡眠确认事实、事实去重与迟到回放。
// 禁止伪称全身联通；此处只证明「已验收的流量与状态从检查点接到同一份快照」。
// 跑法：node scripts/sim-body-day.mjs
import assert from 'node:assert/strict';
import { run as runLongitudinal, makeFacts as longitudinalFixture } from './sim-body-longitudinal.mjs';
import { senseBody } from './sim-body-sensation.mjs';
import { chooseAction, recordOutcome, emptyLedger as emptyChoiceLedger } from './sim-body-choice.mjs';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { run as runDigestion } from './sim-body-digestion.mjs';
import {
  applyEvent as renalApply, initial as renalInitial,
  validate as renalValidate, START as RENAL_START, advanceRenin, cellVolumeRatio as renalCellVolume,
  exchange as renalExchange,
} from './sim-body-renal-ledger.mjs';
import {
  newState as glucoseNewState, advance as glucoseAdvance, P as GLU,
} from './sim-body-glucose.mjs';
import {
  advance as liverAdvance, newState as liverInitial, newTotals as liverTotals, P as LIVER,
} from './sim-body-liver.mjs';
import { simulate as circSim, estimateArterialPressure } from './sim-body-circulation.mjs';
import { simulate as respSim } from './sim-body-respiration.mjs';
import {
  initial as reproductiveInitial, advance as reproductiveAdvance, readouts as reproductiveReadouts,
} from './sim-body-reproductive.mjs';
import { simulate as thermSim, emptyLedger, heatCapacity, P as THERM } from './sim-body-thermal-motion.mjs';
import { envAtMinute, outdoorAtMinute, clothingAtMinute } from './sim-body-thermal-phases.mjs';
import { advanceDebtMinutes } from './sim-body-sleep-phase.mjs';
import { runIllness, applyAll as advanceInjury } from './sim-body-recovery.mjs';
import { adaptRun, intensityCap } from './sim-body-adaptation.mjs';
import { appearanceRun, thermalRun } from './sim-body-sensory.mjs';
import { initial as localInitial, apply as localApply, read as localRead,
  onSleep as localSleep, onWake as localWake, kind as localKind } from './sim-body-local-signals.mjs';
import {
  initial as endocrineInitial, advance as endocrineAdvance, readouts as endocrineReadouts, P as ENDO,
} from './sim-body-endocrine.mjs';
import {
  initial as neuralInitial, advanceSegments as neuralAdvanceSegments, readouts as neuralReadouts,
} from './sim-body-neural.mjs';
// 化验子系统：只新增读数与其私有库存状态，不接任何既有守恒式或下游行为。
import {
  initial as renalMetInitial, advance as renalMetAdvance, read as renalMetRead,
  runFixed as renalMetRunFixed, upstream as renalMetUpstream,
} from './sim-body-renal-metabolites.mjs';
import { readouts as labLipidReadouts, FAT0_G as LAB_FAT0_G } from './sim-body-lipids.mjs';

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
// 真实天气样本（可选）：node scripts/sim-body-day.mjs --outdoor <文件>，
// 文件是 [{ hour: 'YYYY-MM-DDTHH', temp }]，和 world/weather.ts 缓存的小时键一样。
// 不给就用合成常态跑，读数照样出，但室外那条是估的。
const loadOutdoor = (argv) => {
  const flag = argv.indexOf('--outdoor');
  if (flag < 0) return null;
  const path = argv[flag + 1];
  if (!path) throw new Error('--outdoor 后面要给文件路径');
  const value = JSON.parse(readFileSync(path, 'utf8'));
  if (!Array.isArray(value) || value.some((item) => typeof item?.hour !== 'string' || !Number.isFinite(item?.temp))) {
    throw new Error('--outdoor 文件要是 [{ hour: YYYY-MM-DDTHH, temp }] 数组');
  }
  return value;
};
// 重启子进程拿不到命令行里的 --outdoor，所以样本跟着 JSON 一起过去的，这里可改。
let OUTDOOR_SAMPLES = loadOutdoor(process.argv);
// 可选的落盘出口：node scripts/sim-body-day.mjs --emit-state <路径>。
// 不传就不写文件、stdout 一字不变；传了只在模拟结束时写一份 JSON，不打印。
const loadEmitStatePath = (argv) => {
  const flag = argv.indexOf('--emit-state');
  if (flag < 0) return null;
  const path = argv[flag + 1];
  if (!path) throw new Error('--emit-state 后面要给文件路径');
  return path;
};
const EMIT_STATE_PATH = loadEmitStatePath(process.argv);
const MORNING_CUTS = new Set([481, 485, 486, 487]);
const MILESTONES = [600, 960, 1380]; // 安全检查点：早餐吸收尾、午后走路后、入睡时
// 化验读数用的总体水（L）：成人女性约 35 L。与肾账的 10 L「可用水」不是同一个量，
// 原因是那个 10 L 是水盐守恒模型的简化池，不等于尿素/肌酐的分布体积（见 initialSnapshot 里的注释）。
const LAB_TBW_L = 35;

// ---------------------------------------------------------------------------
// 事实：三类确认/消息严格分开；投递序(seq)与发生序(at)分开存放。
// ---------------------------------------------------------------------------
const K = {
  MEAL: '进餐', DRINK: '饮水', ACT: '活动', POSE: '姿势', ILL: '生病',
  INJURY: '确认崴脚', REQUEST: '尝试请求', HEAT_CONTACT: '触热观测', HEAT_RELEASE: '确认脱离触热',
  SLEEP: '确认入睡', WAKE: '确认醒来', REST_START: '确认清醒休息开始', REST_END: '确认清醒休息结束', MSG: '消息', POOP: '排便', VOID: '排尿',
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

// 消化活跃度 0–1：胃里还有多少东西（水 + 三大营养素 + 残渣，满 600 g 封顶）。
// 循环的餐后内脏充血与消化的灌注倍率读同一个信号，保证「吃得多→血流高→吸收快」是一条链。
function visceraLoadOf(snap) {
  const st = snap?.digestion?.stomach;
  if (!st) return 0;
  const load = (st.w ?? 0) + (st.carb ?? 0) + (st.protein ?? 0) + (st.fat ?? 0) + (st.res ?? 0);
  return clamp(load / 600, 0, 1);
}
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
  || (a.sourceOrder ?? Infinity) - (b.sourceOrder ?? Infinity)
  || (a.seq ?? Infinity) - (b.seq ?? Infinity) || a.id.localeCompare(b.id);

const localObservationKinds = new Set(Object.values(localKind));
const isRestFact = (kind) => kind === K.REST_START || kind === K.REST_END;
const isLocalFact = (kind) => kind === K.SLEEP || kind === K.WAKE || isRestFact(kind) || localObservationKinds.has(kind);
const localMinute = (f) => f.at + (f.second ?? 0) / 60;
// Commutative ledger inputs use a stable tie-break to avoid accumulating
// different floating-point residues solely due to receipt order.
const byLedgerOccurrence = (a, b) => localMinute(a) - localMinute(b)
  || (a.sourceOrder ?? Infinity) - (b.sourceOrder ?? Infinity) || a.id.localeCompare(b.id);
const digestiveLedgerKinds = new Set([K.MEAL, K.DRINK, K.POOP, K.VOID]);
// A slow ledger publishes only on a minute boundary. Never round an input
// down to a snapshot where it has not physically occurred yet.
const ledgerMinute = (f) => digestiveLedgerKinds.has(f.kind) ? Math.ceil(localMinute(f)) : f.at;
// A movement at hh:mm:ss affects the interval beginning at that second.
// Row second N describes the completed interval [N-1, N).
const minuteBoundaryKinds = new Set([K.POSE, K.ILL, K.INJURY, K.HEAT_CONTACT, K.HEAT_RELEASE]);
// Attempts use a full minute starting no earlier than the confirmed request.
const effectMinute = (f) => {
  if (f.kind === K.ACT) return f.at + 1;
  if (f.kind === K.REQUEST) return Math.ceil(localMinute(f)) + 1;
  if (isLocalFact(f.kind) || minuteBoundaryKinds.has(f.kind)) return Math.ceil(localMinute(f));
  return ledgerMinute(f);
};
function localEventsBetween(facts, from, to) {
  // Explicitly linked ends follow their starts at a tied boundary (zero duration).
  const dependentLast = (f) => Number(f.kind === localKind.face || f.kind === K.REST_END);
  return facts.filter((f) => isLocalFact(f.kind) && localMinute(f) > from && localMinute(f) <= to)
    .sort((a, b) => localMinute(a) - localMinute(b) || dependentLast(a) - dependentLast(b) || byOccurrence(a, b));
}

function advanceSleepAndRest(snap, events, to, penalty, movement) {
  let cursor = snap.t;
  let { state, confirmedAt, debt } = snap.sleep;
  let phaseDebt = snap.body.sleepPhase.S;
  const restEvents = events.filter((f) => isRestFact(f.kind));
  let restCursor = snap.t;
  let nextRest = 0;
  function recordRestTo(end, asleep) {
    if (!asleep && snap.awakeRest?.activeIds.length) {
      const fromSecond = Math.round((restCursor - snap.t) * 60);
      const toSecond = Math.round((end - snap.t) * 60);
      for (let i = fromSecond; i < toSecond; i++) {
        if (movement.perSecond[i] === 0) snap.awakeRest.confirmedSeconds++;
      }
    }
    restCursor = end;
  }
  function accrue(end) {
    const elapsed = end - cursor;
    const asleep = state === 'asleep';
    debt = advanceDebtMinutes(debt, elapsed, asleep);
    phaseDebt = advanceDebtMinutes(phaseDebt, elapsed, asleep, penalty);
    while (nextRest < restEvents.length && localMinute(restEvents[nextRest]) <= end) {
      const rest = restEvents[nextRest++];
      recordRestTo(localMinute(rest), asleep);
      if (rest.kind === K.REST_START) {
        snap.awakeRest ??= { activeIds: [], confirmedSeconds: 0 };
        snap.awakeRest.activeIds.push(rest.id);
      } else if (snap.awakeRest) {
        snap.awakeRest.activeIds = snap.awakeRest.activeIds.filter((id) => id !== rest.startId);
      }
    }
    recordRestTo(end, asleep);
    if (asleep) {
      snap.fatigue = Math.max(0, snap.fatigue - 0.002 * elapsed);
    } else {
      const startSecond = Math.round((cursor - snap.t) * 60);
      const endSecond = Math.round((end - snap.t) * 60);
      const dose = elapsed === 1 ? movement.dose : movement.perSecond.slice(startSecond, endSecond)
        .reduce((sum, value) => sum + value, 0) / 60;
      snap.fatigue = Math.min(1, snap.fatigue + 0.0001 * elapsed + 0.0015 * dose);
    }
    cursor = end;
  }
  for (const f of events) {
    if (f.kind !== K.SLEEP && f.kind !== K.WAKE) continue;
    const next = f.kind === K.SLEEP ? 'asleep' : 'awake';
    if (next === state) continue;
    accrue(localMinute(f));
    state = next;
    confirmedAt = cursor;
  }
  accrue(to);
  snap.sleep = { state, confirmedAt, debt };
  snap.body.sleepPhase.S = phaseDebt;
}

function advanceLocal(state, events) {
  for (const f of events) {
    const at = localMinute(f);
    if (f.kind === K.SLEEP) state = localSleep(state, at);
    else if (f.kind === K.WAKE) state = localWake(state, at, f.id);
    else state = localApply(state, { ...f, at });
  }
  return state;
}

function precisionGap(fact) {
  if (!fact.second || isRestFact(fact.kind) || fact.kind === K.ACT || fact.kind === K.POSE || localObservationKinds.has(fact.kind)) return [];
  return [{
    id: fact.id,
    note: fact.kind === K.SLEEP || fact.kind === K.WAKE
      ? '睡醒事件保留发生秒，睡眠债/神经/内分泌按同一份切段消费；活动疲劳仍按分钟近似'
      : digestiveLedgerKinds.has(fact.kind) || minuteBoundaryKinds.has(fact.kind) || fact.kind === K.REQUEST
        ? `发生时刻 ${fact.hhmm ?? fact.at} 的非整秒 ${fact.second}s 到首个分钟边界结算，流率仍为分钟近似`
        : `发生时刻 ${fact.hhmm ?? fact.at} 的非整秒 ${fact.second}s 按分钟取整，这是本模拟缺口`,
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
  Object.defineProperty(snap.factIds, copy.id, { value: canon, enumerable: true });
  snap.gaps.push(...precisionGap(fact));
  return true;
}

// ---------------------------------------------------------------------------
// 第 12 步：七个系统在同一份快照里按各自粒度推进（只读验证，不制造新事实）。
// 循环与呼吸按秒；体温与睡眠相位按分钟；免疫按小时；适应按天。
// 外观每 15 分钟读取热、神经和睡眠读数。
// ---------------------------------------------------------------------------
// 屋里的温度不再按场景段写死：由室外气温（真实样本或合成常态）推室内，逐分钟取。
// 环境温度只走这一条线，别的系统读的是体温结果。

function initialBody() {
  return {
    circulation: circSim({ until: 0 }).state,
    respiration: respSim({ duration: 0 }).state,
    renin: 0,
    transferredBuffer: 0,
    thermal: {
      t: 0,
      core: THERM.T_CORE0 * THERM.C_CORE,
      skin: THERM.T_SKIN0 * THERM.C_SKIN,
      waterBody: 0,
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
    sensation: null,
    lastTrainingDose: 0,
    // 损伤按部位分项。早先只有一份、字段名叫 ankle，是只跑脚踝那个年代留下的名字；
    // 现在改成映射，键是部位（ankle/thigh/calf/shoulder），默认仍只有脚踝一份，
    // 没受伤时各部位 bearingCap 都是 1、合并后仍是 1，行为与改前一致。
    // 四个部位都先建好空槽位。受伤事实可以带 part 指定部位（不带就是 ankle），
    // 槽位不存在会在 advanceInjury(undefined, …) 里炸——CodeBuddy 验收时踩到过这个。
    injuries: Object.fromEntries(['ankle', 'thigh', 'calf', 'shoulder'].map((part) => [part, {
      injuryId: null, pain: 0, load: 0, repairSpeed: 1, repair: 1,
      bearingCap: 1, distance: 0, spent: 0, charged: [], log: [] }])),
    adaptation: { age: 1, adaptation: 0, fatigue: 0, reserve: 0.8, trainedToday: false, seen: [], log: [] },
    sensory: { appearance: null, local: localInitial() },
    endocrine: endocrineInitial({ pancreatic: false }),
    neural: neuralInitial(),
    reproductive: reproductiveInitial(0, -1),
    readouts: {},
  };
}

function advancePose(pose, facts, fromSec, toSec) {
  const atSecond = (f) => 60 * f.at + (f.second ?? 0);
  const events = facts.filter((f) => f.kind === K.POSE && atSecond(f) > fromSec && atSecond(f) <= toSec)
    .sort(byOccurrence);
  const rising = new Set();
  const posture = new Map();
  let cursor = 0;
  for (let sec = fromSec + 1; sec <= toSec; sec++) {
    while (cursor < events.length && atSecond(events[cursor]) === sec) {
      const f = events[cursor++];
      const standing = f.phase === '起身';
      if (standing && !pose.standing) rising.add(sec);
      pose.standing = standing;
      pose.changedAt = sec / 60;
      pose.changed = { phase: f.phase, at: sec / 60, posture: f.posture };
    }
    posture.set(sec, pose.standing ? '站' : '静坐');
  }
  return { rising, posture };
}

// 一份睡醒切段规则：区间 [t-1, t) 内若有睡醒切换，按发生秒把这一分钟切成「睡段 / 醒段」。
// 睡眠债、神经张力、内分泌消费同一份返回值（settleTo 每建成一次）。
// 秒的归属按区间算：醒转发生在第 40.0 秒，则 [39,40) 仍睡、[40,60) 醒，即 40 s 睡 + 20 s 醒。
// 整分钟边界的睡醒沿用原口径：整段按事件后的状态（分钟界面不再按秒切）；
// 睡眠债仍按区间终点结算，这个界面上的相位差是既有口径，不在本单改动范围。
function sleepSegmentsOf(localEvents, asleepAtStart, asleepAtEnd) {
  const cuts = [];
  let probe = asleepAtStart;
  for (const f of [...localEvents].sort((a, b) => localMinute(a) - localMinute(b))) {
    if (f.kind !== K.SLEEP && f.kind !== K.WAKE) continue;
    if ((f.second ?? 0) === 0) continue; // 分钟界面的睡醒沿用整分钟口径
    const sec = Math.round((localMinute(f) % 1) * 60);
    const next = f.kind === K.SLEEP;
    if (next === probe || sec <= 0 || sec >= 60) continue;
    cuts.push({ sec, asleep: next });
    probe = next;
  }
  const segments = [];
  if (cuts.length === 0) {
    segments.push({ seconds: 60, asleep: asleepAtEnd });
  } else {
    let state = asleepAtStart;
    let from = 0;
    for (const cut of cuts) {
      if (cut.sec > from) segments.push({ seconds: cut.sec - from, asleep: state });
      state = cut.asleep;
      from = cut.sec;
    }
    if (from < 60) segments.push({ seconds: 60 - from, asleep: state });
  }
  const asleepSeconds = segments.reduce((n, s) => n + (s.asleep ? s.seconds : 0), 0);
  return { segments, asleepSeconds, awakeSeconds: 60 - asleepSeconds };
}

// 神经按发生秒消费本分钟：睡醒用同一份切段，活动起止落在各自秒上，其余输入本分钟保持。
function neuralSegmentsOf(movement, sleepSegments, baseInput) {
  const asleep = new Array(60);
  let i = 0;
  for (const seg of sleepSegments.segments) {
    for (let k = 0; k < seg.seconds; k++) asleep[i++] = seg.asleep;
  }
  assert.equal(i, 60, '睡醒切段须合计 60 整秒');
  const segments = [];
  i = 0;
  while (i < 60) {
    const a = asleep[i], e = movement.perSecond[i];
    let j = i + 1;
    while (j < 60 && asleep[j] === a && movement.perSecond[j] === e) j++;
    const act = Math.min(1, e / 2);
    segments.push({ seconds: j - i, input: { ...baseInput, asleep: a, stress: act * 0.6, motorCommand: act } });
    i = j;
  }
  return segments;
}

// 内分泌的递推步长是一分钟：本分钟若有睡醒分段，只把与睡醒相关的褪黑素目标按各段实际秒数
// 加权推进（不再把整分钟一律算成醒或睡）；其他激素不读 asleep，仍按各自的一分钟步走一次。
// 目标值从内分泌自己的两次一分钟求值反解，不在这里另写常数；整分钟场景与改动前逐位相同。
function advanceEndocrineWithSleepSegments(endocrine, input, sleepSegments) {
  const { segments, asleepSeconds } = sleepSegments;
  if (asleepSeconds === 0 || asleepSeconds === 60) {
    return endocrineAdvance(endocrine, { ...input, asleep: asleepSeconds === 60 });
  }
  const awakeProbe = endocrineAdvance(endocrine, { ...input, asleep: false });
  const asleepProbe = endocrineAdvance(endocrine, { ...input, asleep: true });
  const rate = Math.log(2) / ENDO.HL.melatonin;
  const x0 = endocrine.melatonin;
  const targetAwake = x0 + (awakeProbe.melatonin - x0) / rate;
  const targetAsleep = x0 + (asleepProbe.melatonin - x0) / rate;
  const next = endocrineAdvance(endocrine, { ...input, asleep: segments.at(-1).asleep });
  let melatonin = x0;
  for (const seg of segments) {
    const target = seg.asleep ? targetAsleep : targetAwake;
    melatonin += (target - melatonin) * rate * (seg.seconds / 60);
  }
  next.melatonin = melatonin;
  return next;
}

// ---------------------------------------------------------------------------
// 查体读数：红/白/血小板与收缩舒张压都从同一刻身体状态算出来，不写死成读数。
// 每一项都在注释里写清「谁影响谁、为什么、量级从哪来」；上游变，读数必须跟着变。
// ---------------------------------------------------------------------------
// 红系：来源量取循环同刻行的 hct 与总全血容积。脚本里没有 totalBloodMl 这个字段，
// 循环账里的 bv 就是总全血容积（mL，PV+RCV/中心+外周守恒），故取 lastCirc.bv。
// 红细胞是渗透压计：血浆渗透压升高时细胞皱缩、MCV 下降；肾账 cellVolumeRatio
// = 细胞内水 / 基线细胞内水，这里把「细胞水比例」当「细胞体积比例」用，是一阶近似，
// 缺数时退回 1（正常体积）。90 fL 只是 ratio=1 时的常态基线，不是写死的读数。
function adaptiveRedReadout({ hct, totalBloodMl, cellVolumeRatio }) {
  if (!Number.isFinite(hct) || !(hct > 0) || !Number.isFinite(totalBloodMl) || !(totalBloodMl > 0)) {
    return { mcvFl: null, rbcPerL: null, hemoglobinGL: null };
  }
  const ratio = Number.isFinite(cellVolumeRatio) && cellVolumeRatio > 0 ? cellVolumeRatio : 1;
  const mcvFl = 90 * ratio;
  const redCellVolumeMl = hct * totalBloodMl;
  // 1 fL = 1e-12 mL：redCellVolumeMl/mcvFl*1e12 是红细胞【个数】；
  // 除以 totalBloodMl 得到 个/mL，再乘 1000 换成临床 RBC 口径 个/L（静息约 5×10¹²/L）。
  // 任务书给的式子停在 个/mL，这里只补这一步单位换算，不改变上游联动。
  const rbcPerL = redCellVolumeMl / mcvFl * 1e12 / totalBloodMl * 1000;
  // 340 g/L 是 MCHC（平均红细胞血红蛋白浓度）常态值。ratio 偏离 1 超过 5% 视为
  // 脱水/稀释：细胞内水少了血红蛋白被浓缩，按 1+0.15×(ratio−1) 微调、上下限 0.9–1.1。
  // 这是经验修正，不是实测标定；ratio=1 时逐位回到 340。
  const mchc = Math.abs(ratio - 1) > 0.05
    ? 340 * clamp(1 + 0.15 * (ratio - 1), 0.9, 1.1) : 340;
  const hemoglobinGL = redCellVolumeMl * mchc / totalBloodMl;
  return { mcvFl, rbcPerL, hemoglobinGL };
}

// 白系：方向性模型，不是感染分型。细菌感染（病程 course）抬白细胞，
// 应激（皮质醇高于常态 340 nmol/L）也抬白细胞；0.6/0.4 是两条驱动的权重，
// 4+6 把上限设在 10×10⁹/L。皮质醇取内分泌同刻读数，病程取免疫同刻状态。
function adaptiveWbcPerL(course, cortisol) {
  const c = clamp(Number.isFinite(course) ? course : 0, 0, 1);
  const stress = clamp(((Number.isFinite(cortisol) ? cortisol : 340) - 340) / 200, 0, 1);
  return 4.0e9 + 6.0e9 * clamp(0.6 * c + 0.4 * stress, 0, 1);
}

// 血小板：急性期反应是先降后升；这里只取「病程高峰轻度下降」这一段，
// 满病程降 8%（250→230×10⁹/L），是简化，不是炎症分型或实测标定。
function adaptivePltPerL(course) {
  const c = clamp(Number.isFinite(course) ? course : 0, 0, 1);
  return 250e9 * (1 - 0.08 * c);
}

// 收缩/舒张压：走 sim-body-circulation.mjs 已有的 Windkessel 出口
// estimateArterialPressure({ sv, hr, tpr, map, arterialComplianceMlPerMmHg,
//   ejectionFraction, ejectionDurationSec })，只加读数不改任何循环状态。
// 顺应性：交感兴奋（b.neural.sym，静息基线 0.3）→血管张力升高→有效顺应性下降→脉压变宽；
// 基线取 1.0 mL/mmHg：成人主动脉顺应性的文献区间是 1.0–2.0，取 1.0 是因为 1.5 时静息脉压只有
// 30 mmHg（108/78），比临床常见的 40–50 低一截；1.0 时同一组量给出 116.5/71.4、脉压 45，
// 落在正常区间中段。1−0.25×sym 超额、限幅 0.6–1.1。
// 射血时长：心率越快射血期越短，按 sqrt(70/hr) 缩放（0.30 s 为 hr=70 的基线），是近似。
function adaptivePressure(row, sym) {
  if (!row || !Number.isFinite(sym)) return null;
  const sympatheticExcess = clamp((sym - 0.3) / 0.7, 0, 1);
  const compliance = 1.0 * clamp(1 - 0.25 * sympatheticExcess, 0.6, 1.1);
  const ejectionTime = 0.30 * Math.sqrt(70 / row.hr);
  return estimateArterialPressure({
    sv: row.sv, hr: row.hr, tpr: row.tpr, map: row.map,
    arterialComplianceMlPerMmHg: compliance,
    ejectionDurationSec: ejectionTime,
  });
}

function stepBody(snap, t, movement, poseFlow, openingWater, immune, cycle, connectAdaptation, opts, neuralTiming) {
  const b = snap.body;
  const intensity = movement.dose;
  const act = Math.min(1, intensity / 2);
  // Read the completed-motion fatigue state; no second fatigue balance.
  const exertionFeedback = clamp(snap.fatigue, 0, 1);
  const effortAt = (sec) => movement.perSecond[sec - (t - 1) * 60 - 1];

  // 循环：本分钟 60 秒，姿势与活动由已结算的实际量决定
  const volumeScale = opts.connectVolume === false ? 1
    : clamp(1 + 0.30 * (openingWater / RENAL_START.water - 1), 0.72, 1.12);
  // 体温与交感张力只能给上一分钟末的值：血糖、循环先算，呼吸与体温后算，这是同一分钟内的先后。
  const prevCoreTemp = b.thermal ? b.thermal.core / THERM.C_CORE : null;
  const prevSympathetic = b.neural ? b.neural.sym : null;
  // 消化活跃度 0–1：胃里还有多少东西（满 600 g 封顶）。餐后内脏充血与吸收加快都读这一个信号，
  // 这样「吃得多→内脏血流高→吸收快」是一条链，不会被餐前走路抽走的血搅进来。
  const visceraLoad = () => visceraLoadOf(snap);
  const circ = circSim({
    from: b.circulation, until: t * 60, standAtSecond: (sec) => poseFlow.rising.has(sec), dayMode: true, volumeScale,
    activityOf: (sec) => clamp(effortAt(sec) / 2, 0, 1),
    postureOf: (sec) => effortAt(sec) > 0 ? '走动' : poseFlow.posture.get(sec),
    coreTempOf: opts.connectThermalToCirc === false || prevCoreTemp == null ? null : () => prevCoreTemp,
    sympatheticOf: opts.connectSympatheticToCirc === false || prevSympathetic == null ? null : () => prevSympathetic,
    // 免疫→循环：发烧心率升、外周阻力降。用本分钟已推进的病程强度（:886 设的 b.immune）；
    // 首分钟还没设时按 0 给。缺省不接。
    immuneOf: opts.connectImmuneToCirc === false ? null : () => b.immune?.course ?? 0,
    // 消化→循环：胃里还有东西 = 正在消化，内脏血流餐后充血。按胃内容量折算 0–1（满 600 g 封顶）。
    digestiveOf: opts.connectDigestionToCirc === false ? null : visceraLoad,
  });
  b.circulation = circ.state;

  // 呼吸：同一分钟的循环流水作联验输入
  const circMap = new Map(circ.rows.map((r) => [r.t, r]));
  const renalBufferDelta = snap.fluid.sources.buffer - b.transferredBuffer;
  assert.ok(renalBufferDelta >= -1e-9, '肾补碱移交游标不得回退');
  const resp = respSim({
    from: b.respiration, duration: t * 60, circulationOf: (sec) => circMap.get(sec),
    activityOf: (sec) => clamp(effortAt(sec) / 2, 0, 1),
    renalBufferDelta: opts.connectAcid === false ? 0 : Math.max(0, renalBufferDelta),
    renalCursor: opts.connectAcid === false || renalBufferDelta <= 0 ? null : snap.fluid.sources.buffer,
    renalVentilation: true,
  });
  b.respiration = resp.state;
  if (opts.connectAcid !== false) b.transferredBuffer = snap.fluid.sources.buffer;
  b.lastResp = resp.rows[resp.rows.length - 1];

  // 体温：日尺度分支（1 步 = 1 分钟，稳态趋近），环境温度按这一刻的室内实测/推算取
  // 在室外时体温面对的是真实气温，不是推算出来的室内温度；
    // 由调用方用 opts.outdoorAtMinute(t) 声明"这一刻人在外面"，不传就是一直在室内。
    const outdoors = typeof opts.outdoorAtMinute === 'function' && opts.outdoorAtMinute(t);
    const env = outdoors
      ? outdoorAtMinute(t, { t0: T0, samples: OUTDOOR_SAMPLES }).temp
      : envAtMinute(t, { t0: T0, samples: OUTDOOR_SAMPLES });
  const therm = thermSim({
    from: b.thermal, dayMode: true,
    phases: [{ from: t, to: t, env, effort: act, clothing: clothingAtMinute(t, T0),
      coreTarget: (immune?.tempTarget ?? THERM.T_CORE0) + (cycle?.bbtShift ?? 0),
      sweatWaterAvailable: snap.fluid.available.water }],
    // 皮肤血流→散热：用上一分钟的倍率，缺省不接时行为与改动前一致。
    skinFlowOf: opts.connectSkinFlow === false ? null : () => (snap.body.perfusion?.skin ?? 1),
  });
  b.thermal = therm.state;
  const thermalRow = therm.rows.at(-1);

  // 器官灌注倍率：以第一分钟的实测血流为基线，供下一分钟消化吸收与皮肤散热用。
  // 存比值不存绝对值，换场景也不会把基线带错。慢变量用上一分钟，和 coreTempOf 同一口径。
  const lastCircRow = circ.rows.at(-1);
  if (lastCircRow && lastCircRow.skinFlow > 0 && lastCircRow.visceraFlow > 0) {
    if (!snap.body.perfusionBase) {
      snap.body.perfusionBase = { skin: lastCircRow.skinFlow, viscera: lastCircRow.visceraFlow };
    }
    snap.body.perfusion = {
      skin: lastCircRow.skinFlow / snap.body.perfusionBase.skin,
      viscera: lastCircRow.visceraFlow / snap.body.perfusionBase.viscera,
    };
  }

  // 日界结算本日已完成剂量的增量，随后窗口才消费新能力。
  if (t % 1440 === 0) {
    const events = [];
    if (connectAdaptation) {
      const dailyDose = snap.activity.minutes - b.lastTrainingDose;
      events.push({ type: 'train', id: `train-${t}`, dose: dailyDose / 60 });
    }
    events.push({ type: 'tick', days: 1 });
    b.adaptation = adaptRun(b.adaptation, events);
    b.lastTrainingDose = snap.activity.minutes;
  }
  // 外观：每 15 分钟投影一次，读体温/交感/汗余额
  if (t % 15 === 0) {
    const app = appearanceRun({
      sympathetic_tone: b.neural.sym,
      core_temperature: b.thermal.core / THERM.C_CORE,
      skin_sweat: b.thermal.waterSkin, // 读真实皮肤水余额
      eye_redness: Math.max(0, Math.min(100, 30 + 70 * b.sleepPhase.S)), // 读睡眠债
    }, { minutes: 15 });
    b.sensory.appearance = app.rows[app.rows.length - 1];
  }

  const lastCirc = circ.rows[circ.rows.length - 1];
  const lastResp = resp.rows[resp.rows.length - 1];
  if (opts.connectVolume !== false) {
    for (const row of circ.rows) b.renin = advanceRenin(b.renin, row.renalPerfusion, 1 / 60);
  }
  if (t % 60 === 0) {
    // 循环→泌尿：动脉血 pH 读数（慢变量），每小时喂给肾账
    snap.fluid = renalApply(snap.fluid, { id: `bloodph-${t}`, kind: 'bloodPh', ph: lastResp.pH });
    // 肾账里的待处理固定酸按小时结算。新缓冲在下一分钟交给呼吸一次。
    const acid = Math.min(snap.fluid.available.acid, 0.05 * clamp((7.45 - snap.fluid.compensationPh) / 0.1, 0, 1));
    if (acid > 0) {
      snap.fluid = renalApply(snap.fluid, { id: `netacid-${t}`, kind: 'netAcid', acid, newBuffer: acid });
    }
  }

  // 神经和激素各消费本分钟一次。产尿等下个窗口才读取新激素状态。
  // 血池按「1 g ↔ 1 mmol/L」进读数和激素：规格第八节定空腹 5 g / 5.0 mmol/L，
  // 等于把葡萄糖分布体积取在 5.6 L（180 g/mol × 5.6 L）。这是【设计】换算，不是临床值。
  const glucose = snap.energy.circulation.glucosePool;
  const concentration = snap.fluid.available.salt / Math.max(1, snap.fluid.available.water);
  const osmolality = clamp(290 * concentration / (RENAL_START.salt / RENAL_START.water), 280, 320);
  const activityStress = act * 0.6;
  const stress = clamp(activityStress + exertionFeedback * 0.4, 0, 1);
  const hour = (t / 60) % 24;
  // 血糖也进这里：低血糖是 HPA 轴的强刺激，靠它把皮质醇抬起来。
  // 胰岛素/胰高血糖素仍由血糖环自己算（见 sim-body-endocrine.mjs:122 的 if），不受这条影响。
  // 生殖按天推进：挪到神经之前，好让血清素波动在同一分钟就进神经。
  if (t % 1440 === 0) b.reproductive = reproductiveAdvance(b.reproductive, t * 60000, {});
  const rp = reproductiveReadouts(b.reproductive);
  // 低血糖强度 0–1：血池克数按 1 g ↔ 1 mmol/L 换算（同 sim-body-glucose.mjs 的量纲说明），
  // 3.9 以下开始有反应，0.9 mmol/L 的落差走满。
  const hypoglycemia = clamp((3.9 - glucose) / 0.9, 0, 1);
  const input = {
    stress, osmolality, renin: b.renin, hour, glucose,
    proteinInflux: b.gut ? b.gut.proteinInflux : 0,
    fatInflux: b.gut ? b.gut.fatInflux : 0,
  };
  b.endocrine = advanceEndocrineWithSleepSegments(b.endocrine, input, neuralTiming.sleepSegments);
  const baseNeuralInput = {
    exertionFeedback: opts.connectExertion === false ? null : exertionFeedback,
    hr: lastCirc.hr, spo2: lastResp.spo2, glucose,
    brainSupply: lastCirc.brainFlow / 735 * (lastResp.spo2 / 98),
    osmolality, bladderWater: snap.fluid.bladder.water,
    hunger: b.gut?.hunger,
    coreTemp: b.thermal.core / THERM.C_CORE,
    sleepDebt: b.sleepPhase.S,
    gutAfferent: b.gut ? b.gut.vagalAfferent : 0,
    // 悬着的两个信号：低血糖只推交感、血清素波动只压清醒基线，取值范围都是 0–1。
    hypoglycemia: opts.connectHypoglycemia === false ? null : hypoglycemia,
    serotoninDip: opts.connectSerotoninDip === false ? null : rp.serotoninDip,
    // 发烧时那种说不清的难受与嗜睡：只压觉醒度，交感那条早已由免疫→循环承担。
    immuneCourse: opts.connectImmuneToNeural === false ? null : (b.immune?.course ?? 0),
  };
  b.neural = neuralAdvanceSegments(b.neural, neuralSegmentsOf(movement,
    neuralTiming.sleepSegments, baseNeuralInput));
  const er = endocrineReadouts(b.endocrine);
  const nr = neuralReadouts(b.neural);

  // 查体：同一分钟的三条上游都在这里汇进读数。红系读循环同刻行 + 肾账细胞体积比；
  // 白系/血小板读本分钟免疫病程 + 皮质醇；收缩舒张压读循环同刻行 + 本分钟交感张力。
  const adaptiveRed = adaptiveRedReadout({
    hct: lastCirc.hct,
    totalBloodMl: lastCirc.bv, // 无 totalBloodMl 字段，取循环同刻 bv（总全血容积 mL）
    cellVolumeRatio: snap.fluid ? renalCellVolume(snap.fluid) : null,
  });
  const adaptivePressureNow = adaptivePressure(lastCirc, b.neural.sym);
  const adaptiveCourse = b.immune?.course ?? 0;

  // 化验库存推进：肌酐/BUN 各自走「生成 → 按 TBW 分布 → 按当刻清除率移除」。
  // TBW 取肾账可用水（L）；灌注取循环同刻行（相对倍率，非临床 GFR）；
  // 尿素前体累计只取肝账 totals.precursorN，不复制一份氮账；任一上游缺失则本拍读数 null。
  const labTbwL = LAB_TBW_L;
  const labUreaGenGN = Number.isFinite(snap.liver?.totals?.precursorN) ? snap.liver.totals.precursorN : null;
  const labMetNext = renalMetAdvance(b.metabolites, {
    tbwL: labTbwL, renalPerfusion: lastCirc?.renalPerfusion, cumulativeUreaGenerationGN: labUreaGenGN,
  });
  if (labMetNext) b.metabolites = labMetNext;
  const labMet = labMetNext ? renalMetRead(b.metabolites, { tbwL: labTbwL }) : null;
  // 血脂读消化账当刻 fatInflux 与既有脂肪池；肝酶读既有肝能量储备（应激代理，非肝损伤）。
  const labLipids = labLipidReadouts({
    fatInfluxGPerMin: snap.body.gut?.fatInflux,
    fatStoreG: snap.energy?.reserve?.fatStore,
    energyReserveKcal: snap.liver?.state?.energyReserve,
  });

  b.readouts = {
    cytokineAppetiteSuppress: +(b.immune.course * 50).toFixed(2), // 91：免疫→消化，pg/mL 量级
    hr: lastCirc.hr,
    map: lastCirc.map,
    hematocritFraction: lastCirc.hct, // Hct 直读，不在这里重算
    // 红系三项：MCV 随细胞体积比变，RBC/Hb 从 Hct×BV 与 MCHC 算，都不是写死的常数。
    mcvFl: adaptiveRed.mcvFl,
    rbcPerL: adaptiveRed.rbcPerL,
    hemoglobinGL: adaptiveRed.hemoglobinGL,
    // 白系/血小板：病程与皮质醇驱动的方向性模型，感染前后读数必须不同。
    wbcPerL: adaptiveWbcPerL(adaptiveCourse, er.cortisol),
    pltPerL: adaptivePltPerL(adaptiveCourse),
    // 收缩/舒张压：Windkessel 合成读数，取不到写 null；平均压仍是上面那个 map，不被估算改写。
    sbp: adaptivePressureNow ? adaptivePressureNow.sbp : null,
    dbp: adaptivePressureNow ? adaptivePressureNow.dbp : null,
    renalPerfusion: lastCirc.renalPerfusion, renin: b.renin, aldosterone: er.aldosterone,
    brainFlow: lastCirc.brainFlow,
    spo2: lastResp.spo2,
    paCO2: lastResp.paco2,
    // 呼吸频率直接复用当刻呼吸流水的 freq（次/分），不在这里另算一条口径。
    respRate: lastResp.freq,
    tidal: resp.state.tidal,
    coreTemp: b.thermal.core / THERM.C_CORE,
    skinTemp: b.thermal.skin / THERM.C_SKIN,
    sleepDebt: b.sleepPhase.S,
    immuneCourse: b.immune.course,
    adaptation: b.adaptation.adaptation, exertionFeedback,
    // 细胞内外水：细胞体积比 1 = 正常，<1 皱缩（失水/高渗），>1 肿胀（低渗）。只出读数，暂不接下游。
    cellVolume: snap.fluid ? renalCellVolume(snap.fluid) : null,
    interstitialWater: snap.fluid?.cells?.interstitial ?? null,
    intracellularWater: snap.fluid?.cells?.intracellular ?? null,
    ...localRead(b.sensory.local, t, { phase: rp.phase }),
    pallor: b.sensory.appearance ? b.sensory.appearance.pallor : null,
    bloodPh: snap.fluid.compensationPh,
    // 已确认排尿量直接读肾账外排累计（既有 mL）。不含溢漏、产尿与膀胱库存，也不在这里扣账。
    voidedMl: snap.fluid.external.void.water,
    // 肾性葡萄糖累计丢失只从唯一已结算的葡萄糖账取（totals.excretion，g）。
    // 这是账本累计质量，不是与某次排尿关联的样本读数：不折算浓度、不按膀胱量估、不再次扣糖。
    // 旧快照缺这笔时留 null（明确未知），不伪造 0。
    renalGlucoseLossG: Number.isFinite(snap.energy.totals.excretion) ? snap.energy.totals.excretion : null,
    glucose,
    venousPo2: lastResp.venousPo2,
    venousSo2: lastResp.venousSo2,
    insulin: snap.energy.endocrine.insulin,
    glucagon: snap.energy.endocrine.glucagon,
    cortisol: er.cortisol,
    // 甲功三项直读同一刻内分泌状态：保留 HPT 轴的合成刻度，不假定临床标定。
    // tsh 不在 endocrineReadouts 的对外字段里，必须从 b.endocrine 取。
    tsh: b.endocrine.tsh,
    t3: b.endocrine.t3,
    t4: b.endocrine.t4,
    arousal: nr.arousal,
    sleepDebtNeural: nr.sleepDebt,
    perceivedThirst: b.neural.interoception?.thirst ?? null,
    perceivedVoidUrge: b.neural.interoception?.voidUrge ?? null,
    perceivedHunger: b.neural.interoception?.hunger ?? null,
    cycleDay: rp.cycleDay,
    cyclePhase: rp.phase,
    dysmenorrheaPain: rp.dysmenorrheaPain,
    serotoninDip: rp.serotoninDip,
    bbtShift: rp.bbtShift,
    // 化验子系统八项：取不到逐项 null，不填 0、不拿常数冒充算出来的。
    creatinineUmolPerL: labMet ? labMet.creatinineUmolPerL : null,
    bunMmolPerL: labMet ? labMet.bunMmolPerL : null,
    tgMmolPerL: labLipids.tgMmolPerL,
    tcMmolPerL: labLipids.tcMmolPerL,
    ldlMmolPerL: labLipids.ldlMmolPerL,
    hdlMmolPerL: labLipids.hdlMmolPerL,
    altUL: labLipids.altUL,
    astUL: labLipids.astUL,
  };
  b.sensation = senseBody(b.sensation, {
    heat: clamp((b.readouts.coreTemp - 37.2) * 50, 0, 100),
    thirst: b.readouts.perceivedThirst == null ? null : b.readouts.perceivedThirst * 100,
    fatigue: snap.fatigue * 100,
    pain: (() => {
        // 疼的地方最疼：多部位时取最大，不是取平均。
        const hurt = Object.values(b.injuries).filter((part) => part.injuryId);
        return hurt.length ? Math.max(...hurt.map((part) => part.pain * 100)) : null;
      })(),
    hunger: b.readouts.perceivedHunger,
    dyspnea: lastResp.breathlessness,
    // 痛经只推整体不适，不冒充受伤的 pain 通道；缺供血时是 null，原样透出，不补 0。
    dysmenorrheaPain: rp.dysmenorrheaPain,
    // 低血糖的「难受」是独立来源，不冒充饿，也不新增通道。
    hypoglycemia: opts.connectHypoglycemiaToSensation === false ? null : hypoglycemia,
  }, 1);
  if (opts.onBodyFlow) opts.onBodyFlow(t, circ.rows, resp.rows);
  const breathingWater = resp.rows.reduce((sum, row) => sum + row.insensibleWater / 60, 0);
  return { secreted: thermalRow.sec, breathingWater };
}

// 接收先前日界长时状态。保留跨天限制，不把日尺度指数写进克数或体液库存。
function initialSnapshot(history = null) {
  const energy = {
    ...glucoseNewState(),
    totals: { mealIn: 0, liverOut: 0, storage: 0, utilization: 0,
      lipolysis: 0, ffaRelease: 0, glycerolIn: 0 },
  };
  const body = initialBody();
  // 化验库存初值：用**真实总体水** TBW（成人女性约 35 L），不是肾账里那个 10 L 的「可用水」。
  // 分开的理由：10 L 是这套水盐模型为了守恒做的简化池，它不代表尿素/肌酐在体内的分布体积——
  // 真实尿素分布体积≈TBW 42 L（男）/35 L（女），肌酐≈0.5 L/kg。拿 10 L 当分母，清除率会被放大
  // 三倍多，BUN 在护理周里两餐之间就掉到 0.3，那是尺度错、不是生理。这份状态只服务于化验读数，
  // 不进任何既有守恒式，所以换分母不影响别处。
  body.metabolites = renalMetInitial(LAB_TBW_L);
  if (history !== null) {
    assert.ok(Number.isInteger(history.day) && history.day >= 0, '长时状态须来自已完成的日界');
    Object.assign(body.adaptation, { age: history.age, adaptation: history.adaptation, reserve: history.reserve });
    // 老的长时状态只有一份 injury，新的有 injuries 映射，两种都接。
    body.injuries = history.injuries ? clone(history.injuries) : { ankle: clone(history.injury) };
  }
  return {
    t: 0,
    facts: [], // 事实全集（回放按 at 排序使用；seq 保留投递序）
    factIds: {},
    gaps: [],
    digestion: runDigestion({ events: [], until: 0 }).state,
    fluid: renalInitial(),
    energy,
    liver: { state: liverInitial(), totals: liverTotals(), fatEnergyInPerMin: 0 },
    activity: { action: null, intensity: 0, minutes: 0, byAction: {}, climbed: 0 },
    morningResults: {},
    choices: { ledger: emptyChoiceLedger(), results: {}, contact: null },
    fatigue: 0,
    sleep: { state: 'awake', confirmedAt: null, debt: 0.8 },
    pose: { standing: false, changedAt: null, changed: null },
    totals: { sweat: 0, urine: 0, void: 0 },
    body,
    version: 0,
    coverage: {
      integrated: ['消化逐分钟吸收', '肾账体液', '血糖/活动/疲劳', '睡眠确认事实',
        '循环', '呼吸', '运动与体温', '神经/内感受/外观', '时间节律/睡眠相位', '免疫', '生殖与长期适应'],
      notIntegrated: [],
      claim: '九个系统均有代表读数进入同一份离线快照；记录到快照不等于所有下游已接，不宣称全身已联通',
    },
  };
}

// 同一份摄入事实登记胃肠库存，消化流水决定何时离开胃肠。
function digestionEvents(snap) {
  return [...snap.facts].sort(byLedgerOccurrence).flatMap((f) => {
    const event = { id: f.id, t: ledgerMinute(f) };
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

function settleActivity(activity, due, staminaCap, longTermCap) {
  const changes = due.filter((fact) => fact.kind === K.ACT)
    .sort((a, b) => (a.second ?? 0) - (b.second ?? 0));
  let previous = 0;
  let doseSeconds = 0;
  const perSecond = Array(60).fill(0);
  for (const fact of [...changes, { second: 60 }]) {
    const second = fact.second ?? 0;
    assert.ok(Number.isInteger(second) && second >= 0 && (fact.kind ? second < 60 : second === 60));
    const elapsed = second - previous;
    // 免疫耐力上限与长时能力上限是两本独立的账，分开相乘，不与当天疲劳混淆。
    const actual = activity.intensity * staminaCap * clamp(longTermCap, 0, 1);
    perSecond.fill(actual, previous, second);
    doseSeconds += elapsed * actual;
    if (elapsed > 0 && actual > 0) {
      const action = activity.action;
      activity.byAction[action] = (activity.byAction[action] ?? 0) + elapsed / 60;
      if (action === '爬楼') activity.climbed += elapsed * actual / 4;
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
  return { dose, perSecond };
}

// 分钟步进：先发生序取事实，再走各子系统流量，每一步守恒由各子系统自身断言。
function settleTo(snap, target, opts = {}) {
  while (snap.t < target) {
    if (opts.shouldAbort && opts.shouldAbort(snap, snap.t + 1)) return false;
    const t = snap.t + 1;
    const due = snap.facts.filter((f) => effectMinute(f) === t).sort(byOccurrence);
    const openingWater = snap.fluid.available.water;
    const immune = opts.connectIllness === false ? null : snap.body.immune;
    const cycle = opts.connectCycle === false ? null : snap.body.reproductive;
    const connectAdaptation = opts.connectAdaptation !== false;

    // 1) 真实逐分钟消化吸收（复用 sim-body-digestion.run）
    const devents = digestionEvents(snap);
    const cursor = devents.findIndex((e) => e.t > snap.t);
    snap.digestion.nextEvent = cursor < 0 ? devents.length : cursor;
    const digest = runDigestion({
      events: devents, from: snap.digestion, until: t,
      drive: () => ({
        sympathetic: Math.max(0, Math.min(1, snap.body.neural.sym)),
        vagal: snap.body.neural.par,
        // 内脏灌注倍率：餐后内脏充血（同一份 visceraLoad），满负荷 +30% 吸收。
        // 不直接拿实测 visceraFlow 做比值——那会把餐前走路抽走的血也算进来，等于把运动对消化的
        // 影响算两遍（交感那条已经压了排空）。
        perfusion: opts.connectVisceralFlow === false ? 1 : 1 + 0.3 * visceraLoadOf(snap),
      }),
    });
    snap.digestion = digest.state;
    const flow = digest.flows[0];
    const drow = digest.rows[digest.rows.length - 1];
    if (drow) {
      snap.body.gut = {
        proteinInflux: flow.absorb.protein,
        fatInflux: flow.absorb.fat,
        vagalAfferent: drow.vagalAfferent,
        hunger: drow.hunger * (immune?.appetite ?? 1),
      };
    }
    assert.ok(flow && flow.t === t, `t=${t} 消化流水缺失`);

    // 2) 外部进餐饮水只从事实记一次（肾账 applyEvent 自带 id 幂等）
    for (const f of due.filter(({ kind }) => digestiveLedgerKinds.has(kind)).sort(byLedgerOccurrence)) {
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
    const adaptCap = connectAdaptation ? intensityCap(snap.body.adaptation) : 1;
    const priorResp = snap.body.lastResp;
    // 下一分钟只消费已完成的供需读数。严重短缺才限制动作，避免把静息供氧当运动上限。
    const oxygenCap = opts.connectMuscleOxygen === false || (priorResp?.muscleDemand ?? 0) <= 75
      ? 1 : clamp(priorResp.muscleDelivery / (0.65 * priorResp.muscleDemand), 0, 1);
    // 一条腿不行整条腿就撑不住：多部位时取最小承重。
  const bearing = Math.min(...Object.values(snap.body.injuries).map((part) => part.bearingCap));
    const physicalCap = Math.min(oxygenCap, bearing, clamp(immune?.staminaCap ?? 1, 0, 1));
    const contact = snap.choices.contact;
    const protection = contact?.unobservedAfterWindow || contact?.settledAt === snap.t ? contact : null;
    const confirmed = due.some((fact) => fact.kind === K.ACT);
    const decisions = [];
    let voluntary = null;
    for (const fact of due.filter((event) => event.kind === K.REQUEST)) {
      assert.ok(Number.isFinite(fact.intensity) && fact.intensity >= 0 && fact.intensity <= 2);
      const context = fact.context ?? {};
      const unsupported = fact.action !== '走路' && fact.action !== '爬楼';
      const busy = confirmed || snap.activity.intensity > 0 || voluntary !== null || unsupported;
      const requested = fact.intensity / 2;
      const thermalCap = heatCapacity(snap.body.thermal.core / THERM.C_CORE);
      const capacity = busy ? 0 : requested * physicalCap * adaptCap * thermalCap;
      const decision = chooseAction({
        request: { id: fact.id, requested },
        constraints: {
          intensityCap: capacity,
          // Fatigue defines a physical cap. The choice module then only uses
          // uncertainty from the corresponding sensation, not its level again.
          staminaCap: capacity * (1 - snap.fatigue),
          ...(Object.values(snap.body.injuries).some((part) => part.injuryId) && { bearingCap: requested * bearing }),
          blocked: protection?.blocked,
        },
        sensations: Object.fromEntries(Object.entries(snap.body.sensation?.sensations ?? {})
          .filter(([, value]) => !value.unknown && value.level >= 8)),
        malaise: snap.body.sensation?.malaise.level >= 10 ? snap.body.sensation.malaise : null,
        context: { canWait: context.canWait, urgency: context.urgency,
          protectionTriggered: (protection?.withdrawTriggered || protection?.unobservedAfterWindow) === true,
          exposed: protection?.exposed },
      });
      decisions.push(decision);
      if (!busy && decision.allowedIntensity > 0) voluntary = { fact, decision };
    }

    // 请求只借用本分钟的活动结算。确认动作仍使用原入口，体力也只限一次。
    if (voluntary) {
      snap.activity.action = voluntary.fact.action;
      snap.activity.intensity = voluntary.decision.allowedIntensity * 2;
    }
    const movement = settleActivity(snap.activity, due, voluntary ? 1 : physicalCap, voluntary ? 1 : adaptCap);
    if (voluntary) {
      snap.activity.action = null;
      snap.activity.intensity = 0;
    }
    for (const decision of decisions) {
      const actual = voluntary?.decision === decision ? movement.dose / 2 : 0;
      const feedback = recordOutcome({ ...decision, ledger: snap.choices.ledger }, {
        id: decision.requestId, completed: actual > 0, actualIntensity: actual,
      }, { accountCost: false });
      snap.choices.ledger = feedback.ledger;
      Object.defineProperty(snap.choices.results, decision.requestId, {
        value: { ...decision, actualIntensity: actual, status: feedback.lastFeedback.status },
        enumerable: true,
      });
    }
    const { dose: intensity } = movement;
    // 修复只接实际负重剂量，活动已在统一糖量账计费；只推给真的有伤的部位。
    const hurtParts = Object.entries(snap.body.injuries).filter(([, part]) => part.injuryId);
    if (hurtParts.length) {
      const loads = intensity > 0 ? [{ type: 'load', id: `ankle-load-${t}`, amount: intensity / 60 }] : [];
      for (const [name, part] of hurtParts) {
        snap.body.injuries[name] = advanceInjury(part, [...loads, { type: 'tick', dt: 1 / 60 }]);
      }
    }
    // An explicitly linked release closes its contact even if delivered first
    // at the same second. This must not reorder facts from different seconds.
    const heatEvents = due.filter(({ kind }) => kind === K.HEAT_CONTACT || kind === K.HEAT_RELEASE);
    const heatPhase = (f) => Number(f.kind === K.HEAT_RELEASE);
    heatEvents.sort((a, b) => localMinute(a) - localMinute(b) || heatPhase(a) - heatPhase(b) || byOccurrence(a, b));
    for (const fact of heatEvents) {
      if (fact.kind === K.HEAT_CONTACT) {
        assert.ok(Number.isInteger(fact.observedSeconds) && fact.observedSeconds >= 1 && fact.observedSeconds <= 60);
        const blocked = fact.blocked === true;
        const last = thermalRun({ blocked, ticks: fact.observedSeconds }).rows.at(-1);
        snap.choices.contact = { id: fact.id, ...last, blocked, unobservedAfterWindow: last.exposed, settledAt: t };
      } else if (fact.kind === K.HEAT_RELEASE && snap.choices.contact?.id === fact.contactId) {
        snap.choices.contact = { ...snap.choices.contact, exposed: false, unobservedAfterWindow: false, settledAt: null };
      }
    }
    // 本分钟的已发生运动先结算。新伤情从确认后的边界开始限下个窗口。
    const injuries = due.filter((fact) => fact.kind === K.INJURY)
      .map((fact) => ({ type: 'injure', id: fact.id, part: fact.part ?? 'ankle' }));
    for (const injury of injuries) {
      // 受伤事实可以带 part 指定部位，不带就是脚踝（兼容旧事实）。
      snap.body.injuries[injury.part] = advanceInjury(snap.body.injuries[injury.part], [injury]);
    }
    // 肝碳分流使用真实吸收；氮入账只写同一份肾账。
    // 脂肪氧化供能：血糖模型在上一分钟结尾算出的 fatEnergyInPerMin 在这里入肝的独立能量余额；
    // 关掉 connectFatEnergyToLiver 时恒传 0，行为回到改动前。
    const fatEnergyInPerMin = opts.connectFatEnergyToLiver === false ? 0 : (snap.liver.fatEnergyInPerMin ?? 0);
    const split = liverAdvance(snap.liver.state, flow, t, () => clamp(intensity / 2, 0, 1), true, snap.liver.totals,
      { exportGlucose: true, fatEnergyInPerMin });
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
    const urea = fluid.available.ureaNitrogen + fluid.bladder.nitrogen
      + fluid.external.void.nitrogen + fluid.external.overflow.nitrogen; // 膀胱满后漏出的尿同样是尿素氮的出口
    assert.ok(Math.abs(urea - RENAL_START.ureaNitrogen - snap.liver.totals.precursorN) < 1e-7,
      `t=${t} 尿素氮只由肝生成，滤过在同一份肾账转移`);
    assert.ok(Math.abs(fluid.tissue.nitrogen - snap.liver.totals.tissueN) < 1e-7,
      `t=${t} 组织保留氮只交接一次`);

    // 肾产尿同样是内部转移（available → bladder），确认排尿才出体。
    if (snap.fluid.available.water > 20) {
      const fw = Math.min(snap.fluid.available.water * 0.0008, 2);
      const fs = Math.min(snap.fluid.available.salt * 0.0008, 0.2);
      const fn = Math.min(snap.fluid.available.ureaNitrogen * 0.0004, 0.01);
      const hormones = snap.body.endocrine;
      const waterRatio = clamp(0.5 + (hormones.adh - ENDO.BASE.adh) * 0.006, 0.4, 0.9);
      const saltRatio = clamp(0.8 + (hormones.aldosterone - ENDO.BASE.aldosterone) * 0.001, 0.65, 0.97);
      const waterReabsorbed = fw * waterRatio;
      snap.fluid = renalApply(snap.fluid, {
        id: `kidney-${t}`, kind: 'kidney',
        filter: { water: fw, salt: fs, nitrogen: fn },
        reabsorb: { water: waterReabsorbed, salt: fs * saltRatio, nitrogen: fn * 0.5 },
      });
      snap.totals.urine += fw - waterReabsorbed;
    }

    // 4) 糖/能量：复用 glucose.advance，活动实际量进 utilization。
    // 糖异生能力按上一分钟末的皮质醇给：340 是全天场景的常态量级，以它为 1；
    // 低血糖把皮质醇抬到 436 时因子约 1.28，即拆蛋白造糖的能力强两成多。上下限挡住失控。
    const cortisolNow = snap.body.endocrine?.cortisol ?? 340;
    const gluFactor = Math.min(2, Math.max(0.5, cortisolNow / 340));
    const sugar = glucoseAdvance(snap.energy, flow, t, () => intensity, true, true, snap.energy.totals, {
      lactateIn: split.lacToGlc * LIVER.BLOOD_SHARE / LIVER.GLC_C_PER_G,
      aminoIn: split.aaToGlc * LIVER.BLOOD_SHARE / LIVER.GLC_C_PER_G,
      toStorage: split.storeC / LIVER.GLC_C_PER_G,
    }, opts.connectCortisolToGlucose === false ? 1 : gluFactor);
    const receivedC = (sugar.lactateIn + sugar.aminoIn + sugar.directStorage + sugar.storageOverflow)
      * LIVER.GLC_C_PER_G;
    assert.ok(Math.abs(receivedC - split.exportedC) < 1e-9, `t=${t} 肝移出碳当量等于糖池收到`);
    // 脂肪氧化供能接回肝：本分钟算出的每分钟值存进快照，供下一分钟的肝推进（上面第 3 步）消费。
    // 肝推进在本步之前，故这里用上一分钟的值；只差一个边界，不改变碳氮账与行为基线。
    snap.liver.fatEnergyInPerMin = opts.connectFatEnergyToLiver === false ? 0 : (sugar.fatEnergyKcalPerMin ?? 0);

    // 5) 睡眠债与运动疲劳走同一份已确认的睡醒区间。
    const localEvents = localEventsBetween(snap.facts, snap.t, t);
    const asleepAtStart = snap.sleep.state === 'asleep';
    advanceSleepAndRest(snap, localEvents, t, clamp(cycle?.sleepQualityPenalty ?? 0, 0, 1), movement);
    // 睡醒切段只在这里建一次，睡眠债的边沿、神经的逐秒子步、内分泌的褪黑素加权共用。
    const sleepSegments = sleepSegmentsOf(localEvents, asleepAtStart, snap.sleep.state === 'asleep');
    if (opts.onSleepSegments) opts.onSleepSegments(t, sleepSegments);
    const poseFlow = advancePose(snap.pose, snap.facts, snap.t * 60, t * 60);
    snap.body.sensory.local = advanceLocal(snap.body.sensory.local, localEvents);
    // 7) 旧病程先走完本分钟，边界上才登记新发病。下一分钟消费新的病程状态。
        // 免疫受两件事压制：睡不够（睡眠债 0.5 以上开始）与蛋白池不够（1.5 kg 以下开始）。
    // 权重各一半，封顶 1；关掉 connectImmuneRestraint 时退回 0，即改动前的行为。
    const immuneRestraint = opts.connectImmuneRestraint === false ? 0 : clamp(
      0.5 * clamp((snap.body.sleepPhase.S - 0.5) / 1, 0, 1)
      + 0.5 * clamp((1500 - snap.energy.reserve.proteinStore) / 1500, 0, 1),
      0, 1
    );
    snap.body.immune = runIllness(1 / 60, [], snap.body.immune, immuneRestraint);
    const illnessAtBoundary = due.filter((f) => f.kind === K.ILL);
    if (illnessAtBoundary.length) snap.body.immune = runIllness(0, illnessAtBoundary, snap.body.immune);
    const { secreted, breathingWater } = stepBody(snap, t, movement, poseFlow, openingWater, immune, cycle,
      connectAdaptation, opts, { sleepSegments });

    // 汗由热模型定量，体液账只扣一次。蒸发和滴落只消耗体表余额。
    // 汗盐按生理浓度给：汗液 NaCl 约 0.9 g/L，而这本账的盐是抽象量（START.salt 1000 对 10 L 水，
    // 约合 11 单位/克 NaCl），所以一克汗带 0.001 克盐、约合 0.011 单位。原来写 secreted/15
    // （一克汗带 1/15 单位、约合 6 克 NaCl）高了五十倍，护理周里两天就能把盐池抽掉三成，
    // 血浆渗透压跟着降、水往细胞里跑、MCV 一路漂到 113。
    if (secreted > 0) {
      const salt = Math.min(secreted * 0.011, snap.fluid.available.salt);
      snap.fluid = renalApply(snap.fluid, { id: `sweat-${t}`, kind: 'sweat', water: secreted, salt });
      snap.totals.sweat += secreted;
    }

    // 7c) 呼吸不显性失水：从可用体液出体，与体温账蒸发分开记。
    if (breathingWater > 0) {
      snap.fluid = renalApply(snap.fluid, {
        id: `insensible-${t}`, kind: 'insensible', water: breathingWater,
      });
    }

    // 活动窗口是 [t-1, t)，t 是刚结算完的真实分钟边界。
    if (MORNING_CUTS.has(t)) {
      snap.morningResults[t] = {
        climbed: snap.activity.climbed, water: snap.fluid.available.water,
        spent: snap.energy.totals.utilization,
        glucose: snap.energy.circulation.glucosePool, glycogen: snap.energy.reserve.liverGlycogen,
        lactateIn: snap.energy.totals.lactateIn, aminoIn: snap.energy.totals.aminoIn,
      };
    }
    // 7d) 细胞内外水的交换：总水不变，只按渗透压在两格之间挪，每分钟结算一次。
    snap.fluid = renalExchange(snap.fluid, 1);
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
    Object.defineProperty(snap.factIds, f.id, { value: canonFact(f), enumerable: true });
  }
  const ok = settleTo(snap, target, opts);
  return { ok, snapshot: snap };
}

// A checkpoint contains precisely the facts whose effects were consumed.
function findReplayBase(facts, history, firstEffect) {
  return history.filter((h) => {
    if (h.t >= firstEffect) return false;
    const consumed = facts.filter((f) => effectMinute(f) <= h.t);
    const saved = [...h.facts].sort(byOccurrence);
    return consumed.length === saved.length && consumed.every((f, i) => sameFact(f, saved[i]));
  }).sort((a, b) => b.t - a.t)[0];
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
  const firstPendingAt = Math.min(...Array.from(pending.values(), effectMinute));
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
if (import.meta.main && restartFlag === '--day-restart') {
  const saved = JSON.parse(readFileSync(statePath, 'utf8'));
  // 室外样本属于外部输入，重启后要能复原，否则同一份身体换个进程跑出别的温度。
  if (saved.samples) OUTDOOR_SAMPLES = saved.samples;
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

function bodySampler(sampleMinutes) {
  const wanted = new Set(sampleMinutes);
  const rows = [];
  return { rows, onMinute(s, minute) {
    if (!wanted.has(minute)) return;
    const r = s.body.readouts;
    // Keep the lymph response observable after the local load falls to zero.
    const hasLocalIllness = s.facts.some(f =>
      f.kind === K.ILL && f.path === 'local' && effectMinute(f) <= minute);
    rows.push({
      minute, asleep: s.sleep.state === 'asleep', sleepDebt: s.sleep.debt,
      movementDose: s.activity.minutes,
      ...(s.awakeRest && { awakeRest: { confirmedSeconds: s.awakeRest.confirmedSeconds, recoveryRate: null } }),
      systems: {
        神经: { arousal: r.arousal, thirst: r.perceivedThirst },
        内分泌: { insulin: r.insulin, glucagon: r.glucagon, cortisol: r.cortisol },
        循环: { heartRateBpm: r.hr, meanArterialPressureMmHg: r.map },
        呼吸: { spo2: r.spo2, paCO2: r.paCO2 },
        消化: { hunger: s.body.gut.hunger },
        泌尿: { voidUrge: r.perceivedVoidUrge, bladderMl: s.fluid.bladder.water },
        免疫: { course: r.immuneCourse,
          ...(hasLocalIllness && {
            lymphFlow: s.body.immune.lymphFlow,
            lymphNodeSwelling: s.body.immune.lymphNodeSwelling,
          }) },
        运动: { exertion: r.exertionFeedback },
        生殖: { simulatedCycleDay: r.cycleDay, pain: r.dysmenorrheaPain },
      },
      water: { drunkMl: s.fluid.external.drink.water, respiratoryLossMl: s.fluid.external.insensible.water },
      appearance: { eyePuffiness: r.eyePuffiness, wakeFace: r.wakeFace, skinRedness: r.skinRedness },
      localSensation: { handSmoothness: r.handSmoothness, sneezeWetness: r.sneezeWetness, menstrualTightness: r.menstrualTightness },
      minutesApproximation: s.gaps.filter(g => {
        const fact = s.facts.find(f => f.id === g.id);
        return fact && localMinute(fact) <= minute;
      }).length,
    });
  } };
}

// Isolated probes for synthetic scenarios; no checked-in fixture facts are run.
export function sampleSyntheticBody(facts, until, sampleMinutes) {
  const snap = initialSnapshot();
  for (const f of facts) ingest(snap, f);
  const sampler = bodySampler(sampleMinutes);
  settleTo(snap, until, sampler);
  return sampler.rows;
}

export function replaySyntheticBody(facts, until, sampleMinutes, checkpointMinute, lateFacts) {
  assert.ok(lateFacts.every(f => effectMinute(f) <= until), 'late fact has not reached its effective minute');
  const live = initialSnapshot();
  for (const f of facts) ingest(live, f);
  const before = bodySampler(sampleMinutes);
  settleTo(live, checkpointMinute, before);
  const checkpoint = clone(live);
  checkpoint.facts = checkpoint.facts.filter(f => effectMinute(f) <= checkpointMinute);
  settleTo(live, until, before);
  const state = { snapshot: live, history: [checkpoint], public: clone(live), pendingQueue: [] };
  const after = bodySampler(sampleMinutes);
  const result = applyLate(state, lateFacts, after);
  const samples = result.published
    ? [...before.rows.filter(row => row.minute <= checkpointMinute), ...after.rows] : before.rows;
  const changedSampleMinutes = samples.filter((row, i) => stable(row) !== stable(before.rows[i]))
    .map(row => row.minute);
  return {
    samples,
    replay: {
      checkpointMinute,
      status: result.published ? 'published' : result.reason === 'no-checkpoint' ? 'needs_checkpoint' : result.reason,
      previousVersion: result.oldPublic.version,
      version: state.public.version,
      previousSamples: before.rows,
      changedSampleMinutes,
      pendingFactIds: state.pendingQueue.map(f => f.id),
    },
  };
}

// 护理周探针：按护理规程喂事实，连跑多天，按采样分钟给关键读数。
// 只回答「这具身体能不能不出事地过下去」，不产出发布、不参与白天那份验收。
export function careWeekProbe(facts, until, sampleMinutes, options = {}) {
  const snap = initialSnapshot();
  for (const f of facts) ingest(snap, f);
  const wanted = new Set(sampleMinutes);
  const rows = [];
  settleTo(snap, until, { ...options, onMinute(s, minute) {
    if (!wanted.has(minute)) return;
    const r = s.body.readouts;
    rows.push({
      minute,
      asleep: s.sleep.state === 'asleep',
      sleepDebt: s.sleep.debt,
      hr: r.hr, map: r.map, spo2: r.spo2,
      coreTemp: r.coreTemp, skinTemp: r.skinTemp,
      glucose: s.energy.circulation.glucosePool,
      liverGlycogen: s.energy.reserve.liverGlycogen,
      bladder: s.fluid.bladder.water,
      availableWater: s.fluid.available.water,
      hunger: s.body.gut.hunger,
      fatInflux: s.body.gut?.fatInflux ?? null, // 化验 TG 的上游，原样透出
      liverEnergyReserve: s.liver?.state?.energyReserve ?? null, // 化验 ALT/AST 的上游，原样透出
      voidUrge: r.perceivedVoidUrge,
      arousal: r.arousal, cortisol: r.cortisol,
      renin: r.renin, aldosterone: r.aldosterone,
      // 化验八项：新增读数，逐项取 b.readouts，缺数原样 null。
      creatinineUmolPerL: r.creatinineUmolPerL, bunMmolPerL: r.bunMmolPerL,
      tgMmolPerL: r.tgMmolPerL, tcMmolPerL: r.tcMmolPerL,
      ldlMmolPerL: r.ldlMmolPerL, hdlMmolPerL: r.hdlMmolPerL,
      altUL: r.altUL, astUL: r.astUL,
      // 查体单上另外几项：血常规四项与呼吸频率，同样取 b.readouts，缺数原样 null。
      rbcPerL: r.rbcPerL, hemoglobinGL: r.hemoglobinGL, mcvFl: r.mcvFl,
      wbcPerL: r.wbcPerL, pltPerL: r.pltPerL, respRate: r.respRate,
      // 水盐比：细胞体积由血浆渗透压驱动，而渗透压就靠这一比。只看水位看不出「水多盐少」。
      availableSalt: s.fluid?.available?.salt ?? null,
      bladderSalt: s.fluid?.bladder?.salt ?? null,
      giSalt: s.fluid?.gi?.salt ?? null,
      // 盐的去向：入口之外，只有汗、尿、粪、膀胱满溢四条路能带走盐。
      sweatSalt: s.fluid?.external?.sweat?.salt ?? null,
      voidSalt: s.fluid?.external?.void?.salt ?? null,
      defecateSalt: s.fluid?.external?.defecate?.salt ?? null,
      overflowSalt: s.fluid?.external?.overflow?.salt ?? null,
    });
  } });
  return rows;
}

if (import.meta.main) runDayAcceptance();
function runDayAcceptance() {
const [lightLactate, fullLactate] = [0.5, 2].map((intensity) => {
  const snap = initialSnapshot();
  ingest(snap, F('lactate-dose', K.ACT, 0, { phase: '开始', action: '走路', intensity }));
  settleTo(snap, 1);
  return snap.liver.totals.lactateMade;
});
assert.ok(lightLactate > 0 && fullLactate === lightLactate * 4,
  '同样活动时长，乳酸碳按实际强度而不是是否活动进入肝账');
console.log('[运动→肝] 同样持续时间、四倍实做强度，乳酸碳剂量按比例结算。');
const [freshAttempt, tiredAttempt] = [0, 0.6].map((fatigue) => {
  const snap = initialSnapshot();
  ingest(snap, F('fatigue-cap', K.REQUEST, 1, { action: '走路', intensity: 1, context: { canWait: false } }));
  settleTo(snap, 1);
  snap.body.sensation = null;
  snap.fatigue = fatigue;
  settleTo(snap, 2);
  return snap.choices.results['fatigue-cap'];
});
assert.ok(freshAttempt.actualIntensity > 0 && Math.abs(tiredAttempt.actualIntensity / freshAttempt.actualIntensity - 0.4) < 1e-9,
  '同一可供能力下，当天疲劳只压一次实际尝试上限');
const sameSecondContact = [
  F('same-second-heat', K.HEAT_CONTACT, 2, { second: 10, observedSeconds: 10, blocked: true }),
  F('same-second-release', K.HEAT_RELEASE, 2, { second: 10, contactId: 'same-second-heat' }),
];
const [contactChronological, contactOutOfOrder] = [sameSecondContact, sameSecondContact.toReversed()].map((facts) =>
  localDay([...facts, F('after-same-second-release', K.REQUEST, 3, {
    action: '走路', intensity: 1, context: { canWait: false },
  })], 4));
assert.deepEqual(contactChronological.choices, contactOutOfOrder.choices, '绑定同一次触热的脱离不随投递次序丢失');
assert.ok(contactOutOfOrder.activity.minutes > 0);
console.log('[触热因果] 同秒乱序交付不丢失绑定的确认脱离。');

const [normalHeat, moderateHeat, limitHeat] = [
  THERM.T_CORE0, THERM.HEAT_LIMIT - THERM.HEAT_MARGIN / 2, THERM.HEAT_LIMIT,
].map((temperature) => {
  const snap = initialSnapshot();
  ingest(snap, F('heat-limited-attempt', K.REQUEST, 1, { action: '爬楼', intensity: 1, context: { canWait: false } }));
  settleTo(snap, 1);
  snap.body.thermal.core = temperature * THERM.C_CORE;
  snap.body.sensation = null;
  settleTo(snap, 2);
  return snap;
});
assert.ok(normalHeat.activity.climbed > 0 && Math.abs(moderateHeat.activity.climbed / normalHeat.activity.climbed - 0.5) < 1e-9,
  '同一请求的实际位移接受一次当前核心热限幅');
assert.equal(limitHeat.activity.climbed, 0);
assert.equal(limitHeat.activity.minutes, 0);
assert.ok(moderateHeat.energy.totals.utilization < normalHeat.energy.totals.utilization);
ingest(limitHeat, F('after-cooling-attempt', K.REQUEST, 31, {
  action: '爬楼', intensity: 1, context: { canWait: false },
}));
settleTo(limitHeat, 31);
assert.equal(limitHeat.activity.climbed, 0, '等待和散热没有提前爬升');
assert.ok(limitHeat.body.thermal.core / THERM.C_CORE < THERM.HEAT_LIMIT);
settleTo(limitHeat, 32);
assert.ok(limitHeat.activity.climbed > 0, '核心温度降低后同一动作可以重新尝试');
console.log('[热限幅] 和疲劳合成一次，结果进入相同的位移与耗能账。');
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
        perceivedThirst: s.body.readouts.perceivedThirst,
        perceivedVoidUrge: s.body.readouts.perceivedVoidUrge,
        perceivedHunger: s.body.readouts.perceivedHunger,
        sleepPhaseS: s.body.sleepPhase.S,
      });
    }
    if (MILESTONES.includes(t)) {
      const cp = clone(s);
      cp.facts = cp.facts.filter((f) => effectMinute(f) <= t);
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
  + baseSnap.fluid.external.defecate.water + baseSnap.fluid.external.insensible.water
  + baseSnap.fluid.external.overflow.water; // 膀胱满后漏出的水同样是离开身体的出口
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
  // 肌肉糖原分解回血是进项，肌肉摄糖是去处；两项都得算进血池闭合。
  + glucoseTotals.storageOverflow + glucoseTotals.liverOut + (glucoseTotals.muscleUse ?? 0)
  // 脂解出的甘油经肝糖异生进血池，是新增的进项，少这一项血糖来源和去向就闭不上。
  // 蛋白分解不再是外部进项：它是蛋白池 → 血池的内部转移。等式左端（库存侧）加当前 proteinStore，
  // 右端（流量侧）用初始 PROTEIN0 顶上；PROTEIN0 − proteinStore = Σproteolysis，正好补回血池那笔。
  + glucoseTotals.glycerolIn
  - glucoseTotals.storage - (glucoseTotals.musclePick ?? 0) - glucoseTotals.utilization
  // 转脂肪和尿糖这两条也是离开血池的量，等式少一项就闭不上。
  - (glucoseTotals.lipogenesis ?? 0) - (glucoseTotals.excretion ?? 0);
const endGlycogen = GLU.G0 + glucoseTotals.storage + glucoseTotals.directStorage - glucoseTotals.liverOut;
assert.ok(Math.abs(endBlood + GLU.PROTEIN0
  - (baseSnap.energy.circulation.glucosePool + baseSnap.energy.reserve.proteinStore)) < 1e-7,
  '血糖累计来源和去向闭合');
assert.ok(Math.abs(endGlycogen - baseSnap.energy.reserve.liverGlycogen) < 1e-7, '肝糖原累计进出闭合');
// 新增的肾性失糖读数只取上面守恒式里那同一笔累计，不新立第二本账。
assert.equal(baseSnap.body.readouts.renalGlucoseLossG, glucoseTotals.excretion,
  '肾性失糖读数须等于糖碳守恒用的同一笔累计');
// 独立满仓对照隔离储存份额：无餐糖、无糖原释放，溢出进入血中一次。
const fullReserve = glucoseNewState();
fullReserve.reserve.liverGlycogen = GLU.G_MAX;
const fullResult = glucoseAdvance(fullReserve, { t: 1, absorb: { carb: 0 } }, 1,
  () => 0, true, true, { mealIn: 0, liverOut: 0, storage: 0, utilization: 0 },
  { toStorage: 2 });
assert.equal(fullResult.storageOverflow, 2);
assert.equal(fullResult.directStorage, 0);
assert.equal(fullResult.mealIn + fullResult.liverOut, 0);
// 溢出进血那 2 g 之后，血池会越过转脂阈值先分走一点，所以去处要把两条出口一并算上。
// 肌肉糖原进出也归血池：静息无分解，胰岛素若抬头会有一部分被肌肉取走。
assert.equal(fullResult.glucosePool + fullResult.utilization
  + fullResult.lipogenesis + fullResult.excretion
  + fullResult.musclePick - fullResult.muscleUse, GLU.B0 + 2);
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
      checkpoint: findReplayBase(persistedFacts, replay.history, Math.min(...replay.pendingQueue.map(effectMinute))),
      facts: persistedFacts,
      target: replay.snapshot.t,
      version: replay.public.version,
      samples: OUTDOOR_SAMPLES,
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
// 相同滤过底盘，比较激素作用后的真实库存与产尿。
const renalComparison = [false, true].map((high) => {
  const snap = initialSnapshot();
  if (high) Object.assign(snap.body.endocrine, { adh: 40, aldosterone: 240 });
  settleTo(snap, 1);
  renalValidate(snap.fluid);
  return snap.fluid;
});
const [renalLow, renalHigh] = renalComparison;
assert.ok(renalHigh.bladder.water < renalLow.bladder.water);
assert.ok(renalHigh.bladder.salt < renalLow.bladder.salt);
assert.ok(renalHigh.available.water > renalLow.available.water);
assert.ok(renalHigh.available.salt > renalLow.available.salt);
assert.ok(Math.abs(baseSnap.body.thermal.secTotal - baseSnap.fluid.external.sweat.water) < 1e-9);
assert.ok(Math.abs(baseSnap.body.thermal.secTotal - baseSnap.body.thermal.waterSkin
  - baseSnap.body.thermal.evapTotal - baseSnap.body.thermal.dripTotal) < 1e-9);
console.log(`[肾激素下游] 低/高输入的产尿 ${renalLow.bladder.water.toFixed(2)} / ${renalHigh.bladder.water.toFixed(2)} mL，尿盐 ${renalLow.bladder.salt.toFixed(3)} / ${renalHigh.bladder.salt.toFixed(3)}；热分泌与体液汗账一致。`);
// 黄体期供应生殖模型的模拟相位，比较睡眠恢复和核心目标。
// 必须逐天经过第 14 日的 LH 峰确认排卵，黄体期才有 bbtShift；一次性跳到 d21 会丢失排卵确认。
const lutealFixture = () => {
  let s = reproductiveInitial(0, 0);
  for (let d = 0; d <= 20; d++) s = reproductiveAdvance(s, d * 86400000, {});
  assert.ok(s.bbtShift > 0 && s.sleepQualityPenalty > 0, '逐天推进后黄体期才有升温与睡眠惩罚');
  return s;
};
const cycleComparison = [false, true].map((connected) => {
  const snap = initialSnapshot();
  snap.body.reproductive = lutealFixture();
  ingest(snap, F('sleep-cycle', K.SLEEP, 1));
  settleTo(snap, 60, { connectCycle: connected });
  return snap;
});
const [cycleOpen, cycleLinked] = cycleComparison;
assert.ok(cycleLinked.body.sleepPhase.S > cycleOpen.body.sleepPhase.S);
assert.ok(cycleLinked.body.readouts.coreTemp > cycleOpen.body.readouts.coreTemp);
assert.deepEqual(cycleLinked.sleep, cycleOpen.sleep);
// 显式 0 供血的合成夹具下痛经偏高（真实缺供血时为 unknown/null），只作读数，不得驱动动作。
const painFixture = (connected) => {
  const snap = initialSnapshot();
  for (const f of FACTS) ingest(snap, f); // 含爬楼/走路，检验动作不被痛经改写
  snap.body.reproductive = reproductiveAdvance(reproductiveInitial(0, 0), 86400000, { genital_blood_flow: 0 });
  settleTo(snap, 930, { connectCycle: connected });
  return snap;
};
const painOpen = painFixture(false), painLinked = painFixture(true);
assert.ok(painLinked.body.reproductive.dysmenorrheaPain > 50, '显式 0 供血时痛经估算确实偏高');
assert.equal(painLinked.activity.minutes, painOpen.activity.minutes, '痛经估算不得驱动动作');
assert.equal(painLinked.body.immune.staminaCap, painOpen.body.immune.staminaCap, '痛经估算不写免疫耐力上限');
// 三态验收：缺供血时经期痛为 null，只作读数，不入动作/免疫等下游。
const unknownPainFixture = () => {
  const snap = initialSnapshot();
  for (const f of FACTS) ingest(snap, f);
  snap.body.reproductive = reproductiveAdvance(reproductiveInitial(0, 0), 86400000, {});
  settleTo(snap, 930, { connectCycle: true });
  return snap;
};
const unknownPain = unknownPainFixture();
assert.equal(unknownPain.body.reproductive.dysmenorrheaPain, null, '缺供血时全天经期痛读数为 null');
assert.equal(unknownPain.body.reproductive.perfusionNorm, null, '缺供血时灌注为 null');
assert.equal(unknownPain.body.reproductive.ischemia, null, '缺供血时缺血为 null');
assert.equal(unknownPain.body.readouts.dysmenorrheaPain, null, 'null 痛原样透出读数，不补 0');
assert.equal(unknownPain.activity.minutes, painLinked.activity.minutes, 'null 痛不驱动动作');
assert.equal(unknownPain.body.immune.staminaCap, painLinked.body.immune.staminaCap, 'null 痛不写免疫耐力上限');
assert.equal(unknownPain.body.reproductive.cycleDay, painLinked.body.reproductive.cycleDay, 'null 痛不改变周期日');
assert.equal(unknownPain.body.reproductive.gonadotropinDrive.lh, painLinked.body.reproductive.gonadotropinDrive.lh,
  'null 痛不改变激素');
console.log(`[三态] 缺供血：灌注/缺血/经期痛均为 null，动作量 ${unknownPain.activity.minutes.toFixed(1)} 与显式 0 供血相同；`
  + `显式 0 → 痛 ${painLinked.body.reproductive.dysmenorrheaPain}/100`);
console.log(`[周期下游] 核心温 ${cycleOpen.body.readouts.coreTemp.toFixed(3)} → ${cycleLinked.body.readouts.coreTemp.toFixed(3)} °C，`
  + `睡眠债 S 不接入 ${cycleOpen.body.sleepPhase.S.toFixed(5)} / 接入 ${cycleLinked.body.sleepPhase.S.toFixed(5)}；`
  + `痛经 ${painLinked.body.reproductive.dysmenorrheaPain}/100 时动作量 ${painLinked.activity.minutes.toFixed(1)} 与不接入相同。`);
const oxygenComparison = [false, true].map((connected) => {
  const snap = initialSnapshot();
  snap.body.lastResp = { muscleDemand: 500, muscleDelivery: 130 };
  ingest(snap, F('oxygen-walk', K.ACT, 0, { phase: '开始', action: '走路', intensity: 1 }));
  settleTo(snap, 1, { connectMuscleOxygen: connected });
  return snap;
});
assert.equal(oxygenComparison[0].activity.minutes, 1);
assert.ok(Math.abs(oxygenComparison[1].activity.minutes - 0.4) < 1e-12);
assert.ok(oxygenComparison[1].energy.totals.utilization < oxygenComparison[0].energy.totals.utilization);
console.log(`[肌肉供氧下游] 前一拍供氧短缺时，实际活动剂量 ${oxygenComparison[0].activity.minutes.toFixed(2)}→${oxygenComparison[1].activity.minutes.toFixed(2)}。`);
// 同一笔出汗事实、不同反馈开关，肾素与醛固酮确实来自灌注。
const volumeComparison = [false, true].map((connectVolume) => {
  const snap = initialSnapshot();
  snap.fluid = renalApply(snap.fluid, { id: 'prior-sweat', kind: 'sweat', water: 2500, salt: 80 });
  settleTo(snap, 65, { connectVolume });
  renalValidate(snap.fluid);
  return snap;
});
const [volumeOpen, volumeLinked] = volumeComparison;
assert.ok(volumeLinked.body.readouts.renalPerfusion < volumeOpen.body.readouts.renalPerfusion);
assert.ok(volumeLinked.body.renin > volumeOpen.body.renin);
assert.ok(volumeLinked.body.endocrine.aldosterone > volumeOpen.body.endocrine.aldosterone);

const acidComparison = [false, true].map((connectAcid) => {
  const snap = initialSnapshot();
  snap.body.respiration.buffer -= 2; // 同一份合成前置酸负荷，比较肾新增缓冲的闭环。
  settleTo(snap, 181, { connectAcid });
  renalValidate(snap.fluid);
  return snap;
});
const [acidOpen, acidLinked] = acidComparison;
assert.equal(acidOpen.body.transferredBuffer, 0);
assert.ok(acidLinked.body.transferredBuffer > 0);
assert.equal(acidLinked.body.transferredBuffer, acidLinked.fluid.sources.buffer);
assert.ok(acidLinked.body.respiration.buffer > acidOpen.body.respiration.buffer);
assert.ok(acidLinked.body.respiration.freq < acidOpen.body.respiration.freq);
console.log(`[循环肾闭环] 相对肾灌注 ${volumeOpen.body.readouts.renalPerfusion.toFixed(3)} → ${volumeLinked.body.readouts.renalPerfusion.toFixed(3)}，醛固酮 ${volumeOpen.body.endocrine.aldosterone.toFixed(2)} → ${volumeLinked.body.endocrine.aldosterone.toFixed(2)}。`);
console.log(`[酸碱闭环] 已移交补碱 ${acidLinked.body.transferredBuffer.toFixed(4)}，相同活动下通气频次 ${acidOpen.body.respiration.freq.toFixed(4)} → ${acidLinked.body.respiration.freq.toFixed(4)}。`);

const ankleComparison = [false, true].map((injured) => {
  const snap = initialSnapshot();
  if (injured) ingest(snap, F('ankle-confirmed', K.INJURY, 1));
  ingest(snap, F('ankle-walk', K.ACT, 1, { phase: '开始', action: '走路', intensity: 1 }));
  ingest(snap, F('ankle-stop', K.ACT, 11, { phase: '停止', action: '走路', intensity: 0 }));
  settleTo(snap, 100);
  return snap;
});
const [healthyWalk, injuredWalk] = ankleComparison;
assert.ok(injuredWalk.activity.minutes < healthyWalk.activity.minutes);
assert.ok(injuredWalk.body.injuries.ankle.repair > 0 && injuredWalk.body.injuries.ankle.bearingCap < 1);
assert.deepEqual(injuredWalk.body.injuries.ankle.log, ['ankle-confirmed']);
assert.equal(injuredWalk.body.injuries.ankle.spent, 0, '损伤系统只消费负重，统一糖账承担活动消耗');
const lateAnkle = { snapshot: healthyWalk, history: [initialSnapshot()], pendingQueue: [], public: clone(healthyWalk) };
assert.equal(applyLate(lateAnkle, [F('ankle-confirmed', K.INJURY, 1)]).published, true);
assert.deepEqual(lateAnkle.public.body.injuries.ankle, injuredWalk.body.injuries.ankle);
assert.deepEqual(lateAnkle.public.energy, injuredWalk.energy);
assert.equal(applyLate(lateAnkle, [F('ankle-confirmed', K.INJURY, 1)]).reason, 'duplicate');
console.log(`[损伤反馈] 同一走路确认，健康 / 崴脚实际活动 ${healthyWalk.activity.minutes.toFixed(2)} / ${injuredWalk.activity.minutes.toFixed(2)}，迟到伤情重算一致。`);
// 多部位损伤：摔一跤同时伤两处。initialBody() 默认只建 ankle，其余部位按同一份空状态补进映射
// （现状如此；这里只在验收块里备好槽位，不改既有代码的语义）。
const emptyPart = initialSnapshot().body.injuries.ankle;
const blankPart = () => clone(emptyPart);
const multiInjury = initialSnapshot();
for (const part of ['thigh', 'calf', 'shoulder']) multiInjury.body.injuries[part] = blankPart();
ingest(multiInjury, F('thigh-hit', K.INJURY, 1, { part: 'thigh' }));
ingest(multiInjury, F('calf-hit', K.INJURY, 1, { part: 'calf' }));
settleTo(multiInjury, 11);
const multiHurt = Object.keys(multiInjury.body.injuries)
  .filter((k) => multiInjury.body.injuries[k].injuryId);
assert.equal(multiHurt.length, 2, '两处伤都进了状态');
assert.ok(multiHurt.includes('thigh') && multiHurt.includes('calf'));
// 疼痛取最大：合并跑出的疼痛读数等于两处各自单独跑出的较大者（不是平均/叠加）。
// 读数取自 senseBody 的 pain 通道 level，与 stepBody 里那段取 max 的输入同一个来源。
const painLevelOf = (id, part) => {
  const one = initialSnapshot();
  one.body.injuries[part] = blankPart();
  ingest(one, F(id, K.INJURY, 1, { part }));
  settleTo(one, 11);
  return one.body.sensation.sensations.pain.level;
};
const maxSinglePain = Math.max(painLevelOf('thigh-hit', 'thigh'), painLevelOf('calf-hit', 'calf'));
assert.ok(Math.abs(multiInjury.body.sensation.sensations.pain.level - maxSinglePain) < 1e-9,
  '疼痛取各部位最大');
// 承重取最小：合并后的最小 bearingCap 就是两处伤里更弱的那处，且受伤后小于 1。
const caps = Object.values(multiInjury.body.injuries).map((p) => p.bearingCap);
const minCap = Math.min(...caps);
assert.ok(Math.abs(minCap - Math.min(multiInjury.body.injuries.thigh.bearingCap,
  multiInjury.body.injuries.calf.bearingCap)) < 1e-9, '承重取各部位最小');
assert.ok(minCap < 1, '受伤后承重下降');
// 各处各修各的：两处 repair 都在 (0,1) 且已离开初始值 0。
for (const part of multiHurt) {
  const repaired = multiInjury.body.injuries[part].repair;
  assert.ok(repaired > 0 && repaired < 1, `${part} repair 独立推进且未结束`);
  assert.notEqual(repaired, 0, `${part} repair 不是初始值`);
}
// 没伤的部位不动。
for (const part of ['ankle', 'shoulder']) {
  assert.equal(multiInjury.body.injuries[part].injuryId, null);
  assert.deepEqual(multiInjury.body.injuries[part].log, []);
}
// 单处对照：只伤大腿，小腿不受影响。
const thighOnly = initialSnapshot();
thighOnly.body.injuries.thigh = blankPart();
thighOnly.body.injuries.calf = blankPart();
ingest(thighOnly, F('thigh-hit', K.INJURY, 1, { part: 'thigh' }));
settleTo(thighOnly, 11);
assert.equal(thighOnly.body.injuries.thigh.injuryId, 'thigh-hit');
assert.equal(thighOnly.body.injuries.calf.injuryId, null);
assert.equal(thighOnly.body.injuries.calf.bearingCap, 1);
console.log(`[多部位损伤] 大腿+小腿 疼痛 ${multiInjury.body.sensation.sensations.pain.level.toFixed(2)}`
  + `、承重 ${minCap.toFixed(4)}（踝 ${multiInjury.body.injuries.ankle.bearingCap.toFixed(4)}）`);

// ---- 新增验收：查体读数随身体状态变（既有多部位损伤断言一字未动）----
// 静息 60 分钟：DBP<MAP<SBP，四项读数都在区间内；Hct 直读、不在这里重算。
const restExamSnap = localDay([], 60);
const restExam = restExamSnap.body.readouts;
assert.ok(restExam.dbp < restExam.map && restExam.map < restExam.sbp,
  `静息 DBP<MAP<SBP：${restExam.dbp} / ${restExam.map} / ${restExam.sbp}`);
assert.ok(restExam.sbp >= 90 && restExam.sbp <= 140, `静息 SBP 90–140：${restExam.sbp}`);
assert.ok(restExam.dbp >= 55 && restExam.dbp <= 90, `静息 DBP 55–90：${restExam.dbp}`);
assert.ok(restExam.rbcPerL >= 3.5e12 && restExam.rbcPerL <= 5.5e12, `静息 RBC：${restExam.rbcPerL}`);
assert.ok(restExam.hemoglobinGL >= 110 && restExam.hemoglobinGL <= 160, `静息 Hb：${restExam.hemoglobinGL}`);
console.log(`[查体读数-静息] SBP ${restExam.sbp.toFixed(2)} / MAP ${restExam.map.toFixed(2)} / DBP ${restExam.dbp.toFixed(2)} mmHg，`
  + `RBC ${(restExam.rbcPerL / 1e12).toFixed(3)}×10¹²/L，Hb ${restExam.hemoglobinGL.toFixed(1)} g/L，MCV ${restExam.mcvFl.toFixed(2)} fL。`);

// 上游一：失水 500 mL。只从肾账出 500 mL 水、不带盐（纯水丢失→高渗），
// 循环拿到的 openingWater 少 500→volumeScale 降、Hct 升；渗透压升→细胞皱缩→MCV 降。
const dry500Snap = initialSnapshot();
dry500Snap.fluid = renalApply(dry500Snap.fluid,
  { id: 'exam-dehydrate-500', kind: 'sweat', water: 500, salt: 0 });
settleTo(dry500Snap, 60);
const dry500 = dry500Snap.body.readouts;
assert.ok(dry500.rbcPerL > restExam.rbcPerL, `失水 RBC 须浓缩：${restExam.rbcPerL} → ${dry500.rbcPerL}`);
assert.ok(dry500.hemoglobinGL > restExam.hemoglobinGL, `失水 Hb 须浓缩：${restExam.hemoglobinGL} → ${dry500.hemoglobinGL}`);
assert.ok(dry500.mcvFl < restExam.mcvFl, `失水 MCV 须皱缩：${restExam.mcvFl} → ${dry500.mcvFl}`);
console.log(`[查体读数-失水500mL] RBC ${(restExam.rbcPerL / 1e12).toFixed(3)} → ${(dry500.rbcPerL / 1e12).toFixed(3)}×10¹²/L，`
  + `Hb ${restExam.hemoglobinGL.toFixed(1)} → ${dry500.hemoglobinGL.toFixed(1)} g/L，`
  + `MCV ${restExam.mcvFl.toFixed(2)} → ${dry500.mcvFl.toFixed(2)} fL`
  + `（细胞体积比 ${restExam.cellVolume.toFixed(4)} → ${dry500.cellVolume.toFixed(4)}）。`);

// 上游二：心率 +20 bpm。用「直接调 hr 的夹具」：取静息循环行，只把 hr 加 20，
// 并按 CO=HR×SV 同比例改 map（否则 Windkessel 出口的周期流量守恒校验会判为未知），
// sv/tpr 原样；交感张力从静息 0.3 抬到 0.9（活动/应激时与心率同向，顺应性随之下滑）。
// 这样射血时长 0.30×sqrt(70/hr) 与顺应性两条联动都走 readouts 的同一个出口。
const hrRestRow = circSim({ until: 60, activityOf: () => 0, postureOf: () => '静坐' }).rows.at(-1);
const hrFastRow = { ...hrRestRow, hr: hrRestRow.hr + 20,
  map: hrRestRow.map * (hrRestRow.hr + 20) / hrRestRow.hr };
const hrSlowPressure = adaptivePressure(hrRestRow, 0.3);
const hrFastPressure = adaptivePressure(hrFastRow, 0.9);
assert.ok(hrSlowPressure && hrFastPressure, '心率夹具两侧都须给出收缩/舒张压读数');
assert.ok(hrFastPressure.sbp > hrSlowPressure.sbp,
  `心率 +20 须抬 SBP：${hrSlowPressure.sbp} → ${hrFastPressure.sbp}`);
assert.ok(Math.abs(hrFastPressure.dbp - hrSlowPressure.dbp)
  < Math.abs(hrFastPressure.sbp - hrSlowPressure.sbp),
  `心率 +20 时 DBP 变化须小于 SBP：ΔDBP=${Math.abs(hrFastPressure.dbp - hrSlowPressure.dbp).toFixed(2)}`
  + ` vs ΔSBP=${Math.abs(hrFastPressure.sbp - hrSlowPressure.sbp).toFixed(2)}`);
console.log(`[查体读数-心率+20] hr ${hrRestRow.hr.toFixed(2)} → ${hrFastRow.hr.toFixed(2)} bpm，`
  + `SBP ${hrSlowPressure.sbp.toFixed(2)} → ${hrFastPressure.sbp.toFixed(2)} mmHg，`
  + `DBP ${hrSlowPressure.dbp.toFixed(2)} → ${hrFastPressure.dbp.toFixed(2)} mmHg。`);

// 上游三：感染病程 0.8。直接把病程夹具设到 0.8（下一分钟仍走同一条 readouts 路径），
// 白细胞因细菌感染项升高，血小板因急性期高峰轻度下降。
const infectedSnap = initialSnapshot();
settleTo(infectedSnap, 59);
infectedSnap.body.immune.course = 0.8;
settleTo(infectedSnap, 60);
const infected = infectedSnap.body.readouts;
assert.ok(infected.wbcPerL > restExam.wbcPerL,
  `感染 WBC 须高于静息：${restExam.wbcPerL} → ${infected.wbcPerL}`);
assert.ok(infected.pltPerL < restExam.pltPerL,
  `感染 PLT 须低于静息：${restExam.pltPerL} → ${infected.pltPerL}`);
console.log(`[查体读数-感染0.8] WBC ${(restExam.wbcPerL / 1e9).toFixed(3)} → ${(infected.wbcPerL / 1e9).toFixed(3)}×10⁹/L，`
  + `PLT ${(restExam.pltPerL / 1e9).toFixed(2)} → ${(infected.pltPerL / 1e9).toFixed(2)}×10⁹/L`
  + `（病程 ${restExam.immuneCourse} → ${infected.immuneCourse}）。`);

// ---- 新增验收：化验子系统八项读数（既有查体断言一字未动）----
// 每项都打印「上游前值 → 上游后值 ⇒ 读数前值 → 读数后值」；夹具给不出的量写 null，不编。
const labRange = (v, lo, hi, what) => assert.ok(Number.isFinite(v) && v >= lo && v <= hi,
  `${what} 静息 60 分钟须落在 ${lo}–${hi}：${v}`);
labRange(restExam.creatinineUmolPerL, 44, 97, '肌酐');
labRange(restExam.bunMmolPerL, 2.9, 8.2, 'BUN');
labRange(restExam.tgMmolPerL, 0.5, 1.7, 'TG');
labRange(restExam.tcMmolPerL, 3, 5.2, 'TC');
labRange(restExam.altUL, 7, 40, 'ALT');
labRange(restExam.astUL, 7, 40, 'AST');
console.log(`[化验-静息60分钟] 肌酐 ${restExam.creatinineUmolPerL.toFixed(2)} µmol/L，`
  + `BUN ${restExam.bunMmolPerL.toFixed(2)} mmol/L，TG ${restExam.tgMmolPerL.toFixed(2)}，`
  + `TC ${restExam.tcMmolPerL.toFixed(2)}，LDL ${restExam.ldlMmolPerL.toFixed(2)}，`
  + `HDL ${restExam.hdlMmolPerL.toFixed(2)} mmol/L，ALT ${restExam.altUL.toFixed(2)}，`
  + `AST ${restExam.astUL.toFixed(2)} U/L。`);

// 上游一：肾灌注降到 0.4。用模块夹具直给低灌注（TBW 固定取 LAB_TBW_L、无进食故无新尿素前体），
// 这样「灌注 → GFR/清除率 → 肌酐/BUN」是同一条 advance 路径，不混进其他变化。
const labMetRest = renalMetRunFixed({ minutes: 60, tbwL: LAB_TBW_L, renalPerfusion: 1 });
const labMetLow = renalMetRunFixed({ minutes: 60, tbwL: LAB_TBW_L, renalPerfusion: 0.4 });
assert.ok(labMetLow.creatinineUmolPerL > labMetRest.creatinineUmolPerL, '低灌注肌酐须升');
assert.ok(labMetLow.bunMmolPerL > labMetRest.bunMmolPerL, '低灌注 BUN 须升');
const labUpRest = renalMetUpstream(1), labUpLow = renalMetUpstream(0.4);
console.log(`[化验-肾灌注] 灌注 ${labUpRest.renalPerfusion.toFixed(3)} → ${labUpLow.renalPerfusion.toFixed(3)}`
  + `（GFR ${labUpRest.gfrMlPerMin.toFixed(1)} → ${labUpLow.gfrMlPerMin.toFixed(1)} mL/min）`
  + ` ⇒ 肌酐 ${labMetRest.creatinineUmolPerL.toFixed(2)} → ${labMetLow.creatinineUmolPerL.toFixed(2)} µmol/L，`
  + `BUN ${labMetRest.bunMmolPerL.toFixed(2)} → ${labMetLow.bunMmolPerL.toFixed(2)} mmol/L。`);

// BUN 的另一条上游：肝蛋白分解的尿素前体（累计 gN，夹具直给，仍走同一条 advance）。
const labUreaNone = renalMetRunFixed({ minutes: 60, tbwL: LAB_TBW_L, renalPerfusion: 1, cumulativeUreaGenerationGN: 0 });
const labUreaFed = renalMetRunFixed({ minutes: 60, tbwL: LAB_TBW_L, renalPerfusion: 1, cumulativeUreaGenerationGN: 0.2 });
assert.ok(labUreaFed.bunMmolPerL > labUreaNone.bunMmolPerL, '肝前体氮增加 BUN 须升');
assert.ok(Math.abs(labUreaFed.creatinineUmolPerL - labUreaNone.creatinineUmolPerL) < 1e-9,
  '前体氮不动肌酐');
console.log(`[化验-肝前体氮] 累计尿素前体 0.000 → 0.200 gN ⇒ BUN ${labUreaNone.bunMmolPerL.toFixed(2)}`
  + ` → ${labUreaFed.bunMmolPerL.toFixed(2)} mmol/L，肌酐 ${labUreaNone.creatinineUmolPerL.toFixed(2)}`
  + ` → ${labUreaFed.creatinineUmolPerL.toFixed(2)} µmol/L（不变）。`);

// TC 的上游：脂肪池。移植 lipids 模块的显式式子，脂肪池 10% 动员幅度。
const labTcBase = labLipidReadouts({ fatStoreG: LAB_FAT0_G }).tcMmolPerL;
const labTcMobilized = labLipidReadouts({ fatStoreG: LAB_FAT0_G * 0.9 }).tcMmolPerL;
assert.ok(labTcMobilized > labTcBase, '按任务书显式式子，脂肪池下降 TC 须升');
console.log(`[化验-脂肪动员] 脂肪池 ${LAB_FAT0_G} → ${(LAB_FAT0_G * 0.9).toFixed(0)} g`
  + ` ⇒ TC ${labTcBase.toFixed(2)} → ${labTcMobilized.toFixed(2)} mmol/L`
  + `（显式式是升，与任务书括号「略降」相反，见 lipids 模块注释）。`);

// 上游二：失水 800 mL。走真实肾账扣纯水（不带盐），再跑 60 分钟；库存不随 TBW 缩放，只有浓度变。
const labDrySnap = initialSnapshot();
labDrySnap.fluid = renalApply(labDrySnap.fluid,
  { id: 'lab-dehydrate-800', kind: 'sweat', water: 800, salt: 0 });
settleTo(labDrySnap, 60);
const labDry = labDrySnap.body.readouts;
assert.ok(labDry.creatinineUmolPerL > restExam.creatinineUmolPerL, '失水肌酐须升');
assert.ok(labDry.bunMmolPerL > restExam.bunMmolPerL, '失水 BUN 须升');
console.log(`[化验-失水800mL] 可用水 ${RENAL_START.water} → ${labDrySnap.fluid.available.water.toFixed(1)} mL，`
  + `肾灌注 ${restExam.renalPerfusion.toFixed(3)} → ${labDry.renalPerfusion.toFixed(3)}`
  + ` ⇒ 肌酐 ${restExam.creatinineUmolPerL.toFixed(2)} → ${labDry.creatinineUmolPerL.toFixed(2)} µmol/L，`
  + `BUN ${restExam.bunMmolPerL.toFixed(2)} → ${labDry.bunMmolPerL.toFixed(2)} mmol/L。`);

// 上游三：一顿高脂餐。走真实消化账的 fatInflux（经 careWeekProbe 原样透出），不是手填速率。
const labFatFact = F('lab-high-fat', K.MEAL, 1,
  { hhmm: '00:01', water: 400, carb: 30, protein: 10, fat: 30, res: 12, salt: 2,
    temp: 60, spiciness: 0, greasiness: 0.5 });
const labFatRows = careWeekProbe([labFatFact], 300, [1, 60, 120, 240]);
const labFatAt = (minute) => labFatRows.find((row) => row.minute === minute);
const labFatBase = labFatAt(1), labFatPeak = labFatAt(60), labFat4h = labFatAt(240);
assert.ok(labFatPeak.fatInflux > labFatBase.fatInflux, '高脂餐须把脂肪吸收抬起来');
assert.ok(labFatPeak.tgMmolPerL > labFatBase.tgMmolPerL + 1, '餐后 TG 须明显升');
assert.ok(labFat4h.tgMmolPerL < labFatPeak.tgMmolPerL, '4 小时后 TG 须回落');
console.log(`[化验-高脂餐] 脂肪吸收 ${labFatBase.fatInflux.toFixed(4)} → ${labFatPeak.fatInflux.toFixed(4)}（2h）`
  + ` → ${labFat4h.fatInflux.toFixed(4)} g/min（4h）⇒ TG ${labFatBase.tgMmolPerL.toFixed(2)}`
  + ` → ${labFatPeak.tgMmolPerL.toFixed(2)} → ${labFat4h.tgMmolPerL.toFixed(2)} mmol/L。`);

// 上游四：饥饿 24 小时（无进食 + 持续活动 + 断开脂肪供能这条既有开关）→ 肝能量储备下降 → ALT/AST 升。
// 活动是必需的：纯静息饥饿在本肝模型里没有底物产糖、能量储备不花，也不会降。
// 断开脂肪供能也是必需的：默认接通时 24h 无进食反而把储备从 200 抬到 466 kcal、ALT 不升。
// 所以这是合成应力夹具，不能声称「单纯饥饿让 ALT/AST 升高」。
const labFastFact = F('lab-fast-walk', K.ACT, 1, { phase: '开始', action: '走路', intensity: 1 });
const labFastRows = careWeekProbe([labFastFact], 1440, [1, 720, 1440],
  { connectFatEnergyToLiver: false });
const labFastStart = labFastRows[0], labFastEnd = labFastRows.at(-1);
assert.ok(labFastEnd.altUL > labFastStart.altUL, '饥饿 24h 后 ALT 须升');
assert.ok(labFastEnd.astUL > labFastStart.astUL, '饥饿 24h 后 AST 须升');
console.log(`[化验-饥饿24h] 肝能量储备 ${labFastStart.liverEnergyReserve.toFixed(2)} → ${labFastEnd.liverEnergyReserve.toFixed(2)} kcal`
  + ` ⇒ ALT ${labFastStart.altUL.toFixed(2)} → ${labFastEnd.altUL.toFixed(2)} U/L，`
  + `AST ${labFastStart.astUL.toFixed(2)} → ${labFastEnd.astUL.toFixed(2)} U/L`
  + `（无进食+活动+断脂肪供能夹具；能量应激代理，不是肝细胞损伤）。`);

const request = F('try-walk', K.REQUEST, 2, { action: '走路', intensity: 1, context: { canWait: false } });
const requestComparison = [false, true].map((injured) => {
  const snap = initialSnapshot();
  if (injured) ingest(snap, F('ankle-confirmed', K.INJURY, 1));
  ingest(snap, request);
  assert.equal(ingest(snap, request), false);
  settleTo(snap, 4);
  return snap;
});
const [requestHealthy, requestInjured] = requestComparison;
assert.ok(requestHealthy.choices.results[request.id].actualIntensity > 0, '无崴脚时请求可以执行');
assert.equal(requestInjured.choices.results[request.id].decision, 'reduce');
assert.ok(requestInjured.choices.results[request.id].reasons.some(({ factor }) => factor === '承重'),
  '受伤减量须有独立的承重约束');
assert.ok(requestInjured.activity.minutes < requestHealthy.activity.minutes);
assert.equal(requestHealthy.choices.ledger.log.length, 1);
assert.equal(requestInjured.choices.ledger.spent, 0, '请求反馈和糖量账不能重复收费');
assert.equal(requestInjured.facts.filter((fact) => fact.kind === K.ACT).length, 0);
assert.equal(requestInjured.activity.intensity, 0, '一次尝试不持续到下个结算窗');
const replayChoice = { snapshot: requestHealthy, history: [initialSnapshot()], pendingQueue: [], public: clone(requestHealthy) };
assert.equal(applyLate(replayChoice, [F('ankle-confirmed', K.INJURY, 1)]).published, true);
assert.deepEqual(replayChoice.public.choices, requestInjured.choices);
assert.deepEqual(replayChoice.public.energy, requestInjured.energy);
const restartedChoice = restartReplay({
  snapshot: requestHealthy, history: [initialSnapshot()], pendingQueue: [F('ankle-confirmed', K.INJURY, 1)],
  public: requestHealthy,
});
assert.deepEqual(restartedChoice.choices, requestInjured.choices);
assert.deepEqual(restartedChoice.energy, requestInjured.energy);

console.log(`[行动选择] 同一走路请求，健康 ${requestHealthy.choices.results[request.id].decision}，崴脚 ${requestInjured.choices.results[request.id].decision}；迟到伤情回放结果一致。`);
const vagueInput = { heat: 21, thirst: 24, fatigue: 10, pain: null, hunger: 24, dyspnea: 14 };
const vagueChoices = [false, true].map((canWait) => {
  const snap = initialSnapshot();
  snap.body.sensation = senseBody(null, vagueInput, 45);
  ingest(snap, F('same-body', K.REQUEST, 1, { action: '走路', intensity: 1, context: { canWait } }));
  settleTo(snap, 1);
  assert.equal(Object.hasOwn(snap.choices.results, 'same-body'), false, '请求时刻还未执行动作');
  // 两条对照在实际执行窗口开始时持有同一份模糊不适样本。
  snap.body.sensation = senseBody(null, vagueInput, 45);
  settleTo(snap, 2);
  assert.equal(snap.facts.length, 1, '内感受与动作选择不追加确认事实');
  return snap;
});
assert.equal(vagueChoices[1].choices.results['same-body'].decision, 'pause');
assert.ok(vagueChoices[0].choices.results['same-body'].actualIntensity > 0);
assert.equal(vagueChoices[1].activity.minutes, 0);
console.log(`[内感受与处境] 同一份说不清的不适，可等暂停，着急尝试，实际强度 ${vagueChoices[0].activity.minutes.toFixed(3)}。`);

const contactResults = [false, true].map((blocked) => {
  const snap = initialSnapshot();
  ingest(snap, F('hot-cup', K.HEAT_CONTACT, 2, { observedSeconds: 10, blocked }));
  ingest(snap, request);
  settleTo(snap, 3);
  assert.equal(snap.choices.results[request.id].decision, 'pause');
  assert.equal(snap.activity.minutes, 0);
  return snap.choices.contact;
});
assert.equal(contactResults[0].exposed, false);
assert.equal(contactResults[1].unobservedAfterWindow, true, '受阻末尾仍暴露，之后没有观测');
assert.ok(contactResults[1].dose > contactResults[0].dose);
const afterContact = initialSnapshot();
ingest(afterContact, F('hot-cup', K.HEAT_CONTACT, 2, { observedSeconds: 10, blocked: true }));
ingest(afterContact, { ...request, id: 'contact-unresolved', at: 3 });
ingest(afterContact, F('released', K.HEAT_RELEASE, 4, { contactId: 'hot-cup' }));
ingest(afterContact, { ...request, id: 'after-release', at: 5 });
settleTo(afterContact, 6);
assert.equal(afterContact.choices.results['contact-unresolved'].decision, 'pause');
const afterRelease = afterContact.choices.results['after-release'];
assert.ok(afterRelease.actualIntensity > 0, '确认脱离解除触热阻断');
assert.ok(!afterRelease.reasons.some(({ factor }) => factor.startsWith('保护反射')), '实际剂量仍受其他身体约束');
assert.equal(afterContact.choices.contact.dose, contactResults[1].dose, '缺观测区间不虚构持续暴露剂量');

console.log(`[保护反射] 触热脱离 / 受阻剂量 ${contactResults[0].dose} / ${contactResults[1].dose}，两条路径都暂停请求。`);


// 同一短时请求消费两份真实纵向模拟结果。日内账从同样的克数/毫升初值启动。
const longitudinalHistories = [14, 16].map((throughDay) =>
  runLongitudinal({ facts: longitudinalFixture(), throughDay }));
const longitudinalDays = longitudinalHistories.map((profile) => {
  const snap = initialSnapshot(profile);
  assert.equal(snap.energy.circulation.glucosePool, GLU.B0);
  assert.equal(snap.fluid.available.water, RENAL_START.water);
  ingest(snap, F('long-same-request', K.REQUEST, 1, {
    action: '走路', intensity: 1, context: { canWait: false },
  }));
  settleTo(snap, 2);
  return snap;
});
assert.ok(longitudinalDays[1].activity.minutes < longitudinalDays[0].activity.minutes);
assert.equal(longitudinalDays[1].facts.length, 1, '前一日的损伤影响当前能力，不重复登记今天的伤情事实');
console.log(`[跨日状态] 同一短时请求消费第 14 / 16 日状态，实际剂量 ${longitudinalDays.map((snap) => snap.activity.minutes.toFixed(3)).join(' / ')}。`);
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
const eveningStart = F('evening-start', K.ACT, 1205, { phase: '开始', action: '走路', intensity: 1 });
const eveningStop = F('evening-stop', K.ACT, 1225, { phase: '停止', action: '走路', intensity: 0 });
const illnessComparison = [true, false].map((connectIllness) => {
  const snap = initialSnapshot();
  for (const fact of [...FACTS, eveningStart, eveningStop]) ingest(snap, fact);
  ingest(snap, F('fever-onset', K.ILL, 1080, { onset: 0.9 }));
  settleTo(snap, 1230, { connectIllness });
  return snap;
});
const [illConnected, illDisconnected] = illnessComparison;
assert.deepEqual(illConnected.body.immune, illDisconnected.body.immune);
assert.ok(illConnected.body.readouts.coreTemp > illDisconnected.body.readouts.coreTemp + 0.3);
assert.ok(illConnected.activity.minutes < illDisconnected.activity.minutes);
assert.ok(illConnected.body.gut.hunger < illDisconnected.body.gut.hunger);
assert.deepEqual(illConnected.digestion.totalMeal, illDisconnected.digestion.totalMeal);
assert.ok(illConnected.energy.totals.utilization < illDisconnected.energy.totals.utilization);
assert.equal(baseSnap.body.neural.interoception.glucose, baseSnap.energy.circulation.glucosePool);
assert.equal(illConnected.body.readouts.perceivedHunger, illConnected.body.gut.hunger);
assert.ok(illConnected.body.readouts.perceivedHunger < illDisconnected.body.readouts.perceivedHunger);
assert.ok(baseSnap.body.readouts.perceivedVoidUrge > 0, '膀胱库存进入尿意投影');
assert.ok(baseSnap.body.readouts.perceivedThirst != null, '水盐代理进入口渴投影');
assert.ok(baseSnap.morningResults[481].climbed > secondRestarted.morningResults[481].climbed);
console.log(`[免疫下游] 核心温 ${illConnected.body.readouts.coreTemp.toFixed(2)} / ${illDisconnected.body.readouts.coreTemp.toFixed(2)}，活动剂量 ${illConnected.activity.minutes.toFixed(2)} / ${illDisconnected.activity.minutes.toFixed(2)}，饥饿 ${illConnected.body.gut.hunger.toFixed(2)} / ${illDisconnected.body.gut.hunger.toFixed(2)}。`);
console.log('[测试11] 病程事实驱动免疫读数：通过');

// ---- 局部感染对照：同输入、同活动，健康 / 局部 / 全身三组（只读内部状态） ----
const illnessThreeWay = (route) => {
  const snap = initialSnapshot();
  for (const fact of [...FACTS, eveningStart, eveningStop]) ingest(snap, fact);
  if (route !== 'healthy') {
    ingest(snap, F(route === 'local' ? 'local-onset' : 'fever-onset', K.ILL, 1080,
      { onset: 0.9, ...(route === 'local' && { path: 'local' }) }));
  }
  settleTo(snap, 1230);
  return snap;
};
const healthyRoute = illnessThreeWay('healthy');
const localRoute = illnessThreeWay('local');
const systemicRoute = illnessThreeWay('systemic');
assert.equal(localRoute.body.immune.course, 0, '局部感染不写 course');
assert.ok(localRoute.body.immune.lymphFlow > healthyRoute.body.immune.lymphFlow, '局部感染抬高淋巴回流');
assert.ok(localRoute.body.immune.lymphNodeSwelling > healthyRoute.body.immune.lymphNodeSwelling, '局部感染抬高淋巴结肿大');
assert.ok(Math.abs(localRoute.body.readouts.coreTemp - healthyRoute.body.readouts.coreTemp) < 1e-9,
  '局部期核心温与健康相同');
assert.ok(Math.abs(localRoute.body.gut.hunger - healthyRoute.body.gut.hunger) < 1e-9,
  '局部期食欲与健康相同');
assert.equal(localRoute.body.immune.staminaCap, healthyRoute.body.immune.staminaCap, '局部期体力上限与健康相同');
assert.equal(localRoute.activity.minutes, healthyRoute.activity.minutes, '局部期实际活动与健康相同');
assert.ok(systemicRoute.body.immune.course > 0, '全身感染写入 course');
assert.ok(systemicRoute.body.readouts.coreTemp > healthyRoute.body.readouts.coreTemp + 0.3, '全身感染确实改体温');
assert.ok(systemicRoute.body.gut.hunger < healthyRoute.body.gut.hunger, '全身感染确实压食欲');
assert.ok(systemicRoute.body.immune.staminaCap < healthyRoute.body.immune.staminaCap, '全身感染确实压体力上限');
console.log(`[局部对照] 核心温 健康 ${healthyRoute.body.readouts.coreTemp.toFixed(2)} / 局部 ${localRoute.body.readouts.coreTemp.toFixed(2)} / 全身 ${systemicRoute.body.readouts.coreTemp.toFixed(2)}；饥饿 ${healthyRoute.body.gut.hunger.toFixed(2)} / ${localRoute.body.gut.hunger.toFixed(2)} / ${systemicRoute.body.gut.hunger.toFixed(2)}。`);
console.log('[局部对照] 同输入下局部不动体温、食欲、体力，仅淋巴升高：通过');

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
assert.equal(repro.dysmenorrheaPain, null, '全天缺供血时经期第 2 天痛经保持未知');
assert.equal(baseSnap.body.readouts.dysmenorrheaPain, repro.dysmenorrheaPain, '读数与生殖状态一致');
assert.ok(!('estrogen_level' in repro), '生殖不写雌激素真值');
assert.ok(!('progesterone_level' in repro), '生殖不写孕酮真值');
assert.equal(repro.flags.pendingSignals.length, 4, '四条暂挂信号都在');
console.log('[测试15] 生殖系统按天进快照（周期第 2 天、缺供血时痛经未知、无激素真值、四条暂挂）：通过');

// ---- 测试 16（新增）：长期适应按已完成剂量一次结算，次日能力独立限幅 ----
// 纯合成开/关对照：同一份事实、同一低储备（长时能力弱）初始态，只切 connectAdaptation。
function adaptationFixture(connect) {
  const snap = initialSnapshot();
  for (const f of FACTS) ingest(snap, f);
  Object.assign(snap.body.adaptation, {
    age: 1, adaptation: 0, fatigue: 0.3, reserve: 0.4,
    trainedToday: false, seen: [], log: [],
  });
  settleTo(snap, END, { connectAdaptation: connect });
  return snap;
}
const adaptOn = adaptationFixture(true);
const adaptOff = adaptationFixture(false);
assert.ok(adaptOn.activity.minutes < adaptOff.activity.minutes,
  `长时能力上限须压低实际强度：接入 ${adaptOn.activity.minutes.toFixed(1)} < 不接入 ${adaptOff.activity.minutes.toFixed(1)}`);
assert.ok(adaptOn.energy.totals.utilization < adaptOff.energy.totals.utilization,
  '长时能力限幅经实际剂量传到糖利用');
assert.ok(adaptOn.body.adaptation.adaptation > 0, '当天已完成剂量计入适应');
assert.equal(adaptOff.body.adaptation.adaptation, 0, '关掉反馈时不结算训练剂量');
assert.ok(Math.abs(adaptOn.body.adaptation.adaptation - 0.05 * adaptOn.activity.minutes / 60) < 1e-9,
  '计入的适应严格来自限幅后已完成的剂量，且只结算一次');
assert.equal(adaptOn.body.adaptation.reserve, 0.4, '结算训练剂量不重做耗能');
assert.equal(adaptOn.body.adaptation.fatigue, 0.3, '结算训练剂量不重做当天疲劳');
assert.equal(adaptOn.body.immune.staminaCap, adaptOff.body.immune.staminaCap, '长时能力与免疫耐力上限分账');
console.log(`[长期适应] 能力上限开/关：实际强度 ${adaptOn.activity.minutes.toFixed(1)} / ${adaptOff.activity.minutes.toFixed(1)}，`
  + `糖利用 ${adaptOn.energy.totals.utilization.toFixed(1)} / ${adaptOff.energy.totals.utilization.toFixed(1)} g，`
  + `适应 ${adaptOn.body.adaptation.adaptation.toFixed(3)} / ${adaptOff.body.adaptation.adaptation.toFixed(3)}；`
  + `储备/疲劳/免疫耐力均不被重做。`);

// ---------------------------------------------------------------------------
// 输出
// ---------------------------------------------------------------------------
console.log('\n--- 全天联合模拟（合成事实，非实盘、非生理校准）---');
console.log(`  结算 t=0..${END}（${DAY1} 00:00 → ${DAY2} 08:00） | 事实 ${baseSnap.facts.length} 条 | 投递序=${deliveryOrder.join('→')}`);
console.log(`  早餐碳水 ${baseSnap.digestion.totalMeal.carb} g → 吸收 ${baseSnap.energy.totals.mealIn.toFixed(2)} g；饮水 ${baseSnap.fluid.external.drink.water} mL + 迟到 ${lateState.snapshot.fluid.external.drink.water - baseSnap.fluid.external.drink.water} mL`);
console.log(`  血糖入账：餐糖 ${glucoseTotals.mealIn.toFixed(3)} g，乳酸 ${glucoseTotals.lactateIn.toFixed(3)} g，氨基酸 ${glucoseTotals.aminoIn.toFixed(3)} g，糖原释放 ${glucoseTotals.liverOut.toFixed(3)} g。`);
console.log(`[细胞水] 全天末 细胞体积比 ${baseSnap.body.readouts.cellVolume.toFixed(4)}（1 为正常，<1 皱缩，>1 肿胀）`);
console.log(`  新生糖直接存入肝糖原 ${glucoseTotals.directStorage.toFixed(3)} g，溢出入血 ${glucoseTotals.storageOverflow.toFixed(3)} g；满仓对照溢出 2 g 一次入血。`);
console.log(`  肝肾：吸收氮 ${baseSnap.liver.totals.nIn.toFixed(3)} gN，组织保留 ${baseSnap.fluid.tissue.nitrogen.toFixed(3)} gN，新增尿素氮 ${baseSnap.liver.totals.precursorN.toFixed(3)} gN`);
console.log(`  秒级回放：08:00:25 停、08:00:35 恢复，减少 ${baseSnap.morningResults[481].climbed - secondExpected.morningResults[481].climbed} 模拟级。`);
console.log(`  水量守恒：进水 ${waterLhs.toFixed(2)} = 体内与已外排合计 ${waterRhs.toFixed(2)} mL；出汗 ${baseSnap.totals.sweat.toFixed(1)} mL，产尿 ${baseSnap.totals.urine.toFixed(1)} mL`);
console.log(`  活动 ${baseSnap.activity.minutes.toFixed(0)} 强度·分钟（爬楼 ${baseSnap.activity.byAction['爬楼']} min，走路 ${baseSnap.activity.byAction['走路']} min）：利用 ${baseSnap.energy.totals.utilization.toFixed(2)} > 不活动 ${noActSnap.energy.totals.utilization.toFixed(2)} g；走路末疲劳 ${fatigueAtWalkEnd.toFixed(4)} > ${fatigueNoActAtWalkEnd.toFixed(4)}`);
console.log(`  睡眠：确认入睡 t=${at(DAY1, '23:00')} → 消息不改状态 → 确认醒来 t=${baseSnap.sleep.confirmedAt}；睡眠债 ${baseSnap.sleep.debt.toFixed(6)}`);
const ro = baseSnap.body.readouts;
console.log(`  身体读数：心率 ${ro.hr.toFixed(1)} bpm，平均动脉压 ${ro.map.toFixed(1)} mmHg，血氧 ${ro.spo2.toFixed(1)}%，核心温 ${ro.coreTemp.toFixed(2)} °C，睡眠债 ${ro.sleepDebt.toFixed(4)}，免疫病程 ${ro.immuneCourse}，适应 ${ro.adaptation.toFixed(4)}`);
console.log(`  静脉血气：PvO2 ${ro.venousPo2.toFixed(1)} mmHg，SvO2 ${ro.venousSo2.toFixed(1)}%`);
console.log(`  生殖读数：周期第 ${ro.cycleDay} 天（${ro.cyclePhase}），痛经 ${ro.dysmenorrheaPain === null ? '未知' : ro.dysmenorrheaPain.toFixed(1) + '/100'}，血清素下落 ${ro.serotoninDip.toFixed(2)}，体温偏移 +${ro.bbtShift.toFixed(2)} °C`);
console.log(`  内分泌/神经读数：胰岛素 ${ro.insulin.toFixed(1)} mU/L，皮质醇 ${ro.cortisol.toFixed(1)} nmol/L，觉醒度 ${ro.arousal.toFixed(3)}，神经睡眠债 ${ro.sleepDebtNeural.toFixed(4)}（合成量）`);
console.log(`  神经五读数(全精度)：arousal=${ro.arousal} sleepDebtNeural=${ro.sleepDebtNeural} perceivedThirst=${ro.perceivedThirst} perceivedVoidUrge=${ro.perceivedVoidUrge} perceivedHunger=${ro.perceivedHunger}`);
console.log(`  神经五读数采样：${[...erAt].map(([t, r]) => `t=${t} a=${r.arousal} d=${r.sleepDebtNeural} th=${r.perceivedThirst} vo=${r.perceivedVoidUrge} hu=${r.perceivedHunger}`).join(' | ')}`);
console.log(`  公开快照：基线 v${state.public.version} → 迟到更正 v${lateState.public.version}；回放中草稿作废后旧版始终可读`);
console.log(`  缺口 ${baseSnap.gaps.length} 条：${baseSnap.gaps.map((g) => g.note).join('；')}`);
console.log(`  覆盖：${state.public.coverage.integrated.join('、')}；未接入：${state.public.coverage.notIntegrated.join('、')}`);
console.log('  ' + state.public.coverage.claim + '。');

const nineSystemReadouts = {
  神经: [baseSnap.body.readouts.arousal, baseSnap.body.readouts.sleepDebtNeural],
  内分泌: [baseSnap.body.readouts.insulin, baseSnap.body.readouts.aldosterone],
  循环: [baseSnap.body.readouts.hr, baseSnap.body.readouts.renalPerfusion],
  呼吸: [baseSnap.body.readouts.spo2, baseSnap.body.readouts.venousPo2],
  消化: [baseSnap.body.gut.hunger, baseSnap.body.gut.vagalAfferent],
  泌尿: [baseSnap.fluid.bladder.water, baseSnap.body.readouts.perceivedVoidUrge],
  免疫: [baseSnap.body.readouts.immuneCourse, baseSnap.body.readouts.cytokineAppetiteSuppress],
  运动: [baseSnap.body.readouts.exertionFeedback, baseSnap.activity.minutes],
  生殖: [baseSnap.body.readouts.cycleDay, baseSnap.body.readouts.bbtShift],
};
for (const [system, values] of Object.entries(nineSystemReadouts)) {
  assert.ok(values.every(Number.isFinite), system + ' 的代表读数已填写');
}
assert.equal(baseSnap.body.readouts.exertionFeedback, baseSnap.fatigue);
assert.ok(oxygenComparison[1].body.readouts.exertionFeedback < oxygenComparison[0].body.readouts.exertionFeedback);

// ---- 新增验收 A：呼吸频率直接复用当刻 lastResp.freq（次/分），不另造口径 ----
assert.equal(baseSnap.body.readouts.respRate, baseSnap.body.lastResp.freq,
  '全天末呼吸频率读数须逐字等于当刻 lastResp.freq');
assert.equal(acidLinked.body.readouts.respRate, acidLinked.body.lastResp.freq,
  '酸碱闭环的呼吸频率读数仍等于当刻来源');
assert.ok(acidLinked.body.readouts.respRate < acidOpen.body.readouts.respRate,
  '呼吸频率读数跟随同一份来源变化，不另起一条口径');
console.log(`[查体读数-呼吸] 全天末 ${baseSnap.body.readouts.respRate} 次/分，直接取当刻 lastResp.freq。`);

// ---- 新增验收 B：甲状腺三项从同一刻 b.endocrine 直读，保留合成尺度 ----
for (const [label, snap] of [['全天末', baseSnap], ['酸碱分钟', acidLinked]]) {
  const e = snap.body.endocrine;
  const r = snap.body.readouts;
  for (const key of ['tsh', 't3', 't4']) {
    assert.equal(r[key], e[key], `${label} 甲状腺 ${key} 读数须逐字等于同一刻 b.endocrine，不换算临床单位`);
  }
}
assert.ok(['tsh', 't3', 't4'].every((key) => Number.isFinite(baseSnap.body.readouts[key])),
  '甲状腺三项读数须是有限数');
console.log(`[查体读数-甲功] TSH ${baseSnap.body.readouts.tsh}、T3 ${baseSnap.body.readouts.t3}、T4 ${baseSnap.body.readouts.t4}`
  + '（直接取同一刻 b.endocrine 的合成刻度）。');

// ---- 新增验收 C：实际确认累计排尿量 = 账本 external.void.water（既有 mL），不新扣账 ----
assert.equal(baseSnap.body.readouts.voidedMl, baseSnap.fluid.external.void.water,
  '全天末排尿读数须逐字等于肾账已确认外排');
const voidDrink = [F('void-drink', K.DRINK, 1, { hhmm: '00:01', water: 500 })];
const noVoidSnap = localDay(voidDrink, 600);
const fullVoidSnap = localDay([...voidDrink, F('void-full', K.VOID, 500, { fraction: 1 })], 600);
const partialVoidSnap = localDay([...voidDrink, F('void-half', K.VOID, 500, { fraction: 0.5 })], 600);
assert.equal(noVoidSnap.body.readouts.voidedMl, 0, '无确认排尿时排尿读数为 0');
assert.equal(noVoidSnap.fluid.external.void.water, 0, '无确认排尿时账本也为 0');
assert.ok(partialVoidSnap.body.readouts.voidedMl > 0, '部分排尿须有已确认外排');
assert.equal(partialVoidSnap.body.readouts.voidedMl, partialVoidSnap.fluid.external.void.water,
  '部分排尿读数只等于账本已确认外排，不混入溢漏/产尿/膀胱库存');
assert.ok(partialVoidSnap.body.readouts.voidedMl < fullVoidSnap.body.readouts.voidedMl,
  '部分排尿小于全量排尿');
assert.equal(lateState.public.body.readouts.voidedMl, lateState.public.fluid.external.void.water,
  '迟到回放后读数仍等于已确认排尿账本');
assert.equal(restarted.body.readouts.voidedMl, restarted.fluid.external.void.water,
  'JSON 重启后读数仍等于已确认排尿账本');
console.log(`[查体读数-泌尿] 全天末已确认排尿 ${baseSnap.body.readouts.voidedMl} mL，`
  + `部分 ${partialVoidSnap.body.readouts.voidedMl} < 全量 ${fullVoidSnap.body.readouts.voidedMl} mL，无确认 0 mL。`);

// ---- 新增验收 D：三组读数接进全天导出文件的现有入口 --emit-state ----
const emitDir = mkdtempSync(join(tmpdir(), 'day-exam-'));
const emitPath = join(emitDir, 'state.json');
try {
  emitBodyState(baseSnap, emitPath);
  const emitted = JSON.parse(readFileSync(emitPath, 'utf8'));
  assert.equal(emitted.readouts.respRate, baseSnap.body.readouts.respRate, '导出呼吸频率须等于内部读数');
  assert.ok(emitted.readouts.hematocritFraction > 0 && emitted.readouts.hematocritFraction < 1,
    '红细胞压积导出为血容量的比例');
  assert.equal(emitted.readouts.hematocritFraction, baseSnap.body.readouts.hematocritFraction);
  for (const key of ['tsh', 't3', 't4']) {
    assert.equal(emitted.readouts[key], baseSnap.body.readouts[key], `导出甲状腺 ${key} 须等于内部读数`);
  }
  assert.equal(emitted.readouts.voidedMl, baseSnap.fluid.external.void.water,
    '导出排尿量须等于肾账已确认外排');
  assert.equal(emitted.readouts.renalGlucoseLossG, baseSnap.energy.totals.excretion,
    '导出肾性失糖须等于唯一葡萄糖账的累计');
  // 旧快照没有这笔时读数留 null，导出也不写伪造的 0。
  const oldSnapshot = clone(baseSnap);
  oldSnapshot.body.readouts.renalGlucoseLossG = null;
  emitBodyState(oldSnapshot, emitPath);
  assert.equal('renalGlucoseLossG' in JSON.parse(readFileSync(emitPath, 'utf8')).readouts, false,
    '旧数据未知时导出留空，不伪造 0');
  console.log(`[查体读数-导出] --emit-state 导出 ${Object.keys(emitted.readouts).length} 项：`
    + `呼吸、甲功、排尿量、红细胞压积和肾性累计失糖。`);
} finally {
  rmSync(emitPath, { force: true });
  rmdirSync(emitDir);
}

// ---- 新增验收 E：肾性累计失糖只从唯一葡萄糖账读出，不重扣、不从膀胱量算浓度 ----
const lossOf = (snap) => snap.body.readouts.renalGlucoseLossG;
assert.equal(lossOf(lateState.public), lateState.public.energy.totals.excretion,
  '迟到回放后读数仍等于同一份已结算糖账');
assert.equal(lossOf(restarted), restarted.energy.totals.excretion,
  'JSON 重启后读数仍等于同一份已结算糖账');
const renalLoadMeal = F('renal-load-meal', K.MEAL, 1, {
  hhmm: '00:01', water: 300, carb: 800, protein: 0, fat: 0, res: 0,
  salt: 0, temp: 37, spiciness: 0, greasiness: 0,
});
const noLoadSnap = localDay([], 600);
const highLoadSnap = localDay([renalLoadMeal], 600);
assert.equal(noLoadSnap.energy.totals.excretion, 0, '无餐糖、血糖不过肾糖阈 → 账上无肾性失糖');
assert.equal(lossOf(noLoadSnap), 0, '低/无场景读数为账上已有的 0，不伪造');
assert.ok(highLoadSnap.energy.totals.excretion > 0, '超肾糖阈须在唯一账上留下失糖质量');
assert.ok(lossOf(highLoadSnap) > 0 && lossOf(highLoadSnap) === highLoadSnap.energy.totals.excretion,
  '超阈值读数须逐字等于已有账本，不另算');
// 重复读出不重扣：读数前后血池、糖账与已确认排尿逐字不变。
const glucosePoolBefore = highLoadSnap.energy.circulation.glucosePool;
const totalsBefore = clone(highLoadSnap.energy.totals);
const voidBefore = highLoadSnap.fluid.external.void.water;
assert.equal(lossOf(highLoadSnap), lossOf(highLoadSnap), '重复读出结果一致');
assert.equal(highLoadSnap.energy.circulation.glucosePool, glucosePoolBefore, '读出不二次扣血糖');
assert.deepEqual(highLoadSnap.energy.totals, totalsBefore, '读出不二次改糖账');
assert.equal(highLoadSnap.fluid.external.void.water, voidBefore, '读出不改确认排尿账');
// 同一场景多一次排尿也不改这个累计读数：它不是「某次尿样的尿糖浓度」。
const withVoidSnap = localDay([renalLoadMeal, F('renal-load-void', K.VOID, 500, { fraction: 1 })], 600);
assert.equal(withVoidSnap.body.readouts.renalGlucoseLossG, highLoadSnap.body.readouts.renalGlucoseLossG,
  '读数不随排尿量变化，不从膀胱量算浓度');
console.log(`[查体读数-尿糖账] 无餐糖 ${lossOf(noLoadSnap)} g，超阈场景 ${lossOf(highLoadSnap)} g，`
  + '逐字取同一份已结算糖账；重复读出与排尿均不改账。');

function localDay(facts, target, opts) {
  const s = initialSnapshot();
  for (const f of facts) ingest(s, f);
  settleTo(s, target, opts);
  return s;
}
const localFacts = [
  F('local-sleep', K.SLEEP, 1), F('not-wake', K.MSG, 200), F('local-wake', K.WAKE, 241),
  F('wake-again', K.WAKE, 242),
];
const together = [
  F('face', localKind.face, 241, { wakeId: 'local-wake', contactDose: 1, fullScaleContactDose: 5, relativeEyeOpening: 0.8, relativeEyeHighlight: 0.65 }),
  F('hand', localKind.touch, 241, { region: '左手', wetness: 50, drySmoothness: 20, wetSmoothness: 60 }),
  F('redness', localKind.skinStimulus, 241, { region: '左前臂', strength: 20, sensitivity: 1.5, halfLifeMin: 10 }),
  F('nasal', localKind.sneeze, 241, { region: '鼻周' }),
  F('nasal-wet', localKind.touch, 242, { region: '鼻周', surfaceWater: 3, wettedArea: 5, referenceWaterPerArea: 1, sneezeId: 'nasal' }),
  F('nasal-dry', localKind.dry, 243, { region: '鼻周' }),
  F('lower-tension', localKind.tension, 241, { load: 19, restingLoad: 1, fullScaleDelta: 100 }),
];
const exact = {};
const dayWithLocal = localDay([...together, ...localFacts, together[1]], 361, { onMinute(s, t) {
  if ([200, 241, 242, 243, 251].includes(t)) exact[t] = clone(s.body.readouts);
} });
const dayWithoutLocal = localDay(localFacts, 361);
assert.equal(exact[200].eyePuffiness, null);
assert.equal(exact[241].eyePuffiness, 80);
assert.deepEqual(exact[241].wakeFace, { pressureMark: 20, eyeBrightness: 52 });
assert.equal(exact[241].handSmoothness.左手, 40);
assert.equal(exact[241].skinRedness.左前臂, 30);
assert.equal(exact[241].menstrualTightness, 18);
assert.equal(exact[241].sneezeWetness, null);
assert.equal(exact[242].sneezeWetness, 60);
assert.equal(exact[243].sneezeWetness, 0);
assert.equal(exact[251].skinRedness.左前臂, 15);
assert.equal(dayWithLocal.body.readouts.eyePuffiness.toFixed(2), '7.26');
assert.deepEqual(dayWithLocal.fluid, dayWithoutLocal.fluid, '外部局部观察没有第二次计水');
assert.deepEqual(dayWithLocal.energy, dayWithoutLocal.energy);
assert.deepEqual(dayWithLocal.body.immune, dayWithoutLocal.body.immune);
assert.deepEqual(dayWithLocal.body.reproductive, dayWithoutLocal.body.reproductive);
assert.deepEqual(dayWithLocal.body.neural, dayWithoutLocal.body.neural);
assert.equal(dayWithLocal.facts.filter((f) => f.id === 'hand').length, 1);

const lateLocal = [...together, localFacts[2]];
const deferred = localDay(localFacts.filter((f) => f.id !== 'local-wake'), 361);
const lateLocalState = { snapshot: deferred, history: [initialSnapshot()], pendingQueue: [], public: clone(deferred) };
assert.equal(applyLate(lateLocalState, lateLocal).published, true);
const restartedLocal = restartReplay({ snapshot: deferred, public: deferred,
  history: [initialSnapshot()], pendingQueue: lateLocal });
for (const s of [lateLocalState.public, restartedLocal]) {
  assert.deepEqual(s.body.sensory.local, dayWithLocal.body.sensory.local);
  assert.deepEqual(s.body.readouts, dayWithLocal.body.readouts);
  assert.deepEqual(s.fluid, dayWithLocal.fluid);
}

const steadyWalk = [F('exertion-walk', K.ACT, 1, { phase: '开始', action: '走路', intensity: 1 })];
const [noFeedback, feedback] = [false, true].map((connectExertion) =>
  localDay(steadyWalk, 5, { connectExertion }));
assert.equal(feedback.body.neural.motorCommand, noFeedback.body.neural.motorCommand);
assert.equal(feedback.fatigue, noFeedback.fatigue);
// 只切断运动到神经，不误切激素输入：激素水平应一致，只允许新接的「交感→循环→体液→渗透压」
// 这条极弱路径带来的浮点尾差。旧版是 deepEqual，接上那条边后相对差在 1e-8 量级；
// 真有谁把运动接回激素主路，差会远超这个刻度。
for (const k of Object.keys(noFeedback.body.endocrine)) {
  const a = feedback.body.endocrine[k];
  const b = noFeedback.body.endocrine[k];
  if (typeof a === 'number' && Number.isFinite(a)) {
    assert.ok(Math.abs(a - b) <= 1e-7 * Math.max(1, Math.abs(b)),
      `只切断运动到神经，不误切激素输入：${k} 差异超限 ${a} vs ${b}`);
  } else {
    assert.deepEqual(a, b, `只切断运动到神经，不误切激素输入：${k} 应完全一致`);
  }
}
assert.ok(feedback.body.neural.sym > noFeedback.body.neural.sym);
// 交感→循环这条边在 day 层确实接通了：同一段走路，断开与接通的心率必须不同，且接通更高。
const [noSymLink, withSymLink] = [false, true].map((connectSympatheticToCirc) =>
  localDay(steadyWalk, 5, { connectSympatheticToCirc }));
assert.ok(withSymLink.body.readouts.hr > noSymLink.body.readouts.hr,
  `交感→循环接通后心率须更高：${withSymLink.body.readouts.hr} vs ${noSymLink.body.readouts.hr}`);
console.log(`[交感→循环] 五分钟走路：断开 ${noSymLink.body.readouts.hr.toFixed(3)} bpm → 接通 ${withSymLink.body.readouts.hr.toFixed(3)} bpm，平均压 ${noSymLink.body.readouts.map.toFixed(3)} → ${withSymLink.body.readouts.map.toFixed(3)}`);
console.log('[身体底层] 九系统代表读数、B01–B06 全天接线、复算/重启、运动反馈断开对照：通过');

// 免疫→循环这条边在 day 层确实接通了：同一段发烧，断开与接通的心率必须不同，且接通更高。
const feverFacts = [F('immune-link-fever', K.ILL, at(DAY1, '00:05'), { onset: 0.9 })];
const [noImmuneLink, withImmuneLink] = [false, true].map((connectImmuneToCirc) =>
  localDay(feverFacts, 60, { connectImmuneToCirc }));
assert.ok(withImmuneLink.body.readouts.hr > noImmuneLink.body.readouts.hr,
  `免疫→循环接通后心率须更高：${withImmuneLink.body.readouts.hr} vs ${noImmuneLink.body.readouts.hr}`);
console.log(`[免疫→循环] 发烧 60 分钟：断开 ${noImmuneLink.body.readouts.hr.toFixed(3)} bpm → 接通 ${withImmuneLink.body.readouts.hr.toFixed(3)} bpm，病程 ${withImmuneLink.body.readouts.immuneCourse.toFixed(3)}，平均压 ${noImmuneLink.body.readouts.map.toFixed(3)} → ${withImmuneLink.body.readouts.map.toFixed(3)}`);

// 器官灌注倍率在 day 里真的在动：接上皮肤血流与内脏灌注后，倍率不该恒为 1。
const perfusionSnap = localDay(steadyWalk, 5, {});
const perfusionNow = perfusionSnap.body.perfusion;
assert.ok(perfusionNow && Number.isFinite(perfusionNow.skin) && Number.isFinite(perfusionNow.viscera),
  `器官灌注倍率须有界有限：${JSON.stringify(perfusionNow)}`);
console.log(`[器官灌注] 五分钟走路末：皮肤倍率 ${perfusionNow.skin.toFixed(3)}、内脏倍率 ${perfusionNow.viscera.toFixed(3)}（基线 ${perfusionSnap.body.perfusionBase.skin.toFixed(1)} / ${perfusionSnap.body.perfusionBase.viscera.toFixed(1)} mL/min）`);

const subminuteBase = [
  F('seconds-sleep', K.SLEEP, 1, { second: 10 }),
  F('seconds-message', K.MSG, 241, { second: 20 }),
];
const subminuteWake = [
  F('seconds-face', localKind.face, 241, { second: 40, wakeId: 'seconds-wake', pressureMark: 22 }),
  F('seconds-wake', K.WAKE, 241, { second: 40 }),
  F('seconds-wet', localKind.touch, 242, { second: 55, region: '左手', wetness: 60, smoothness: 30 }),
  F('seconds-dry', localKind.dry, 242, { second: 58, region: '左手' }),
];
const subminuteReadouts = {};
const withSeconds = localDay([...subminuteBase, ...subminuteWake.toReversed()], 243, {
  onMinute(s, t) { if (t >= 241) subminuteReadouts[t] = clone(s.body.readouts); },
});
assert.equal(subminuteReadouts[241].eyePuffiness, null, '边界之前不预读未来醒转');
assert.equal(subminuteReadouts[242].wakeFace.pressureMark, 22, '和醒转同秒的观测不用投递先后');
const wantAt242 = 79.83333333333333 * Math.exp(-(20 / 60) / 50);
assert.ok(Math.abs(subminuteReadouts[242].eyePuffiness - wantAt242) < 1e-9, '睡眠时长与醒后衰减均保留秒');
assert.equal(subminuteReadouts[243].wakeFace.pressureMark, null, '瞬时观测不冒充下一步的现时读数');
assert.equal(subminuteReadouts[243].handSmoothness.左手, null, '按发生秒，不按到达序，先湿后擦');
const beforeSeconds = localDay(subminuteBase, 243);
const timingReplay = { snapshot: beforeSeconds, public: beforeSeconds,
  history: [initialSnapshot()], pendingQueue: [] };
assert.equal(applyLate(timingReplay, subminuteWake).published, true);
const timingRestart = restartReplay({ snapshot: beforeSeconds, public: beforeSeconds,
  history: [initialSnapshot()], pendingQueue: subminuteWake });
for (const s of [timingReplay.public, timingRestart]) {
  assert.deepEqual(s.body.sensory.local, withSeconds.body.sensory.local);
  assert.deepEqual(s.body.readouts, withSeconds.body.readouts);
  assert.deepEqual(s.body.endocrine, withSeconds.body.endocrine, '迟到睡醒回放后内分泌（含褪黑素）与原序相同');
  assert.deepEqual(s.body.neural, withSeconds.body.neural, '迟到睡醒回放后神经张力与原序相同');
}
assert.equal(withSeconds.gaps.some((gap) => gap.id === 'seconds-face'), false);
assert.equal(withSeconds.gaps.some((gap) => gap.id === 'seconds-wake'), true, '疲劳与神经激素仍按各自步长，不能冒充全面精确');
console.log('[秒级局部观测] 按时/乱序/迟到/重启一致，边界不会提前看到醒转。');

// At t=2 there have been 1m10s awake and 50s asleep, not one minute each.
const debtReadouts = {};
localDay([...subminuteBase, ...subminuteWake], 243, { onMinute(s, t) {
  if ([2, 241, 242].includes(t)) debtReadouts[t] = { ledger: s.sleep.debt, phase: s.body.sleepPhase.S };
} });
const awakeDebt = (s, min) => 1 - (1 - s) * (1 - 1 / 720) ** min;
const sleepingDebt = (s, min) => s * Math.exp(-min / 1080);
const want2 = sleepingDebt(awakeDebt(0.8, 70 / 60), 50 / 60);
const want242 = awakeDebt(sleepingDebt(awakeDebt(0.8, 70 / 60), 240.5), 20 / 60);
for (const [minute, wanted] of [[2, want2], [242, want242]]) {
  assert.ok(Math.abs(debtReadouts[minute].ledger - wanted) < 1e-12, '账本债按确认边沿和实际时长');
  assert.ok(Math.abs(debtReadouts[minute].phase - wanted) < 1e-12, '未施加周期调制时，两路债积分相同');
}
assert.ok(debtReadouts[241].ledger > debtReadouts[242].ledger, '最后一分钟先睡40秒、再醒20秒');
const whole = localDay([F('sleep-whole', K.SLEEP, 1), F('wake-whole', K.WAKE, 4)], 5);
const wholeExpected = awakeDebt(sleepingDebt(awakeDebt(0.8, 1), 3), 1);
assert.ok(Math.abs(whole.sleep.debt - wholeExpected) < 1e-12, '整分钟旧公式不变');
for (const s of [timingReplay.public, timingRestart]) {
  assert.deepEqual(s.sleep, withSeconds.sleep);
  assert.deepEqual(s.body.sleepPhase, withSeconds.body.sleepPhase);
}
// 神经张力按同一份发生秒切段：241:40 醒来，242 分钟内前 40 秒仍按睡、后 20 秒按醒。
const neuralCut = {};
localDay([F('neural-sleep', K.SLEEP, 1, { second: 10 }), F('neural-wake', K.WAKE, 241, { second: 40 })], 243, {
  onMinute(s, t) { if (t === 242) neuralCut.split = s.body.readouts.arousal; },
});
localDay([F('neural-sleep-whole', K.SLEEP, 1), F('neural-wake-whole', K.WAKE, 241)], 243, {
  onMinute(s, t) { if (t === 242) neuralCut.whole = s.body.readouts.arousal; },
});
assert.ok(Number.isFinite(neuralCut.split) && Number.isFinite(neuralCut.whole));
assert.ok(Math.abs(neuralCut.split - neuralCut.whole) > 1e-6,
  `睡醒按发生秒切段，神经觉醒度不同于整分钟口径：${neuralCut.split} vs ${neuralCut.whole}`);
console.log('[睡眠债] 边沿分段、整分钟回归、乱序与跨进程重放：通过。');

// Discrete slow solver must not expose input before the actual event.
const boundaryDrink = F('boundary-drink', K.DRINK, 2, { second: 30, water: 200 });
const waterByBoundary = {};
const quantized = localDay([boundaryDrink], 4, { onMinute(s, t) {
  waterByBoundary[t] = [s.digestion.stomach.w, s.fluid.external.drinks?.water ?? s.fluid.gi.water];
} });
const noBoundaryDrink = localDay([], 2);
assert.deepEqual(waterByBoundary[2], [noBoundaryDrink.digestion.stomach.w,
  noBoundaryDrink.fluid.external.drinks?.water ?? noBoundaryDrink.fluid.gi.water],
  '02:00 的胃肠和体液快照不能先看见 02:30 的饮水');
assert.ok(waterByBoundary[3].every((amount, i) => amount > waterByBoundary[2][i] + 100));
const boundaryWithout = localDay([], 4);
const boundaryReplay = { snapshot: boundaryWithout, public: boundaryWithout, history: [initialSnapshot()], pendingQueue: [] };
assert.equal(applyLate(boundaryReplay, [boundaryDrink]).published, true);
assert.deepEqual(boundaryReplay.public.fluid, quantized.fluid);
assert.deepEqual(boundaryReplay.public.digestion, quantized.digestion);
console.log('[摄入边界] 不提前记账，胃肠与体液同一结算边界；迟到回放一致。');

const flowFacts = [
  F('mid-walk', K.ACT, 2, { second: 15, phase: '开始', action: '走路', intensity: 1 }),
  F('mid-stop', K.ACT, 2, { second: 18, phase: '停止', action: '走路', intensity: 0 }),
  F('mid-rise', K.POSE, 2, { second: 20, phase: '起身', posture: '站' }),
  F('duplicate-rise', K.POSE, 2, { second: 23, phase: '起身', posture: '站' }),
  F('mid-sit', K.POSE, 2, { second: 40, phase: '坐下', posture: '静坐' }),
];
const circTrace = new Map();
let integratedBreathingWater = 0;
let lastSecondProxy = 0;
const flowCorrect = localDay(flowFacts.toReversed(), 4, {
  onBodyFlow(t, circ, resp) {
    for (const row of circ) circTrace.set(row.t, row);
    integratedBreathingWater += resp.reduce((sum, r) => sum + r.insensibleWater / 60, 0);
    lastSecondProxy += resp.at(-1).insensibleWater;
    assert.equal(resp.length, 60);
  },
});
assert.equal(circTrace.get(139)?.posture, '静坐', '起身前不能用未来姿态');
assert.ok(circTrace.get(139).central - circTrace.get(140).central > 200, '确认起身当秒才发生转移');
assert.ok(Math.abs(circTrace.get(142).central - circTrace.get(143).central) < 100, '同一站立段重复确认不重复转移');
assert.equal(circTrace.get(160).posture, '静坐', '同分钟的坐下保留');
assert.ok(Math.abs(integratedBreathingWater - lastSecondProxy) > 1e-4, '对照必须能区分积分与用末秒外推');
assert.ok(Math.abs(flowCorrect.fluid.external.insensible.water - integratedBreathingWater) < 1e-9);
const noPose = localDay(flowFacts.slice(0, 2), 4);
const flowReplay = { snapshot: noPose, public: noPose, history: [initialSnapshot()], pendingQueue: [] };
assert.equal(applyLate(flowReplay, flowFacts.slice(2)).published, true);
const flowRestart = restartReplay({ ...flowReplay, snapshot: noPose, public: noPose, pendingQueue: flowFacts.slice(2) });
for (const state of [flowReplay.public, flowRestart]) {
  assert.deepEqual(state.pose, flowCorrect.pose);
  assert.deepEqual(state.fluid, flowCorrect.fluid);
  assert.deepEqual(state.body.circulation, flowCorrect.body.circulation);
}
console.log('[循环—呼吸—体液] 姿势按发生秒、呼吸失水按逐秒积分，迟到和重启一致。');

const clockFacts = [
  F('clock-start', K.ACT, 2, { second: 15, phase: '开始', action: '走路', intensity: 1 }),
  F('clock-stop', K.ACT, 3, { second: 5, phase: '停止', action: '走路' }),
];
const timeline = [new Map(), new Map()];
const clockCuts = new Map();
const aligned = localDay(clockFacts.toReversed(), 5, {
  onBodyFlow(_t, circ, resp) {
    for (const r of circ) timeline[0].set(r.t, r.activity > 0);
    for (const r of resp) timeline[1].set(r.t, r.muscleDemand > 75);
  },
  onMinute(s, t) { clockCuts.set(t, { dose: s.activity.minutes, used: s.energy.totals.utilization }); },
});
assert.equal(clockCuts.get(2).dose, 0, '02:15 的活动不得在 02:00 快照提前入账');
assert.equal(clockCuts.get(2).used, localDay([], 2).energy.totals.utilization);
assert.ok(Math.abs(clockCuts.get(3).dose - 45 / 60) < 1e-9);
assert.ok(Math.abs(clockCuts.get(4).dose - 50 / 60) < 1e-9);
assert.ok(clockCuts.get(3).used > localDay([], 3).energy.totals.utilization);
for (const [second, active] of [[135, false], [136, true], [185, true], [186, false]]) {
  assert.equal(timeline[0].get(second), active, '循环流水按同一个秒窗');
  assert.equal(timeline[1].get(second), active, '呼吸流水按同一个秒窗');
}
const beforeClock = localDay([], 5);
const clockReplay = { snapshot: beforeClock, public: beforeClock, history: [initialSnapshot()], pendingQueue: [] };
assert.equal(applyLate(clockReplay, clockFacts).published, true);
const clockRestart = restartReplay({ snapshot: beforeClock, public: beforeClock, history: [initialSnapshot()], pendingQueue: clockFacts });
for (const state of [clockReplay.public, clockRestart]) {
  assert.deepEqual(state.activity, aligned.activity);
  assert.deepEqual(state.fluid, aligned.fluid);
  assert.deepEqual(state.energy, aligned.energy);
  assert.deepEqual(state.body.circulation, aligned.body.circulation);
  assert.deepEqual(state.body.respiration, aligned.body.respiration);
}
const atOrigin = F('clock-origin', K.ACT, 0, { phase: '开始', action: '走路', intensity: 1 });
const originBase = localDay([], 1);
const originReplay = { snapshot: originBase, public: originBase, history: [initialSnapshot()], pendingQueue: [] };
assert.equal(applyLate(originReplay, [atOrigin]).published, true, '零点发生的活动从初始帧重放');
assert.deepEqual(originReplay.public.activity, localDay([atOrigin], 1).activity);
const checkpointAt2 = localDay([], 2);
const checkpointReplay = { snapshot: beforeClock, public: beforeClock, history: [checkpointAt2], pendingQueue: [] };
assert.equal(applyLate(checkpointReplay, clockFacts).published, true, '分钟边界的检查点可重放尚未生效的活动');
assert.deepEqual(checkpointReplay.public.energy, aligned.energy);
console.log('[活动同轴] 活动不透支未来，心肺、耗能、迟到回放和重启同轴。');

// ---- 测试（N11）：睡醒那一分钟三边共用一份切段 ----
const shared = new Map();
const splitSeen = {};
localDay([...subminuteBase, ...subminuteWake], 243, {
  onSleepSegments(t, segment) { if (t === 2 || t === 242) shared.set(t, segment); },
  onMinute(s, t) {
    if ([241, 242, 243].includes(t)) {
      splitSeen[t] = {
        debt: s.sleep.debt, arousal: s.body.readouts.arousal,
        cortisol: s.body.readouts.cortisol, melatonin: s.body.endocrine.melatonin,
      };
    }
  },
});
const seg242 = shared.get(242);
assert.deepEqual(seg242.segments, [{ seconds: 40, asleep: true }, { seconds: 20, asleep: false }],
  `醒转分钟切成 40 s 睡 + 20 s 醒：${JSON.stringify(seg242.segments)}`);
assert.equal(seg242.asleepSeconds, 40, '睡段的睡时长是三边共用的一个数');
assert.equal(seg242.awakeSeconds, 20, '醒段的醒时长也是三边共用的一个数');
assert.deepEqual(shared.get(2).segments, [{ seconds: 10, asleep: false }, { seconds: 50, asleep: true }],
  '入睡分钟同样按发生秒切成 10 s 醒 + 50 s 睡');
// 神经张力按同一份切段展开成整秒，再按睡/醒与运动剂量合并。
const zeroMove = { dose: 0, perSecond: Array(60).fill(0) };
const neuralParts = neuralSegmentsOf(zeroMove, seg242, {});
const neuralAsleep = neuralParts.reduce((n, part) => n + (part.input.asleep ? part.seconds : 0), 0);
assert.equal(neuralAsleep, seg242.asleepSeconds, '神经张力消费的睡时长与债务/内分泌一致');
assert.equal(neuralParts.reduce((n, part) => n + part.seconds, 0), 60, '神经切段合计仍是一分钟');
// 睡眠债按同一份切段逐段积分，不再整分钟算清醒。
const debtAfterSplit = advanceDebtMinutes(advanceDebtMinutes(splitSeen[241].debt,
  seg242.asleepSeconds / 60, true), seg242.awakeSeconds / 60, false);
assert.ok(Math.abs(splitSeen[242].debt - debtAfterSplit) < 1e-15,
  `账本债按 40/20 逐步积分：${splitSeen[242].debt} vs ${debtAfterSplit}`);
const debtIfWholeAwake = advanceDebtMinutes(splitSeen[241].debt, 1, false);
const debtIfWholeAsleep = advanceDebtMinutes(splitSeen[241].debt, 1, true);
assert.ok(Math.abs(splitSeen[242].debt - debtIfWholeAwake) > 1e-4,
  `醒转那一分钟不再整分钟算清醒：${splitSeen[242].debt} vs ${debtIfWholeAwake}`);
assert.ok(Math.abs(splitSeen[242].debt - debtIfWholeAsleep) > 1e-4,
  `也不再整分钟算睡着：${splitSeen[242].debt} vs ${debtIfWholeAsleep}`);
// 内分泌：同一分钟不再整分钟按醒/睡喂褪黑素目标，而是落在两者之间。
const endocrineBounds = {};
localDay([...subminuteBase, F('boundary-wake', K.WAKE, 242)], 243, {
  onMinute(s, t) { if (t === 242) endocrineBounds.wholeAwake = s.body.endocrine.melatonin; },
});
localDay([...subminuteBase, F('late-wake', K.WAKE, 243)], 243, {
  onMinute(s, t) { if (t === 242) endocrineBounds.wholeAsleep = s.body.endocrine.melatonin; },
});
assert.ok(splitSeen[242].melatonin > endocrineBounds.wholeAwake + 0.1,
  `褪黑素不再整分钟算醒：${splitSeen[242].melatonin} 应高于 ${endocrineBounds.wholeAwake}`);
assert.ok(splitSeen[242].melatonin < endocrineBounds.wholeAsleep - 0.1,
  `褪黑素也不再整分钟算睡：${splitSeen[242].melatonin} 应低于 ${endocrineBounds.wholeAsleep}`);
// 整分钟边界（主场景 07:32:00 醒）沿用原口径，四个读数与改动前逐位相同。
const mainPinned = initialSnapshot();
for (const f of FACTS) ingest(mainPinned, f);
const mainAt = {};
settleTo(mainPinned, END, { onMinute(s, t) {
  if (t === 1892 || t === END) {
    mainAt[t] = {
      debt: s.sleep.debt, arousal: s.body.readouts.arousal,
      cortisol: s.body.readouts.cortisol, melatonin: s.body.endocrine.melatonin,
    };
  }
} });
// 2026-12-06 两次改动都落在这两个 arousal 上，其余三项一直逐位相同：
//  1) 出汗基线校准（4.8→1 mL/min，见 scripts/sim-body-thermal-motion.mjs 的 SWEAT_INSENSIBLE_MLMIN /
//     SWEAT_ACTIVE_ONSET）：t=1892 由 0.24310490481816222 降到 0.15159657163917167；
//  2) 环境温度不再写死 22 度、改为按室外推室内（冬天屋里 20.5 上下）：出汗更少，经热-交感链再降，
//     t=1892 由 0.15159657163917167 降到 0.13226443807624588。
// 这几个数是「合成室外曲线」下的基准；带 --outdoor 真样本时环境温度不同，读数本来就该变，所以跳过。
if (!OUTDOOR_SAMPLES) {
  assert.equal(mainAt[1892].debt, 0.6041731560408958, '整分钟边界醒转：睡眠债与改动前逐位相同');
  assert.equal(mainAt[1892].arousal, 0.13226443807624588, '整分钟边界醒转：神经张力（出汗校准 + 室内温度后）');
  // 2026-12-06 接上「交感张力→循环」与「皮质醇→糖异生」两条边后，皮质醇与全天末的神经张力
  // 各动了 1e-5 量级（340.2339488981755 → 340.2339551586989、0.1767717003394053 → 0.17676426130073536、
  // 351.44139678048623 → 351.4414010758878）：交感改心率、心率改体液、体液改渗透压，再回到激素。
  // 睡眠债与褪黑素一格没动，说明被牵动的只是这条慢回路，不是睡眠或昼夜节律。
  assert.equal(mainAt[1892].cortisol, 340.2339551607065, '整分钟边界醒转：皮质醇（交感→循环慢回路后）');
  assert.equal(mainAt[1892].melatonin, 78.89741249956798, '整分钟边界醒转：褪黑素与改动前逐位相同');
  assert.equal(mainAt[END].debt, 0.6192812426713471, `全天末债与改动前逐位相同：${mainAt[END].debt}`);
  // 汗盐改按生理浓度之后，这条跟着动了一点：汗带走的水少了、盐也少了，血浆渗透压不再往下掉，
  // 慢回路（渗透压→ADH/醛固酮→血量→压力）末段的张力因此高了 0.0028。另外七条仍逐位不变。
  assert.equal(mainAt[END].arousal, 0.1796207570885478, `全天末神经张力（交感→循环慢回路后）：${mainAt[END].arousal}`);
  assert.equal(mainAt[END].cortisol, 351.4414010772651, `全天末皮质醇（交感→循环慢回路后）：${mainAt[END].cortisol}`);
  assert.equal(mainAt[END].melatonin, 54.610572607431365, `全天末褪黑素与改动前逐位相同：${mainAt[END].melatonin}`);
}
const relative = (a, b) => Math.abs(a - b) / Math.abs(a);
const splitTables = {
  sleepDebt: [splitSeen[242].debt, 0.6407192575109502],
  tension: [splitSeen[242].arousal, 0.1987887544330349],
  cortisol: [splitSeen[242].cortisol, 205.55561123114845],
  melatonin: [splitSeen[242].melatonin, 77.26077065685132],
};
console.log(`[睡醒切段] t=242 同一分钟三边都按 40 s 睡 + 20 s 醒；债 ${splitSeen[242].debt}`
  + `，神经 ${splitSeen[242].arousal}，褪黑素 ${splitSeen[242].melatonin.toFixed(4)}`
  + `（整分钟全醒 ${endocrineBounds.wholeAwake.toFixed(4)}、全睡 ${endocrineBounds.wholeAsleep.toFixed(4)}）。`);
console.log(`[睡醒切段] 改动前相对误差：睡眠债 ${relative(...splitTables.sleepDebt).toExponential(2)}`
  + `，神经张力 ${relative(...splitTables.tension).toExponential(2)}`
  + `，皮质醇 ${relative(...splitTables.cortisol).toExponential(2)}`
  + `，褪黑素 ${relative(...splitTables.melatonin).toExponential(2)}（此项按设计改口径）。`);

// 模拟结束那一刻的读数落盘。只写文件，不打印、不接任何提示词或行为判断。
// T0 是 +08:00 的午夜，END 是结束分钟序数；加 8 小时再去掉 Z，得到本地带时区的时间串。
function emitBodyState(snap, path) {
  const r = snap.body.readouts ?? {};
  const readouts = {};
  const pick = (key, value) => { if (Number.isFinite(value)) readouts[key] = value; };
  pick('coreTemp', r.coreTemp);
  pick('skinTemp', r.skinTemp);
  pick('hr', r.hr);
  pick('map', r.map);
  pick('hematocritFraction', r.hematocritFraction);
  pick('spo2', r.spo2);
  // 第一批查体读数：呼吸频率、甲功三项、已确认排尿量，与 b.readouts 同一来源。
  pick('respRate', r.respRate);
  pick('tsh', r.tsh);
  pick('t3', r.t3);
  pick('t4', r.t4);
  pick('voidedMl', r.voidedMl);
  // 肾性累计失糖与 b.readouts 同一来源：缺项时 pick 自动留空，不写 0。
  pick('renalGlucoseLossG', r.renalGlucoseLossG);
  // 化验子系统：肌酐、血脂四项、肝酶两项。同样只写算出来的，缺项留空。
  // 尿素氮这一项【不导出】：它由肝的氮分流累计驱动，而 day 的默认夹具一天只有一顿含 10 g
  // 蛋白的早餐（正常人 60–80 g），生成量远不够抵掉 0.066 L/min 的清除，跑到 1920 分钟会衰减到
  // 0.0002 mmol/L。那是夹具不像一日三餐，不是模块算错；等夹具改成真实三餐（会动八条钉值、
  // 要用户点头）再把它加回来。现在导出去只会让人以为是坏的。
  pick('creatinineUmolPerL', r.creatinineUmolPerL);
  pick('tgMmolPerL', r.tgMmolPerL);
  pick('tcMmolPerL', r.tcMmolPerL);
  pick('ldlMmolPerL', r.ldlMmolPerL);
  pick('hdlMmolPerL', r.hdlMmolPerL);
  pick('altUL', r.altUL);
  pick('astUL', r.astUL);
  pick('glucose', snap.energy?.circulation?.glucosePool);
  const atISO = new Date(T0 + END * 60000 + 8 * 3600000).toISOString().replace(/\.\d{3}Z$/, '+08:00');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({
    at: atISO, minute: END, source: 'sim-body-day', readouts,
  }), 'utf8');
}
if (EMIT_STATE_PATH) emitBodyState(baseSnap, EMIT_STATE_PATH);
}
