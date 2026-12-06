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
// 肺力学（N3）：顺应性 C(mL/cmH₂O) 与气道阻力 R(cmH₂O/(L·s)) 进检查点；潮气量由驱动压方程
// P = V/C + R·V̇（方波吸气，Ti = 吸气占比×周期）给出，驱动压再由中枢驱动目标反推。
// 默认 C=75、R=1.3 时负荷比例恒为 1，潮气量/频率与旧实现逐位等价；呼吸功只作为读数，不反灌气体账。
// 解离曲线只在 gasModel:'curve' 时参与血气（默认仍走旧线性标度，保证对外读数不变）。
// 跑法：node scripts/sim-body-respiration.mjs
import assert from 'node:assert/strict';
import { run as runRenal, applyEvent as applyRenal, near as nearRenal } from './sim-body-renal-ledger.mjs';
import { simulate as simulateCirculation } from './sim-body-circulation.mjs';

const P = Object.freeze({
  DT: 1,
  DEAD_SPACE: 150,
  CO2_SCALE: 0.4, O2_SCALE: 1.0,   // 库存(mL)→分压(mmHg)：co2 100→40，o2 100→100
  CO2_CAP_MMHG: 80, // 【设计】肺泡 CO2 上界：窒息时 paco2 升至与混合静脉血平衡后受溶解与缓冲限制，取 80 mmHg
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
  // —— 肺力学（N3 新增）——
  // 顺应性：自主呼吸正常 Cst,rs 50–100 mL/cmH₂O（Chiumello 2018 Table 1,
  // doi:10.1007/s00134-018-5288-4），【设计假设】取区间中值 75。不用 100 是因为它是上界而非中值，
  // 且麻醉肌松正常组 66±14（Pelosi 1996, Chest 109:144, doi:10.1378/chest.109.1.144）也在中值附近。
  C_REF: 75,
  // 气道阻力：体描法坐位 1.3±0.3 cmH₂O/(L·s)（J Clin Invest, PMC297365；42 名），
  // 53 名健康不吸烟者均值 1.4（0.8–2.4）（Cherniack 1975, Chest 68:538–541）。【实测】取 1.3。
  R_REF: 1.3,
  // 吸气占呼吸周期比例：静息 0.3–0.4（Nunn《Applied Respiratory Physiology》ch.3），取 0.35。
  DUTY: 0.35,
  // 【设计假设】负荷下频率代偿增益：潮气量掉 1 份，频率目标补 1 份（部分守住分钟通气）。
  FREQ_COMP_GAIN: 1.0,
  // —— 解离曲线（gasModel:'curve' 才用）——
  // O₂ Hill：n=2.7、P50=26.6 mmHg；log₁₀P50 的 pH 系数 −0.48/pH、温度系数 +0.024/°C。
  // 来源：Severinghaus 1979, J Appl Physiol 46:599–602, doi:10.1152/jappl.1979.46.3.599。
  HILL_N: 2.7, P50_REF: 26.6, BOHR_PH: -0.48, BOHR_TEMP: 0.024,
  // CO₂：Henderson–Hasselbalch，pK'=6.1（溶解系数 0.0306 mmol/(L·mmHg) 在倍率里约掉）。
  // 来源：Siggaard-Andersen《The Acid-Base Status of the Blood》4e (1974) ch.3。
  HH_PK: 6.1,
  // 【设计假设】CO₂ 温度修正：同含量下分压随温度 +3%/°C（文献只给方向与量级，系数为本模型取值）。
  CO2_TEMP_GAIN: 0.03, TEMP_REF: 37,
});
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const near = (a, b, msg, tol = 1e-6) => assert.ok(Math.abs(a - b) < tol, `${msg}: ${a} vs ${b}`);
const sum = (rows, k) => rows.reduce((s, r) => s + r[k], 0);

// ---------------------------------------------------------------------------
// 解离曲线与呼吸功（纯函数）。参考态 = pH 7.40 / 37 °C，在参考态上恒等，
// 所以默认参数下不会改动任何既有读数。
// ---------------------------------------------------------------------------
// O₂ 饱和度：Hill 方程 S = Pⁿ/(Pⁿ+P50ⁿ)，n=2.7（Severinghaus 1979）。
function hillSaturation(po2, p50 = P.P50_REF, n = P.HILL_N) {
  if (po2 <= 0) return 0;
  const pn = po2 ** n;
  return clamp(100 * pn / (pn + p50 ** n), 0, 100);
}
// Bohr 右移：pH↓ → P50↑；温度↑ → P50↑（Severinghaus 1979 的 pH 与温度项）。
const p50At = (pH, temperature) =>
  P.P50_REF * 10 ** (P.BOHR_PH * (pH - P.PH_NORM) + P.BOHR_TEMP * (temperature - P.TEMP_REF));
