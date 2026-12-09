import assert from 'node:assert/strict';
import test from 'node:test';
import { World } from '../src/api/world.ts';
import { isKnowable, salienceOf, selectCandidates } from '../src/api/deliver.ts';
import { memoryJournal } from '../src/store/journal.ts';
import type { WeatherSource } from '../src/intake/types.ts';
import type { JournalRecord, WorldEvent } from '../src/domain/types.ts';
import { testConfig, testWeather, shanghai } from './helpers.ts';

function ev(over: Partial<WorldEvent> = {}): WorldEvent {
  return {
    id: 'e1',
    at: shanghai('2026-12-08', '07:30'),
    kind: 'external',
    certainty: 'probable',
    rule: 'rain',
    text: '预报有雨',
    status: 'fired',
    seed: 'seed',
    novelty: 0.5,
    ...over,
  };
}

function obsRecord(at: number, tempC = 6.5): JournalRecord {
  return { type: 'observation', at, source: 'test', weather: testWeather({ observedAt: at, tempC }) };
}

test('显著性：新意 × 两小时半衰，越新越靠前', () => {
  const at = shanghai('2026-12-08', '08:00');
  const fresh = salienceOf(ev({ at: shanghai('2026-12-08', '07:59') }), at);
  const stale = salienceOf(ev({ at: shanghai('2026-12-08', '04:00') }), at);
  assert.ok(fresh > stale, '刚发生的事比四小时前的事显著');
  assert.equal(salienceOf(ev({ novelty: 0 }), at), 0, '没有新意的事显著性为零');
});

test('睡着时宿舍以外的事不算「可能知道」，回执过期就不管了', () => {
  const at = shanghai('2026-12-08', '12:10');
  const asleep = { at: shanghai('2026-12-08', '12:00'), asleep: true, place: '宿舍' };
  assert.equal(isKnowable(ev({ place: '食堂' }), asleep, at), false);
  assert.equal(isKnowable(ev({ place: '宿舍' }), asleep, at), true);
  assert.equal(isKnowable(ev({ place: undefined }), asleep, at), true);
  const old = { at: shanghai('2026-12-08', '09:00'), asleep: true, place: '宿舍' };
  assert.equal(isKnowable(ev({ place: '食堂' }), old, at), true, '两小时前的回执照不算');
});

test('候选：确定类不出现在里面，骤冷这种变化在', async () => {
  const journal = memoryJournal();
  const weather: WeatherSource = {
    name: 'varying',
    async fetch(at) {
      const tempC = at < shanghai('2026-12-08', '00:00') ? 20 : 6.5;
      return testWeather({ observedAt: at, tempC });
    },
  };
  const world = new World({ config: testConfig(), journal, weather, clock: () => shanghai('2026-12-08', '08:00') });
  await world.advance(shanghai('2026-12-07', '10:00'));
  await world.advance(shanghai('2026-12-08', '07:40'));

  const list = await world.candidates(shanghai('2026-12-08', '07:40'));
  const texts = list.items.map((c) => c.event.text);
  assert.ok(texts.some((t) => t.includes('冷')), `该有骤冷那条，实际：${texts.join(' / ')}`);
  assert.ok(!texts.some((t) => t.includes('上课')), '课表不进候选');
  assert.ok(list.items.every((c) => c.event.novelty > 0), '候选里都是有新意的事');
  assert.ok(
    list.items.every((c, i, arr) => i === 0 || arr[i - 1]!.salience >= c.salience),
    '按显著性从高到低排',
  );
});

test('说过的不再说；offered 只压四小时，过后回池子', async () => {
  const journal = memoryJournal([obsRecord(shanghai('2026-12-08', '07:00'))]);
  const world = new World({ config: testConfig(), journal, clock: () => shanghai('2026-12-08', '08:00') });
  await world.advance(shanghai('2026-12-08', '08:00'));

  const base = shanghai('2026-12-08', '07:35');
  const fresh = await world.candidates(base);
  assert.equal(fresh.items.length, 0, '这一刻没有该主动说的事，候选为空是常态');

  // 造一条真有新意的事：把骤冷塞进账本是不可能的（事件算出来的），
  // 所以这里直接测 selectCandidates 的行为
  const events = [ev({ id: 'swing-1', rule: 'random', text: '快递到了，放在快递柜', novelty: 0.6 })];
  const one = { ...events[0]!, status: 'fired' as const };
  const records0 = [obsRecord(shanghai('2026-12-08', '07:00'))];
  const picked = selectCandidates({ events: [one], records: records0, at: base, config: testConfig() });
  assert.equal(picked.items.length, 1);

  const offered = [
    ...records0,
    { type: 'seen' as const, at: shanghai('2026-12-08', '07:36'), ids: ['swing-1'], kind: 'offered' as const },
  ];
  const within = selectCandidates({ events: [one], records: offered, at: shanghai('2026-12-08', '09:00'), config: testConfig() });
  assert.equal(within.items.length, 0, 'offered 四小时内不再给');
  assert.ok(within.suppressed >= 1);

  const after = selectCandidates({
    events: [one],
    records: offered,
    at: shanghai('2026-12-08', '11:37'),
    config: testConfig(),
    windowMs: 5 * 3600000,
  });
  assert.equal(after.items.length, 1, '四小时过后重新回到池子');

  const told = [...records0, { type: 'seen' as const, at: base, ids: ['swing-1'], kind: 'told' as const }];
  const gone = selectCandidates({ events: [one], records: told, at: base, config: testConfig() });
  assert.equal(gone.items.length, 0, '说出口的永久不再说');
});

