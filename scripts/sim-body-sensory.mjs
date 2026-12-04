// 独立神经/内感受/外观短时模拟：五条合成对照（突发声驱动、同刻姿势估计、触热缩手、整体不适与分类、脸色/眼周/汗）。
// 一次突响只记一次神经驱动（按 id 幂等），同一驱动同时给呼吸与循环两条目标；实际读数按各自时间常数滞后回落；来源未知不猜。
// 视觉/前庭/本体同刻才合成姿势；补步实际着地才换支撑。触热先缩手、成功才结束暴露，受阻继续累计剂量。
// 整体不适可与类别未知共存；热/渴/腿累真值与估计分开、退速不同。脸色与眼周异速、皮肤汗余额单列。
// 只读已形成的合成上游快照（非真实模拟输出），标「待联验」，不宣称生产或闭环。
// TDD：断言先于实现写好（函数声明可提前调用）。合同见 docs/ai拟人化/身体框架/内感受/02-运作规格.md 第十节。
// 跑法：node scripts/sim-body-sensory.mjs
import assert from 'node:assert/strict';

const P = Object.freeze({
  // 1 突响
  ACUTE_TAU: 3, RESP_GAIN: 8, HR_GAIN: 20, RESP_TAU: 2, HR_TAU: 3,
  RESP_BASE: 14, HR_BASE: 72,
  // 2 姿势
  W_VIS: 0.5, W_VEST: 0.3, W_PROP: 0.2,
  // 3 触热
  DOSE_RATE: 4, INJ_RATE: 0.5, PAIN_GAIN: 1.2, REPAIR_RATE: 0.8,
  // 4 不适与分类
  HEAT_TAU: 2, THIRST_TAU: 6, LEG_TAU: 12,
  HEAT_GAIN: 1.3, THIRST_GAIN: 0.8, LEG_GAIN: 1.1,
  TRUTH: { heat: 70, thirst: 65, legFatigue: 60 },
  // 5 外观（分钟）
  PALLOR_TAU: 12, EYE_TAU: 36 * 60,
});
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const near = (a, b, msg, tol = 1e-9) => assert.ok(Math.abs(a - b) < tol, `${msg}: ${a} vs ${b}`);

// 已形成的合成上游快照（来自规格的合成读数，不是运行时/真实模拟输出）
export const UPSTREAM = Object.freeze({
  sympathetic_tone: 0.7,
  core_temperature: 37.0,
  skin_sweat: 6, // mL，皮肤汗余额，单列
  eye_redness: 60, // 0–100，合成眼周读数
});

// ===========================================================================
// 红灯：断言先于实现写好（下列函数为函数声明，可提前调用）
// ===========================================================================

// ===========================================================================
// 实现：纯函数；各路只按自己规则推进，不互相冒充
// ===========================================================================

export function startleRun({ replays = 0, ticks = 12, source = null } = {}) {
  const deliveries = [{ id: 'bang', at: 1, amp: 1, source }];
  for (let k = 1; k <= replays; k++) deliveries.push({ id: 'bang', at: 1 + k, amp: 1, source });
  const seen = new Set();
  let acute = 0, driveCount = 0, resp = P.RESP_BASE, hr = P.HR_BASE;
  const rows = [];
  for (let t = 1; t <= ticks; t++) {
    let added = 0;
    for (const d of deliveries) {
      if (d.at === t && !seen.has(d.id)) { seen.add(d.id); added += d.amp; driveCount++; }
    }
    acute += added;
    const respTarget = P.RESP_BASE + P.RESP_GAIN * acute;
    const hrTarget = P.HR_BASE + P.HR_GAIN * acute;
    resp += (respTarget - resp) / P.RESP_TAU;
    hr += (hrTarget - hr) / P.HR_TAU;
    acute *= Math.exp(-1 / P.ACUTE_TAU);
    rows.push({ t, added, acute, respTarget, hrTarget, resp, hr });
  }
  return { rows, driveCount, source: source ?? '未知' };
}

