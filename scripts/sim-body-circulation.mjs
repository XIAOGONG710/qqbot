// 独立循环短时模拟：静坐→突然起身→站稳→走动→坐下，按秒推进。
// 起身＝中心/外周等量转移（总量守恒）；压力反射一阶滞后调心率与阻力；
// 肌肉活动增需求也增回流；血氧固定，脑供血由血流×灌注推导，头晕只看脑流量持续不足。
// 数字全是【设计】低阶取值，非生理拟合、非临床；不接运行时/真实资料，不改既有脚本或断言。
// 合同见 docs/ai拟人化/身体框架/循环系统/02-运作规格.md 第九节。
// 跑法：node scripts/sim-body-circulation.mjs
//
// N2 公开公式来源（只作结构依据；系数为【设计】低阶取值与基线标定，非个体测量/非临床）：
//  1. SV = f(前负荷, 后负荷, 收缩力)、Frank–Starling：JoVE《Regulation of Stroke Volume》Ch.23 §23.15
//     https://app.jove.com/cn/science-education/v/15279/regulation-of-stroke-volume ；
//     Davidson & Giraud, J Am Soc Echocardiogr 2012;25(8)（PMC3856917）：舒张末压≈前负荷、动脉压≈后负荷，收缩力独立。
//  2. 静脉回流：Guyton 模型 VR=(Pmsf−RAP)/Rvr，稳态 VR=CO；Persichini et al.《Venous return and mean systemic
//     filling pressure: physiology and clinical applications》(2022, PMC9128096) 与 Guyton, Physiol Rev 1955。
//     本模型以中心血量作静脉回流充盈量代理，单位取 mL，一阶线性近似。
//  3. 压力感受器反射：秒级负反馈缓冲 MAP，不决定长期血压；人 δHR/δMAP 约 1.2–2.1 bpm/mmHg
//     （Shi et al., Med Sci Sports Exerc 1993;25:1024-1030）。本模型 K_ERR/HR_GAIN 是【设计】标定。
//  4. Hct 区间与红细胞寿命：中华中医药学会科普（成人男 0.40–0.50、女 0.37–0.48，红细胞平均寿命约 120 天）、
//     ScienceDirect《Red blood cells》（寿命约 110 天）。钳制区间覆盖成年参考区间并留余量。
//     Hct 上升见于脱水（血浆容量下降而 RCV 不变），故这里让 PV 吸水盐变化、RCV 只慢变。
import assert from 'node:assert/strict';

// 【设计】低阶系数，量纲自洽；不是人体实测值
const P = Object.freeze({
  TOTAL: 5000, CENTRAL0: 1000,
  SV_PER_ML: 0.07, SV_MAX: 150,
  HR0: 70, HR_MIN: 40, HR_MAX: 200,
  TPR0: 19, MAP_SET: 93,
  STAND_TRANSFER: 300, STAND_RETURN_FRAC: 0.3,
  TAU_STAND: 15, TAU_SIT: 6, TAU_TINY: 2,
  MUSCLE_PUMP: 8,
  K_ERR: 0.02, TAU_REFLEX: 4, HR_GAIN: 40, TONE_GAIN: 0.6,
  DRIVE_MAX: 0.6, TONE_MIN: 0.3, TONE_MAX: 2,
  ACTIVITY_HR: 60, ACTIVITY_VASODIL: 0.35,
  MUSCLE_REST: 900,
  MUSCLE_DEMAND: 6000,
  MAP_AUTOREG: 85, AUTOREG_MIN: 0.4, BRAIN_PCT0: 0.15,
  HEART_PCT: 0.05, OTHER_MIN: 600,
  SPO2: 98, HB: 130, PAO2: 95,
  BRAIN_FLOW0: 735, BRAIN_THRESHOLD: 588,
  DIZZY_ON: 3, DIZZY_OFF: 3,
  TINY_TRANSFER: 20,
  // 体液库存代理 → 循环：总血量按基线倍数缩放（只改供应能力，不改反射系数）
  VOL_SCALE_MIN: 0.3, VOL_SCALE_MAX: 1.6,
  // 循环 → 泌尿：肾拿「脑心肌之外」供血的份额，静息约 1.1 L/min（占心输出量约 22%）
  RENAL_OTHER_SHARE: 0.36, RENAL_PERF_MAX: 1.2, // 与 GFR 的 clamp(...,0,1.2) 同口径
  // N2 血量拆分：PV/RCV 基线合计 5000 mL，Hct0=0.45；均为【设计】标定，非个体测量。
  PV_BASE: 2750, RCV_BASE: 2250,
  HCT_MIN: 0.35, HCT_MAX: 0.52, // 覆盖成年参考区间并留余量，见文件头来源 4
  RCV_HALF_LIFE_SEC: 120 * 86400, // 【设计】红细胞半衰期，来源区间 110–120 天
  // N2 泵：SV = SV_PER_ML × preload × afterloadFactor × contractility。
  // 基线指数/敏感度取 0、收缩力取 1，使公式逐位退化为原 0.07×central 代理，对外读数不变。
  PV_PRELOAD_EXP: 0, // 前负荷对 PV 的弹性；0 时只用中心血量（静脉回流代理）
  AFTERLOAD_SENS: 0, // 后负荷抑制；0 时关闭
  CONTRACTILITY: 1,
  // N2 器官电导：肾以外剩余电导里皮肤份额【设计】，余下归内脏。
  SKIN_SHARE_OF_REST: 0.25,
});
// N3 — 体温与交感张力接入循环的【设计】低阶系数；只在对应注入函数存在时被读到。
// 两个注入全缺省时这些系数不参与任何运算，缺省路径逐位不变。
//
// 血氧不在这里接：低氧对循环的作用在体内是经交感神经中转的
// （`scripts/sim-body-neural.mjs:79` 的 `symTarget` 已经吃 spo2In），
// 循环再直接读 spo2 就是把同一条生理链算两遍。所以这里只接两条真正的局部/中枢边：
//   · 核心温 → 皮肤血管的局部舒缩（不经过中枢，和交感那条是两套）
//   · 交感张力 → 心率与阻力（但只取「超出静息基线」的部分，静息基线已经算在 HR0 里）
const LINK = Object.freeze({
  SYM_BASE: 0.3,                    // 神经模块静息交感基线（sim-body-neural.mjs 的 P.initial().sym）
  SYM_HR: 18, SYM_TONE: 0.2,        // 交感超出静息的部分 → 心率与阻力
  HEAT_TONE: 0.2,                   // 核心温 37.0 起、38.5 满：皮肤血管局部扩张、阻力降
  COLD_TONE: 0.15,                  // 核心温 36.5 起、35.5 满：皮肤血管局部收缩、阻力升
  // 免疫病程强度(0–1) → 循环：发烧心率升、皮肤血管扩张阻力降；满强度取 +10 bpm / ×(1−0.1)。
  IMMUNE_HR: 10, IMMUNE_TONE: 0.1,
  // 消化活跃度(0–1) → 内脏血流：餐后充血，满强度内脏电导 +60%（真人餐后内脏血流升 30–50% 起、可到翻倍）。
  // 只抬内脏那一份，其余区靠归一化自然让出，总血流仍受 CO 约束。
  FED_VISCERA_GAIN: 0.6,
});
const CAO2 = 1.34 * P.HB * P.SPO2 / 100 + 0.003 * P.PAO2; // mL O2/L ≈171，全程固定
// 静息基线肾供血：由既有静息量推导，不另立一套真相。
const REST_CO = P.HR0 * P.SV_PER_ML * P.CENTRAL0; // 4900 mL/min
const REST_OTHER = REST_CO - P.BRAIN_FLOW0 - P.HEART_PCT * REST_CO - P.MUSCLE_REST; // 3020 mL/min
// 【实测口径】这是肾血流量 RBF（≈1000–1200 mL/min，Anaesth Intensive Care Med 2024 综述，
// https://www.sciencedirect.com/science/article/abs/pii/S147202992400047X；Feher《Quantitative Human
// Physiology》2e 亦作 >1 L/min），不是肾血浆流量 RPF（600–650 mL/min，PAH 清除率口径）。
// 1087 对 RBF 是 0.9–1.1×；若被当作 RPF 用会高约 1.7 倍。用 RPF = RBF × (1−Hct) 换算（Hct = 0.43 时约为 619.6 mL/min），
// 不得把这个数直接当血浆流量使用。详见 docs/handoff/2026-12-06-proxy-measurements.md §4。
const RENAL_FLOW0 = REST_OTHER * P.RENAL_OTHER_SHARE; // ≈1087 mL/min（RBF，非 RPF）
const DURATION = 100, STAND_AT = 21, WALK_END = 70, SIT_AT = 71;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const clamp01 = (v) => clamp(v, 0, 1);
const near = (a, b, msg, tol = 1e-6) => assert.ok(Math.abs(a - b) < tol, `${msg}: ${a} vs ${b}`);

