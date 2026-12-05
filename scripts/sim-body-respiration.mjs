// 独立呼吸短时模拟：闷教室→走动→坐下（按秒），外加净代谢酸/缓冲/肾回补场景。
// 三段分开记：肺交换(o2Uptake/co2Removal) → 血输送(o2Delivered=实际肌肉供给) → 组织耗用(tissueO2Use/tissueCO2Prod)；
// 气体库存与流量同一时刻算；pH 只由 CO₂ 与缓冲库存算出，不回灌第二遍。
// 净代谢酸后 buffer 先降，呼吸独立排 CO₂ 使 pH 先近常而 buffer 仍低，慢代谢回补 1.5 + 肾净排酸 0.5 才补回。
// 肾回补复用 sim-body-renal-ledger 的 netAcid 事件，同 id 幂等、确认排尿不重算。
// TDD：断言先于实现写好。合同见 docs/ai拟人化/身体框架/呼吸系统/02-运作规格.md 第十节。
// 肾→呼吸闭环：上游唯一肾账本把它「本次新增碱当量」用同一游标(事件 id)移交；
// renalBufferDelta 只在该游标对应的那一秒入账一次，检查点带游标，重投不二次计入；
// renalVentilation 打开时有效 pH 反馈调通气目标，碱修复使 pH 回升→通气相对回落。
// 数字均为合成设定。保留固定供氧对照，另从循环模拟接收实际分区血流。
// 跑法：node scripts/sim-body-respiration.mjs
import assert from 'node:assert/strict';
import { run as runRenal, applyEvent as applyRenal, near as nearRenal } from './sim-body-renal-ledger.mjs';
import { simulate as simulateCirculation } from './sim-body-circulation.mjs';

const P = Object.freeze({
  DT: 1,
  DEAD_SPACE: 150,
  CO2_SCALE: 0.4, O2_SCALE: 1.0,   // 库存(mL)→分压(mmHg)：co2 100→40，o2 100→100
  VENT_GAIN: 1.2,
  PI_O2: 149, O2_FRAC_REF: 0.209,
  AMBIENT: {
    fresh: { co2: 0.3, o2: 0.209 },
    stuffy: { co2: 8, o2: 0.200 },
  },
  RQ: 0.8,
  TAU_TIDAL: 4, TAU_FREQ: 7,
  SIT: { tidal: 500, freq: 12, demand: 250, supply: 250 },
  WALK: { tidal: 900, freq: 22, demand: 1000, supply: 1000 },
  COMP: { tidal: 520, freq: 12.5 },  // 代谢酸中毒时的独立代偿通气
  WALK_FROM: 20, WALK_TO: 50,
  VA_BASE: 4.2, VA_MAX: 18,
  BUFFER0: 24, ACID_LOAD: 2, MET_TOTAL: 1.5, MET_WINDOW: 30,
  HH_K: 0.03, HH_BASE: 6.1,
  PH_NORM: 7.40, PH_SPAN: 0.15, VENT_PH_GAIN: 0.5, // 肾碱→通气反馈：pH 偏离 7.40 越多代偿通气越强
});
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const near = (a, b, msg, tol = 1e-6) => assert.ok(Math.abs(a - b) < tol, `${msg}: ${a} vs ${b}`);
const sum = (rows, k) => rows.reduce((s, r) => s + r[k], 0);

// ===========================================================================
// 实现：纯函数，按秒推进；肺交换/输送/组织耗用三段分开，缓冲与气体各走各账
// ===========================================================================
function kidneyOnce() {
  const ev = { id: 'netacid-resp', kind: 'netAcid', at: 't=80', acid: 0.5, newBuffer: 0.5 };
  const once = applyRenal(runRenal([]), ev);
  const replay = applyRenal(once, ev);
  const voided = applyRenal(once, { id: 'void-resp', kind: 'void', at: 't=80', fraction: 1 });
  return { once, replay, voided, buffer: once.sources.buffer };
}