export function poseEstimate(signals, now) {
  const weights = { visual: P.W_VIS, vestibular: P.W_VEST, proprio: P.W_PROP };
  const used = Object.keys(signals).filter((k) => signals[k] && signals[k].t === now);
  if (used.length === 0) return { deg: null, confidence: 0, used: [], status: '未知' };
  let w = 0, s = 0;
  for (const k of used) { w += weights[k]; s += weights[k] * signals[k].deg; }
  return { deg: s / w, confidence: w, used, status: w >= 0.8 ? '可用' : '降置信' };
}

export function step(from, ev) {
  if (ev.landed !== true) return { support: from, changed: false, reason: '未着地' };
  return { support: ev.targetSupport, changed: true, reason: '着地' };
}

export function thermalRun({ blocked = false, gate = 0, ticks = 10 } = {}) {
  let dose = 0, injury = 0, repair = 0, exposed = true, withdrawTriggered = false;
  const rows = [];
  for (let t = 1; t <= ticks; t++) {
    if (t === 2) withdrawTriggered = true;
    if (withdrawTriggered && !blocked && exposed && t >= 3) exposed = false;
    const doseInc = exposed ? P.DOSE_RATE : 0;
    dose += doseInc;
    injury += doseInc * P.INJ_RATE;
    const pain = clamp(P.PAIN_GAIN * dose - gate, 0, 100);
    if (!exposed) repair += P.REPAIR_RATE;
    rows.push({ t, exposed, withdrawTriggered, dose, injury, pain, repair });
  }
  return { rows };
}

export function discomfortRun({ ticks = 6 } = {}) {
  const gains = { heat: P.HEAT_GAIN, thirst: P.THIRST_GAIN, legFatigue: P.LEG_GAIN };
  const taus = { heat: P.HEAT_TAU, thirst: P.THIRST_TAU, legFatigue: P.LEG_TAU };
  const rows = [];
  for (let t = 1; t <= ticks; t++) {
    const est = {};
    for (const k of Object.keys(P.TRUTH)) {
      est[k] = P.TRUTH[k] * gains[k] * Math.exp(-(t - 1) / taus[k]);
    }
    rows.push({ t, est, truth: { ...P.TRUTH }, malaise: 45, category: '未知' });
  }
  return { rows };
}

export function appearanceRun(upstream, { minutes = 60 } = {}) {
  let pallor = 80 * upstream.sympathetic_tone;
  let eye = upstream.eye_redness;
  const skinSweat = upstream.skin_sweat;
  const rows = [];
  for (let t = 1; t <= minutes; t++) {
    if (t > 1) {
      pallor *= Math.exp(-1 / P.PALLOR_TAU);
      eye *= Math.exp(-1 / P.EYE_TAU);
    }
    rows.push({ t, pallor, eye, skinSweat });
  }
  return { rows, integration: '待联验', production: false, closedLoop: false };
}

