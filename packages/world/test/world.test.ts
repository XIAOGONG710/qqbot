import assert from 'node:assert/strict';
import test from 'node:test';
import { World } from '../src/api/world.ts';
import { memoryJournal } from '../src/store/journal.ts';
import { staticWeather } from '../src/intake/types.ts';
import { testConfig, testWeather, shanghai } from './helpers.ts';

function makeWorld(overrides: Parameters<typeof testConfig>[0] = {}, weather: ReturnType<typeof testWeather> | null = testWeather()) {
  const journal = memoryJournal();
  const world = new World({
    config: testConfig(overrides),
    journal,
    weather: staticWeather(weather),
    clock: () => shanghai('2026-12-08', '10:00'),
  });
  return { world, journal };
}

test('断面：日期、学期周次、天气、日照都在', async () => {
  const at = shanghai('2026-12-08', '19:00');
  const { world } = makeWorld({}, testWeather({ observedAt: at }));
  await world.advance(at);
  const snap = await world.now();
  assert.equal(snap.localDate, '2026-12-08');
  assert.equal(snap.weekday, 2);
  assert.equal(snap.weekdayName, '周二');
  assert.equal(snap.weekOfTerm, 15);
  assert.equal(snap.termPhase, 'term');
  assert.ok(snap.sun);
  assert.equal(snap.sun.isDay, false, '十二月十九点已经天黑');
  assert.ok(snap.weather);
  assert.equal(snap.weather.condition, '阴');
  assert.equal(snap.weather.stale, false);
  assert.equal(snap.atSchool, null, '没人回执过她在哪');
  assert.equal(snap.holiday, null);
});

test('下一个转折点挑最近的', async () => {
  const { world } = makeWorld();
  await world.advance(shanghai('2026-12-08', '11:00'));
  const snap = await world.now();
  assert.equal(snap.nextTurn?.label, '午饭时间');
  assert.equal(snap.nextTurn?.at, shanghai('2026-12-08', '12:00'));
});

test('推进幂等：同一时刻推两次，账本不变', async () => {
  const { world, journal } = makeWorld();
  const at = shanghai('2026-12-08', '10:00');
  const first = await world.advance(at);
  assert.equal(first.advanced, true);
  const size = (await journal.readAll()).length;
  const second = await world.advance(at);
  assert.equal(second.advanced, false);
  assert.equal((await journal.readAll()).length, size);
});

test('事件生命周期：先预测，再发生，再算提过', async () => {
  const { world } = makeWorld();
  const morning = await world.advance(shanghai('2026-12-08', '10:00'));
  const lunchId = morning.predicted.find((e) => e.text.includes('午饭'))?.id;
  assert.ok(lunchId, '上午十点该看得到午饭');
  assert.equal(morning.predicted.find((e) => e.id === lunchId)?.status, 'predicted');

  await world.advance(shanghai('2026-12-08', '13:00'));
  const fired = await world.log();
  const lunch = fired.find((e) => e.id === lunchId);
  assert.equal(lunch?.status, 'fired');
  assert.equal(lunch?.kind, 'meal');
  assert.equal(lunch?.certainty, 'certain');

  await world.markSeen([lunchId]);
  const seen = (await world.log()).find((e) => e.id === lunchId);
  assert.equal(seen?.status, 'seen');
});

test('回执能校正：她说自己在宿舍，午饭就没吃成', async () => {
  const { world } = makeWorld();
  await world.advance(shanghai('2026-12-08', '13:00'));
  await world.observe({ at: shanghai('2026-12-08', '12:00'), place: '宿舍', source: 'test' });
  const lunch = (await world.log()).find((e) => e.text.includes('午饭'));
  assert.equal(lunch?.status, 'vetoed');
});

test('睡着的时段里，宿舍里的事算没留意到', async () => {
  const config = testConfig({
    routines: [{ id: 'snore', name: '室友半夜还在说话', weekday: 2, at: '23:30', place: '宿舍' }],
  });
  const world = new World({ config, journal: memoryJournal(), weather: staticWeather(testWeather()) });
  await world.advance(shanghai('2026-12-09', '01:00'));
  await world.observe({ at: shanghai('2026-12-08', '23:30'), place: '宿舍', asleep: true });
  const event = (await world.log({ from: shanghai('2026-12-08', '00:00'), to: shanghai('2026-12-09', '01:00') })).find(
    (e) => e.text.includes('室友半夜'),
  );
  assert.equal(event?.status, 'unobserved');
});

