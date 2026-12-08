import assert from 'node:assert/strict';
import test from 'node:test';
import { World } from '../src/api/world.ts';
import { ask } from '../src/api/answers.ts';
import { memoryJournal } from '../src/store/journal.ts';
import { staticWeather } from '../src/intake/types.ts';
import { testConfig, testWeather, shanghai } from './helpers.ts';

function makeWorld(venues = [{ id: 'bath', name: '澡堂', open: '21:00', close: '22:30', place: '澡堂' }]) {
  const config = testConfig({ venues });
  const world = new World({ config, journal: memoryJournal(), weather: staticWeather(testWeather()) });
  return { world, config };
}

test('开着的设施查得出来，关了的也在', async () => {
  const { world, config } = makeWorld();
  await world.advance(shanghai('2026-12-08', '22:00'));
  const open = await world.now();
  assert.deepEqual(open.openVenues, ['澡堂']);
  const answer = ask('open', open, config);
  assert.equal(answer.ok, true);
  assert.match(answer.text, /澡堂/);

  await world.advance(shanghai('2026-12-08', '22:40'));
  const shut = await world.now();
  assert.deepEqual(shut.openVenues, []);
  assert.match(ask('open', shut, config).text, /没有开着的/);
});

test('开门那条带着几点关，关门那条带着几点开', async () => {
  const { world } = makeWorld();
  await world.advance(shanghai('2026-12-08', '23:00'));
  const events = (await world.log()).filter((e) => e.rule === 'venue');
  const opened = events.find((e) => e.text.includes('开门'));
  const closed = events.find((e) => e.text.includes('关门'));
  assert.ok(opened && closed);
  assert.equal(opened.until, shanghai('2026-12-08', '22:30'));
  assert.equal(closed.start, shanghai('2026-12-08', '21:00'));
});

test('开饭这件事有头有尾，说过几点结束', async () => {
  const { world } = makeWorld();
  await world.advance(shanghai('2026-12-08', '13:00'));
  const lunch = (await world.log()).find((e) => e.text.includes('午饭'));
  assert.ok(lunch);
  assert.equal(lunch.until, shanghai('2026-12-08', '12:40'), '午饭十二点四十收');
});

test('跨零点开着的设施，今天算开着到天亮，但不替明天报关门', async () => {
  const { world } = makeWorld([{ id: 'bath', name: '澡堂', open: '21:00', close: '00:11', place: '澡堂' }]);
  await world.advance(shanghai('2026-12-08', '23:30'));
  const snap = await world.now();
  assert.deepEqual(snap.openVenues, ['澡堂']);
  const events = (await world.log()).filter((e) => e.rule === 'venue');
  assert.equal(events.filter((e) => e.text.includes('关门')).length, 0);
});
