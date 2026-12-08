import assert from 'node:assert/strict';
import test from 'node:test';
import { localParts, startOfLocalDate, startOfLocalKey, endOfLocalKey, localTimeOn, daysBetweenKeys, addDaysToKey } from '../src/domain/time.ts';
import { sunTimes } from '../src/domain/solar.ts';
import { termInfo, holidayOn } from '../src/domain/calendar.ts';
import { dayPhaseOf } from '../src/domain/dayphase.ts';
import { hashSeed, rng, minuteIn } from '../src/domain/seed.ts';
import { testConfig, shanghai } from './helpers.ts';

test('本地日期与时刻换算', () => {
  const t = shanghai('2026-12-08', '19:00');
  const p = localParts(t, 'Asia/Shanghai');
  assert.equal(p.hour, 19);
  assert.equal(p.day, 8);
  assert.equal(p.weekday, 2, '2026-12-08 是周二');
  assert.equal(p.offsetMs, 8 * 3600000);
  // 东八区 0 点就是 UTC 前一天 16 点
  assert.equal(startOfLocalDate(2026, 12, 8, 'Asia/Shanghai'), Date.UTC(2026, 11, 7, 16, 0, 0));
  assert.equal(localTimeOn('2026-12-08', '12:00', 'Asia/Shanghai'), Date.UTC(2026, 11, 8, 4, 0, 0));
});

test('日期键的加减与跨度', () => {
  assert.equal(addDaysToKey('2026-12-31', 1), '2027-01-01');
  assert.equal(addDaysToKey('2028-02-28', 1), '2028-02-29', '闰年 2 月 29 要存在');
  assert.equal(daysBetweenKeys('2026-09-01', '2026-12-08'), 98);
});

test('夏令时那一天只有 23 小时，跨过去日期不变形', () => {
  const zone = 'America/New_York';
  const short = endOfLocalKey('2026-03-08', zone) - startOfLocalKey('2026-03-08', zone);
  assert.equal(short, 23 * 3600000);
  const normal = endOfLocalKey('2026-03-09', zone) - startOfLocalKey('2026-03-09', zone);
  assert.equal(normal, 24 * 3600000);
  const p = localParts(startOfLocalKey('2026-03-08', zone) + 60 * 60000, zone);
  assert.equal(p.day, 8);
});

test('日出日落：夏冬差得开，极地给 null', () => {
  const winter = sunTimes(36.6, 117.0, '2026-12-08');
  const summer = sunTimes(36.6, 117.0, '2026-06-21');
  assert.ok(winter && summer);
  assert.ok(winter.sunrise < winter.sunset);
  const winterDay = winter.sunset - winter.sunrise;
  const summerDay = summer.sunset - summer.sunrise;
  assert.ok(summerDay > winterDay + 3 * 3600000, '夏天白天明显更长');
  // 济南这一带的冬至白天大约九小时半，算出来不能离谱
  assert.ok(winterDay > 9 * 3600000 && winterDay < 10.5 * 3600000, `冬至白天 ${winterDay / 3600000} 小时`);
  assert.equal(sunTimes(90, 0, '2026-12-21'), null, '极点没有日出日落');
});

test('昼夜阶段跟着太阳走', () => {
  const sun = sunTimes(36.6, 117.0, '2026-12-08');
  assert.ok(sun);
  const at = (hhmm: string) => shanghai('2026-12-08', hhmm);
  const phase = (hhmm: string) => dayPhaseOf(localParts(at(hhmm), 'Asia/Shanghai'), sun, at(hhmm));
  assert.equal(phase('02:00'), 'lateNight');
  assert.equal(phase('12:00'), 'noon');
  assert.equal(phase('13:30'), 'afternoon');
  assert.equal(phase('21:00'), 'night');
});

test('学期与节假日', () => {
  const config = testConfig();
  assert.equal(termInfo(config, '2026-08-20').phase, 'preTerm');
  assert.equal(termInfo(config, '2026-09-01').week, 1);
  assert.equal(termInfo(config, '2026-09-08').week, 2);
  assert.equal(termInfo(config, '2026-12-08').phase, 'term');
  assert.equal(termInfo(config, '2027-01-05').phase, 'exam');
  assert.equal(termInfo(config, '2027-02-01').phase, 'vacation');
  assert.equal(holidayOn(config, '2026-10-01'), '国庆');
  assert.equal(holidayOn(config, '2026-10-02'), null);
});

test('种子：同输入同输出，换盐就换世界', () => {
  assert.equal(hashSeed('a', 1), hashSeed('a', 1));
  const draw = (seed: number) => {
    const r = rng(seed);
    return [r(), r(), r()];
  };
  assert.deepEqual(draw(hashSeed('x')), draw(hashSeed('x')));
  assert.notDeepEqual(draw(hashSeed('x')), draw(hashSeed('y')));
  const r = rng(42);
  for (let i = 0; i < 50; i += 1) {
    const at = minuteIn(r, '19:00', '21:00');
    assert.match(at, /^(19|20):[0-5][0-9]$/);
  }
});
