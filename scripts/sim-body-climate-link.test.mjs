// 环境温度这条链：室外 → 室内 → 体温模型的 env。
// 只证明链条通、方向对；绝对数值没有实测标定，不宣称准。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { simulate as thermSim, emptyLedger, P as THERM } from './sim-body-thermal-motion.mjs';
import { clothingAtMinute, envAtMinute, outdoorAtMinute, typicalOutdoor } from './sim-body-thermal-phases.mjs';

const T0 = Date.parse('2026-12-02T00:00:00+08:00');
const minuteOf = (hhmm) => {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
};

function thermalState() {
  return {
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
  };
}

function runAt(env, minutes = 120) {
  const therm = thermSim({
    from: thermalState(),
    dayMode: true,
    phases: [{ from: 0, to: minutes, env, effort: 0, clothing: false }],
  });
  const last = therm.rows.at(-1);
  return { core: last.Tcore, skin: last.Tskin };
}

test('不给真实样本时合成曲线也随月份和钟点走', () => {
  const winterNight = typicalOutdoor(new Date(T0 + minuteOf('03:00') * 60_000));
  const winterNoon = typicalOutdoor(new Date(T0 + minuteOf('14:00') * 60_000));
  assert.ok(winterNoon > winterNight, `下午应比凌晨暖：${winterNoon} vs ${winterNight}`);
  assert.ok(winterNight > -10 && winterNoon < 15, '十二月华北：半夜零下、下午不过十五度');
});

test('屋里温度落在冬天该有的区间，且全天有起伏', () => {
  const hours = Array.from({ length: 24 }, (_, h) => envAtMinute(h * 60, { t0: T0 }));
  for (const value of hours) assert.ok(value >= 19.5 && value <= 22, `冬季室内超出区间：${value}`);
  assert.ok(Math.max(...hours) - Math.min(...hours) > 0.2, '全天不该是一条直线');
});

test('给真实逐小时样本就按样本走，钟点之间插值', () => {
  const samples = [
    { hour: '2026-12-02T00', temp: -6 },
    { hour: '2026-12-02T01', temp: -2 },
    { hour: '2026-12-02T02', temp: 0 },
  ];
  const at0050 = outdoorAtMinute(50, { t0: T0, samples });
  assert.deepEqual(at0050, { temp: -2.7, source: 'sample' });
  assert.equal(outdoorAtMinute(minuteOf('05:00'), { t0: T0, samples }).source, 'typical');
});

test('夜里算盖着被子，白天不算', () => {
  assert.equal(clothingAtMinute(minuteOf('23:30'), T0), true);
  assert.equal(clothingAtMinute(minuteOf('03:00'), T0), true);
  assert.equal(clothingAtMinute(minuteOf('12:00'), T0), false);
});

test('环境温度进了体温模型：热屋子核心温度更高，皮肤也更高', () => {
  const hot = runAt(31);
  const cold = runAt(8);
  assert.ok(hot.core > cold.core, `热屋子核心应更高：${hot.core} vs ${cold.core}`);
  assert.ok(hot.skin > cold.skin, `热屋子皮肤应更高：${hot.skin} vs ${cold.skin}`);
  for (const value of [hot.core, cold.core]) {
    assert.ok(Math.abs(value - THERM.T_CORE0) < 1.5, `核心温度不该离谱：${value}`);
  }
});
