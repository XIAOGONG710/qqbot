// 独立多路内感受聚合纯模块：为 chooseAction 提供带强度/置信度/未知的 sensations 与整体状态。
// 六路合成代理（热/渴/疲劳/疼痛/饥饿/呼吸不适）各自快、慢两条时间常数推进，互不冒充；
// 每路只产「估计」：level/confidence/uncertainty/unknown，真值留在调用方，不写回、不回灌。
// 多路低置信轻微信号可以聚成「说不清的不适」（malaise 只有整体强度、没有坐标、没有归因）；
// 严禁由感受确认疾病、摄入或睡醒等事实——本模块没有也不输出这类字段。
// 全部为合成设计系数，标「待联验」，不宣称生产、不上线、不闭环。
// 跑法：node scripts/sim-body-sensation.mjs
import assert from 'node:assert/strict';

const P = Object.freeze({
  // 每路：tauFast 小=快衰减，tauSlow 大=慢背景；gain 为通道自身增益；fastW/slowW 合成 level。
  CHANNELS: Object.freeze({
    heat:    { tauFast: 2,  tauSlow: 12,  gain: 1.3, fastW: 0.7, slowW: 0.3 },
    thirst:  { tauFast: 6,  tauSlow: 60,  gain: 0.9, fastW: 0.6, slowW: 0.4 },
    fatigue: { tauFast: 12, tauSlow: 180, gain: 1.1, fastW: 0.4, slowW: 0.6 },
    pain:    { tauFast: 3,  tauSlow: 90,  gain: 1.2, fastW: 0.7, slowW: 0.3 },
    hunger:  { tauFast: 8,  tauSlow: 120, gain: 1.0, fastW: 0.5, slowW: 0.5 },
    dyspnea: { tauFast: 2,  tauSlow: 30,  gain: 1.4, fastW: 0.7, slowW: 0.3 }, // 呼吸不适
  }),
  CONF_REF: 50,     // level 到 50 才有满置信；轻微信号天然低置信
  DETECT: 6,        // 低于此记「未知」，不给出可归因的通道读数
  WEAK_MAX: 45,     // level 高于此才可单路归因，否则只进整体不适
  MIN_CONF: 0.6,    // 与 chooseAction 同口径：低于此不能单独归因/触发
  GAIN_MIN: 0.7, GAIN_MAX: 1.6,
  // 整体不适权重之和为 1，保证 0–100 不越界；六路齐备，无「疾病」通道。
  W_MALAISE: Object.freeze({ heat: 0.15, thirst: 0.15, fatigue: 0.2, pain: 0.2, hunger: 0.15, dyspnea: 0.15 }),
});

// 低血糖对整体不适的增益（合成系数，待联验）：只抬整体不适，不冒充任何通道。
const K_HYPO_MALAISE = 0.35;
// 痛经的难受：按 0–100 的痛经读数换算成同一口径，权重与低血糖同档（都是说不清的下腹不适，不是可定位的伤）。
const K_DYSMENORRHEA_MALAISE = 0.15;

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const near = (a, b, msg, tol = 1e-9) => assert.ok(Math.abs(a - b) < tol, `${msg}: ${a} vs ${b}`);
const FORBIDDEN_FACT_WORDS = [
  '睡着', '入睡', '睡醒', '醒来', '起床', 'asleep', 'woke', 'wakeup',
  '喝水', '饮水', '进食', '吃饭', '吃了', '摄入', 'drank', 'drink', 'ate', 'eaten', 'intake',
  '生病', '疾病', '感冒', '发烧', '发炎', '感染', '确诊', '诊断', 'disease', 'illness', 'fever', 'diagnos',
];

