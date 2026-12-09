/**
 * 一整天的大致走势：折子算得对、说得出人话、缺了就照实说不知道。
 * 这一组测试守的是「持续」——一整天没上过零度这种没有「发生时刻」的事也要能被说出来。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { answerDay } from '../src/api/answers.ts';
import type { Snapshot } from '../src/domain/types.ts';
import { buildDayEvents } from '../src/domain/rules.ts';
import { summarizeDay } from '../src/intake/weather.ts';
import { shanghai, testConfig, testWeather } from './helpers.ts';

function snapWithDay(weather: Snapshot['weather']): Snapshot {
  const config = testConfig();
  return {
    at: shanghai('2026-12-08', '20:30'),
    dateKey: '2026-12-08',
    weekday: 2,
    weekOfTerm: 15,
    termPhase: 'term',
    dayPhase: 'evening',
    sun: { sunrise: shanghai('2026-12-08', '07:13'), sunset: shanghai('2026-12-08', '16:56') },
    weather,
    location: config.place.name,
    homePlace: '宿舍',
    isAtSchool: true,
    lightsOut: shanghai('2026-12-08', '23:00'),
    openVenues: [],
  } as unknown as Snapshot;
}

/** 造一天的事件：规则只看这一天，不关心前后 */
function eventsOfDay(weather: Parameters<typeof testWeather>[0]) {
  const config = testConfig();
  return buildDayEvents(config, {
    config,
    dateKey: '2026-12-08',
    weekday: 2,
    sun: { sunrise: shanghai('2026-12-08', '07:13'), sunset: shanghai('2026-12-08', '16:56') },
    weather: testWeather({ ...weather, observedAt: shanghai('2026-12-08', '10:00') }),
    prevWeather: null,
    term: { week: 15, phase: 'term' },
    holiday: null,
  });
}

test('法定节假日当天不排课，但「今天是什么节」照样说得出（第十批 F1）', () => {
  // 2026-09-29 星期二，正好撞上课表里唯一有课的那一天；日期是合成配置，不指任何真实放假安排
  const config = testConfig({ holidays: [{ date: '2026-09-29', name: '中秋' }] });
  const ctx = {
    config,
    dateKey: '2026-09-29',
    weekday: 2,
    sun: { sunrise: shanghai('2026-09-29', '06:10'), sunset: shanghai('2026-09-29', '18:05') },
    weather: null,
    prevWeather: null,
    term: { week: 5, phase: 'term' as const },
    holiday: '中秋',
  };
  const day = buildDayEvents(config, ctx);
  const classes = day.filter((e) => e.rule === 'timetable');
  assert.equal(classes.length, 0, `法定节假日不该排出课，实际：${classes.map((e) => e.text).join(' / ')}`);
  assert.ok(
    day.some((e) => e.rule === 'holiday' && e.text.includes('中秋')),
    `节日本身还是要说：${day.map((e) => e.text).join(' / ')}`,
  );

  // 对照：同样这个星期二不是节假日时，课照上——别把守卫写成「学期中一律不排课」
  const normal = buildDayEvents(config, { ...ctx, holiday: null });
  assert.ok(
    normal.some((e) => e.rule === 'timetable' && e.text.includes('计算机网络')),
    `非节假日的周二该有课：${normal.map((e) => e.text).join(' / ')}`,
  );
});

test('折子：空数组与全 null 都给不出走势，不拿 0 冒充', () => {
  assert.equal(summarizeDay(undefined), undefined);
  assert.equal(summarizeDay({ temperature_2m: [] }), undefined);
  assert.equal(summarizeDay({ temperature_2m: [null, null] }), undefined);
});

test('折子：最高最低、体感、降水都按小时算，降水总和留一位小数', () => {
  const day = summarizeDay({
    temperature_2m: [-1.2, -3, 3.4, null],
    apparent_temperature: [-7.5, -9, -2],
    precipitation: [0, 0.2, 1.25, 0],
  });
  assert.ok(day);
  assert.equal(day.tempMinC, -3);
  assert.equal(day.tempMaxC, 3.4);
  assert.equal(day.feelsMinC, -9);
  assert.equal(day.feelsMaxC, -2);
  assert.equal(day.precipMm, 1.5);
  // 只有 0.2 和 1.25 算「在下」，两个 0 不算
  assert.equal(day.precipHours, 2);
});

test('折子：没有体感数据时两个体感字段都是 null，不塌成 0', () => {
  const day = summarizeDay({ temperature_2m: [1, 2] });
  assert.ok(day);
  assert.equal(day.feelsMinC, null);
  assert.equal(day.feelsMaxC, null);
  assert.equal(day.precipMm, null);
  assert.equal(day.precipHours, null);
});

test('一整天没上过零度算一件事，二十点说、到今天结束收口', () => {
  const events = eventsOfDay({
    day: { tempMinC: -6, tempMaxC: -1.2, feelsMinC: -12, feelsMaxC: -4, precipMm: 0, precipHours: 0 },
  });
  const stand = events.filter((e) => e.rule === 'stand');
  assert.equal(stand.length, 1);
  assert.equal(stand[0]?.text, '今天一整天都没上过零度');
  assert.equal(stand[0]?.at, shanghai('2026-12-08', '20:00'));
  assert.equal(stand[0]?.until, shanghai('2026-12-08', '23:59'));
});

test('一天里升到零度以上就不算「一整天」，别乱煽情', () => {
  const events = eventsOfDay({
    day: { tempMinC: -6, tempMaxC: 2, feelsMinC: -12, feelsMaxC: 0.4, precipMm: 0, precipHours: 0 },
  });
  assert.equal(events.filter((e) => e.rule === 'stand').length, 0);
});

test('雨断断续续下六个小时以上才单独说一句', () => {
  const events = eventsOfDay({
    day: { tempMinC: 3, tempMaxC: 9, feelsMinC: 1, feelsMaxC: 7, precipMm: 8.4, precipHours: 7 },
  });
  const rain = events.find((e) => e.text.includes('断断续续下了 7 个小时'));
  assert.ok(rain);
  assert.equal(rain.at, shanghai('2026-12-08', '21:00'));
});

test('问「今天怎么样」：有折子就说走势，没有折子就说不知道', () => {
  const withDay = snapWithDay({
    ...testWeather({
      day: { tempMinC: -6, tempMaxC: -1.2, feelsMinC: -12, feelsMaxC: -4, precipMm: 0, precipHours: 0 },
    }),
    stale: false,
  });
  const answer = answerDay(withDay);
  assert.equal(answer.ok, true);
  assert.match(answer.text, /-6 到 -1 度/);
  assert.match(answer.text, /体感一整天都在零度以下/);

  const noDay = snapWithDay({ ...testWeather({ day: undefined }), stale: false });
  const unknownAnswer = answerDay(noDay);
  assert.equal(unknownAnswer.ok, false);
  assert.equal(unknownAnswer.kind, 'unknown');
});