export function simulate({
  ambient = 'fresh', profile = 'rest', acidAt = null,
  compensateAcid = false, kidney = false, duration = 90, circulation = null,
  from = null, walkingOf = null, circulationOf = null, activityOf = null,
  renalBufferDelta = 0, renalVentilation = false, renalCursor = null,
} = {}) {
  const amb = P.AMBIENT[ambient];
  const piO2 = P.PI_O2 * (amb.o2 / P.O2_FRAC_REF);
  const kidneyBuffer = kidney ? kidneyOnce().buffer : 0;
  let o2 = from ? from.o2 : 100;
  let co2 = from ? from.co2 : 100;
  let buffer = from ? from.buffer : P.BUFFER0;
  let tidal = from ? from.tidal : P.SIT.tidal;
  let freq = from ? from.freq : P.SIT.freq;
  let acidDone = from ? from.acidDone : false;
  let venousPo2 = 0, venousSo2 = 0;
  const rows = [];
  const t0 = from ? from.t : 0;

  // 同一游标移交：游标是上游唯一肾账本的事件 id（见测试 10），随检查点序列化。
  // 检查点已记同一游标即视为该笔已入账；重投同笔不再加碱。
  assert.ok(Number.isFinite(renalBufferDelta) && renalBufferDelta >= 0, '新增补碱必须有限非负');
  const hasCursor = renalCursor !== null;
  const receiptKey = hasCursor ? JSON.stringify(renalCursor) : null;
  const renalReceipts = { ...from?.renalReceipts };
  const priorDelta = hasCursor ? renalReceipts[receiptKey] : undefined;
  if (priorDelta !== undefined && renalBufferDelta > 0) {
    assert.equal(renalBufferDelta, priorDelta, '同一补碱游标载荷冲突');
  }
  const renalAlreadyApplied = hasCursor ? priorDelta !== undefined : from?.renalBufferApplied === true;
  let renalAppliedThisRun = from?.renalBufferApplied === true;
  let effectiveCursor = from?.renalCursor ?? null;

  for (let t = t0 + 1; t <= duration; t++) {
    const bufferBefore = buffer;
    let renalEvt = 0;
    // 本次新增碱当量只在第一秒入账一次；累计值绝不每秒重复入账。
    if (renalBufferDelta !== 0 && t === t0 + 1 && !renalAlreadyApplied) {
      buffer += renalBufferDelta;
      renalEvt = renalBufferDelta;
      renalAppliedThisRun = true;
      if (hasCursor) {
        renalReceipts[receiptKey] = renalBufferDelta;
        effectiveCursor = renalCursor;
      }
    }

    const flow = circulationOf ? circulationOf(t) : circulation?.[t - 1];
    if (circulation || circulationOf) assert.equal(flow?.t, t, '循环和气体交换须结算同一秒');
    const walking = walkingOf ? walkingOf(t)
      : flow ? flow.activity > 0 : profile === 'walk' && t > P.WALK_FROM && t <= P.WALK_TO;
    const activity = activityOf ? activityOf(t) : Number(walking);
    assert.ok(Number.isFinite(activity) && activity >= 0 && activity <= 1, '通气活动强度须在 [0,1]');
    // 复用既有静息与活动锚点；合成中间强度按实做剂量插值。
    const blend = (key) => P.SIT[key] + activity * (P.WALK[key] - P.SIT[key]);
    let target = activity === 0 ? P.SIT : activity === 1 ? P.WALK
      : { tidal: blend('tidal'), freq: blend('freq'), demand: blend('demand'), supply: blend('supply') };
    if (acidAt !== null && compensateAcid && t > acidAt && t <= acidAt + P.MET_WINDOW) {
      target = { tidal: P.COMP.tidal, freq: P.COMP.freq, demand: P.SIT.demand, supply: P.SIT.supply };
    }
    // 步初血气只依赖步初库存，先于通气目标算，供肾碱→pH 反馈读取。
    const pao2 = P.O2_SCALE * o2, paco2 = P.CO2_SCALE * co2;
    const spo2 = pao2 >= 95 ? 98 : clamp(98 - (95 - pao2) * 0.5, 0, 98);
    if (renalVentilation) {
      // 有效 pH 反馈：酸中毒(pH↓)按偏离度放大通气目标（呼吸代偿）；
      // 肾补碱使 pH 回升 → 偏离度缩小 → 通气目标回落。气体账仍走原有逐步守恒。
      const pHStart = P.HH_BASE + Math.log10(buffer / (P.HH_K * paco2));
      const phDeficit = clamp((P.PH_NORM - pHStart) / P.PH_SPAN, 0, 1);
      const ventFactor = 1 + phDeficit * P.VENT_PH_GAIN;
      target = { ...target, tidal: target.tidal * ventFactor, freq: target.freq * ventFactor };
    }
    tidal += (target.tidal - tidal) / P.TAU_TIDAL;
    freq += (target.freq - freq) / P.TAU_FREQ;
    const VA = Math.max(0, tidal - P.DEAD_SPACE) * freq; // mL/min
    const VA_L = VA / 1000;

    // 同一时刻：库存取步初，流量由步初库存算
    const co2Removal = Math.max(0, P.VENT_GAIN * VA_L * (paco2 - amb.co2));
    const o2Uptake = Math.max(0, P.VENT_GAIN * VA_L * (piO2 - pao2));
    // 联验用实际各区血流与本步血氧；输氧上限和组织的实际耗氧分开。
    const oxygenPerMl = (1.34 * 130 * spo2 / 100 + 0.03 * pao2) / 1000;
    const muscleDelivery = flow ? flow.muscleFlow * oxygenPerMl : target.supply;
    const o2Delivered = flow ? flow.total * oxygenPerMl : target.supply;
    const muscleDemand = flow ? 75 + 675 * flow.activity : target.demand;
    const otherDemand = flow ? 175 : 0;
    const tissueO2Use = Math.min(muscleDemand, muscleDelivery)
      + Math.min(otherDemand, o2Delivered - muscleDelivery);
    const tissueCO2Prod = P.RQ * tissueO2Use;

    // 混合静脉血气：Fick 原理（91 venous_blood_gas；02 第 5 步算法）
    const HEMOGLOBIN_G_DL = 13;
    const coLmin = flow ? flow.total / 1000 : 5;
    const caO2 = 1.34 * HEMOGLOBIN_G_DL * spo2 / 100 + 0.003 * pao2; // mL/dL
    const cvO2 = caO2 - tissueO2Use / (coLmin * 10);
    const hillP = (sO2) => {
      const x = clamp(sO2 / 100, 0.05, 0.99);
      return Math.pow((26 ** 2.7) * (x / (1 - x)), 1 / 2.7);
    };
    const svO2Raw = clamp((cvO2 / (1.34 * HEMOGLOBIN_G_DL)) * 100, 5, 99);
    venousPo2 = hillP(svO2Raw);
    venousSo2 = clamp(((cvO2 - 0.003 * venousPo2) / (1.34 * HEMOGLOBIN_G_DL)) * 100, 5, 99);

    // 缓冲账：与气体账互不写对方（bufferBefore 已在步首、肾碱入账之前抓取）
    let acidEvt = 0, metEvt = 0, kidneyEvt = 0;
    if (acidAt !== null && !acidDone && t >= acidAt) {
      buffer -= P.ACID_LOAD; acidEvt = P.ACID_LOAD; acidDone = true;
    }
    if (acidAt !== null && t > acidAt + P.MET_WINDOW && t <= acidAt + 2 * P.MET_WINDOW) {
      metEvt = P.MET_TOTAL / P.MET_WINDOW; buffer += metEvt;
    }
    if (acidAt !== null && t === acidAt + 2 * P.MET_WINDOW && kidney) {
      kidneyEvt = kidneyBuffer; buffer += kidneyEvt;
    }

    const pH = P.HH_BASE + Math.log10(buffer / (P.HH_K * paco2)); // 只算不回灌
    const effortNorm = clamp((VA_L - P.VA_BASE) / (P.VA_MAX - P.VA_BASE), 0, 1);
    const co2Norm = clamp((paco2 - 40) / 20, 0, 1);
    const acidNorm = clamp((P.BUFFER0 - buffer) / 4, 0, 1); // 代谢酸，不看 pH
    const breathlessness = 100 * clamp(0.5 * effortNorm + 0.3 * co2Norm + 0.2 * acidNorm, 0, 1);

    const o2Before = o2, co2Before = co2;
    o2 = o2Before + (o2Uptake - tissueO2Use) * P.DT / 60;
    co2 = co2Before + (tissueCO2Prod - co2Removal) * P.DT / 60;
    const o2After = o2, co2After = co2, bufferAfter = buffer;

    rows.push({
      t, ambient, profile, tidal, freq, VA, VA_L,
      insensibleWater: 0.35 + 0.15 * Math.min(2, VA_L / 4.2), // 不显性失水 mL/min，随通气上升
      o2Before, o2After, co2Before, co2After, pao2, paco2,
      o2Uptake, co2Removal, o2Delivered, muscleDelivery, muscleDemand, tissueO2Use, tissueCO2Prod,
      bufferBefore, bufferAfter, acidEvt, metEvt, kidneyEvt, renalEvt,
      pH, spo2, effortNorm, co2Norm, acidNorm, breathlessness,
      venousPo2, venousSo2,
    });
  }
  return {
    rows, piO2,
    // state 是可序列化检查点：带同一游标与已入账标记，供上游下一时段原样移交。
    state: {
      t: duration, o2, co2, buffer, tidal, freq, acidDone, venousPo2, venousSo2,
      renalBufferApplied: renalAppliedThisRun, renalCursor: effectiveCursor, renalReceipts,
    },
  };
}