if (import.meta.main) {

// 1. 一次突响一个驱动 + 两条目标 + 读数滞后回落 + 来源未知不猜
const bang = startleRun({ replays: 2, ticks: 12 });
assert.equal(bang.driveCount, 1, '同 id 重投不叠第二个神经驱动');
near(bang.rows.reduce((s, r) => s + r.added, 0), 1, '一次突响只记一次驱动强度');
const t1 = bang.rows[0];
assert.ok(t1.respTarget > P.RESP_BASE + 1 && t1.hrTarget > P.HR_BASE + 5,
  '同一驱动同时给出呼吸与循环两条调节目标');
const peakTick = (k) => bang.rows.reduce((best, r, i) => (r[k] > bang.rows[best][k] ? i : best), 0) + 1;
assert.ok(peakTick('resp') > 1 && peakTick('hr') > 1, '实际读数峰值晚于驱动峰值（滞后上升）');
const last = bang.rows.at(-1);
assert.ok(last.acute < 0.05 && last.resp > P.RESP_BASE && last.hr > P.HR_BASE,
  '目标已回落后读数仍高于基线（滞后回落）');
assert.equal(bang.source, '未知', '来源未知记「未知」，不猜来源');
console.log('[测试1] 一次驱动/两条目标/读数滞后回落/来源未知不猜：通过');

// 2. 同刻姿势估计 + 补步着地才换支撑
const NOW = 5;
const est = poseEstimate({
  visual: { t: NOW, deg: 6 }, vestibular: { t: NOW, deg: 10 }, proprio: { t: NOW, deg: 8 },
}, NOW);
near(est.deg, P.W_VIS * 6 + P.W_VEST * 10 + P.W_PROP * 8, '同刻三路按权重合成');
assert.ok(est.deg >= 6 && est.deg <= 10, '估计落在参与输入范围内');
assert.equal(est.status, '可用', '三路齐备标可用');
const stale = poseEstimate({ visual: { t: 3, deg: 6 }, vestibular: { t: NOW, deg: 10 }, proprio: null }, NOW);
assert.deepEqual(stale.used, ['vestibular'], '异刻输入不参与同刻合成');
assert.equal(stale.status, '降置信', '缺项按权重降置信');
const none = poseEstimate({ visual: null, vestibular: null, proprio: null }, NOW);
assert.equal(none.status, '未知', '全缺记「未知」不猜');
assert.equal(none.deg, null, '全缺不给数值估计');
const blockedStep = step('左脚', { targetSupport: '右脚', landed: false });
assert.equal(blockedStep.support, '左脚', '受阻不改支撑');
assert.equal(blockedStep.changed, false);
assert.equal(blockedStep.reason, '未着地', '受阻标未着地，不得成功');
const landedStep = step('左脚', { targetSupport: '右脚', landed: true });
assert.equal(landedStep.support, '右脚', '实际着地才换支撑');
assert.equal(landedStep.changed, true);
console.log('[测试2] 同刻姿势估计 + 补步着地才换支撑/受阻不成功：通过');

// 3. 触热：先触发缩手、成功才结束暴露、受阻继续累计；疼痛/伤害/修复独立
const ok = thermalRun({ blocked: false });
const blocked = thermalRun({ blocked: true });
const gated = thermalRun({ blocked: false, gate: 30 });
assert.equal(ok.rows[1].withdrawTriggered, true, '触热后先触发缩手反射');
assert.equal(ok.rows[1].exposed, true, '触发当刻暴露尚未结束');
assert.equal(ok.rows.at(-1).exposed, false, '缩手成功才结束暴露');
near(ok.rows.at(-1).dose, ok.rows[1].dose, '成功后剂量不再增加');
assert.ok(blocked.rows.at(-1).dose > blocked.rows[1].dose + 1, '受阻继续累计剂量');
assert.equal(blocked.rows.at(-1).withdrawTriggered, true, '受阻时反射已触发');
assert.equal(blocked.rows.at(-1).exposed, true, '受阻未结束暴露');
near(gated.rows.at(-1).injury, ok.rows.at(-1).injury, '闸门改疼痛不改局部伤害');
assert.ok(gated.rows.at(-1).pain < ok.rows.at(-1).pain, '闸门单独降疼痛');
assert.ok(ok.rows.at(-1).repair > 0, '脱离暴露后修复余额累计');
assert.equal(gated.rows.at(-1).repair, ok.rows.at(-1).repair, '修复余额不随疼痛变');
console.log('[测试3] 缩手成功才结束暴露/受阻累计剂量 + 疼痛伤害修复独立：通过');

// 4. 整体不适可与类别未知共存；热/渴/腿累估计≠真值且退速不同
const disc = discomfortRun({ ticks: 6 });
assert.ok(disc.rows[0].malaise > 0 && disc.rows[0].category === '未知', '整体不适 >0 而类别未知');
const d0 = disc.rows[0], d5 = disc.rows.at(-1);
for (const k of ['heat', 'thirst', 'legFatigue']) {
  assert.ok(Math.abs(d0.est[k] - P.TRUTH[k]) > 1e-9, `${k} 估计与真值分开`);
  near(d5.truth[k], P.TRUTH[k], `${k} 真值不被感知衰减改写`);
}
const frac = (k) => d5.est[k] / d0.est[k];
assert.ok(frac('heat') < frac('thirst') && frac('thirst') < frac('legFatigue'),
  '三路退速不同（热最快、腿累最慢）');
console.log('[测试4] 不适与类别未知共存 + 三路估计真值分/退速不同：通过');

// 5. 脸色/眼周异速 + 皮肤汗余额单列 + 待联验标注
const app = appearanceRun(UPSTREAM, { minutes: 60 });
const a0 = app.rows[0], a1 = app.rows.at(-1);
assert.ok(a1.pallor / a0.pallor < a1.eye / a0.eye, '脸色（分钟级）比眼周（小时级）退得快');
assert.equal(a1.skinSweat, UPSTREAM.skin_sweat, '皮肤汗余额单列，不随脸色变');
const app2 = appearanceRun({ ...UPSTREAM, sympathetic_tone: 1 }, { minutes: 60 });
assert.ok(app2.rows[0].pallor > a0.pallor, '上游交感读数改变脸色');
assert.equal(app2.rows[0].skinSweat, a1.skinSweat, '脸色变而汗余额不变');
assert.equal(app.integration, '待联验', '未与真实模拟联验，明确标待联验');
assert.equal(app.production, false, '不宣称生产');
assert.equal(app.closedLoop, false, '不宣称闭环');
console.log('[测试5] 脸色眼周异速/汗余额单列 + 未联验明确标注：通过');

// ===========================================================================
// 输出：真运行读数（由逐 tick 状态算出，不是写死的曲线）
// ===========================================================================
console.log('\n--- 突响：一次驱动 → 呼吸/循环两条目标，读数滞后回落 ---');
console.log('   t   急性驱动  呼吸目标  呼吸读数  循环目标  心率读数');
for (const t of [1, 2, 3, 6, 9, 12]) {
  const r = bang.rows[t - 1];
  console.log(`  ${String(t).padStart(3)}  ${r.acute.toFixed(3).padStart(8)}  ${r.respTarget.toFixed(2).padStart(8)}`
    + `  ${r.resp.toFixed(2).padStart(8)}  ${r.hrTarget.toFixed(2).padStart(8)}  ${r.hr.toFixed(2).padStart(8)}`);
}
console.log(`驱动次数 ${bang.driveCount}（含 2 次重投），来源 ${bang.source}；读数峰值 t=${peakTick('resp')}/${peakTick('hr')}`);

console.log('\n--- 触热：缩手成功 vs 受阻（剂量/伤害/疼痛/修复，t=2 触发）---');
console.log('   场景   末暴露  末剂量  末伤害  末疼痛  末修复');
for (const [name, run] of [['成功', ok], ['受阻', blocked], ['闸门', gated]]) {
  const r = run.rows.at(-1);
  console.log(`  ${name}    ${r.exposed ? '暴露' : '脱离'}  ${r.dose.toFixed(1).padStart(6)}  ${r.injury.toFixed(1).padStart(6)}`
    + `  ${r.pain.toFixed(1).padStart(6)}  ${r.repair.toFixed(1).padStart(6)}`);
}

console.log('\n--- 整体不适：类别未知，三路估计退速不同（t=1 → t=6 残留比）---');
console.log(`  malaise ${disc.rows[0].malaise}，类别 ${disc.rows[0].category}；`
  + `热 ${frac('heat').toFixed(3)} < 渴 ${frac('thirst').toFixed(3)} < 腿累 ${frac('legFatigue').toFixed(3)}`);

console.log('\n--- 外观：脸色/眼周残留比 + 汗余额单列 + 待联验 ---');
console.log(`  脸色 ${(a1.pallor / a0.pallor).toFixed(3)} vs 眼周 ${(a1.eye / a0.eye).toFixed(3)}；`
  + `汗余额 ${a1.skinSweat} mL；状态 ${app.integration}/生产=${app.production}/闭环=${app.closedLoop}`);
console.log('所有系数与读数均为合成设计示例，无运行时/临床含义；未与真实模拟联验。');
}
