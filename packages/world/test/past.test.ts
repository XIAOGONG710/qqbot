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

/** 第十批：回看这条路径原来绕过了所有门控，取证见 .tmp/world-b10/probe-stale.ts */

test('过去：昨天的观测不算今天的天气事（第十批）', async () => {
  const staleAt = shanghai('2026-11-30', '22:00');
  const records = [
    { type: 'observation' as const, at: staleAt, source: 'fake', weather: testWeather({ observedAt: staleAt, precipProb: 75, code: 61, condition: '中雨' }) },
    ...['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05'].map((d) => ({
      type: 'tick' as const,
      at: shanghai(d, '12:00'),
    })),
  ];
  const world = new World({ config, journal: memoryJournal(records), clock: () => shanghai('2026-12-05', '12:00') });
  const recap = await world.past(startOfLocalKey('2026-12-01', SHANGHAI), localTimeOn('2026-12-05', '23:59', SHANGHAI));
  const rain = recap.events.filter((e) => e.rule === 'rain');
  assert.equal(rain.length, 0, `一条 11-30 的观测喂出 ${rain.length} 条「预报有雨」，旧闻被当成新闻说了`);

  // 对照：观测就是那一天的，事照样得出来——门槛拦的是「跨天」，不是「回看」
  const sameDay = shanghai('2026-12-03', '09:00');
  const world2 = new World({
    config,
    journal: memoryJournal([
      { type: 'observation' as const, at: sameDay, source: 'fake', weather: testWeather({ observedAt: sameDay, precipProb: 75, code: 61, condition: '中雨' }) },
      { type: 'tick' as const, at: sameDay },
      { type: 'tick' as const, at: shanghai('2026-12-03', '18:00') },
    ]),
    clock: () => shanghai('2026-12-03', '18:00'),
  });
  const rain2 = (await world2.log()).filter((e) => e.rule === 'rain');
  assert.equal(rain2.length, 1, '当天的观测该产出当天的天气事');
});

test('过去：replay 不许读墙钟（第十批）', async () => {
  const from = startOfLocalKey(DATE, SHANGHAI);
  const to = localTimeOn(DATE, '23:59', SHANGHAI);
  const a = new World({ config, journal: memoryJournal(), clock: () => shanghai('2026-12-08', '07:00') });
  const b = new World({ config, journal: memoryJournal(), clock: () => shanghai('2026-12-20', '23:00') });
  assert.equal(
    JSON.stringify(await a.replay(from, to)),
    JSON.stringify(await b.replay(from, to)),
    '同一本账（都是空的）换个墙钟就该给同一套结果',
  );
});

test('过去：文案把编的氛围和算出来的事分开（第十批）', async () => {
  const world = await walkedDay();
  const recap = await world.past(dayStart, dayStart + DAY_MS - 1);
  const invented = recap.events.filter((e) => e.generated);
  assert.ok(invented.length > 0, 'fixture 这天该抽到至少一条氛围，否则这条测试什么都没验');
  const text = answerPast(recap, config).text;
  assert.match(text, new RegExp(`一共 ${recap.events.length} 件事，其中 ${invented.length} 条是世界编的氛围`));
  assert.ok(!text.includes(`；${invented[0]!.text}`), '编的那条不该混在事实列表里念出来');
});