// ===========================================================================
// 收缩/舒张压纯读数：两元 Windkessel（Chirinos & Segers 2010,
// doi:10.1161/HYPERTENSIONAHA.110.157339），矩形射血为显式合成假设。
// 只对每一时点求「周期稳态」，不宣称复现起身头几拍的压力瞬态，也不反推活动/血压控制/肾。
// 只有显式给全合成总动脉顺应性与射血占比（或时长）时才给估计；缺任一项或越界一律 null（未知），
// 不填默认常数、不拟合个体、不冒充袖带压。默认路径不调用本函数，对外读数逐位不变。
//   R = tpr·60/1000 mmHg·s/mL, T = 60/hr s, Te = T·占比, tau = R·C, Q = sv/Te mL/s
//   SBP = R·Q·(1−e^{−Te/tau})/(1−e^{−T/tau}), DBP = SBP·e^{−(T−Te)/tau}
//   均压由周期流量守恒 R·sv/T = tpr·co = map 保持原值。
// ===========================================================================
export function estimateArterialPressure({
  sv, hr, tpr, map,
  arterialComplianceMlPerMmHg, ejectionFraction, ejectionDurationSec,
} = {}) {
  const finite = (x) => typeof x === 'number' && Number.isFinite(x);
  if (![sv, hr, tpr, map].every(finite)) return null;
  if (!(sv > 0) || !(hr > 0) || !(tpr > 0) || !(map > 0)) return null;
  if (!finite(arterialComplianceMlPerMmHg) || !(arterialComplianceMlPerMmHg > 0)) return null;
  const T = 60 / hr; // s
  let te;
  if (ejectionFraction != null) {
    if (!finite(ejectionFraction) || !(ejectionFraction > 0) || !(ejectionFraction < 1)) return null;
    te = T * ejectionFraction;
  } else if (ejectionDurationSec != null) {
    if (!finite(ejectionDurationSec) || !(ejectionDurationSec > 0) || !(ejectionDurationSec < T)) return null;
    te = ejectionDurationSec;
  } else {
    return null;
  }
  const R = tpr * 60 / 1000; // mmHg·s/mL
  const C = arterialComplianceMlPerMmHg; // mL/mmHg
  const tau = R * C; // s
  const Q = sv / te; // mL/s（矩形射血）
  const eS = -Math.expm1(-te / tau); // 1−e^{−Te/tau}
  const eT = -Math.expm1(-T / tau); // 1−e^{−T/tau}
  if (!(eS > 0) || !(eT > 0)) return null; // 数值越界→明确未知
  const sbp = R * Q * eS / eT;
  const dbp = sbp * Math.exp(-(T - te) / tau);
  const meanFromFlow = R * sv / T; // = tpr·co = map（周期守恒，读数用）
  if (Math.abs(meanFromFlow - map) > 1e-9 * map || !(dbp < map && map < sbp)) return null;
  const result = {
    sbp, dbp, map, pulsePressure: sbp - dbp,
    te, tau, cardiacPeriodSec: T, ejectionFlow: Q, meanFromFlow,
  };
  return Object.values(result).every(finite) ? result : null;
}

function activityAt(t) {
  if (t >= 41 && t <= 44) return (t - 40) / 4;   // 渐入 0.25/0.5/0.75/1
  if (t >= 45 && t <= 68) return 1;
  if (t >= 69 && t <= 70) return (71 - t) / 2;   // 渐出 1/0.5
  return 0;
}
function postureAt(t) {
  if (t < STAND_AT) return '静坐';
  if (t <= WALK_END) return t < 41 ? '站稳' : '走动';
  return '坐下';
}

