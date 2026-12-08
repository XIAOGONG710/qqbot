/** 密度验收：跑九十天看分布，不看单条好不好听。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildDayEvents, flavorOf } from '../src/domain/rules.ts';
import type { RuleContext } from '../src/domain/rules.ts';
import { sunTimes } from '../src/domain/solar.ts';
import { termInfo, holidayOn } from '../src/domain/calendar.ts';
import { addDaysToKey, localTimeOn, parseDateKey } from '../src/domain/time.ts';
import type { WeatherObs } from '../src/domain/types.ts';
import { SHANGHAI, testConfig } from './helpers.ts';

const config = testConfig();

function weekdayOf(dateKey: string): number {
  const { year, month, day } = parseDateKey(dateKey);
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

/** 造一天的天气：温度按天摆动（会触发升降 6 度）、概率和空气质量轮流越线 */
function weatherFor(dateKey: string, i: number): WeatherObs {
  return {
    observedAt: localTimeOn(dateKey, '12:00', SHANGHAI),
    tempC: 20 - (i % 6) * 3,
    feelsC: 18 - (i % 6) * 3,
    code: i % 11 === 0 ? 73 : 3,
    condition: i % 11 === 0 ? '中雪' : '阴',
    precipProb: (i * 37) % 100,
    precipMm: i % 4 === 0 ? 2 : 0,
    windKph: 10,
    humidity: 60,
    aqi: i % 9 === 0 ? 180 : 60,
  };
}

function dayContext(dateKey: string, i: number): RuleContext {
  return {
    config,
    dateKey,
    weekday: weekdayOf(dateKey),
    sun: sunTimes(config.place.lat, config.place.lon, dateKey),
    weather: weatherFor(dateKey, i),
    prevWeather: i === 0 ? null : weatherFor(addDaysToKey('2026-09-05', i - 1), i - 1),
    term: termInfo(config, dateKey),
    holiday: holidayOn(config, dateKey),
  };
}

test('九十天：每天条数落在 3–12，各类不超上限', () => {
  const counts: number[] = [];
  for (let i = 0; i < 90; i += 1) {
    const dateKey = addDaysToKey('2026-09-05', i);
    const events = buildDayEvents(config, dayContext(dateKey, i));
    counts.push(events.length);
    const byRule = new Map<string, number>();
    for (const e of events) byRule.set(e.certainty, (byRule.get(e.certainty) ?? 0) + 1);
    assert.ok(events.length >= 3, `${dateKey} 只有 ${events.length} 条`);
    assert.ok(events.length <= 12, `${dateKey} 有 ${events.length} 条`);
    assert.ok((byRule.get('probable') ?? 0) <= 3, `${dateKey} 概率类超了`);
    assert.ok((byRule.get('random') ?? 0) <= 2, `${dateKey} 随机类超了`);
  }
  const avg = counts.reduce((a, b) => a + b, 0) / counts.length;
  assert.ok(avg > 4 && avg < 11, `平均每天 ${avg.toFixed(1)} 条`);
});

test('九十天：雨和雪不同时出现，雨只在概率过六成时出现', () => {
  for (let i = 0; i < 90; i += 1) {
    const dateKey = addDaysToKey('2026-09-05', i);
    const events = buildDayEvents(config, dayContext(dateKey, i));
    const hasRain = events.some((e) => e.rule === 'rain');
    const hasSnow = events.some((e) => e.rule === 'snow');
    assert.ok(!(hasRain && hasSnow), `${dateKey} 雨雪都排上了`);
    if (hasRain) assert.ok(weatherFor(dateKey, i).precipProb >= 60);
  }
});

test('九十天：同一条随机事不会连着两天都有', () => {
  let prior: string[] = [];
  for (let i = 0; i < 90; i += 1) {
    const dateKey = addDaysToKey('2026-09-05', i);
    const random = buildDayEvents(config, dayContext(dateKey, i)).filter(
      (e) => e.certainty === 'random',
    );
    for (const e of random) {
      assert.ok(!prior.includes(e.text), `${dateKey} 连着两天都是「${e.text}」`);
    }
    prior = random.map((e) => e.text);
  }
});

test('节假日进得来', () => {
  const all = buildDayEvents(config, dayContext('2026-10-01', 26));
  assert.ok(all.some((e) => e.rule === 'holiday' && e.text.includes('国庆')));
});

test('七十天的基调分布有四种，不是永远一个', () => {
  const seen = new Set<string>();
  for (let i = 0; i < 60; i += 1) seen.add(flavorOf(config, addDaysToKey('2026-09-05', i)));
  assert.equal(seen.size, 4);
});
