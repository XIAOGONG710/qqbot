/** 「过去」这一半：昨天发生过什么、天气什么样，能翻出来也能说成人话。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { World } from '../src/api/world.ts';
import { answerPast } from '../src/api/answers.ts';
import { memoryJournal } from '../src/store/journal.ts';
import type { WeatherSource } from '../src/intake/types.ts';
import { localTimeOn, startOfLocalKey } from '../src/domain/time.ts';
import { SHANGHAI, shanghai, testConfig, testWeather } from './helpers.ts';

const config = testConfig();
const DATE = '2026-12-08';
const dayStart = startOfLocalKey(DATE, SHANGHAI);
const DAY_MS = 24 * 3600000;

/** 造一个走完这一天的世界：上午一份观测、下午一份观测 */
async function walkedDay(precip: number | null = 2.4): Promise<World> {
  let obs = testWeather({
    observedAt: shanghai(DATE, '09:00'),
    tempC: 3.2,
    precipMm: precip,
    precipProb: 70,
  });
  const source: WeatherSource = { name: 'fake', fetch: async () => obs };
  const world = new World({ config, journal: memoryJournal(), weather: source });
  await world.advance(dayStart + 9 * 3600000);
  obs = testWeather({
    observedAt: shanghai(DATE, '15:00'),
    tempC: -1.4,
    precipMm: precip === null ? null : 0,
    precipProb: 10,
  });
  await world.advance(dayStart + 15 * 3600000);
  await world.advance(dayStart + 22 * 3600000);
  return world;
}

test('过去：事件按「已经过去了」算状态', async () => {
  const world = await walkedDay();
  const recap = await world.past(dayStart, dayStart + DAY_MS - 1);
  assert.equal(recap.days, 1);
  assert.ok(recap.events.length >= 2, `只有 ${recap.events.length} 条`);
  assert.ok(
    recap.events.every((e) => e.status === 'fired' || e.status === 'seen' || e.status === 'unobserved'),
    '过去的事不该还挂着预测',
  );
});

test('过去：天气取最高最低和降水合计', async () => {
  const world = await walkedDay();
  const recap = await world.past(dayStart, dayStart + DAY_MS - 1);
  assert.equal(recap.tempMaxC, 3.2);
  assert.equal(recap.tempMinC, -1.4);
  assert.equal(recap.precipSumMm, 2.4);
  assert.equal(recap.observedCount, 3);
});

test('过去：没观测到降水就照实说没记到', async () => {
  const world = await walkedDay(null);
  const recap = await world.past(dayStart, dayStart + DAY_MS - 1);
  assert.equal(recap.precipSumMm, null);
  const answer = answerPast(recap, config);
  assert.match(answer.text, /降水没记到/);
  assert.match(answer.text, /这天（2026-12-08）/);
  assert.match(answer.text, /-1 到 3 度/);
});

test('过去：文案里带钟点和条数', async () => {
  const world = await walkedDay();
  const recap = await world.past(dayStart, dayStart + DAY_MS - 1);
  const answer = answerPast(recap, config);
  assert.match(answer.text, new RegExp(`一共 ${recap.events.length} 件事`));
  assert.match(answer.text, /12:00 开饭：午饭/);
  assert.match(answer.text, /下过 2\.4 毫米雨/);
});

test('过去：跨两天说「这两天」', async () => {
  const world = await walkedDay();
  const recap = await world.past(
    startOfLocalKey('2026-12-07', SHANGHAI),
    localTimeOn(DATE, '23:59', SHANGHAI),
  );
  assert.equal(recap.days, 2);
  assert.match(answerPast(recap, config).text, /这两天（2026-12-07 到 2026-12-08）/);
});