// ===========================================================================
// 红灯：断言先于实现写好（simulate 为函数声明，可提前调用）
// ===========================================================================
export function simulate({
  compensation = true, tinyDip = false,
  from = null, until = DURATION,
  activityOf = activityAt, postureOf = postureAt,
  standAt = STAND_AT, standAtSecond = null, sitAt = SIT_AT, dayMode = false,
  volumeScale = from?.volumeScale ?? 1,
  exerciseResponse = from?.exerciseResponse ?? null,
  // N2 可注入的结构参数；默认值保证全天读数与改动前逐位等价。
  preloadBias = 1, pvPreloadExp = P.PV_PRELOAD_EXP,
  afterloadSensitivity = P.AFTERLOAD_SENS, contractility = P.CONTRACTILITY,
  // N3 注入：核心温(°C)/交感张力(0–1)，均为 (sec) => number|null；
  // 缺省（undefined/null）时整条新链路不进入运算。
  coreTempOf = null, sympatheticOf = null,
  // N4 注入：免疫病程强度(0–1)，(sec) => number|null；缺省时不影响任何输出。
  immuneOf = null,
  // N5 注入：消化活跃度(0–1)，(sec) => number|null；缺省时内脏血流与改动前逐位相同。
  digestiveOf = null,
  // 可选合成压力夹具：对象(全时段同一组)或 (row) => 配置。缺省时不读、不新增字段。
  // 配置为 { arterialComplianceMlPerMmHg, ejectionFraction | ejectionDurationSec }；
  // 缺项/越界时该行 pressure = null（未知），不填常数。纯读数，不改任何循环状态。
  pulseOf = null,
} = {}) {
  assert.ok(pulseOf == null || typeof pulseOf === 'function' || typeof pulseOf === 'object',
    'pulseOf 须是配置对象、(row) => 配置的函数或 null');
  assert.ok(coreTempOf == null || typeof coreTempOf === 'function', 'coreTempOf 须是 (sec) => number|null');
  assert.ok(sympatheticOf == null || typeof sympatheticOf === 'function', 'sympatheticOf 须是 (sec) => number|null');
  assert.ok(immuneOf == null || typeof immuneOf === 'function', 'immuneOf 须是 (sec) => number|null');
  assert.ok(digestiveOf == null || typeof digestiveOf === 'function', 'digestiveOf 须是 (sec) => number|null');
  assert.ok(Number.isFinite(preloadBias) && preloadBias > 0, '前负荷偏置须为有限正数');
  assert.ok(Number.isFinite(pvPreloadExp) && pvPreloadExp >= 0, 'PV 前负荷弹性须为有限非负数');
  assert.ok(Number.isFinite(afterloadSensitivity) && afterloadSensitivity >= 0, '后负荷敏感度须为有限非负数');
  assert.ok(Number.isFinite(contractility) && contractility > 0, '收缩力须为有限正数');
  // 体积代理：只缩放两池总量与回流目标，反射/分区系数一律不动。
  const vs = clamp(Number.isFinite(volumeScale) ? volumeScale : 1, P.VOL_SCALE_MIN, P.VOL_SCALE_MAX);
  const totalVolume = P.TOTAL * vs;
  const c0 = P.CENTRAL0 * vs;
  // N2：RCV 是独立状态（半衰期 + 生成项），PV 是 BV 扣掉 RCV 后的剩余，吸水盐急性变化。
  let rcv = from?.rcv ?? P.RCV_BASE * vs;
  let central = from ? from.central : c0;
  let drive = from ? from.drive : 0;
  let lowSec = from ? from.lowSec : 0;
  let goodSec = from ? from.goodSec : 0;
  let dizzy = from ? from.dizzy : false;
  let exerciseHr = from?.exerciseHr ?? 0;
  // 【设计假设】记住最后一次非零活动强度：恢复段 activity=0，τ 需按刚结束的强度取值。
  let lastActivity = from?.lastActivity ?? 0;
  if (exerciseResponse) {
    assert.ok(Number.isFinite(exerciseResponse.gain) && exerciseResponse.gain >= 0);
    assert.ok([exerciseResponse.riseSeconds, exerciseResponse.fallSeconds]
      .every((value) => Number.isFinite(value) && value > 0));
    if (exerciseResponse.fallSecondsOf !== undefined) {
      assert.equal(typeof exerciseResponse.fallSecondsOf, 'function',
        'fallSecondsOf 须是 (activity) => seconds 的函数');
    }
  }
  const rows = [];
  const t0 = from ? from.t : 0;

  for (let t = t0 + 1; t <= until; t++) {
    const activity = activityOf(t);
    if (activity > 0) lastActivity = activity; // 【设计假设】恢复 τ 按刚结束的活动强度取
    const posture = postureOf(t);
    let peripheral = totalVolume - central;

    // 1. 容量：事件当秒只做等量转移；之后才逐步回流（事件秒不做慢回流）
    const rising = standAtSecond ? standAtSecond(t) : t === standAt;
    if (rising) {
      // 体位转移只能挪走中心池里实际有的血，不会把池子扣穿
      const transfer = tinyDip ? P.TINY_TRANSFER : P.STAND_TRANSFER;
      central -= Math.min(transfer, central);
    }
    if (!rising && (standAtSecond ? dayMode : t > standAt)) {
      const sitting = dayMode ? posture === '静坐' : t >= sitAt;
      const target = tinyDip || sitting ? c0
        : c0 - P.STAND_TRANSFER * (1 - P.STAND_RETURN_FRAC);
      const tau = tinyDip ? P.TAU_TINY : sitting ? P.TAU_SIT : P.TAU_STAND;
      let d = (target - central) / tau;
      if (!tinyDip && activity > 0) d += P.MUSCLE_PUMP * activity;
      central += d;
    }
    peripheral = totalVolume - central;

    // N2 — 血量结构：BV 沿用原「可用水 → 血量代理」总量（逐位保持对外读数）。
    // dRCV/dt = 生成 − 衰老 = (ln2/T½)(RCV* − RCV)，RCV* = RCV0 × 水量代理；
    // 半衰期以天计，所以急性失水只压 PV、不压 RCV，Hct 上升。
    const rcvTarget = P.RCV_BASE * vs;
    const rcvLambda = Math.LN2 / P.RCV_HALF_LIFE_SEC;
    rcv += rcvTarget * rcvLambda - rcv * rcvLambda;
    const bv = totalVolume;
    const hctRaw = rcv / bv;
    const hct = clamp(hctRaw, P.HCT_MIN, P.HCT_MAX);
    const rcvInHct = hct * bv; // 钳制后用于回报的 RCV；PV = BV − RCV 逐位守恒
    const pv = bv - rcvInHct;

    // N3 — 核心温/交感张力 → 循环：只叠加到心率与外周阻力因子，不另起一套积分。
    // 两者全缺省时 extraHr 恰为 0、toneScale 恰为 1，后续加法/乘法逐位等价于改动前。
    let extraHr = 0;
    let toneScale = 1;
    if (coreTempOf || sympatheticOf) {
      const coreTemp = coreTempOf ? coreTempOf(t) : null;
      const sym = sympatheticOf ? sympatheticOf(t) : null;
      // 核心温 → 皮肤血管的局部舒缩（不经过中枢，和下面交感那条是两套）。
      // 两区间以 36.5–37.0 之间的中性带互斥；心率不从这里给，交给压力反射与交感。
      if (coreTemp != null && Number.isFinite(coreTemp)) {
        const heat = clamp01((coreTemp - 37.0) / 1.5);
        const cold = clamp01((36.5 - coreTemp) / 1.0);
        toneScale *= 1 - LINK.HEAT_TONE * heat;
        toneScale *= 1 + LINK.COLD_TONE * cold;
      }
      // 交感张力 → 心率与阻力同向升高。只取「超出静息基线」的部分：
      // 静息那 0.3 的张力已经算在 HR0 与 TPR0 里，整段照搬就是双算。
      if (sym != null && Number.isFinite(sym)) {
        const excess = clamp01((sym - LINK.SYM_BASE) / (1 - LINK.SYM_BASE));
        extraHr += LINK.SYM_HR * excess;
        toneScale *= 1 + LINK.SYM_TONE * excess;
      }
    }

    // N4 — 免疫病程强度 → 循环：发烧心率升、皮肤血管扩张阻力降。
    // 只取有限数，clamp01 后叠加到 N3 已有的 extraHr/toneScale 上；
    // 不碰前负荷、每搏量与压力反射。immuneOf 缺省时此块不进入，逐位不变。
    if (immuneOf) {
      const course = immuneOf(t);
      if (course != null && Number.isFinite(course)) {
        const c = clamp01(course);
        extraHr += LINK.IMMUNE_HR * c;
        toneScale *= 1 - LINK.IMMUNE_TONE * c;
      }
    }

    // 2–3. 泵与血管（当秒用上一秒的 drive，滞后就在这里）
    // N2 — SV = f(前负荷, 后负荷, 收缩力)：前负荷取中心血量（静脉回流充盈量代理）
    // 再乘 PV 修正项；后负荷取上一秒 MAP 相对设定点；基线参数使本式逐位退化为 0.07×central。
    const preload = central * Math.pow(pv / P.PV_BASE, pvPreloadExp) * preloadBias;
    const prevMap = rows.length ? rows[rows.length - 1].map : (from?.lastMap ?? P.MAP_SET);
    const afterload = clamp(prevMap / P.MAP_SET, 0.2, 2);
    const afterloadFactor = 1 - afterloadSensitivity * (afterload - 1);
    const sv = clamp(P.SV_PER_ML * preload * afterloadFactor * contractility, 0, P.SV_MAX);
    if (exerciseResponse) {
      const target = activity * exerciseResponse.gain;
      // 【设计假设】下降段 τ 可随强度变化；未给 fallSecondsOf 时沿用原常数 fallSeconds。
      const tau = target > exerciseHr ? exerciseResponse.riseSeconds
        : (exerciseResponse.fallSecondsOf ? exerciseResponse.fallSecondsOf(lastActivity) : exerciseResponse.fallSeconds);
      exerciseHr += (target - exerciseHr) * -Math.expm1(-1 / tau);
    } else {
      exerciseHr = activity * P.ACTIVITY_HR;
    }
    const hr = clamp(P.HR0 + drive * P.HR_GAIN + exerciseHr + extraHr, P.HR_MIN, P.HR_MAX);
    const co = hr * sv / 1000;
    const tone = clamp(1 + drive * P.TONE_GAIN - activity * P.ACTIVITY_VASODIL, P.TONE_MIN, P.TONE_MAX);
    // N3 因子乘在既有阻力上（不是新的绝对值目标）；既有上下限仍约束 tone 本体。
    const tpr = P.TPR0 * tone * toneScale;
    const map = co * tpr;

    // 4. 反射滞后：当秒算出的目标从下一秒起才影响心率/阻力
    const targetDrive = compensation ? clamp((P.MAP_SET - map) * P.K_ERR, 0, P.DRIVE_MAX) : 0;
    drive += (targetDrive - drive) / P.TAU_REFLEX;

    // 5. 脑：血氧固定，脑供血由血流与灌注推导
    const brainPct = P.BRAIN_PCT0 * clamp(map / P.MAP_AUTOREG, P.AUTOREG_MIN, 1);
    const brainFlow = co * 1000 * brainPct;
    const brainO2 = brainFlow / 1000 * CAO2;

    // 6. 分区：脑、心先锁，肌肉只拿剩余的一份，其余给胃肠/肾/皮
    const total = co * 1000;
    const heartFlow = P.HEART_PCT * total;
    const remaining = total - brainFlow - heartFlow;
    const muscleDemand = P.MUSCLE_REST + (P.MUSCLE_DEMAND - P.MUSCLE_REST) * activity;
    const muscleFlow = clamp(Math.min(muscleDemand, remaining - P.OTHER_MIN), 0, remaining);
    const otherFlow = remaining - muscleFlow;

    // N2 — 器官灌注按电导（阻力倒数）分配：g_i 由脑自身调节、代谢扩张与基线份额给出，
    // 流量 Q_i = CO × g_i / Σg，五器官合计受 CO 约束且守恒。肾/皮/内脏在剩余电导内再分。
    // 基线构造使脑/心/肌/肾仍等于原约束算出的量，所以对外读数逐位不变。
    const gBrain = brainFlow / total;
    const gHeart = heartFlow / total;
    const gMuscle = muscleFlow / total;
    const gRest = 1 - gBrain - gHeart - gMuscle;
    const gKidney = gRest * P.RENAL_OTHER_SHARE;
    const gSkin = gRest * (1 - P.RENAL_OTHER_SHARE) * P.SKIN_SHARE_OF_REST;
    // 消化活跃度抬内脏电导（餐后充血）。缺省 digestiveOf 为 null 时增益取 1，逐位不变。
    const visceraGain = digestiveOf == null
      ? 1
      : 1 + LINK.FED_VISCERA_GAIN * clamp(Number(digestiveOf(t)) || 0, 0, 1);
    const gViscera = gRest * (1 - P.RENAL_OTHER_SHARE) * (1 - P.SKIN_SHARE_OF_REST) * visceraGain;
    const gSum = gBrain + gHeart + gMuscle + gKidney + gSkin + gViscera;
    const renalFlow = total * gKidney / gSum;
    const skinFlow = total * gSkin / gSum;
    const visceraFlow = total * gViscera / gSum;

    // 6b. 肾灌注：只报数，不改循环任何状态。实际区段供血 × 压力，无量纲相对基线并限幅。
    const renalPerfusion = clamp((renalFlow / RENAL_FLOW0) * (map / P.MAP_SET), 0, P.RENAL_PERF_MAX);

    // 7. 头晕看脑流量持续不足，不看血氧
    const low = brainFlow < P.BRAIN_THRESHOLD;
    lowSec = low ? lowSec + 1 : 0;
    goodSec = low ? 0 : goodSec + 1;
    if (lowSec >= P.DIZZY_ON) dizzy = true;
    if (dizzy && goodSec >= P.DIZZY_OFF) dizzy = false;

    rows.push({
      t, posture, activity, central, peripheral, sv, hr, exerciseHr, tone, co, tpr, map, drive,
      brainFlow, brainO2, total, heartFlow, muscleDemand, muscleFlow, remaining, otherFlow,
      renalFlow, renalPerfusion,
      // N2 新增读数：血量结构、泵结构、器官电导与流量
      bv, pv, rcv: rcvInHct, hct, preload, afterload, afterloadFactor, contractility,
      gBrain, gHeart, gMuscle, gKidney, gSkin, gViscera, gSum,
      skinFlow, visceraFlow,
      spo2: P.SPO2, low, dizzy,
    });
    if (pulseOf != null) {
      const cfg = typeof pulseOf === 'function' ? pulseOf(rows[rows.length - 1]) : pulseOf;
      rows[rows.length - 1].pressure = estimateArterialPressure({
        sv: rows[rows.length - 1].sv, hr: rows[rows.length - 1].hr,
        tpr: rows[rows.length - 1].tpr,
        map: rows[rows.length - 1].map,
        arterialComplianceMlPerMmHg: cfg?.arterialComplianceMlPerMmHg,
        ejectionFraction: cfg?.ejectionFraction,
        ejectionDurationSec: cfg?.ejectionDurationSec,
      });
    }
  }
  return { rows, state: {
    t: until, central, drive, lowSec, goodSec, dizzy, volumeScale: vs, exerciseHr, lastActivity, exerciseResponse,
    rcv, lastMap: rows.length ? rows[rows.length - 1].map : P.MAP_SET,
  } };
}