// CO₂ 解离：同含量下相对参考态的分压倍率。总 CO₂ = 溶解 + HCO₃⁻，
// 由 H–H 得 C ∝ P·(1+10^(pH−pK′))，故 P ∝ 1/(1+10^(pH−pK′))；pH↓ → 倍率 >1（Bohr）。
function co2BohrFactor(pH, temperature) {
  return (1 + 10 ** (P.PH_NORM - P.HH_PK)) / (1 + 10 ** (pH - P.HH_PK))
    * (1 + P.CO2_TEMP_GAIN * (temperature - P.TEMP_REF));
}
// 呼吸功：吸气相方波，弹性功 ½·V²/C + 阻力功 R·(V/Ti)²·Ti（cmH₂O·L），换 J。
// 依据 Otis/Fenn/Rahn 1950「Mechanics of breathing in man」, doi:10.1152/jappl.1950.2.11.592。
function lungWork({ tidal, freq, compliance = P.C_REF, airwayResistance = P.R_REF }) {
  const vL = tidal / 1000;
  const ti = P.DUTY * 60 / freq;
  const elastic = 0.5 * vL * (vL / (compliance / 1000)); // cmH₂O·L
  const resistive = airwayResistance * (vL / ti) ** 2 * ti; // cmH₂O·L
  return { elastic, resistive, perMinute: freq * (elastic + resistive) * 0.098 }; // 1 cmH₂O·L = 0.098 J
}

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
  compliance = P.C_REF, airwayResistance = P.R_REF, temperature = P.TEMP_REF,
  gasModel = 'legacy',
} = {}) {
  const amb = P.AMBIENT[ambient];
  const piO2 = P.PI_O2 * (amb.o2 / P.O2_FRAC_REF);
  const kidneyBuffer = kidney ? kidneyOnce().buffer : 0;
  // 肺力学随检查点续跑；旧检查点没有这三项时落回默认参考值。
  const cLung = from?.compliance ?? compliance;
  const rAw = from?.airwayResistance ?? airwayResistance;
  const tempC = from?.temperature ?? temperature;
  assert.ok(Number.isFinite(cLung) && cLung > 0, '肺顺应性须有限正数');
  assert.ok(Number.isFinite(rAw) && rAw >= 0, '气道阻力须有限非负');
  assert.ok(Number.isFinite(tempC), '体温须有限');
  assert.ok(gasModel === 'legacy' || gasModel === 'curve', 'gasModel 只认 legacy / curve');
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
    // 默认走旧线性标度；gasModel:'curve' 改用 H–H 的 CO₂ 解离与 Hill 的 O₂ 解离。
    const pao2 = P.O2_SCALE * o2;
    const paco2Legacy = P.CO2_SCALE * co2;
    const pHEarly = P.HH_BASE + Math.log10(Math.max(1e-9, buffer) / (P.HH_K * paco2Legacy));
    const co2Factor = co2BohrFactor(pHEarly, tempC);
    const paco2 = gasModel === 'curve' ? paco2Legacy * co2Factor : paco2Legacy;
    const p50 = p50At(pHEarly, tempC);
    const spo2 = gasModel === 'curve'
      ? hillSaturation(pao2, p50)
      : (pao2 >= 95 ? 98 : clamp(98 - (95 - pao2) * 0.5, 0, 98));
    if (renalVentilation) {
      // 有效 pH 反馈：酸中毒(pH↓)按偏离度放大通气目标（呼吸代偿）；
      // 肾补碱使 pH 回升 → 偏离度缩小 → 通气目标回落。气体账仍走原有逐步守恒。
      const pHStart = P.HH_BASE + Math.log10(buffer / (P.HH_K * paco2));
      const phDeficit = clamp((P.PH_NORM - pHStart) / P.PH_SPAN, 0, 1);
      const ventFactor = 1 + phDeficit * P.VENT_PH_GAIN;
      target = { ...target, tidal: target.tidal * ventFactor, freq: target.freq * ventFactor };
    }
    // 肺力学：中枢驱动目标 T 反推驱动压 D = T·(1000/C₀ + R₀/Ti)，再按实际 C、R 给出潮气量。
    // 方程取吸气相 P = V/C + R·V̇，方波吸气（平均流 V/Ti），Ti = DUTY·60/f；体积用 L、C 用 mL/cmH₂O。
    // 默认 C、R 时 loadScale 恒等于 1，潮气量、频率与旧实现逐位相同。
    const tiInsp = P.DUTY * 60 / target.freq;
    const loadScale = (cLung === P.C_REF && rAw === P.R_REF) ? 1
      : (1000 / P.C_REF + P.R_REF / tiInsp) / (1000 / cLung + rAw / tiInsp);
    const mechTidal = target.tidal * loadScale;
    // 【设计假设】负荷代偿：潮气量掉多少份，频率目标补多少份（增益 FREQ_COMP_GAIN）。
    const mechFreq = target.freq * (1 + P.FREQ_COMP_GAIN * (1 - loadScale));
    tidal += (mechTidal - tidal) / P.TAU_TIDAL;
    freq += (mechFreq - freq) / P.TAU_FREQ;
    const VA = Math.max(0, tidal - P.DEAD_SPACE) * freq; // mL/min
    const VA_L = VA / 1000;
    // 呼吸功只作读数：不改通气目标、不进气体账。
    const lung = lungWork({ tidal, freq, compliance: cLung, airwayResistance: rAw });
    const drivingPressure = (tidal / 1000) * (1000 / cLung + rAw / (P.DUTY * 60 / freq)); // cmH₂O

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

    // 混合静脉血气：Fick 原理（91 venous_blood_gas；02 第 5 步算法）
    const HEMOGLOBIN_G_DL = 13;
    const coLmin = flow ? flow.total / 1000 : 5;
    const caO2 = 1.34 * HEMOGLOBIN_G_DL * spo2 / 100 + 0.003 * pao2; // mL/dL
    const cvO2 = caO2 - tissueO2Use / (coLmin * 10);
    // 默认沿用旧的反 Hill（P50 固定 26）；curve 模式用当前 pH/温度下的 P50，保持同一解离曲线。
    const p50Used = gasModel === 'curve' ? p50 : 26;
    const hillP = (sO2) => {
      const x = clamp(sO2 / 100, 0.05, 0.99);
      return Math.pow((p50Used ** P.HILL_N) * (x / (1 - x)), 1 / P.HILL_N);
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
    // 物理边界：本秒可用氧（mL）＝步初库存＋肺摄氧；库存见底时耗氧被供给限住，不会变负。
    const o2Available = o2Before + o2Uptake * P.DT / 60;
    const o2Need = tissueO2Use * P.DT / 60;
    const o2UseStep = Math.min(o2Need, o2Available);
    const o2UseActual = o2Need === 0 ? 0 : tissueO2Use * (o2UseStep / o2Need); // 折回 mL/min，账与 rows 用同一值
    o2 = o2UseStep === o2Need
      ? o2Before + (o2Uptake - tissueO2Use) * P.DT / 60 // 库存充足：原公式逐位不变
      : o2Available - o2UseStep;                        // 库存见底：扣到 0 为止
    const tissueCO2Prod = P.RQ * o2UseActual; // CO₂ 按实际耗氧产生，截断后账才对得上
    const co2Cap = P.CO2_CAP_MMHG / P.CO2_SCALE; // 80 mmHg ↔ 200 mL
    co2 = Math.min(co2Cap, co2Before + (tissueCO2Prod - co2Removal) * P.DT / 60);
    const o2After = o2, co2After = co2, bufferAfter = buffer;

    rows.push({
      t, ambient, profile, tidal, freq, VA, VA_L,
      compliance: cLung, airwayResistance: rAw, loadScale, drivingPressure,
      workOfBreathing: lung.perMinute, workElastic: lung.elastic, workResistive: lung.resistive,
      p50, sao2Hill: hillSaturation(pao2, p50),
      paco2Curve: paco2Legacy * co2BohrFactor(pH, tempC), gasModel,
      insensibleWater: 0.35 + 0.15 * Math.min(2, VA_L / 4.2), // 不显性失水 mL/min，随通气上升
      o2Before, o2After, co2Before, co2After, pao2, paco2,
      o2Uptake, co2Removal, o2Delivered, muscleDelivery, muscleDemand,
      tissueO2Use: o2UseActual, tissueCO2Prod, // 库存见底时耗氧被供给限住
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
      compliance: cLung, airwayResistance: rAw, temperature: tempC,
      workOfBreathing: rows.at(-1)?.workOfBreathing ?? 0,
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

// 12. 肺力学：顺应性下降 → 潮气量下降，频率代偿上升（驱动压由中枢目标反推，不额外加驱动）
const mechBase = simulate({ ambient: 'fresh', profile: 'rest', duration: 120 });
const stiffLung = simulate({ ambient: 'fresh', profile: 'rest', duration: 120, compliance: 60 });
const mechBaseTail = mechBase.rows.at(-1), stiffTail = stiffLung.rows.at(-1);
// 基线 C_REF 100→75 后，60 更靠近基线，降幅由约 37% 收窄到约 19%。
// 期望值 0.8→0.85 只把阈值调到与新基线相称，方向断言（必须下降）不变。
assert.ok(stiffTail.tidal < mechBaseTail.tidal * 0.85,
  `顺应性 75→60 潮气量下降：${stiffTail.tidal.toFixed(1)} < ${mechBaseTail.tidal.toFixed(1)}`);
assert.ok(stiffTail.freq > mechBaseTail.freq + 1,
  `顺应性下降后频率代偿上升：${stiffTail.freq.toFixed(2)} > ${mechBaseTail.freq.toFixed(2)}`);
assert.ok(stiffTail.drivingPressure > mechBaseTail.drivingPressure * 0.6
  && stiffTail.drivingPressure < mechBaseTail.drivingPressure * 1.1,
  '同驱动下驱动压量级保持（顺应性下降靠少进气平衡）');
assert.ok(stiffTail.workOfBreathing > 0 && Number.isFinite(stiffTail.workOfBreathing), '呼吸功有限为正');
console.log('[测试12] 顺应性下降 → 潮气量下降 + 频率代偿：通过');

// 13. 阻力上升 → 同驱动潮气量下降、呼吸功上升；每升通气的呼吸功也上升
const loadedLung = simulate({ ambient: 'fresh', profile: 'rest', duration: 120, airwayResistance: 6 });
const loadedTail = loadedLung.rows.at(-1);
assert.ok(loadedTail.tidal < mechBaseTail.tidal * 0.9,
  `阻力 1.3→6 潮气量下降：${loadedTail.tidal.toFixed(1)} < ${mechBaseTail.tidal.toFixed(1)}`);
assert.ok(loadedTail.workOfBreathing > mechBaseTail.workOfBreathing,
  `阻力上升 → 呼吸功上升：${loadedTail.workOfBreathing.toFixed(2)} > ${mechBaseTail.workOfBreathing.toFixed(2)} J/min`);
assert.ok(loadedTail.workOfBreathing / loadedTail.VA_L > mechBaseTail.workOfBreathing / mechBaseTail.VA_L,
  '每升通气的呼吸功随阻力上升');
assert.ok(loadedTail.workResistive > mechBaseTail.workResistive, '阻力功分量随阻力上升');
console.log('[测试13] 阻力上升 → 潮气量下降 + 呼吸功上升：通过');

// 14. 呼吸功方向：随通气量上升；同潮气量/频率下随阻力单调上升（Otis 1950 的弹性+阻力两项）
const walkMech = simulate({ ambient: 'fresh', profile: 'walk', duration: 60 }).rows[44].workOfBreathing;
assert.ok(walkMech > mechBaseTail.workOfBreathing * 2,
  `走动呼吸功高于静息：${walkMech.toFixed(1)} > ${mechBaseTail.workOfBreathing.toFixed(1)} J/min`);
const wobAt = (r) => lungWork({ tidal: 500, freq: 12, airwayResistance: r }).perMinute;
assert.ok(wobAt(P.R_REF) < wobAt(6) && wobAt(6) < wobAt(12),
  `同通气下呼吸功随阻力单调上升：${wobAt(2).toFixed(2)} < ${wobAt(6).toFixed(2)} < ${wobAt(12).toFixed(2)}`);
const wobC = (c) => lungWork({ tidal: 500, freq: 12, compliance: c }).perMinute;
assert.ok(wobC(150) < wobC(100) && wobC(100) < wobC(60), '同通气下顺应性越低弹性功越高');
console.log('[测试14] 呼吸功随通气量、阻力、顺应性方向正确：通过');

// 15. 解离曲线：Bohr 符号（pH↓ → P50 右移 → 同 PaO₂ 下 SaO₂ 降；CO₂ 同含量下分压升）
const p50Base = p50At(P.PH_NORM, P.TEMP_REF);
const p50Acid = p50At(7.30, P.TEMP_REF);
assert.ok(p50Acid > p50Base, `pH 7.40→7.30 使 P50 右移：${p50Base.toFixed(2)} → ${p50Acid.toFixed(2)}`);
assert.ok(hillSaturation(80, p50Acid) < hillSaturation(80, p50Base),
  `同 PaO₂ 80 下 pH 下降 SaO₂ 下降：${hillSaturation(80, p50Acid).toFixed(2)} < ${hillSaturation(80, p50Base).toFixed(2)}`);
assert.ok(hillSaturation(100, p50Base) > 96 && hillSaturation(100, p50Base) < 99, 'Hill 在参考态给出正常 SaO₂ 量级');
assert.ok(co2BohrFactor(7.30, P.TEMP_REF) > 1, '同 CO₂ 含量下 pH 下降分压上升');
assert.equal(co2BohrFactor(P.PH_NORM, P.TEMP_REF), 1, '参考态 CO₂ 倍率恰为 1（默认读数零扰动）');
assert.ok(co2BohrFactor(P.PH_NORM, P.TEMP_REF + 2) > 1, '同 CO₂ 含量下温度上升分压上升');
console.log('[测试15] Bohr / Hill 解离方向正确：通过');

// 16. curve 模式：解离曲线参与血气后仍守恒、读数落在生理量级
const curveRun = simulate({ ambient: 'fresh', profile: 'rest', duration: 120, gasModel: 'curve' });
for (const r of curveRun.rows) {
  near(r.o2After, r.o2Before + (r.o2Uptake - r.tissueO2Use) * P.DT / 60, `t=${r.t} 曲线模型 O₂ 守恒`, 1e-9);
  near(r.co2After, r.co2Before + (r.tissueCO2Prod - r.co2Removal) * P.DT / 60, `t=${r.t} 曲线模型 CO₂ 守恒`, 1e-9);
  assert.ok(r.pH > 7.0 && r.pH < 7.6, `t=${r.t} 曲线模型 pH 合理：${r.pH.toFixed(3)}`);
}
const curveTail = curveRun.rows.at(-1);
assert.ok(curveTail.paco2 > 30 && curveTail.paco2 < 50, `曲线模型静息 PaCO₂ 合理：${curveTail.paco2.toFixed(1)}`);
assert.ok(curveTail.spo2 > 90 && curveTail.spo2 <= 100, `曲线模型静息 SaO₂ 合理：${curveTail.spo2.toFixed(1)}`);
assert.ok(Math.abs(curveTail.spo2 - mechBaseTail.spo2) > 0.3, 'curve 模式确实换了 O₂ 解离（不是空开开关）');
const acidRow = acid.rows[ACID_AT]; // t=21，扣酸后 buffer 22
assert.ok(acidRow.paco2Curve > acidRow.paco2,
  `酸中毒同含量下 CO₂ 分压按 Bohr 上移：${acidRow.paco2Curve.toFixed(2)} > ${acidRow.paco2.toFixed(2)}`);
console.log('[测试16] curve 模式守恒 + 生理量级：通过');

// 17. 默认参数零扰动：负荷比例恒为 1（等价旧读数）；带负荷时气体守恒原样成立
assert.ok(mechBase.rows.every((r) => r.loadScale === 1),
  '默认 C=75、R=1.3 时负荷比例逐秒恰为 1（潮气量/频率对旧实现零扰动）');
assert.ok(mechBase.rows.every((r) => Number.isFinite(r.drivingPressure) && r.drivingPressure > 0),
  '驱动压逐秒有限为正');
for (const r of loadedLung.rows) {
  near(r.o2After, r.o2Before + (r.o2Uptake - r.tissueO2Use) * P.DT / 60, `t=${r.t} 带负荷 O₂ 守恒`, 1e-9);
  near(r.co2After, r.co2Before + (r.tissueCO2Prod - r.co2Removal) * P.DT / 60, `t=${r.t} 带负荷 CO₂ 守恒`, 1e-9);
}
console.log('[测试17] 默认参数零扰动 + 带负荷守恒：通过');

// 18. 物理边界：极端通气下 O₂ 库存不为负、paco2 不越上界、pH 不崩到 6.8 以下
const suffocation = simulate({ airwayResistance: 65, duration: 600, ambient: 'fresh', profile: 'rest' });
assert.ok(suffocation.rows.every((r) => r.o2After >= 0), 'O₂ 库存不得为负');
assert.ok(suffocation.rows.every((r) => r.co2After <= P.CO2_CAP_MMHG / P.CO2_SCALE + 1e-9), 'CO₂ 库存不得超上界');
const suffocationTail = suffocation.rows.at(-1);
assert.ok(suffocationTail.paco2 <= P.CO2_CAP_MMHG + 1e-9,
  `终态 paco2 不超 80 mmHg：${suffocationTail.paco2}`);
const suffocationPhMin = Math.min(...suffocation.rows.map((r) => r.pH));
assert.ok(suffocationPhMin >= 6.8, `极端通气下 pH 不低于 6.8：${suffocationPhMin}`);
console.log('[测试18] O₂/CO₂ 物理边界 + pH 下限：通过');

// 19. 边界只在病态场景生效：正常场景终态读数与改动前逐位一致
const normalFresh = simulate({ ambient: 'fresh', profile: 'rest' }).rows.at(-1);
const normalStuffy = simulate({ ambient: 'stuffy', profile: 'walk' }).rows.at(-1);
near(normalFresh.o2After, 99.39704980345202, 'fresh/rest 终态 o2After', 1e-9);
near(normalFresh.co2After, 99.95836346417346, 'fresh/rest 终态 co2After', 1e-9);
near(normalFresh.pH, 7.40121055422434, 'fresh/rest 终态 pH', 1e-9);
near(normalFresh.spo2, 98, 'fresh/rest 终态 spo2', 1e-9);
near(normalFresh.VA, 4200, 'fresh/rest 终态 VA', 1e-9);
near(normalStuffy.o2After, 94.73532667396367, 'stuffy/walk 终态 o2After', 1e-9);
near(normalStuffy.co2After, 110.95264731013253, 'stuffy/walk 终态 co2After', 1e-9);
near(normalStuffy.pH, 7.35699546017948, 'stuffy/walk 终态 pH', 1e-9);
near(normalStuffy.spo2, 97.94430827985038, 'stuffy/walk 终态 spo2', 1e-9);
near(normalStuffy.VA, 4207.324732363646, 'stuffy/walk 终态 VA', 1e-9);
console.log('[测试19] 正常场景逐位不变：通过');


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

console.log('\n--- 肺力学：默认 C=75 mL/cmH₂O、R=1.3 cmH₂O/(L·s)；负荷只改 C、R ---');
console.log('  场景          C    R  潮气量  频率    VA_L  驱动压  呼吸功   每升呼吸功  PaCO₂  SpO₂');
const mechCases = [
  ['静息(默认)', mechBaseTail], ['顺应性 60', stiffTail], ['阻力 6', loadedTail],
  ['走动 t=45', simulate({ ambient: 'fresh', profile: 'walk', duration: 60 }).rows[44]],
  ['曲线模型', curveRun.rows.at(-1)],
];
for (const [tag, r] of mechCases) {
  console.log(`  ${tag.padEnd(10)} ${String(r.compliance).padStart(4)} ${String(r.airwayResistance).padStart(3)}`
    + ` ${r.tidal.toFixed(0).padStart(6)} ${r.freq.toFixed(1).padStart(5)} ${r.VA_L.toFixed(2).padStart(6)}`
    + ` ${r.drivingPressure.toFixed(2).padStart(6)} ${r.workOfBreathing.toFixed(2).padStart(6)}`
    + ` ${(r.workOfBreathing / r.VA_L).toFixed(3).padStart(9)} ${r.paco2.toFixed(1).padStart(6)} ${r.spo2.toFixed(1).padStart(6)}`);
}
console.log(`Bohr：pH 7.40→7.30 使 P50 ${p50Base.toFixed(2)}→${p50Acid.toFixed(2)} mmHg，同 PaO₂ 80 下 SpO₂`
  + ` ${hillSaturation(80, p50Base).toFixed(2)}→${hillSaturation(80, p50Acid).toFixed(2)}%；`
  + `同 CO₂ 含量下分压倍率 ${co2BohrFactor(7.30, 37).toFixed(3)}（7.40 时 ${co2BohrFactor(7.40, 37)}）。`);
console.log('所有系数与读数为合成设计示例。');
}
