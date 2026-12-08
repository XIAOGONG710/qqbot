/** 口径验收：同一天问两遍必须一样，取不到就说不知道，超过两天不猜。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ask, answerRain, unknown } from '../src/api/answers.ts';
import { buildSnapshot } from '../src/domain/snapshot.ts';
import { sunTimes } from '../src/domain/solar.ts';
import { tempWord } from '../src/domain/words.ts';
import type { Ms, Snapshot, WeatherObs } from '../src/domain/types.ts';
import { SHANGHAI, shanghai, testConfig, testWeather } from './helpers.ts';

const config = testConfig();

function snapOf(at: Ms, weather: WeatherObs | null): Snapshot {
  const dateKey = new Intl.DateTimeFormat('en-CA', {
    timeZone: SHANGHAI,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(at));
  return buildSnapshot({
    config,
    at,
    sun: sunTimes(config.place.lat, config.place.lon, dateKey),
    weather,
    receipt: null,
    eventsToday: 0,
  });
}

test('天气答案带截至时间，体感差两度以上才提体感', () => {
  const at = shanghai('2026-12-08', '10:00');
  const snap = snapOf(at, testWeather({ observedAt: at, tempC: 6.5, feelsC: 4.0 }));
  const a = ask('weather', snap, config);
  assert.equal(a.ok, true);
  assert.equal(a.kind, 'state');
  assert.match(a.text, /外面 7 度/);
  assert.match(a.text, /体感 4 度/);
  assert.match(a.text, /很冷/);
  assert.match(a.text, /（10:00 的数据）/);
  assert.equal(a.stale, false);
});

test('体感差不多就不啰嗦', () => {
  const at = shanghai('2026-12-08', '10:00');
  const snap = snapOf(at, testWeather({ observedAt: at, tempC: 6.5, feelsC: 6.2 }));
  assert.doesNotMatch(ask('weather', snap, config).text, /体感/);
});

test('观测旧了就照实说旧了', () => {
  const at = shanghai('2026-12-08', '12:00');
  const snap = snapOf(at, testWeather({ observedAt: shanghai('2026-12-08', '10:00') }));
  const a = ask('weather', snap, config);
  assert.equal(a.stale, true);
  assert.match(a.text, /已经旧了/);
});

test('取不到天气就说不知道', () => {
  const snap = snapOf(shanghai('2026-12-08', '10:00'), null);
  const a = ask('weather', snap, config);
  assert.equal(a.ok, false);
  assert.equal(a.kind, 'unknown');
  assert.equal(a.reason, 'unknown');
  assert.equal(a.text, '不知道');
});

test('体感分档：0 / 6 / 12 / 18 / 24 / 29 是分界', () => {
  const table: Array<[number, string]> = [
    [-3, '冻'],
    [0, '冻'],
    [3, '很冷'],
    [6, '很冷'],
    [10, '冷'],
    [12, '冷'],
    [15, '凉'],
    [18, '凉'],
    [22, '舒服'],
    [24, '舒服'],
    [27, '热'],
    [29, '热'],
    [33, '很热'],
  ];
  for (const [c, word] of table) assert.equal(tempWord(c), word, `${c} 度`);
});

test('要下雨的说法：概率变人话，雨量有就带上', () => {
  const at = shanghai('2026-12-08', '14:00');
  const snap = snapOf(at, testWeather({ observedAt: at, precipProb: 80, precipMm: 3 }));
  const a = answerRain(snap, 6);
  assert.equal(a.kind, 'forecast');
  assert.equal(a.confidence, 0.8);
  assert.match(a.text, /很可能下雨/);
  assert.match(a.text, /八成/);
  assert.match(a.text, /中雨/);
});

test('超过两天不猜', () => {
  const at = shanghai('2026-12-08', '14:00');
  const a = answerRain(snapOf(at, testWeather({ observedAt: at })), 72);
  assert.equal(a.ok, false);
  assert.equal(a.reason, 'out-of-range');
});

test('日历：周次、离放假多少天', () => {
  const snap = snapOf(shanghai('2026-12-08', '19:00'), null);
  const a = ask('calendar', snap, config);
  assert.match(a.text, /2026-12-08 周二/);
  assert.match(a.text, /第 15 周/);
  assert.match(a.text, /离放假还有 33 天/);
});

test('日照：夜里就说天黑了', () => {
  const snap = snapOf(shanghai('2026-12-08', '19:00'), null);
  const a = ask('sun', snap, config);
  assert.match(a.text, /^天黑了/);
  assert.match(a.text, /日落 16:/);
  assert.match(a.text, /白天 9 小时/);
});

test('转折点按还有多久说', () => {
  const snap = snapOf(shanghai('2026-12-08', '22:00'), null);
  const a = ask('turn', snap, config);
  assert.match(a.text, /熄灯/);
  assert.match(a.text, /23:00/);
  assert.match(a.text, /还有 1 小时/);
});

test('同一份断面问两遍，逐字相同', () => {
  const at = shanghai('2026-12-08', '10:00');
  const snap = snapOf(at, testWeather({ observedAt: at }));
  for (const what of ['clock', 'weather', 'calendar', 'sun', 'turn', 'rain'] as const) {
    assert.equal(ask(what, snap, config).text, ask(what, snap, config).text, what);
  }
});

test('不知道也要给原因，别只说三个字', () => {
  const a = unknown('not-in-world', '这件事世界不记');
  assert.equal(a.text, '不知道');
  assert.equal(a.hint, '这件事世界不记');
});