// 合成代理：调用方给某时刻的六路读数（0–100 或 null=缺项）；真值不进本模块的状态。
export function syntheticInput(t, overrides = {}) {
  const base = {
    heat: clamp(20 + 18 * Math.sin(t / 7), 0, 100),
    thirst: clamp(30 + 10 * Math.sin(t / 23), 0, 100),
    fatigue: clamp(25 + 30 * (1 - Math.exp(-t / 90)), 0, 100),
    pain: clamp(12 + 8 * Math.sin(t / 5), 0, 100),
    hunger: clamp(28 + 22 * (0.5 + 0.5 * Math.sin(t / 40)), 0, 100),
    dyspnea: clamp(10 + 6 * Math.sin(t / 11), 0, 100),
  };
  return { ...base, ...overrides };
}

function normalizeState(previous) {
  const src = previous && typeof previous === 'object' ? previous : {};
  const minute = Number.isFinite(src.minute) ? Math.max(0, src.minute) : 0;
  const channels = {};
  for (const name of Object.keys(P.CHANNELS)) {
    const c = src.channels?.[name] ?? {};
    channels[name] = {
      fast: clamp(Number.isFinite(c.fast) ? c.fast : 0, 0, 100),
      slow: clamp(Number.isFinite(c.slow) ? c.slow : 0, 0, 100),
    };
  }
  return { minute, channels, gain: Number.isFinite(src.gain) ? src.gain : 1 };
}

function finalize(state, hypoglycemia = 0, dysmenorrheaPain = 0) {
  const gain = clamp(Number.isFinite(state.gain) ? state.gain : 1, P.GAIN_MIN, P.GAIN_MAX);
  const sensations = {};
  let malaiseLevel = 0, confSum = 0, anyAttributable = false;
  for (const [name, cfg] of Object.entries(P.CHANNELS)) {
    const c = state.channels[name];
    const rawLevel = clamp((cfg.fastW * c.fast + cfg.slowW * c.slow) * gain, 0, 100);
    const confidence = clamp((rawLevel / P.CONF_REF) * (c.present ? 1 : 0.7), 0, 1);
    const unknown = !c.present || rawLevel < P.DETECT;
    sensations[name] = {
      level: rawLevel,
      confidence,
      uncertainty: 1 - confidence,
      unknown,
    };
    malaiseLevel += P.W_MALAISE[name] * rawLevel;
    confSum += P.W_MALAISE[name] * confidence;
    if (confidence >= P.MIN_CONF && rawLevel >= P.WEAK_MAX) anyAttributable = true;
  }
  // 低血糖是独立的不适来源，不是「饿」；只在有读数时叠加，缺省加 0 逐位不变。
  // 不新增通道、不改写已有通道读数，所以 sensations 键集合与数值都不受影响。
  malaiseLevel += K_HYPO_MALAISE * hypoglycemia * 100;
  // 痛经只推整体不适，不冒充受伤的 pain 通道（没有坐标、没有归因）。
  malaiseLevel += K_DYSMENORRHEA_MALAISE * dysmenorrheaPain;
  return {
    version: 1,
    minute: state.minute,
    gain,
    channels: Object.fromEntries(Object.entries(state.channels).map(([name, c]) => [
      name, { fast: c.fast, slow: c.slow, present: c.present },
    ])),
    sensations,
    // 整体不适：只有强度，没有坐标；unknown=没有任何单路能被有把握地归因（说不清哪儿不对）。
    malaise: {
      level: clamp(malaiseLevel, 0, 100),
      confidence: clamp(confSum, 0, 1),
      unknown: !anyAttributable,
    },
    status: { integration: '待联验', production: false, online: false, closedLoop: false, factsInferred: false },
  };
}

