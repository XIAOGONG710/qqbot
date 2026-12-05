import assert from 'node:assert/strict';
import { runBodyScenario } from './sim-body-scenario.mjs';
import { simulate as thermal, P } from './sim-body-thermal-motion.mjs';
import { advanceDebtMinutes } from './sim-body-sleep-phase.mjs';

const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-10, `${a} != ${b}`);
const phase = (from, to, effort, extra = {}) => ({ from, to, effort, env: 22, ...extra });
const local = thermal({ phases: [phase(1, 30, P.WALK), phase(31, 60, 0), phase(61, 70, P.WALK)] });
const blocked = thermal({ phases: [phase(1, 30, P.WALK), phase(31, 60, P.WALK, { noGo: true }), phase(61, 70, P.WALK)] });
const immediate = thermal({ phases: [phase(1, 31, P.WALK)] });
const localAt = (run, t) => run.rows[t - 1];
const stoppedFatigue = localAt(local, 30).fatigue;
near(localAt(local, 60).fatigue, Math.max(0, stoppedFatigue - 30 * P.FATIGUE_DOWN));
assert.ok(localAt(local, 61).dist > localAt(immediate, 31).dist);
for (let t = 31; t <= 60; t++) {
  assert.equal(localAt(local, t).dist, 0);
  assert.equal(localAt(blocked, t).dist, 0);
  near(localAt(local, t).fatigue, localAt(blocked, t).fatigue);
}
console.log('短时独立运动模型，秒级。位移为合成单位。');
console.table([
  { window: '走路结束', fatigue: stoppedFatigue, nextDistance: localAt(immediate, 31).dist },
  { window: '零运动 30s 后', fatigue: localAt(local, 60).fatigue, nextDistance: localAt(local, 61).dist },
  { window: '尝试受阻 30s 后', fatigue: localAt(blocked, 60).fatigue, nextDistance: localAt(blocked, 61).dist },
]);

const fact = (id, kind, at, extra = {}) => ({ id, kind, at, ...extra });
const walk = [
  fact('initial-sleep', '确认入睡', 1), fact('initial-wake', '确认醒来', 2),
  fact('walk-start', '活动', 3, { action: '走路', phase: '开始', intensity: 1 }),
  fact('walk-stop', '活动', 13, { action: '走路', phase: '停止' }),
];
const sit = fact('sit', '姿势', 13, { phase: '坐下' });
const message = fact('message', '消息', 19);
const nap = [
  fact('nap', '确认入睡', 18, { second: 20 }),
  fact('wake', '确认醒来', 19, { second: 40 }),
];
const attempt = (at) => fact('try-walking', '尝试请求', at, { action: '走路', intensity: 1, canWait: false });
const minutes = [13, 14, 15, 18, 19, 20, 23, 24];
const run = (extra) => runBodyScenario({
  mode: 'synthetic', untilMinute: 24, sampleMinutes: minutes, facts: [...walk, ...extra],
}).samples;
const at = (rows, minute) => rows.find((row) => row.minute === minute);
const exertion = (rows, minute) => at(rows, minute).systems.运动.exertion;
const seated = run([sit, message, attempt(23)]);
const idle = run([message, attempt(23)]);
const napped = run([sit, message, ...nap, attempt(23)]);
const early = run([sit, attempt(14)]);
const replay = runBodyScenario({
  mode: 'synthetic', untilMinute: 24, sampleMinutes: minutes,
  facts: [...walk, sit, message, attempt(23)],
  replay: { checkpointMinute: 17, lateFacts: [nap[1], nap[0], nap[0]] },
});
assert.equal(replay.replay.status, 'published');
assert.deepEqual(replay.samples, napped);
for (const t of minutes.filter((t) => t <= 23)) {
  near(exertion(seated, t), exertion(idle, t));
  assert.equal(at(seated, t).asleep, false);
  assert.equal(at(seated, t).movementDose, at(seated, 13).movementDose);
}
near(exertion(seated, 23) - exertion(seated, 13), 10 * 0.0001);
const awake = 1 / 3;
const sleep = 2 / 3;
const fatAt18 = exertion(napped, 18);
near(exertion(napped, 19), fatAt18 + 0.0001 * awake - 0.002 * sleep);
near(exertion(napped, 20), fatAt18 + 2 * 0.0001 * awake - 2 * 0.002 * sleep);
near(exertion(seated, 23) - exertion(napped, 23), (0.002 + 0.0001) * (4 / 3));
assert.equal(at(napped, 19).asleep, true, '消息不解除已确认睡眠');
assert.equal(at(napped, 20).asleep, false);
const debtAt18 = at(napped, 18).sleepDebt;
const beforeNap = advanceDebtMinutes(debtAt18, awake, false);
const afterNap = advanceDebtMinutes(beforeNap, 2 * sleep, true);
near(at(napped, 20).sleepDebt, advanceDebtMinutes(afterNap, awake, false));
console.log('全天独立模拟，分钟级。疲劳是 0–1 合成代理，剂量为强度·分钟。');
console.table([['首个空闲窗试走', early, 14], ['停走未确认坐姿', idle, 23], ['确认坐姿', seated, 23], ['确认坐姿且短睡', napped, 23]].map(
  ([label, rows, request]) => ({
    label, fatigueAtStop: exertion(rows, 13), fatigueBeforeAttempt: exertion(rows, request),
    attemptedDose: at(rows, request + 1).movementDose - at(rows, request).movementDose,
  }),
));
console.log('通过：停走与坐姿无疲劳减项；短睡仅对确认睡眠秒段结算一次。');