test('天气观测旧了，靠天气的那几条不拿出来说', () => {
  const at = shanghai('2026-12-08', '12:00');
  const events = [ev({ at: shanghai('2026-12-08', '11:00'), rule: 'rain' })];
  const old = [obsRecord(shanghai('2026-12-08', '09:00'))];
  const list = selectCandidates({ events, records: old, at, config: testConfig() });
  assert.equal(list.items.length, 0);
  assert.equal(list.suppressed, 1);

  const fresh = [obsRecord(shanghai('2026-12-08', '11:55'))];
  const ok = selectCandidates({ events, records: fresh, at, config: testConfig() });
  assert.equal(ok.items.length, 1);
});

test('候选只读不写：账本一行都不多，两次调用逐字节一致', async () => {
  const journal = memoryJournal([obsRecord(shanghai('2026-12-08', '07:00'))]);
  const world = new World({ config: testConfig(), journal, clock: () => shanghai('2026-12-08', '08:00') });
  await world.advance(shanghai('2026-12-08', '08:00'));
  const before = JSON.stringify(await journal.readAll());
  const at = shanghai('2026-12-08', '08:00');
  const first = await world.candidates(at);
  const second = await world.candidates(at);
  assert.equal(JSON.stringify(first), JSON.stringify(second), '同一账本同一时刻，两次结果必须逐字节相同');
  assert.equal(JSON.stringify(await journal.readAll()), before, 'candidates 不许写账');
});

test('今天说过几条，世界照实报，掐不掐由宿主定', async () => {
  const journal = memoryJournal([
    obsRecord(shanghai('2026-12-08', '07:00')),
    { type: 'seen', at: shanghai('2026-12-08', '08:10'), ids: ['a', 'b'], kind: 'told' },
    { type: 'seen', at: shanghai('2026-12-08', '09:10'), ids: ['c'], kind: 'offered' },
    { type: 'seen', at: shanghai('2026-12-07', '09:10'), ids: ['d', 'e'], kind: 'told' },
  ]);
  const world = new World({ config: testConfig(), journal, clock: () => shanghai('2026-12-08', '10:00') });
  const list = await world.candidates(shanghai('2026-12-08', '10:00'));
  assert.equal(list.toldToday, 2, 'offered 不算说过，昨天的也不算今天');
  assert.equal(list.lastToldAt, shanghai('2026-12-08', '08:10'));
});

test('offered 只挡投递，不把没说出口的话当成她已知（World 级，第十批 F3）', async () => {
  const d = '2026-12-08';
  const journal = memoryJournal([obsRecord(shanghai(d, '07:00'))]);
  const world = new World({ config: testConfig(), journal, clock: () => shanghai(d, '23:00') });
  await world.advance(shanghai(d, '23:00'));
  const day = () => world.window(shanghai(d, '00:00'), shanghai(d, '23:59'), shanghai(d, '23:00'));
  const target = (await day()).find((e) => e.rule === 'random' && e.novelty > 0);
  assert.ok(target, '这天该有一条随机小事，没有就得换天测');
  const id = target!.id;
  const at = target!.at + 10 * 60000;

  const before = await world.candidates(at, { windowMs: 3 * 3600000 });
  assert.ok(
    before.items.some((c) => c.event.id === id),
    `递之前候选里该有它：${before.items.map((c) => c.event.text).join(' / ')}`,
  );

  await world.markSeen([id], { kind: 'offered', at });
  const after = await world.candidates(at, { windowMs: 3 * 3600000 });
  assert.equal(after.items.length, 0, '递过去没说的，同一段上下文里不再端第二次');
  assert.ok(after.suppressed >= 1, '要数得出来是「被挡着」，不是悄悄消失');
  assert.equal((await day()).find((e) => e.id === id)?.status, 'fired', 'offered 不许把事件标成已知');

  await world.markSeen([id], { kind: 'told', at });
  assert.equal((await day()).find((e) => e.id === id)?.status, 'seen', '说出口的才算已知');
});

test('旧账本里没有 kind 的 seen 一律按说过读', () => {
  const at = shanghai('2026-12-08', '12:00');
  const records = [
    obsRecord(shanghai('2026-12-08', '11:55')),
    { type: 'seen' as const, at: shanghai('2026-12-08', '11:00'), ids: ['e1'] },
  ];
  const list = selectCandidates({ events: [ev({ at: shanghai('2026-12-08', '11:00') })], records, at, config: testConfig() });
  assert.equal(list.items.length, 0);
});