// 主出口：同 previous + 同 input + 同 minutes → 逐字段一致；minutes<=0 不推进。
export function senseBody(previous, input = {}, minutes = 0) {
  const dt = Number.isFinite(minutes) ? Math.max(0, minutes) : 0;
  const hypo = Number.isFinite(input.hypoglycemia) ? clamp(input.hypoglycemia, 0, 1) : 0;
  const dys = Number.isFinite(input.dysmenorrheaPain) ? clamp(input.dysmenorrheaPain, 0, 100) : 0;
  const base = normalizeState(previous);
  base.gain = clamp(Number.isFinite(input.interoceptiveGain) ? input.interoceptiveGain : base.gain, P.GAIN_MIN, P.GAIN_MAX);
  if (dt === 0) {
    for (const name of Object.keys(P.CHANNELS)) {
      const c = base.channels[name];
      c.present = Number.isFinite(input[name]);
    }
    return finalize(base, hypo, dys);
  }
  for (const [name, cfg] of Object.entries(P.CHANNELS)) {
    const c = base.channels[name];
    const present = Number.isFinite(input[name]);
    const target = present ? clamp(input[name] * cfg.gain, 0, 100) : 0;
    const aFast = 1 - Math.exp(-dt / cfg.tauFast);
    const aSlow = 1 - Math.exp(-dt / cfg.tauSlow);
    c.fast = c.fast + (target - c.fast) * aFast;
    c.slow = c.slow + (target - c.slow) * aSlow;
    c.present = present;
  }
  base.minute += dt;
  return finalize(base, hypo, dys);
}

