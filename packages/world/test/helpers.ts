/** 测试用的世界：一个学期、一张课表、两顿饭，剩下都留白。 */
import type { WeatherObs, WorldConfig } from '../src/domain/types.ts';

export const SHANGHAI = 'Asia/Shanghai';

export function testConfig(overrides: Partial<WorldConfig> = {}): WorldConfig {
  return {
    zone: SHANGHAI,
    seedSalt: 'test-world',
    place: { name: '学校', label: '山青院', lat: 36.6, lon: 117.0 },
    term: { start: '2026-09-01', end: '2027-01-10', examStart: '2027-01-04', examEnd: '2027-01-10' },
    timetable: [{ weekday: 2, start: '08:00', end: '09:40', name: '计算机网络', place: '教学楼' }],
    meals: [
      { name: '午饭', start: '12:00', end: '12:40', place: '食堂' },
      { name: '晚饭', start: '17:50', end: '18:30', place: '食堂' },
    ],
    routines: [{ id: 'checkup', name: '每周查体', weekday: 3, at: '10:00', place: '校医院' }],
    holidays: [{ date: '2026-10-01', name: '国庆' }],
    lightsOut: '23:00',
    random: { maxDrawsPerDay: 2, enabled: true },
    ...overrides,
  };
}

export function testWeather(overrides: Partial<WeatherObs> = {}): WeatherObs {
  return {
    observedAt: shanghai('2026-12-08', '10:00'),
    tempC: 6.5,
    feelsC: 4.0,
    code: 3,
    condition: '阴',
    precipProb: 20,
    precipMm: 0,
    windKph: 8,
    humidity: 62,
    aqi: 78,
    ...overrides,
  };
}

/** 东八区本地时刻 → 毫秒（测试里写死日期，不用 Date.parse 的时区推断） */
export function shanghai(dateKey: string, hhmm: string): number {
  const [y, m, d] = dateKey.split('-').map(Number);
  const [hh, mm] = hhmm.split(':').map(Number);
  return Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1, (hh ?? 0) - 8, mm ?? 0);
}