if (import.meta.main) {
const main = simulate({});
const tiny = simulate({ tinyDip: true });
const noComp = simulate({ compensation: false });

// 1. 守恒：血量两池恒定、四区合计=实际总输出、肌肉不超剩余供给与需求
assert.equal(main.rows.length, DURATION, `须产出 t=1..${DURATION}`);
for (const r of main.rows) {
  near(r.central + r.peripheral, P.TOTAL, `t=${r.t} 中心+外周守恒`);
  near(r.heartFlow + r.brainFlow + r.muscleFlow + r.otherFlow, r.total, `t=${r.t} 四区合计=总输出`);
  assert.ok(r.muscleFlow <= r.remaining + 1e-9, `t=${r.t} 肌肉不超剩余供给`);
  assert.ok(r.muscleFlow <= r.muscleDemand + 1e-9, `t=${r.t} 肌肉不超需求`);
  for (const k of ['central', 'peripheral', 'sv', 'hr', 'co', 'map', 'brainFlow', 'muscleFlow', 'otherFlow']) {
    assert.ok(r[k] >= 0, `t=${r.t} ${k} 不得为负：${r[k]}`);
  }
  assert.equal(r.spo2, P.SPO2, `t=${r.t} 血氧固定`);
}
console.log('[测试1] 逐秒血量守恒 + 分区合计=总输出 + 肌肉供给上限：通过');

// 2. 起身等量转移、每搏量下降；反射有滞后
const before = main.rows[STAND_AT - 2], at = main.rows[STAND_AT - 1], later = main.rows[STAND_AT + 4];
near(before.central - at.central, P.STAND_TRANSFER, '起身中心恰减 300 mL');
near(at.peripheral - before.peripheral, P.STAND_TRANSFER, '起身外周恰增 300 mL');
assert.ok(at.sv < before.sv, '每搏量随回流下降');
assert.equal(at.hr, P.HR0, '起身当秒心率仍静息（当秒用旧 drive）');
assert.ok(at.drive < (P.MAP_SET - at.map) * P.K_ERR, '当秒 drive 只走四分之一，未到目标');
assert.ok(later.drive > at.drive && later.hr > at.hr && later.tone > at.tone,
  '数秒后反射才调心率与血管阻力（滞后）');
console.log('[测试2] 起身等量转移 + 每搏量下降 + 反射滞后：通过');

// 3. 同血氧但脑供血变化；脑氧输送随血流降
const baseline = main.rows[0];
const minBrain = Math.min(...main.rows.map((r) => r.brainFlow));
const minBrainO2 = Math.min(...main.rows.map((r) => r.brainO2));
assert.ok(minBrain < P.BRAIN_FLOW0 * 0.8, `脑供血须短降 ≥20%，实际最低 ${minBrain.toFixed(1)}`);
assert.ok(minBrainO2 < baseline.brainO2 * 0.8, '脑氧输送随血流降，不是血氧掉');
assert.ok(main.rows.every((r) => r.spo2 === P.SPO2), '血氧全程 98% 不变');
console.log('[测试3] 血氧不变而脑供血/脑氧输送变化：通过');

// 4. 短暂头晕且恢复
const dizzyRows = main.rows.filter((r) => r.dizzy);
assert.ok(dizzyRows.length >= 2 && dizzyRows.length <= 15, `头晕须短暂，实际 ${dizzyRows.length} s`);
assert.ok(dizzyRows[0].t > STAND_AT, '头晕出现在起身后');
const last = main.rows[main.rows.length - 1];
assert.equal(last.dizzy, false, '头晕最终解除');
assert.ok(last.brainFlow >= P.BRAIN_FLOW0 * 0.95, '脑供血恢复到 0.95× 以上');
console.log('[测试4] 脑差时短暂头晕且恢复：通过');

// 5. 对照：无起身、20 mL 短降 2 s 回弹 —— 不头晕
assert.equal(tiny.rows.filter((r) => r.dizzy).length, 0, '无起身短降不头晕');
assert.ok(Math.min(...tiny.rows.map((r) => r.brainFlow)) > P.BRAIN_THRESHOLD, '短降未越过脑阈值');
console.log('[测试5] 无起身短降不头晕：通过');

// 6. 对照：关掉代偿恢复更慢
const recovery = (s, tol) => {
  const r = s.rows.find((x) => x.t >= STAND_AT && Math.abs(x.map - P.MAP_SET) <= tol);
  return r ? r.t : Infinity;
};
assert.ok(recovery(main, 10) < recovery(noComp, 10), '关代偿后 MAP 回到 ±10 mmHg 更晚');
assert.ok(noComp.rows[39].map < main.rows[39].map - 8, '关代偿站稳期 MAP 至少低 8 mmHg');
console.log('[测试6] 关掉代偿恢复更慢：通过');

// 7. 走动需求/回流与坐下逐步回落
const walk = main.rows.find((r) => r.t === 55);
assert.equal(walk.activity, 1);
assert.ok(walk.muscleDemand > 0 && walk.muscleFlow > 0 && walk.muscleFlow < walk.muscleDemand,
  '需求大于剩余供给时只给剩余');
assert.ok(walk.central > main.rows.find((r) => r.t === 40).central, '肌肉回流抬高中心血量');
const peakHr = Math.max(...main.rows.filter((r) => r.t >= 41 && r.t <= 70).map((r) => r.hr));
assert.ok(peakHr > P.HR0 + 10, '走动心率升');
assert.ok(Math.abs(last.hr - P.HR0) <= 3 && Math.abs(last.map - P.MAP_SET) <= 4, '坐下逐步回基线');
console.log('[测试7] 走动需求/回流 + 坐下逐步回落：通过');

// ===========================================================================
// 新增白盒：体液库存代理 → 循环 → 肾灌注纯读数（不改既有断言）
// ===========================================================================

// 8. 肾灌注基线≈1、起身/走动掉、坐下回、全程限幅；只报数不改分区合计
near(main.rows[0].renalPerfusion, 1, '静息肾灌注≈1（无量纲相对基线）', 0.02);
near(main.rows[0].renalFlow, main.rows[0].otherFlow * P.RENAL_OTHER_SHARE, '肾供血=实际区段供血×份额');
const standPerf = Math.min(...main.rows.slice(STAND_AT - 1, 40).map((r) => r.renalPerfusion));
assert.ok(standPerf < 0.7, `起身站稳期肾灌注须明显低于基线：${standPerf.toFixed(3)}`);
assert.ok(walk.renalPerfusion < standPerf, '走动时肌肉拿走供血，肾灌注比站稳更低');
assert.ok(last.renalPerfusion > 0.95, `坐下后肾灌注回到基线附近：${last.renalPerfusion.toFixed(3)}`);
assert.ok(main.rows.every((r) => r.renalPerfusion >= 0 && r.renalPerfusion <= P.RENAL_PERF_MAX),
  '肾灌注全程限幅 [0,1.2]');
assert.ok(main.rows.every((r) => Number.isFinite(r.renalFlow)), '肾供血读数须是数');
console.log('[测试8] 肾灌注基线/起身/走动/恢复/限幅：通过');

// 9. 低有效容积代理：同场景只换 volumeScale，两池按倍数守恒，灌注与压力一起降
const lowVol = simulate({ volumeScale: 0.8 });
near(lowVol.rows[0].central + lowVol.rows[0].peripheral, P.TOTAL * 0.8, '低容积两池合计按倍数缩放');
near(lowVol.rows[0].central, P.CENTRAL0 * 0.8, '低容积中心血量按倍数缩放');
assert.ok(lowVol.rows[0].map < main.rows[0].map, '低有效容积压低 MAP');
assert.ok(lowVol.rows[0].renalPerfusion < main.rows[0].renalPerfusion - 0.05,
  `低有效容积压低肾灌注：${lowVol.rows[0].renalPerfusion.toFixed(3)} vs ${main.rows[0].renalPerfusion.toFixed(3)}`);
assert.ok(lowVol.rows.every((r) => r.renalPerfusion >= 0 && r.renalPerfusion <= P.RENAL_PERF_MAX),
  '低容积肾灌注仍限幅');
const volumeSplit = simulate({ volumeScale: 0.8, until: 50 });
const volumeResumed = simulate({ from: JSON.parse(JSON.stringify(volumeSplit.state)) });
const volumeWhole = simulate({ volumeScale: 0.8 });
assert.deepEqual([...volumeSplit.rows, ...volumeResumed.rows], volumeWhole.rows,
  '重启不重新传体积时，循环沿用已持久化代理并保持逐秒一致');
console.log('[测试9] 低有效容积代理压低灌注：通过');

// 10. 串接泌尿纯驱动：低灌注抬肾素、灌注恢复后回落（日整合只搬这四个数，不改流量）
const { advanceRenin } = await import('./sim-body-renal-ledger.mjs');
let rin = 0;
for (let i = 0; i < 30; i++) rin = advanceRenin(rin, standPerf, 1);
assert.ok(rin > 0.1, `低肾灌注须抬升肾素驱动：${rin.toFixed(3)}`);
for (let i = 0; i < 180; i++) rin = advanceRenin(rin, 1, 1);
assert.ok(rin < 0.05, `灌注恢复后肾素须回落：${rin.toFixed(3)}`);
console.log('[测试10] 低肾灌注抬肾素 + 超时恢复（跨脚本纯接口）：通过');

// ===========================================================================
// N2 新增白盒断言：血量拆分 / 泵结构 / 器官阻力分配 / 压力反射
// ===========================================================================

// 11. BV = PV + RCV = 中心 + 外周，逐秒守恒；Hct = RCV/BV 且落在钳制区间
for (const r of main.rows) {
  near(r.pv + r.rcv, r.bv, `t=${r.t} PV+RCV=BV`, 1e-9);
  near(r.bv, r.central + r.peripheral, `t=${r.t} BV=中心+外周`, 1e-9);
  near(r.hct, r.rcv / r.bv, `t=${r.t} Hct=RCV/BV`, 1e-9);
  assert.ok(r.hct >= P.HCT_MIN - 1e-12 && r.hct <= P.HCT_MAX + 1e-12,
    `t=${r.t} Hct 须在 [${P.HCT_MIN},${P.HCT_MAX}]：${r.hct}`);
}
console.log('[测试11] PV+RCV=BV=中心+外周 逐秒守恒 + Hct=RCV/BV 区间钳制：通过');

// 12. 失水：沿用原有 RCV 状态、只压水量代理（与日整合的 from→volumeScale 同一路径）
// —— PV 降、Hct 升，BV 仍守恒
const dryBase = simulate({ until: 1 });
const dryVol = simulate({ from: JSON.parse(JSON.stringify(dryBase.state)), volumeScale: 0.85, until: 2 });
const wetRef = main.rows[1];
assert.ok(dryVol.rows[0].pv < wetRef.pv,
  `失水 PV 须降：${dryVol.rows[0].pv.toFixed(1)} < ${wetRef.pv.toFixed(1)} mL`);
assert.ok(dryVol.rows[0].hct > wetRef.hct,
  `失水 Hct 须升：${dryVol.rows[0].hct.toFixed(4)} > ${wetRef.hct.toFixed(4)}`);
near(dryVol.rows[0].pv + dryVol.rows[0].rcv, dryVol.rows[0].bv, '失水后 BV 仍守恒', 1e-9);
near(dryVol.rows[0].bv, P.TOTAL * 0.85, '失水后 BV 按水量代理缩放', 1e-9);
console.log('[测试12] 失水时 PV 降、Hct 升、BV 守恒：通过');

// 13. 器官电导份额之和为 1，五器官流量之和等于 CO（容差内）
for (const r of main.rows) {
  near(r.gBrain + r.gHeart + r.gMuscle + r.gKidney + r.gSkin + r.gViscera, 1,
    `t=${r.t} 器官电导份额之和=1`, 1e-9);
  near(r.brainFlow + r.heartFlow + r.muscleFlow + r.renalFlow + r.skinFlow + r.visceraFlow,
    r.total, `t=${r.t} 五器官流量之和=CO`, 1e-6);
}
console.log('[测试13] 器官电导之和=1、五器官流量之和=CO（守恒）：通过');

// 14. 前负荷方向：提高前负荷偏置抬 SV；PV 进入前负荷且方向正确
const highPreload = simulate({ preloadBias: 1.05 });
assert.ok(highPreload.rows[0].sv > main.rows[0].sv,
  `前负荷升高须抬 SV：${highPreload.rows[0].sv.toFixed(2)} > ${main.rows[0].sv.toFixed(2)} mL`);
const pvExp = simulate({ pvPreloadExp: 0.5, volumeScale: 0.9 });
near(pvExp.rows[0].preload,
  pvExp.rows[0].central * Math.sqrt(pvExp.rows[0].pv / P.PV_BASE),
  'PV 前负荷弹性非零时前负荷含 PV 项', 1e-9);
assert.ok(pvExp.rows[0].preload < simulate({ pvPreloadExp: 0.5 }).rows[0].preload,
  'PV 下降须压低前负荷');
console.log('[测试14] 前负荷（含 PV 项）改变时 SV 方向正确：通过');

// 15. 后负荷方向：MAP 高于设定点时，后负荷抑制越强 SV 越低（首秒用设定点，故取 t=2）
const highAfterload = simulate({ afterloadSensitivity: 0.1 });
assert.ok(highAfterload.rows[1].afterload > 1 && highAfterload.rows[1].afterloadFactor < 1,
  't=2 后负荷须高于设定点并产生抑制');
assert.ok(highAfterload.rows[1].sv < main.rows[1].sv,
  `后负荷升高须压 SV：${highAfterload.rows[1].sv.toFixed(3)} < ${main.rows[1].sv.toFixed(3)} mL`);
console.log('[测试15] 后负荷升高时 SV 下降：通过');

// 16. 压力感受器反射：MAP 下降时 drive/HR 上升；关掉代偿则 HR 不代偿
const dip = STAND_AT + 2;
assert.ok(noComp.rows[dip - 1].map < main.rows[dip - 1].map, '关代偿时 MAP 更低');
assert.ok(main.rows[dip - 1].drive > 0, 'MAP 下降触发正 drive');
assert.ok(main.rows[dip - 1].hr > noComp.rows[dip - 1].hr,
  `MAP 下降须使 HR 上升：${main.rows[dip - 1].hr.toFixed(1)} > ${noComp.rows[dip - 1].hr.toFixed(1)} bpm`);
console.log('[测试16] MAP 下降时压力感受器反射使 HR 上升：通过');

// 17. 体位转移不把中心池扣穿：每秒起身与重度失水同样不为负、MAP/SV 不异常
const everySecond = simulate({ standAtSecond: () => true, until: 120 });
assert.ok(everySecond.rows.every((r) => r.central >= 0), '每秒起身：中心池不得为负');
assert.ok(everySecond.rows.every((r) => Number.isFinite(r.map) && r.map >= 0), '每秒起身：MAP 须有限且非负');
assert.ok(everySecond.rows.every((r) => r.sv >= 0), '每秒起身：SV 不得为负');
const everySecondDry = simulate({ standAtSecond: () => true, until: 120, volumeScale: 0.3 });
assert.ok(everySecondDry.rows.every((r) => r.central >= 0), '重度失水每秒起身：中心池不得为负');
assert.ok(everySecondDry.rows.every((r) => Number.isFinite(r.map) && r.map >= 0), '重度失水每秒起身：MAP 须有限且非负');
assert.ok(everySecondDry.rows.every((r) => r.sv >= 0), '重度失水每秒起身：SV 不得为负');
console.log('[测试17] 每秒起身/重度失水：中心池不穿底，MAP 有限非负，SV 非负：通过');

// 18. 默认场景（默认 standAt / postureAt）终态与改动前逐位一致
const unchanged = simulate({}).rows.at(-1);
near(unchanged.central, 999.52013241401, '默认场景 central 终态逐位不变', 1e-9);
near(unchanged.map, 93.06521106755537, '默认场景 map 终态逐位不变', 1e-9);
near(unchanged.sv, 69.96640926898071, '默认场景 sv 终态逐位不变', 1e-9);
near(unchanged.hr, 70.0036278099588, '默认场景 hr 终态逐位不变', 1e-9);
console.log('[测试18] 默认场景终态 central/map/sv/hr 逐位不变：通过');

// ===========================================================================
// N3 新增白盒断言：缺省逐位不变 + 三条调节方向（不改前面任何一条）
// ===========================================================================

// 19. 三注入全缺省：跑 300 秒，HR/SV/MAP 与改动前逐位相同（字面量取自改动前输出）
const def300 = simulate({ until: 300 }).rows.at(-1);
assert.equal(def300.hr, 70, '缺省 300s 末秒心率逐位不变');
assert.equal(def300.sv, 69.99999999999999, '缺省 300s 末秒每搏量逐位不变');
assert.equal(def300.map, 93.1, '缺省 300s 末秒 MAP 逐位不变');
console.log('[测试19] 缺省核心温/交感：300s 末秒 hr/sv/map 逐位不变：通过');

// 20. 核心温 39 度：皮肤血管局部扩张，外周阻力低于缺省；心率不直接由体温给
const base120 = simulate({ until: 120 }).rows.at(-1);
const hot120 = simulate({ until: 120, coreTempOf: () => 39 }).rows.at(-1);
assert.ok(hot120.tpr < base120.tpr,
  `高温须降外周阻力：${hot120.tpr.toFixed(3)} vs ${base120.tpr.toFixed(3)}`);
assert.ok(hot120.hr >= base120.hr,
  `高温时心率不得低于缺省（压力反射可代偿抬高）：${hot120.hr.toFixed(2)} vs ${base120.hr.toFixed(2)}`);
console.log('[测试20] 高温扩血管降阻力：通过');

// 21. 核心温 35.5 度：皮肤血管局部收缩，外周阻力高于缺省
const cold120 = simulate({ until: 120, coreTempOf: () => 35.5 }).rows.at(-1);
assert.ok(cold120.tpr > base120.tpr,
  `低温须升外周阻力：${cold120.tpr.toFixed(3)} vs ${base120.tpr.toFixed(3)}`);
console.log('[测试21] 低温缩血管升阻力：通过');

// 22. 交感等于静息基线 0.3：与缺省逐位相同——静息张力已经算在 HR0/TPR0 里，不得双算
const symBase = simulate({ until: 120, sympatheticOf: () => 0.3 }).rows.at(-1);
assert.equal(symBase.hr, base120.hr, '静息交感基线不得再抬心率（防双算）');
assert.equal(symBase.tpr, base120.tpr, '静息交感基线不得再抬阻力（防双算）');
console.log('[测试22] 交感 = 静息基线时与缺省逐位相同：通过');

// 23. 交感 0.9：末秒心率至少高 6 bpm
const sym120 = simulate({ until: 120, sympatheticOf: () => 0.9 }).rows.at(-1);
assert.ok(sym120.hr >= base120.hr + 6,
  `交感兴奋须抬心率 ≥6 bpm：${sym120.hr.toFixed(2)} vs ${base120.hr.toFixed(2)}`);
assert.ok(sym120.tpr > base120.tpr, '交感兴奋须同时升阻力');
console.log('[测试23] 交感张力抬心率、升阻力：通过');

// ===========================================================================
// N4 新增白盒断言：免疫病程强度接进循环（不改前面任何一条）
// ===========================================================================

// 24. immuneOf 缺省：300s 末秒 hr/sv/map/co 与改动前逐位相同（字面量取自改动前输出）
const defImmune = simulate({ until: 300 }).rows.at(-1);
assert.equal(defImmune.hr, 70, '缺省 300s 末秒 hr 逐位不变');
assert.equal(defImmune.sv, 69.99999999999999, '缺省 300s 末秒 sv 逐位不变');
assert.equal(defImmune.map, 93.1, '缺省 300s 末秒 map 逐位不变');
assert.equal(defImmune.co, 4.8999999999999995, '缺省 300s 末秒 co 逐位不变');
console.log('[测试24] 免疫缺省：300s 末秒 hr/sv/map/co 逐位不变：通过');

// 25. 满强度病程：心率比缺省高 8–12 bpm；MAP 不降（阻力降但心率顶上来）
const fever = simulate({ until: 300, immuneOf: () => 1 }).rows.at(-1);
const feverDhr = fever.hr - defImmune.hr;
assert.ok(feverDhr >= 8 && feverDhr <= 12,
  `发烧心率须比缺省高 8–12 bpm：${fever.hr.toFixed(2)} vs ${defImmune.hr.toFixed(2)}`);
assert.ok(fever.map > defImmune.map,
  `发烧 MAP 不应低于缺省：${fever.map.toFixed(3)} vs ${defImmune.map.toFixed(3)}`);
console.log('[测试25] 满强度病程：心率 +8–12 bpm 且 MAP 不降：通过');

// 26. 半强度病程：心率增量约为满强度的一半（±1 bpm）
const halfFever = simulate({ until: 300, immuneOf: () => 0.5 }).rows.at(-1);
const halfDhr = halfFever.hr - defImmune.hr;
assert.ok(Math.abs(halfDhr - feverDhr / 2) <= 1,
  `半强度心率增量须约为满强度一半：${halfDhr.toFixed(2)} vs ${(feverDhr / 2).toFixed(2)} bpm`);
console.log('[测试26] 半强度病程：心率增量约为满强度一半：通过');

// ===========================================================================
// 实现：纯函数，按秒推进；容量两池 + 反射滞后量，其余现算
// ===========================================================================
// ===========================================================================
// 输出：真实运行读数（由逐秒状态算出，不是写死的曲线）
// ===========================================================================
console.log('\n--- 主场：静坐 → t=21 起身 → 站稳 → 走动 → 坐下（按秒）---');
console.log('  t   阶段   MAP     HR    CO     每搏   脑血流   肌血流   中心    drive  头晕');
for (const t of [1, 20, 21, 23, 28, 40, 45, 55, 68, 71, 80, 100]) {
  const r = main.rows[t - 1];
  console.log(`  ${String(r.t).padStart(3)} ${r.posture}  ${r.map.toFixed(1).padStart(5)}`
    + ` ${r.hr.toFixed(1).padStart(5)} ${r.co.toFixed(2).padStart(5)} ${r.sv.toFixed(1).padStart(5)}`
    + ` ${r.brainFlow.toFixed(0).padStart(6)} ${r.muscleFlow.toFixed(0).padStart(6)}`
    + ` ${r.central.toFixed(0).padStart(5)} ${r.drive.toFixed(3).padStart(6)}  ${r.dizzy ? '是' : '否'}`);
}
console.log(`  脑血流 静息 ${baseline.brainFlow.toFixed(0)} → 最低 ${minBrain.toFixed(0)} mL/min（${(minBrain / baseline.brainFlow * 100).toFixed(0)}%）`
  + `；脑氧输送 ${baseline.brainO2.toFixed(0)} → ${minBrainO2.toFixed(0)} mL O2/min；血氧恒 ${P.SPO2}%`);
console.log(`  头晕 ${dizzyRows.length} s（t=${dizzyRows[0]?.t}–${dizzyRows[dizzyRows.length - 1]?.t}），末秒脑血流 ${last.brainFlow.toFixed(0)}`);

console.log('\n--- 对照 ---');
console.log(`  无起身短降：最低脑血流 ${Math.min(...tiny.rows.map((r) => r.brainFlow)).toFixed(0)} mL/min，头晕 ${tiny.rows.filter((r) => r.dizzy).length} s`);
console.log(`  关代偿：MAP 回 ±10 mmHg 于 t=${recovery(noComp, 10)}（主场 t=${recovery(main, 10)}），`
  + `站稳期 t=40 MAP ${noComp.rows[39].map.toFixed(1)} vs ${main.rows[39].map.toFixed(1)} mmHg`);

console.log('\n--- 肾灌注代理（无量纲相对基线，限幅 0–1.2；只报数不改流量）---');
console.log(`  静息 ${main.rows[0].renalPerfusion.toFixed(3)} → 起身最低 ${standPerf.toFixed(3)}`
  + ` → 走动 t=55 ${walk.renalPerfusion.toFixed(3)} → 坐下末 ${last.renalPerfusion.toFixed(3)}`);
console.log(`  低有效容积 volumeScale=0.8：静息 ${lowVol.rows[0].renalPerfusion.toFixed(3)}`
  + `（MAP ${lowVol.rows[0].map.toFixed(1)} vs ${main.rows[0].map.toFixed(1)} mmHg）`);

const maxResidual = Math.max(...main.rows.map((r) => Math.abs(
  r.heartFlow + r.brainFlow + r.muscleFlow + r.otherFlow - r.total,
)));
console.log(`\n分区合计最大残差 ${maxResidual.toExponential(2)}；血量恒 ${P.TOTAL} mL；CaO₂ ${CAO2.toFixed(1)} mL O2/L`);

// ===========================================================================
// N5 — 消化活跃度抬内脏血流（餐后充血）。只加这一条，前面任何断言都没改。
// ===========================================================================
{
  // 25. 缺省不变：不传 digestiveOf 时增益取 1，与显式 digestiveOf: () => 0 逐位相同。
  //     （`x * 1` 在浮点上精确，所以缺省路径与改动前逐位等价。）
  const plain = simulate({ until: 300 }).rows.at(-1);
  const zero = simulate({ until: 300, digestiveOf: () => 0 }).rows.at(-1);
  assert.deepEqual(plain, zero, '缺省内脏增益须与显式 0 逐位相同');

  // 26. 满强度消化：内脏血流升高、皮肤与肾让出，总量仍等于 CO。
  const fed = simulate({ until: 300, digestiveOf: () => 1 }).rows.at(-1);
  assert.ok(fed.visceraFlow > plain.visceraFlow,
    `餐后内脏血流须升高：${fed.visceraFlow} > ${plain.visceraFlow}`);
  assert.ok(fed.skinFlow < plain.skinFlow, `餐后皮肤血流让出：${fed.skinFlow} < ${plain.skinFlow}`);
  assert.ok(Math.abs(fed.heartFlow + fed.brainFlow + fed.muscleFlow + fed.otherFlow - fed.total) < 1e-6,
    '餐后分区合计仍等于总输出');

  // 27. 半强度落在两者之间，不是跳变。
  const half = simulate({ until: 300, digestiveOf: () => 0.5 }).rows.at(-1);
  assert.ok(half.visceraFlow > plain.visceraFlow && half.visceraFlow < fed.visceraFlow,
    `半强度介于中间：${plain.visceraFlow} < ${half.visceraFlow} < ${fed.visceraFlow}`);

  console.log(`[测试25] 消化活跃度抬内脏血流：缺省逐位不变 + 餐后充血 + 总量守恒：通过`);
  console.log(`  内脏血流 缺省 ${plain.visceraFlow.toFixed(1)} → 半强度 ${half.visceraFlow.toFixed(1)} → 满强度 ${fed.visceraFlow.toFixed(1)} mL/min（皮肤 ${plain.skinFlow.toFixed(1)} → ${fed.skinFlow.toFixed(1)}）`);
}

// ===========================================================================
// 收缩/舒张压【合成】三段对照：静坐 20s / 起身 21s / 走动 55s。
// 两元 Windkessel 纯读数，C=1.5 mL/mmHg、射血占周期 0.35（均为显式合成假设，非个体/非袖带）。
// 逐时点周期稳态，不宣称复现起身头几拍瞬态；不反推活动/血压控制/肾。全天不接真实输入仍未知。
// ===========================================================================
const SYNTHETIC_PULSE = Object.freeze({ arterialComplianceMlPerMmHg: 1.5, ejectionFraction: 0.35 });
const pulsed = simulate({ until: 60, pulseOf: SYNTHETIC_PULSE });
console.log('\n--- 收缩/舒张压【合成对照】（两元 Windkessel，C=1.5 mL/mmHg，射血占比 0.35）---');
console.log('  只加读数：开/未开估计时 MAP/HR/SV/CO/TPR 与分区流量逐位相同；缺输入则为 null（未知）');
console.log('    t  阶段    SBP     MAP     DBP   脉压   tau(s)');
for (const t of [20, 21, 55]) {
  const r = pulsed.rows[t - 1];
  const p = r.pressure;
  assert.ok(p && p.dbp < p.map && p.map < p.sbp, `t=${t} 合成估计须 DBP<MAP<SBP`);
  console.log(`  ${String(t).padStart(3)} ${r.posture}  ${p.sbp.toFixed(1).padStart(6)} ${p.map.toFixed(1).padStart(7)}`
    + ` ${p.dbp.toFixed(1).padStart(7)} ${p.pulsePressure.toFixed(1).padStart(6)} ${p.tau.toFixed(3).padStart(7)}`);
}
const unknownPulse = simulate({ until: 1, pulseOf: { arterialComplianceMlPerMmHg: 1.5 } }).rows[0].pressure;
assert.equal(unknownPulse, null, '缺射血占比时须留未知');
console.log('  缺射血占比：pressure=null（未知，不填默认常数）；低顺应性同输入脉压更宽（见 .test.mjs）');

console.log('说明：以上全是【设计】低阶取值（见规格第九节），非生理拟合、非临床，不接线上/生产数据。');
}