if (import.meta.main) {
  const F = (x, n = 4) => Number.isFinite(x) ? x.toFixed(n) : String(x);

  // 1. 六路齐备、快慢各自推进、互不冒充；缺项记未知不猜。
  let s = senseBody(null, syntheticInput(1), 1);
  s = senseBody(s, syntheticInput(2), 1);
  assert.equal(Object.keys(s.sensations).length, 6, '六路合成代理齐备');
  for (const [name, v] of Object.entries(s.sensations)) {
    assert.ok(Number.isFinite(v.level) && Number.isFinite(v.confidence)
      && Number.isFinite(v.uncertainty) && typeof v.unknown === 'boolean',
    `${name} 带强度/置信度/不确定/未知`);
    near(v.uncertainty, 1 - v.confidence, `${name} 不确定=1-置信`);
  }
  const before = s;
  const faded = senseBody(s, Object.fromEntries(Object.keys(P.CHANNELS).map((k) => [k, null])), 1);
  for (const name of Object.keys(P.CHANNELS)) {
    const rFast = faded.channels[name].fast / before.channels[name].fast;
    const rSlow = faded.channels[name].slow / before.channels[name].slow;
    assert.ok(rFast < rSlow, `${name} 快分量比慢分量退得快`);
    assert.equal(faded.sensations[name].unknown, true, `${name} 缺项记未知`);
    assert.equal(faded.sensations[name].level >= 0, true);
  }
  console.log('[1] 六路齐备/快慢异速衰减/缺项不猜：通过');

  // 2. 估计≠真值、确定性重放、单路互不冒充。
  const replay = senseBody(senseBody(null, syntheticInput(1), 1), syntheticInput(2), 1);
  assert.deepEqual(replay, s, '同输入重放逐字段一致');
  const raw = syntheticInput(2);
  assert.ok(Object.keys(P.CHANNELS).some((k) => Math.abs(s.sensations[k].level - raw[k]) > 1e-9),
    '估计不等于代理真值');
  const heatOnly = senseBody(null, { ...syntheticInput(1), heat: 80 }, 1);
  const coolOnly = senseBody(null, { ...syntheticInput(1), heat: 10 }, 1);
  for (const name of Object.keys(P.CHANNELS).filter((k) => k !== 'heat')) {
    near(heatOnly.channels[name].fast, coolOnly.channels[name].fast, `${name} 不被热通道改写`);
  }
  console.log('[2] 估计≠真值/确定性/单路互不冒充：通过');

  // 3. 多路轻微低置信信号 → 说不清的不适（整体强度>0、低置信、无坐标、无归因）。
  const mild = Object.fromEntries(Object.keys(P.CHANNELS).map((k) => [k, 12]));
  let vague = null;
  for (let t = 1; t <= 6; t++) vague = senseBody(vague, mild, 1);
  assert.ok(vague.malaise.level > 0, '多路轻微信号聚出整体不适');
  assert.ok(vague.malaise.confidence < P.MIN_CONF, '整体不适置信低');
  assert.equal(vague.malaise.unknown, true, '说不清哪儿不对');
  assert.ok(Object.values(vague.sensations).every((v) => v.confidence < P.MIN_CONF), '各路都不足以单独归因');
  assert.ok(!('site' in vague.malaise) && !('painSite' in vague), '整体不适不输出坐标');
  const strong = senseBody(null, { ...Object.fromEntries(Object.keys(P.CHANNELS).map((k) => [k, 0])), pain: 95 }, 60);
  assert.equal(strong.malaise.unknown, false, '单路强信号可被归因，不再是说不清');
  console.log(`[3] 说不清的不适：整体 ${F(vague.malaise.level, 2)} 置信 ${F(vague.malaise.confidence)} 未知 ${vague.malaise.unknown}；`
    + `单路强信号未知 ${strong.malaise.unknown}：通过`);

  // 3b. 痛经只推整体不适，不冒充受伤的 pain 通道。
  const zeroCh = Object.fromEntries(Object.keys(P.CHANNELS).map((k) => [k, 0]));
  const noDys = senseBody(null, { ...zeroCh }, 60);
  const dysOn = senseBody(null, { ...zeroCh, dysmenorrheaPain: 80 }, 60);
  assert.ok(dysOn.malaise.level > noDys.malaise.level,
    `痛经须推高整体不适：${noDys.malaise.level} → ${dysOn.malaise.level}`);
  assert.equal(dysOn.channels.pain.level, noDys.channels.pain.level, '痛经不冒充受伤的 pain 通道');
  console.log(`[3b] 痛经推整体不适：${F(noDys.malaise.level, 2)} → ${F(dysOn.malaise.level, 2)}，pain 通道不变：通过`);

  // 4. 严禁据感受确认疾病/摄入/睡醒：序列化输出不得出现事实词或事实字段。
  const text = JSON.stringify(vague);
  for (const w of FORBIDDEN_FACT_WORDS) assert.ok(!text.toLowerCase().includes(w.toLowerCase()), `不得推断事实：${w}`);
  const advanced = senseBody(vague, {}, 600);
  const text2 = JSON.stringify(advanced);
  for (const w of FORBIDDEN_FACT_WORDS) assert.ok(!text2.toLowerCase().includes(w.toLowerCase()), `衰减后也不得推断事实：${w}`);
  assert.equal(advanced.status.factsInferred, false);
  assert.equal(advanced.status.production, false);
  assert.equal(advanced.status.online, false);
  assert.equal(advanced.status.closedLoop, false);
  console.log('[4] 无疾病/摄入/睡醒事实 + 待联验标注：通过');

  // 5. dt<=0 不推进；interoceptiveGain 钳位。
  const held = senseBody(vague, mild, 0);
  near(held.minute, vague.minute, 'dt=0 不推进分钟');
  near(held.sensations.heat.level, vague.sensations.heat.level, 'dt=0 感受不变');
  const boosted = senseBody(null, { ...mild, interoceptiveGain: 99 }, 1);
  const dulled = senseBody(null, { ...mild, interoceptiveGain: 0 }, 1);
  assert.ok(boosted.sensations.heat.level > dulled.sensations.heat.level, '增益改变感受读数');
  const stored = senseBody(null, { ...mild, interoceptiveGain: 1.4 }, 5);
  const resumed = senseBody(JSON.parse(JSON.stringify(stored)), mild, 5);
  const whole = senseBody(null, { ...mild, interoceptiveGain: 1.4 }, 10);
  near(resumed.sensations.heat.level, whole.sensations.heat.level, '重启继承同一份感受灵敏度');
  const normal = senseBody(null, mild, 10);
  near(whole.malaise.level, normal.malaise.level * 1.4, '汇总不能二次放大已缩放通道');
  console.log('[5] dt=0 不推进 + 增益钳位：通过');

  // 6. 缺省 hypoglycemia：既有默认输入跑 30 分钟，与改动前输出逐位相同（字面量取自改动前）。
  const defInput = Object.fromEntries(Object.keys(P.CHANNELS).map((k) => [k, 12]));
  let def30 = null;
  for (let t = 1; t <= 30; t++) def30 = senseBody(def30, defInput, 1);
  const DEF_BEFORE = {
    heat: 15.215838865986814,
    thirst: 8.13612565348735,
    fatigue: 6.062455946132156,
    pain: 11.304127107029226,
    hunger: 7.1860888264355145,
    dyspnea: 14.945884019084641,
  };
  for (const [name, expected] of Object.entries(DEF_BEFORE)) {
    assert.equal(def30.sensations[name].level, expected, `${name} 缺省逐位不变`);
  }
  assert.equal(def30.malaise.level, 10.295907215381423, '缺省整体不适逐位不变');
  assert.equal(def30.malaise.confidence, 0.20591814430762848, '缺省整体不适置信逐位不变');
  assert.equal(def30.malaise.unknown, true, '缺省整体不适未知逐位不变');
  console.log('[6] 缺省 hypoglycemia 逐位不变：通过');

  // 7. 同一组输入注入 hypoglycemia:0.9：整体不适至少 +20，通道键集合不变。
  let hypo30 = null;
  for (let t = 1; t <= 30; t++) hypo30 = senseBody(hypo30, { ...defInput, hypoglycemia: 0.9 }, 1);
  assert.ok(hypo30.malaise.level - def30.malaise.level >= 20, '低血糖让整体不适至少 +20');
  assert.deepEqual(Object.keys(hypo30.sensations).sort(), Object.keys(def30.sensations).sort(), 'sensations 键集合不变');
  console.log(`[7] 低血糖 0.9：整体不适 ${F(def30.malaise.level, 4)} → ${F(hypo30.malaise.level, 4)}`
    + `（+${F(hypo30.malaise.level - def30.malaise.level, 4)}），通道键集合不变：通过`);

  // ===========================================================================
  // 输出：真运行读数（由逐分钟状态算出，不是写死曲线）
  // ===========================================================================
  console.log('\n--- 六路合成读数（t=1→6 各 1 分钟，轻微信号）---');
  console.log('  通道        末level  末置信  末不确定  未知');
  for (const [name, v] of Object.entries(vague.sensations)) {
    console.log(`  ${name.padEnd(10)} ${F(v.level, 2).padStart(7)} ${F(v.confidence).padStart(7)}`
      + ` ${F(v.uncertainty).padStart(9)}  ${v.unknown}`);
  }

  console.log('\n--- 快/慢衰减残留比（撤信号 1 分钟后，越小退得越快）---');
  console.log('  通道        快残留   慢残留');
  for (const name of Object.keys(P.CHANNELS)) {
    const rFast = faded.channels[name].fast / before.channels[name].fast;
    const rSlow = faded.channels[name].slow / before.channels[name].slow;
    console.log(`  ${name.padEnd(10)} ${F(rFast, 3).padStart(7)} ${F(rSlow, 3).padStart(8)}`);
  }

  console.log(`\n整体不适：level ${F(vague.malaise.level, 2)} confidence ${F(vague.malaise.confidence)}`
    + ` unknown ${vague.malaise.unknown}（无坐标/无归因）；`
    + `状态 ${vague.status.integration}/生产=${vague.status.production}/线上=${vague.status.online}/闭环=${vague.status.closedLoop}`);
  console.log('所有系数与读数均为合成设计假设，无运行时/临床含义；未与真实模拟联验，未接线上。');
}
