// 独立循环：收缩/舒张压两元 Windkessel 估计的三段验收（先红后绿）。
// 只做【合成】对照：C=1.5 mL/mmHg、射血占周期 0.35，非个体拟合、非袖带压。
// 不读真实资料、不接线上、不改既有断言/默认参数。
import assert from 'node:assert/strict';
import test from 'node:test';
import * as circ from './sim-body-circulation.mjs';

const est = circ.estimateArterialPressure;
const BASE = Object.freeze({
  sv: 70, hr: 70, co: 4.9, tpr: 19, map: 93.1,
  arterialComplianceMlPerMmHg: 1.5, ejectionFraction: 0.35,
});
const near = (a, b, tol = 1e-6) => assert.ok(Math.abs(a - b) < tol, `${a} vs ${b}`);
const finite = (x) => typeof x === 'number' && Number.isFinite(x);

test('显式合成 C 与射血占比给出有限 SBP/DBP，且 DBP<MAP<SBP', () => {
  const r = est(BASE);
  assert.ok(r, '显式输入须给出估计，不应是 null');
  for (const k of ['sbp', 'dbp', 'map', 'pulsePressure']) assert.ok(finite(r[k]), `${k} 须有限`);
  assert.ok(r.dbp < r.map && r.map < r.sbp,
    `须 DBP<MAP<SBP：${r.dbp.toFixed(2)} < ${r.map.toFixed(2)} < ${r.sbp.toFixed(2)}`);
  near(r.pulsePressure, r.sbp - r.dbp, 1e-9);
  near(r.map, BASE.map, 1e-9);
});

test('两个输入各自缺失时返回 null（未知，不填默认常数）', () => {
  assert.equal(est({ ...BASE, arterialComplianceMlPerMmHg: undefined }), null, '缺顺应性→未知');
  assert.equal(est({ ...BASE, arterialComplianceMlPerMmHg: null }), null, '顺应性 null→未知');
  assert.equal(est({ ...BASE, ejectionFraction: undefined }), null, '缺射血占比→未知');
  assert.equal(est({ ...BASE, ejectionFraction: undefined, ejectionDurationSec: undefined }), null,
    '射血占比与时长都缺→未知');
});

test('同等输入下低顺应性脉压更宽，且均压不随顺应性变', () => {
  const low = est({ ...BASE, arterialComplianceMlPerMmHg: 0.5 });
  const high = est({ ...BASE, arterialComplianceMlPerMmHg: 3 });
  assert.ok(low && high, '两者都应给出估计');
  assert.ok(low.pulsePressure > high.pulsePressure,
    `低顺应性脉压须更宽：${low.pulsePressure.toFixed(2)} > ${high.pulsePressure.toFixed(2)} mmHg`);
  near(low.map, BASE.map, 1e-9);
  near(high.map, BASE.map, 1e-9);
});

test('舒张期指数衰减，周期数值积分守恒均压（≈map）', () => {
  const r = est(BASE);
  assert.ok(r, '须有估计');
  const { sbp, dbp, tau, te, cardiacPeriodSec: T, map } = r;
  const R = BASE.tpr * 60 / 1000;
  const Q = BASE.sv / te;
  const pressureAt = (t) => t <= te
    ? R * Q + (dbp - R * Q) * Math.exp(-t / tau)
    : sbp * Math.exp(-(t - te) / tau);
  // 不连续点两侧、周期首尾的解析一致性
  near(pressureAt(0), dbp, 1e-6);
  near(pressureAt(te - 1e-9), sbp, 1e-6);
  near(pressureAt(te + 1e-9), sbp, 1e-6);
  near(pressureAt(T), dbp, 1e-6);
  const dMid = te + (T - te) / 2;
  assert.ok(pressureAt(dMid) < sbp && pressureAt(dMid) > dbp, '舒张期须指数衰减（周期内有界）');
  assert.ok(pressureAt(te + (T - te) * 0.25) > pressureAt(te + (T - te) * 0.75),
    '舒张期单调下降');
  near(pressureAt(dMid), dbp * Math.exp(((T - te) / 2) / tau), 1e-6);
  // 梯形积分一个周期 / T ≈ 均压
  const n = 20000;
  const dt = T / n;
  let sum = 0;
  for (let i = 0; i < n; i++) sum += (pressureAt(i * dt) + pressureAt((i + 1) * dt)) / 2;
  near(sum * dt / T, map, 1e-3);
});

test('开/未开估计时原 MAP/HR/SV/CO/TPR/中心/分区流量逐位相同', () => {
  const plain = circ.simulate({ until: 60 });
  const withPulse = circ.simulate({
    until: 60,
    pulseOf: { arterialComplianceMlPerMmHg: 1.5, ejectionFraction: 0.35 },
  });
  assert.equal(plain.rows.length, withPulse.rows.length);
  assert.equal('pressure' in plain.rows[0], false, '缺省路径不新增字段');
  const keys = ['map', 'hr', 'sv', 'co', 'tpr', 'central', 'brainFlow', 'muscleFlow', 'renalFlow'];
  for (let i = 0; i < plain.rows.length; i++) {
    for (const k of keys) assert.equal(plain.rows[i][k], withPulse.rows[i][k], `t=${i + 1} ${k} 须逐位相同`);
  }
  assert.ok(withPulse.rows.every((r) => r.pressure && r.pressure.dbp < r.pressure.map
    && r.pressure.map < r.pressure.sbp), '开启后每行有 DBP<MAP<SBP 的估计');
});

test('三段验收：静坐 20s / 起身 21s / 走动 55s 均有合成估计', () => {
  const s = circ.simulate({
    until: 60,
    pulseOf: { arterialComplianceMlPerMmHg: 1.5, ejectionFraction: 0.35 },
  });
  for (const t of [20, 21, 55]) {
    const r = s.rows[t - 1];
    assert.equal(r.t, t);
    assert.ok(r.pressure, `t=${t} 应有估计`);
    assert.ok(Number.isFinite(r.pressure.sbp) && Number.isFinite(r.pressure.dbp));
    assert.ok(r.pressure.dbp < r.pressure.map && r.pressure.map < r.pressure.sbp,
      `t=${t} 须 DBP<MAP<SBP`);
  }
});

test('极端/非法输入明确拒绝为 null，不产出 NaN/Infinity', () => {
  assert.equal(est({ ...BASE, arterialComplianceMlPerMmHg: 0 }), null, '顺应性为 0→拒绝');
  assert.equal(est({ ...BASE, arterialComplianceMlPerMmHg: -1 }), null, '顺应性为负→拒绝');
  assert.equal(est({ ...BASE, ejectionFraction: 0 }), null, '射血占比为 0→拒绝');
  assert.equal(est({ ...BASE, ejectionFraction: 1 }), null, '射血占比为 1→拒绝');
  assert.equal(est({ ...BASE, sv: -1 }), null, 'SV 非正→拒绝');
  assert.equal(est({ ...BASE, hr: 0 }), null, 'HR 非正→拒绝');
  const extreme = est({ ...BASE, hr: 1, tpr: 1000, arterialComplianceMlPerMmHg: 100 });
  if (extreme) {
    for (const k of ['sbp', 'dbp', 'pulsePressure', 'tau']) assert.ok(finite(extreme[k]), `${k} 须有限`);
  }
});
