import assert from 'node:assert/strict';
import test from 'node:test';
import { localParts, startOfLocalDate, startOfLocalKey, endOfLocalKey, localTimeOn, daysBetweenKeys, addDaysToKey, parseDateKey } from '../src/domain/time.ts';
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

test('日历上不存在的日子不静默滚成另一天', () => {
  // 既有 bug（日照孪生挖出来的，`.tmp/world-b12/03/result.md` 第 3a 节）：
  // Date.UTC(2026, 1, 29) 会悄悄进位成 3 月 1 日，于是「那天白天几小时」答的是另一天的数，还不报错。
  // Date.UTC(99, ...) 更阴——当成 1999 年。现在一律回读，不在原地就抛。
  for (const bad of ['2026-02-29', '2026-02-30', '2026-13-01', '2026-00-05', '0099-12-31', 'bad']) {
    assert.throws(() => parseDateKey(bad), /日历上没有这一天|日期格式不对/, `${bad} 不能算成别的日子`);
  }
  assert.deepEqual(parseDateKey('2024-02-29'), { year: 2024, month: 2, day: 29 }, '真闰日照常过');
  // 抛错要贯穿到用它的每一条路，不能只在 parse 这一层拦住、下游照旧算
  assert.throws(() => addDaysToKey('2026-02-29', 0), /日历上没有这一天/);
  assert.throws(() => daysBetweenKeys('2026-02-29', '2026-03-01'), /日历上没有这一天/);
  assert.throws(() => startOfLocalKey('2026-02-29', 'Asia/Shanghai'), /日历上没有这一天/);
  assert.throws(() => sunTimes(36.6, 117.0, '2026-02-29'), /日历上没有这一天/);
  const feb28 = sunTimes(36.6, 117.0, '2026-02-28');
  const mar01 = sunTimes(36.6, 117.0, '2026-03-01');
  assert.ok(feb28 && mar01);
  assert.notEqual(feb28.sunrise, mar01.sunrise, '前后两天本来就不同，别再给出同一个值');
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