test('重放一致：同一个账本重算两次，逐字节相同', async () => {
  const { world } = makeWorld();
  await world.advance(shanghai('2026-12-08', '09:00'));
  await world.advance(shanghai('2026-12-08', '12:30'));
  const from = shanghai('2026-12-08', '00:00');
  const to = shanghai('2026-12-08', '23:59');
  const a = await world.replay(from, to);
  const b = await world.replay(from, to);
  assert.equal(JSON.stringify(a), JSON.stringify(b));
  const live = await world.window(from, to);
  assert.equal(JSON.stringify(live), JSON.stringify(a), '查询和重放走同一条路');
  assert.ok(a.length > 0);
});

test('两个同样的世界各自跑，结果一样', async () => {
  const at = [shanghai('2026-12-08', '09:00'), shanghai('2026-12-08', '15:00')];
  const run = async () => {
    const { world } = makeWorld();
    for (const t of at) await world.advance(t);
    return JSON.stringify(await world.log());
  };
  assert.equal(await run(), await run());
});

test('时钟跳八小时和一步步走结果一样', async () => {
  const jump = makeWorld();
  await jump.world.advance(shanghai('2026-12-08', '08:00'));
  await jump.world.advance(shanghai('2026-12-08', '16:00'));

  const step = makeWorld();
  for (const hour of ['08:00', '09:00', '10:00', '11:00', '12:00', '13:00', '14:00', '15:00', '16:00']) {
    await step.world.advance(shanghai('2026-12-08', hour));
  }
  assert.equal(JSON.stringify(await jump.world.log()), JSON.stringify(await step.world.log()));
});

test('取不到天气就照实说不知道', async () => {
  const { world } = makeWorld({}, null);
  await world.advance(shanghai('2026-12-08', '10:00'));
  const snap = await world.now();
  assert.equal(snap.weather, null);
  const health = await world.health();
  assert.equal(health.sources[0]?.name, 'static');
  assert.equal(health.sources[0]?.stale, true);
});

test('观测太旧要标陈旧', async () => {
  const { world } = makeWorld({}, testWeather({ observedAt: shanghai('2026-12-08', '06:00') }));
  await world.advance(shanghai('2026-12-08', '10:00'));
  const snap = await world.now();
  assert.equal(snap.weather?.stale, true, '四小时前的天气不能当此刻');
});

test('预报有雨才生成雨的事件，概率写明白', async () => {
  const day = { from: shanghai('2026-12-08', '00:00'), to: shanghai('2026-12-08', '23:59') };
  const dry = makeWorld({}, testWeather({ precipProb: 10 }));
  await dry.world.advance(day.from);
  assert.equal((await dry.world.window(day.from, day.to)).filter((e) => e.rule === 'rain').length, 0);

  const wet = makeWorld({}, testWeather({ precipProb: 80 }));
  await wet.world.advance(day.from);
  const rain = (await wet.world.window(day.from, day.to)).find((e) => e.rule === 'rain');
  assert.ok(rain);
  assert.equal(rain.probability, 0.8);
  assert.equal(rain.certainty, 'probable');
});

test('假期里不排课', async () => {
  const { world } = makeWorld({ term: { start: '2026-09-01', end: '2026-12-01' } });
  await world.advance(shanghai('2026-12-08', '10:00'));
  const classes = (await world.log()).filter((e) => e.rule === 'timetable');
  assert.equal(classes.length, 0);
});

test('随机事件由种子决定，换盐就换一天', async () => {
  const from = shanghai('2026-12-08', '00:00');
  const to = shanghai('2026-12-08', '23:59');
  const draws = async (seedSalt: string) => {
    const { world } = makeWorld({ seedSalt });
    await world.advance(shanghai('2026-12-08', '10:00'));
    return (await world.window(from, to)).filter((e) => e.rule === 'random').map((e) => `${e.at}|${e.text}`);
  };
  const a = await draws('test-world');
  assert.deepEqual(a, await draws('test-world'), '同盐必须一样');
  assert.notDeepEqual(a, await draws('另一个世界'));
  assert.ok(a.length <= 2, '一天最多抽两条');
});

test('一次算太多天要拦住', async () => {
  const { world } = makeWorld();
  const from = shanghai('2026-12-01', '00:00');
  await assert.rejects(() => world.window(from, from + 20 * 86400000), /最多算 14 天/);
});