if (import.meta.main) {
// ===========================================================================
// 红灯：断言先于实现写好（simulate / kidneyOnce 为函数声明，可提前调用）
// ===========================================================================
const main = simulate({ ambient: 'stuffy', profile: 'walk' });
const fresh = simulate({ ambient: 'fresh', profile: 'walk' });
const rest = simulate({ ambient: 'fresh', profile: 'rest' });
const ACID_AT = 20;
const acid = simulate({ ambient: 'fresh', profile: 'rest', acidAt: ACID_AT, compensateAcid: true, kidney: true });
const acidNoKidney = simulate({ ambient: 'fresh', profile: 'rest', acidAt: ACID_AT, compensateAcid: true, kidney: false });
const kidney = kidneyOnce();

// 1. 无活动对照：静息新空气不喘、pH 近 7.40、气体库存不漂
assert.equal(rest.rows.length, 90, '须产出 t=1..90');
assert.ok(rest.rows.every((r) => r.breathlessness < 1), '无活动不喘');
assert.ok(Math.abs(rest.rows.at(-1).pH - 7.40) < 0.02, '无活动 pH 近 7.40');
const restTail = rest.rows.slice(-10);
const spread = (k) => Math.max(...restTail.map((r) => r[k])) - Math.min(...restTail.map((r) => r[k]));
assert.ok(spread('o2Before') < 1e-3 && spread('co2Before') < 1e-3, '无活动气体库存收敛不漂');
console.log('[测试1] 无活动对照（不喘 / pH 近 7.40 / 库存稳）：通过');

// 2. 环境对照：同节律（静息）下闷教室 CO₂ 更高、更喘、血氧不高于新空气
const stuffyCalm = simulate({ ambient: 'stuffy', profile: 'rest' }).rows.at(-1);
const freshCalm = rest.rows.at(-1);
assert.ok(stuffyCalm.paco2 > freshCalm.paco2 + 5, '闷教室 PaCO₂ 高于新空气 ≥5 mmHg');
assert.ok(stuffyCalm.breathlessness > freshCalm.breathlessness, '闷教室更喘');
assert.ok(stuffyCalm.spo2 <= freshCalm.spo2, '闷教室血氧不高于新空气');
console.log('[测试2] 环境对照（闷教室 vs 新空气）：通过');

// 3. 逐步守恒 + 库存与流量同一时刻 + 行间首尾相接
const residual = { o2: 0, co2: 0, buffer: 0 };
for (const r of main.rows) {
  near(r.paco2, P.CO2_SCALE * r.co2Before, `t=${r.t} 分压取自步初库存`);
  near(r.pao2, P.O2_SCALE * r.o2Before, `t=${r.t} 氧分压取自步初库存`);
  near(r.o2After, r.o2Before + (r.o2Uptake - r.tissueO2Use) * P.DT / 60, `t=${r.t} O₂ 逐步守恒`, 1e-9);
  near(r.co2After, r.co2Before + (r.tissueCO2Prod - r.co2Removal) * P.DT / 60, `t=${r.t} CO₂ 逐步守恒`, 1e-9);
  near(r.bufferAfter, r.bufferBefore - r.acidEvt + r.metEvt + r.kidneyEvt, `t=${r.t} 缓冲逐步守恒`, 1e-9);
  for (const k of ['o2Before', 'co2Before', 'bufferAfter', 'pao2', 'paco2', 'pH', 'spo2']) {
    assert.ok(r[k] >= 0, `t=${r.t} ${k} 不得为负：${r[k]}`);
  }
  residual.o2 = Math.max(residual.o2, Math.abs(r.o2After - r.o2Before - (r.o2Uptake - r.tissueO2Use) * P.DT / 60));
  residual.co2 = Math.max(residual.co2, Math.abs(r.co2After - r.co2Before - (r.tissueCO2Prod - r.co2Removal) * P.DT / 60));
}
for (let i = 1; i < main.rows.length; i++) {
  near(main.rows[i].o2Before, main.rows[i - 1].o2After, `t=${i + 1} O₂ 首尾相接`);
  near(main.rows[i].co2Before, main.rows[i - 1].co2After, `t=${i + 1} CO₂ 首尾相接`);
}
console.log('[测试3] 逐步守恒 + 同刻库存/流量 + 行间接续：通过');

// 4. 三段分开 + 血氧稳定仍可喘（费力单列）
const stuffyRest = main.rows[19]; // t=20 闷教室静坐
const walk = main.rows[44]; // t=45 走动
near(walk.o2Delivered, P.WALK.supply, '血输送＝实际肌肉供给输入');
near(walk.tissueO2Use, Math.min(P.WALK.demand, P.WALK.supply), '组织耗用只受实际供给限幅');
assert.ok(walk.o2Uptake > 0 && walk.co2Removal > 0 && walk.tissueCO2Prod > 0, '肺交换/组织产气都在账');
assert.ok(walk.effortNorm > 0.7 && walk.breathlessness > 30, '走动费力抬高喘感');
const walkFresh = fresh.rows[44], restFresh = rest.rows[19]; // 新空气下同场景：血氧稳定仍喘
assert.ok(walkFresh.spo2 >= restFresh.spo2 - 0.5, '新空气走动血氧未掉（仍喘）');
assert.ok(walkFresh.breathlessness > restFresh.breathlessness + 30, '血氧稳定但喘感大幅上升');
assert.ok(0.5 * walk.effortNorm + 0.3 * walk.co2Norm + 0.2 * walk.acidNorm > 0
  && Math.abs(walk.breathlessness - 100 * (0.5 * walk.effortNorm + 0.3 * walk.co2Norm + 0.2 * walk.acidNorm)) < 1e-6,
  '喘感含费力项，且 pH 未二次计入');
console.log('[测试4] 肺交换/输送/组织耗用分开 + 血氧稳定仍喘：通过');

// 5. 停下逐步恢复（不单步归位）
const peak = main.rows[49], justSit = main.rows[50], midSit = main.rows[65], lateSit = main.rows[79];
assert.ok(justSit.breathlessness < peak.breathlessness, '坐下当秒喘感开始回落');
assert.ok(peak.effortNorm > justSit.effortNorm && justSit.effortNorm > midSit.effortNorm
  && midSit.effortNorm > lateSit.effortNorm, '费力逐秒回落而非单步归位');
assert.ok(justSit.tidal > P.SIT.tidal && midSit.tidal > P.SIT.tidal, '潮气量逐步回落，未一步跳回静息');
assert.ok(lateSit.breathlessness < peak.breathlessness * 0.2
  && lateSit.breathlessness <= stuffyCalm.breathlessness, '停久后喘感远低于走动峰、向环境基线收敛');
console.log('[测试5] 停下逐步恢复：通过');

// 6. 净代谢酸：buffer 降 → pH 酸 → 呼吸独立排 CO₂ 使 pH 近常而 buffer 仍低 → 慢回补补满
near(acid.rows[0].bufferBefore, P.BUFFER0, '起始缓冲 24');
near(acid.rows[0].pH, 7.40, '起始 pH 7.40', 0.02);
const atAcid = acid.rows[ACID_AT - 1]; // t=20 扣酸当秒
near(atAcid.bufferAfter, 22, '净代谢酸一次扣 2 → buffer 22');
assert.ok(atAcid.pH < 7.38, '酸中毒 pH 下降');
const compensated = acid.rows[ACID_AT + P.MET_WINDOW - 1]; // t=50 代偿期
near(compensated.bufferAfter, 22, '代偿期 buffer 仍 22（排 CO₂ 不加碱）');
assert.ok(compensated.paco2 < 39, '代偿期 PaCO₂ 已下压');
assert.ok(Math.abs(compensated.pH - 7.40) < 0.02, '代偿期 pH 先近常');
const final = acid.rows.at(-1);
near(final.bufferAfter, 24, '回补后 buffer 24');
assert.ok(Math.abs(final.pH - 7.40) < 0.02, '回补后 pH 7.40');
near(sum(acid.rows, 'acidEvt'), P.ACID_LOAD, '酸负荷只扣一次');
near(sum(acid.rows, 'metEvt'), P.MET_TOTAL, '慢代谢回补合计 1.5');
near(sum(acid.rows, 'kidneyEvt'), 0.5, '肾净排酸回补合计 0.5');
assert.ok(acid.rows[ACID_AT - 1].breathlessness > rest.rows[ACID_AT - 1].breathlessness, '代谢酸本身抬高喘感');
console.log('[测试6] 净代谢酸 → 呼吸先代偿 → 肾/代谢后补回：通过');

// 7. 同 pH 不同库存
near(rest.rows[0].pH, compensated.pH, '两态 pH 相同', 0.02);
near(rest.rows[0].bufferAfter - compensated.bufferAfter, 2, '两态缓冲库存相差 2');
assert.ok(rest.rows[0].co2Before - compensated.co2Before > 5, '两态 CO₂ 库存不同');
console.log('[测试7] 同 pH 不同库存：通过');

// 8. 缓冲与气体相互独立：有无肾回补的 CO₂/O₂ 轨迹逐字相同，只有 buffer 差 0.5
for (let i = 0; i < acid.rows.length; i++) {
  near(acid.rows[i].co2Before, acidNoKidney.rows[i].co2Before, `t=${i + 1} 肾回补不改 CO₂`, 1e-9);
  near(acid.rows[i].o2Before, acidNoKidney.rows[i].o2Before, `t=${i + 1} 肾回补不改 O₂`, 1e-9);
}
near(final.bufferAfter - acidNoKidney.rows.at(-1).bufferAfter, 0.5, '肾回补只加缓冲 0.5');
console.log('[测试8] 缓冲与气体相互独立：通过');

// 9. 肾净排酸事件只记一次（复用肾账本：同 id 幂等、确认排尿不重算）
nearRenal(kidney.buffer, 0.5, '肾账本新增缓冲来源 0.5');
assert.equal(kidney.replay, kidney.once, '同 id 重投返回同一状态（幂等）');
nearRenal(kidney.replay.sources.buffer, 0.5, '重投后来源仍 0.5');
nearRenal(kidney.voided.sources.buffer, 0.5, '确认排尿不重算新增缓冲');
nearRenal(kidney.once.available.acid, 0, '待处理酸已转出');
nearRenal(kidney.voided.external.void.acid, 0.5, '酸随确认排尿出全身');
console.log('[测试9] 肾净排酸复用 + 只记一次：通过');

// 10. 肾新增碱当量：从唯一肾账取「本次新增量」，随同一游标移交，只入账一次；序列化检查点重投不二次计入
const renalBase = runRenal([]);
const renalAfter = applyRenal(renalBase, {
  id: 'netacid-resp', kind: 'netAcid', at: 't=80', acid: 0.5, newBuffer: 0.5,
});
const RENAL_DELTA = renalAfter.sources.buffer - renalBase.sources.buffer; // 本次新增碱当量（非累计）
const RENAL_CURSOR = renalAfter.applied.at(-1); // 上游唯一肾账本的事件 id —— 同一游标
assert.equal(RENAL_CURSOR, 'netacid-resp', '游标取自上游肾账本事件 id');
near(RENAL_DELTA, 0.5, '本次新增碱当量取自肾账');
const renalRun = simulate({ renalBufferDelta: RENAL_DELTA, renalCursor: RENAL_CURSOR, duration: 60 });
near(renalRun.rows[0].bufferBefore, P.BUFFER0, '第一秒步初缓冲 24');
near(renalRun.rows[0].renalEvt, RENAL_DELTA, '第一秒入账本次新增碱当量');
near(renalRun.rows[0].bufferAfter, P.BUFFER0 + RENAL_DELTA, '第一秒缓冲升到 24.5');
near(sum(renalRun.rows.slice(1), 'renalEvt'), 0, '后续各秒不再重复入账');
near(sum(renalRun.rows, 'renalEvt'), RENAL_DELTA, '整段合计只入账一次');
near(renalRun.state.buffer, P.BUFFER0 + RENAL_DELTA, '期末缓冲只加一次');
assert.equal(renalRun.state.renalBufferApplied, true, '检查点记录该笔已入账');
assert.equal(renalRun.state.renalCursor, RENAL_CURSOR, '检查点带同一游标');

// 检查点可 JSON 序列化往返：同游标重投视为同一笔，不二次计入
const wire = JSON.parse(JSON.stringify(renalRun.state));
const replay = simulate({ from: wire, renalBufferDelta: RENAL_DELTA, renalCursor: RENAL_CURSOR, duration: 70 });
near(sum(replay.rows, 'renalEvt'), 0, '同游标重投：整段无新增碱（不二次计入）');
near(replay.rows[0].bufferBefore, wire.buffer, '重投第一秒缓冲原样接续');
near(replay.state.buffer, wire.buffer, '重投期末缓冲不涨');
// 只有新游标（新的一笔）才入账
const nextHandoff = simulate({ from: wire, renalBufferDelta: 0.5, renalCursor: 'netacid-next', duration: 70 });
near(nextHandoff.rows[0].renalEvt, 0.5, '新游标＝新一笔，正常入账');
near(nextHandoff.state.buffer, wire.buffer + 0.5, '新游标缓冲累加正确');
const oldHandoff = simulate({ from: nextHandoff.state, renalBufferDelta: RENAL_DELTA,
  renalCursor: RENAL_CURSOR, duration: 75 });
near(sum(oldHandoff.rows, 'renalEvt'), 0, '收到新游标后旧游标重投仍不入账');
assert.throws(() => simulate({ from: oldHandoff.state, renalBufferDelta: RENAL_DELTA + 0.1,
  renalCursor: RENAL_CURSOR, duration: 80 }), /载荷冲突/);
console.log('[测试10] 肾碱单笔入账 + 序列化检查点同游标去重：通过');

// 11. 肾碱→通气闭环：同活动下碱修复使通气相对回落，气体逐步守恒仍成立
const acidCp = simulate({
  ambient: 'fresh', profile: 'rest', acidAt: 10, renalVentilation: true, duration: 35,
}).state; // t=35：酸中毒(buffer 22)、pH 偏离、代偿通气已抬起
near(acidCp.buffer, P.BUFFER0 - P.ACID_LOAD, '检查点处于酸中毒缓冲 22');
const cpPH = P.HH_BASE + Math.log10(acidCp.buffer / (P.HH_K * P.CO2_SCALE * acidCp.co2));
assert.ok(cpPH <= P.PH_NORM, '检查点 pH 不高于正常（代谢酸中毒）');

const ctrl = simulate({ from: acidCp, renalVentilation: true, duration: 55 });
const repair = simulate({
  from: acidCp, renalVentilation: true, renalBufferDelta: 2, renalCursor: 'alkali-repair-1', duration: 55,
});
near(repair.rows[0].renalEvt, 2, '碱修复在续跑第一秒入账');
near(repair.rows[0].bufferAfter, acidCp.buffer + 2, '续跑第一秒缓冲补回 24');
const tCtrl = ctrl.rows[9], tRepair = repair.rows[9]; // t=45，同一静息活动
assert.ok(tRepair.VA < tCtrl.VA, `碱修复后通气量回落：${tRepair.VA.toFixed(1)} < ${tCtrl.VA.toFixed(1)}`);
assert.ok(tRepair.freq < tCtrl.freq, '碱修复后呼吸频率回落');
assert.ok(tRepair.effortNorm < tCtrl.effortNorm, '碱修复后费力项回落');

// 同一酸态：开反馈比关反馈通气更高，证明 pH 项确实在调通气目标
const acidOpen = simulate({ from: acidCp, renalVentilation: true, duration: 36 }).rows[0];
const acidOff = simulate({ from: acidCp, renalVentilation: false, duration: 36 }).rows[0];
assert.ok(acidOpen.VA > acidOff.VA, '酸态下开反馈比关反馈通气更高');

// 闭环下气体仍走原有逐步守恒，缓冲账含新增肾碱一项
for (const r of repair.rows) {
  near(r.o2After, r.o2Before + (r.o2Uptake - r.tissueO2Use) * P.DT / 60, `t=${r.t} 闭环 O₂ 守恒`, 1e-9);
  near(r.co2After, r.co2Before + (r.tissueCO2Prod - r.co2Removal) * P.DT / 60, `t=${r.t} 闭环 CO₂ 守恒`, 1e-9);
  near(r.bufferAfter, r.bufferBefore - r.acidEvt + r.metEvt + r.kidneyEvt + r.renalEvt,
    `t=${r.t} 闭环缓冲守恒`, 1e-9);
}
console.log('[测试11] 肾碱→通气闭环 + 气体守恒：通过');

// ===========================================================================
// 输出：真运行读数（由逐秒状态算出，不是写死的曲线）
// ===========================================================================
console.log('\n--- 主场：闷教室静坐 → t=21 走动 → t=51 坐下（按秒）---');
console.log('   t  阶段      VA_L   PaCO₂  PaO₂  SpO₂   喘感   肺摄O₂  肌供O₂  组织耗O₂  buffer   pH');
for (const t of [1, 20, 21, 40, 45, 50, 70, 90]) {
  const r = main.rows[t - 1];
  const phase = t <= 20 ? '闷教室' : t <= 50 ? '走动' : '坐下';
  console.log(`  ${String(t).padStart(3)} ${phase}  ${r.VA_L.toFixed(2).padStart(6)}`
    + ` ${r.paco2.toFixed(1).padStart(6)} ${r.pao2.toFixed(1).padStart(6)} ${r.spo2.toFixed(1).padStart(5)}`
    + ` ${r.breathlessness.toFixed(1).padStart(6)} ${r.o2Uptake.toFixed(0).padStart(7)}`
    + ` ${r.o2Delivered.toFixed(0).padStart(7)} ${r.tissueO2Use.toFixed(0).padStart(8)}`
    + ` ${r.bufferAfter.toFixed(1).padStart(6)}  ${r.pH.toFixed(3)}`);
}

console.log('\n--- 净代谢酸：t=20 扣酸 2 → t=21..50 代偿 → t=51..80 慢回补 + 肾回补 ---');
console.log('   t   buffer  acidEvt  metEvt  kidneyEvt   PaCO₂    pH    喘感');
for (const t of [1, 19, 20, 35, 50, 55, 80, 90]) {
  const r = acid.rows[t - 1];
  console.log(`  ${String(t).padStart(3)} ${r.bufferAfter.toFixed(2).padStart(7)}`
    + ` ${r.acidEvt.toFixed(1).padStart(8)} ${r.metEvt.toFixed(2).padStart(7)} ${r.kidneyEvt.toFixed(1).padStart(10)}`
    + ` ${r.paco2.toFixed(1).padStart(7)}  ${r.pH.toFixed(3)} ${r.breathlessness.toFixed(1).padStart(6)}`);
}

console.log(`\n最大逐步残差：O₂ ${residual.o2.toExponential(2)} / CO₂ ${residual.co2.toExponential(2)} / 缓冲 ${Math.max(
  ...main.rows.map((r) => Math.abs(r.bufferAfter - r.bufferBefore + r.acidEvt - r.metEvt - r.kidneyEvt))
).toExponential(2)}`);
console.log(`肾账本：新增缓冲 ${kidney.once.sources.buffer}（重投/排尿后仍 ${kidney.voided.sources.buffer}），待处理酸 ${kidney.once.available.acid}`);

console.log('\n--- 肾→通气闭环：同一静息活动，t=36 补碱 2（buffer 22→24）---');
console.log('   t     对照 buffer/VA_L/freq   修复 buffer/VA_L/freq   PaCO₂(对照→修复)');
for (const t of [36, 40, 45, 50, 55]) {
  const c = ctrl.rows[t - 36], r = repair.rows[t - 36];
  console.log(`  ${String(t).padStart(3)}   ${c.bufferAfter.toFixed(1).padStart(5)}/${c.VA_L.toFixed(2).padStart(5)}/${c.freq.toFixed(1).padStart(4)}`
    + `      ${r.bufferAfter.toFixed(1).padStart(5)}/${r.VA_L.toFixed(2).padStart(5)}/${r.freq.toFixed(1).padStart(4)}`
    + `        ${c.paco2.toFixed(1)} → ${r.paco2.toFixed(1)}`);
}
console.log(`同游标重投：新增碱合计 ${sum(replay.rows, 'renalEvt')}（首笔 ${sum(renalRun.rows, 'renalEvt')}），缓冲不二次计入`);

const heart = simulateCirculation().rows;
const linked = simulate({ circulation: heart, duration: heart.length });
const mismatched = simulate({
  circulation: heart.map((row) => ({ ...row, muscleFlow: Math.min(row.muscleFlow, 900) })),
  duration: heart.length,
});
for (const [i, row] of linked.rows.entries()) {
  const content = (1.34 * 130 * row.spo2 / 100 + 0.03 * row.pao2) / 1000;
  near(row.muscleDelivery, heart[i].muscleFlow * content, `t=${row.t} 肌肉实际输氧`);
  assert.ok(row.tissueO2Use <= row.o2Delivered + 1e-9, '耗氧不得超过分区输氧');
  near(row.o2After - row.o2Before, (row.o2Uptake - row.tissueO2Use) / 60, `t=${row.t} 联验氧守恒`);
  near(row.co2After - row.co2Before, (row.tissueCO2Prod - row.co2Removal) / 60, `t=${row.t} 联验二氧化碳守恒`);
}
assert.ok(linked.rows[54].tissueO2Use > mismatched.rows[54].tissueO2Use, '固定低肌肉供血应限制活动耗氧');
assert.ok(linked.rows[54].tissueO2Use > linked.rows.at(-1).tissueO2Use, '坐下后耗氧回落');
const restVen = linked.rows[0];
const walkVen = linked.rows[54];
assert.ok(restVen.venousSo2 >= 60 && restVen.venousSo2 <= 75, `静息 SvO2 须在 60–75%：${restVen.venousSo2.toFixed(1)}`);
assert.ok(walkVen.venousSo2 < restVen.venousSo2 - 3, `运动 SvO2 须低于静息至少 3 个百分点：${restVen.venousSo2.toFixed(1)} → ${walkVen.venousSo2.toFixed(1)}`);
assert.ok(walkVen.venousPo2 < restVen.venousPo2, `运动 PvO2 须低于静息：${restVen.venousPo2.toFixed(1)} → ${walkVen.venousPo2.toFixed(1)}`);
console.log(`静脉血气：t=1 静息 PvO2 ${restVen.venousPo2.toFixed(1)} mmHg / SvO2 ${restVen.venousSo2.toFixed(1)}%，t=55 运动 PvO2 ${walkVen.venousPo2.toFixed(1)} / SvO2 ${walkVen.venousSo2.toFixed(1)}%`);
console.log(`循环联验：t=55 实得肌血流 ${heart[54].muscleFlow.toFixed(0)} mL/min，组织耗氧 ${linked.rows[54].tissueO2Use.toFixed(0)} vs 限制供血 ${mismatched.rows[54].tissueO2Use.toFixed(0)} mL/min`);
console.log('所有系数与读数为合成设计示例。');
}
