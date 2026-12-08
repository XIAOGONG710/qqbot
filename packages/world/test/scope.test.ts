import assert from 'node:assert/strict';
import test from 'node:test';
import { World } from '../src/api/world.ts';
import { memoryJournal } from '../src/store/journal.ts';
import { staticWeather } from '../src/intake/types.ts';
import { testConfig, testWeather, shanghai } from './helpers.ts';

function makeWorld(overrides: Parameters<typeof testConfig>[0] = {}) {
  const world = new World({
    config: testConfig(overrides),
    journal: memoryJournal(),
    weather: staticWeather(testWeather()),
    clock: () => shanghai('2026-12-08', '22:00'),
  });
  return world;
}

test('世界只确定当天事实：预测不越过零点', async () => {
  const world = makeWorld();
  const r = await world.advance(shanghai('2026-12-08', '22:00'));
  const midnight = shanghai('2026-12-09', '00:00');
  assert.ok(r.predicted.length > 0, '二十二点还该看得到熄灯');
  assert.ok(
    r.predicted.every((e) => e.at < midnight),
    `明天的事不该出现在预测里：${r.predicted.filter((e) => e.at >= midnight).map((e) => e.text).join(' / ')}`,
  );
});

test('她自己的安排不进世界：世界只有设施的钟', async () => {
  const world = makeWorld();
  await world.advance(shanghai('2026-12-08', '22:00'));
  const texts = (await world.log()).map((e) => e.text);
  assert.ok(!texts.some((t) => t.includes('查体')), `查体不该在世界里：${texts.join(' / ')}`);
  assert.ok(
    texts.every((t) => !/洗衣服|复习|洗澡|买药/.test(t)),
    '她的家务事一件都不该有',
  );
  assert.ok(texts.some((t) => t.includes('图书馆关门')), '设施的钟该在');
});

test('下一个转折点也只到今天', async () => {
  const world = makeWorld();
  await world.advance(shanghai('2026-12-08', '22:30'));
  const snap = await world.now();
  assert.equal(snap.nextTurn?.label, '熄灯', '二十点半之后最近的是熄灯');
});
