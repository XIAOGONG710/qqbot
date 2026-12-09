/**
 * 一天开好几段的设施：中午关、下午再开，窗口各算各的。
 * 这一组守的是「别把多段写成一天一段」，以及「只有关门没有开门」这种老配置不能丢。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildDayEvents } from '../src/domain/rules.ts';
import { isOpenAt, venueWindows } from '../src/domain/venues.ts';
import type { Venue } from '../src/domain/types.ts';
import { shanghai, testConfig } from './helpers.ts';

const readingRoom: Venue = {
  id: 'reading-room',
  name: '自习室',
  place: '自习室',
  windows: [
    { open: '09:00', close: '12:00' },
    { open: '13:30', close: '18:00' },
  ],
};

function eventsOfDay(venues: Venue[]) {
  const config = testConfig({ venues });
  return buildDayEvents(config, {
    config,
    dateKey: '2026-12-08',
    weekday: 2,
    sun: { sunrise: shanghai('2026-12-08', '07:13'), sunset: shanghai('2026-12-08', '16:56') },
    weather: null,
    prevWeather: null,
    term: { week: 15, phase: 'term' },
    holiday: null,
  }).filter((e) => e.kind === 'venue');
}

test('两段窗口就是四条事件，各自带着自己那一头一尾', () => {
  const events = eventsOfDay([readingRoom]);
  assert.deepEqual(
    events.map((e) => [e.text, e.at === shanghai('2026-12-08', '09:00') ? '09:00' : null]),
    [
      ['自习室开门了', '09:00'],
      ['自习室关门了', null],
      ['自习室开门了', null],
      ['自习室关门了', null],
    ],
  );
  const [open1, close1, open2, close2] = events;
  assert.equal(open1?.until, shanghai('2026-12-08', '12:00'));
  assert.equal(close1?.start, shanghai('2026-12-08', '09:00'));
  assert.equal(open2?.at, shanghai('2026-12-08', '13:30'));
  assert.equal(open2?.until, shanghai('2026-12-08', '18:00'));
  assert.equal(close2?.start, shanghai('2026-12-08', '13:30'));
});

test('中午那段关着就查不出来，下午两点又开着', () => {
  assert.equal(isOpenAt(readingRoom, 9 * 60), true);
  assert.equal(isOpenAt(readingRoom, 11 * 60 + 59), true);
  assert.equal(isOpenAt(readingRoom, 12 * 60), false);
  assert.equal(isOpenAt(readingRoom, 13 * 60 + 29), false);
  assert.equal(isOpenAt(readingRoom, 13 * 60 + 30), true);
  assert.equal(isOpenAt(readingRoom, 18 * 60), false);
});

test('老写法（只有 open/close）还是一段，跟 windows 一条路算出来', () => {
  const legacy: Venue = { id: 'library', name: '图书馆', open: '08:00', close: '21:00' };
  assert.deepEqual(venueWindows(legacy), [{ open: '08:00', close: '21:00' }]);
  assert.equal(isOpenAt(legacy, 8 * 60), true);
  assert.equal(isOpenAt(legacy, 21 * 60), false);
});

test('两个设施同一刻关门是两件事：事件 id 不许撞（第十批 F2）', () => {
  const library: Venue = { id: 'library', name: '图书馆', close: '21:00', place: '图书馆' };
  const canteen: Venue = { id: 'canteen', name: '食堂', close: '21:00', place: '食堂' };
  const events = eventsOfDay([library, canteen]);
  assert.equal(events.length, 2, `两条关门事件都该在，实际：${events.map((e) => e.text).join(' / ')}`);
  assert.notEqual(
    events[0]?.id,
    events[1]?.id,
    '同一天同一条规则同一分钟，id 得靠内容判别——撞了以后 markSeen 标一条等于标两条，MUTEX 互斥裁剪也会失效',
  );
});

test('只有关门没有开门的设施仍然报关门，不因为在窗口里写不全就不管', () => {
  const closesOnly: Venue = { id: 'reading-room', name: '阅览室', close: '21:00', place: '阅览室' };
  const events = eventsOfDay([closesOnly]);
  assert.equal(events.length, 1);
  assert.equal(events[0]?.text, '阅览室关门了');
  assert.equal(events[0]?.at, shanghai('2026-12-08', '21:00'));
  // 没写开门就报不出「从几点开」，不许编一个
  assert.equal(events[0]?.start, undefined);
});
