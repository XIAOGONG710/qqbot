import assert from 'node:assert/strict';
import test from 'node:test';
import { World } from '../src/api/world.ts';
import { memoryJournal } from '../src/store/journal.ts';
import { staticWeather } from '../src/intake/types.ts';
import { testConfig, testWeather, shanghai } from './helpers.ts';

function makeWorld(overrides: Parameters<typeof testConfig>[0] = {}) {
  return new World({
    config: testConfig(overrides),
    journal: memoryJournal(),
    weather: staticWeather(testWeather()),
    clock: () => shanghai('2026-12-08', '09:00'),
  });
}

/** 连着十来天的随机事件，用来检查池子里到底有什么（一次最多算 14 天） */
async function thirtyDays(overrides: Parameters<typeof testConfig>[0] = {}) {
  const world = makeWorld(overrides);
  const to = shanghai('2026-12-13', '00:00');
  await world.advance(to);
  const out = [];
  for (let start = 1; start <= 12; start += 4) {
    const from = shanghai(`2026-12-${String(start).padStart(2, '0')}`, '00:00');
    const end = shanghai(`2026-12-${String(start + 3).padStart(2, '0')}`, '23:59');
    out.push(...(await world.window(from, end)));
  }
  return out.filter((e) => e.rule === 'random');
}

test('随机的都是氛围：不指具体的人、物、后果', async () => {
  const randoms = await thirtyDays();
  assert.ok(randoms.length > 5, '三十天里总该有点闲事');
  // 这几类一旦说出口，她就得去核对：快递、来电、停水、谁来找她。
  const forbidden = ['快递', '电话', '来问', '喊去', '停水', '通知'];
  for (const e of randoms) {
    for (const word of forbidden) {
      assert.ok(
        !e.text.includes(word),
        `随机事件里不该有能被她追问的事实：「${e.text}」`,
      );
    }
  }
});

test('一天最多一条氛围', async () => {
  const world = makeWorld();
  for (let day = 1; day <= 12; day += 1) {
    const dateKey = `2026-12-${String(day).padStart(2, '0')}`;
    const at = shanghai(dateKey, '23:59');
    await world.advance(at);
    const events = await world.window(shanghai(dateKey, '00:00'), at);
    const randoms = events.filter((e) => e.rule === 'random');
    assert.ok(randoms.length <= 1, `${dateKey} 出了 ${randoms.length} 条随机事件`);
  }
});

test('编出来的事件带标记，算出来的不带', async () => {
  const world = makeWorld();
  const at = shanghai('2026-12-08', '23:59');
  await world.advance(at);
  const events = await world.window(shanghai('2026-12-08', '00:00'), at);
  const randoms = events.filter((e) => e.rule === 'random');
  assert.ok(randoms.every((e) => e.generated === true), '随机事件必须标 generated');
  const certain = events.filter((e) => e.rule !== 'random');
  assert.ok(certain.length > 0);
  assert.ok(certain.every((e) => e.generated === undefined), '算出来的事不该带标记');
});

test('随机事件配着概率说，不当成断言', async () => {
  const randoms = await thirtyDays();
  assert.ok(randoms.every((e) => typeof e.probability === 'number'));
  assert.ok(randoms.every((e) => (e.probability ?? 1) <= 0.4), '概率超过四成就近乎断言');
});
