import assert from 'node:assert/strict';
import test from 'node:test';
import { World } from '../src/api/world.ts';
import { memoryJournal } from '../src/store/journal.ts';
import { staticWeather } from '../src/intake/types.ts';
import { aqiWord, tempBand } from '../src/domain/words.ts';
import type { WeatherObs } from '../src/domain/types.ts';
import { testConfig, testWeather, shanghai } from './helpers.ts';

const at = (temp: number, when: number) => ({
  name: `fixed-${temp}`,
  fetch: async (): Promise<WeatherObs> => testWeather({ observedAt: when, tempC: temp, feelsC: temp }),
});

test('空气档位按欧洲标度切，不按国标', () => {
  assert.equal(aqiWord(18), '空气好');
  // 国标 50 会说「空气好」，可欧洲标度 45 只是「一般」——两套别混
  assert.equal(aqiWord(45), '空气一般');
  assert.equal(aqiWord(77), '空气差');
  assert.equal(aqiWord(140), '空气糟透了');
});

test('跨零点关门的设施，今天只报开门', async () => {
  const config = testConfig({
    venues: [{ id: 'bath', name: '澡堂', open: '21:00', close: '00:11', place: '澡堂' }],
  });
  const world = new World({ config, journal: memoryJournal(), weather: staticWeather(testWeather()) });
  await world.advance(shanghai('2026-12-09', '00:30'));
  const events = (
    await world.log({ from: shanghai('2026-12-08', '00:00'), to: shanghai('2026-12-09', '01:00') })
  ).filter((e) => e.rule === 'venue');
  assert.equal(events.filter((e) => e.text.includes('开门')).length, 1);
  assert.equal(events.filter((e) => e.text.includes('关门')).length, 0, '跨零点那一关在明天，不该塞进今天');
});

test('差四度、没跨档，也要说', async () => {
  const config = testConfig();
  const journal = memoryJournal();
  const first = new World({ config, journal, weather: at(17.5, shanghai('2026-12-08', '09:00')) });
  await first.advance(shanghai('2026-12-08', '10:00'));
  const second = new World({ config, journal, weather: at(13.5, shanghai('2026-12-09', '08:00')) });
  await second.advance(shanghai('2026-12-09', '09:00'));
  assert.equal(tempBand(17.5), tempBand(13.5), '这个用例要的是同档');
  const logged = await second.log({ from: shanghai('2026-12-09', '00:00'), to: shanghai('2026-12-09', '09:00') });
  assert.ok(
    logged.some((e) => e.rule === 'swing' && e.text.includes('比前一天冷了')),
    `温差四度该报：${logged.map((e) => e.text).join(' / ')}`,
  );
});

test('差两度、也没跨档，就不说', async () => {
  const config = testConfig();
  const journal = memoryJournal();
  const first = new World({ config, journal, weather: at(17.5, shanghai('2026-12-08', '09:00')) });
  await first.advance(shanghai('2026-12-08', '10:00'));
  const second = new World({ config, journal, weather: at(15.5, shanghai('2026-12-09', '08:00')) });
  await second.advance(shanghai('2026-12-09', '09:00'));
  const logged = await second.log({ from: shanghai('2026-12-09', '00:00'), to: shanghai('2026-12-09', '09:00') });
  assert.ok(!logged.some((e) => e.rule === 'swing'), '两度不算变化');
});
