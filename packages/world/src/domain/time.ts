/** 时区与本地日期的换算。内部一律用 UTC 毫秒，只在出入口转本地。 */
import type { Ms } from './types.ts';

export interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  weekday: number;
  /** 本地比 UTC 快多少毫秒，东八区是 +8h */
  offsetMs: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(zone: string): Intl.DateTimeFormat {
  let f = formatters.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatters.set(zone, f);
  }
  return f;
}

export function localParts(ms: Ms, zone: string): LocalParts {
  const parts = formatter(zone).formatToParts(new Date(ms));
  const pick = (type: string): number => Number(parts.find((p) => p.type === type)?.value ?? '0');
  const year = pick('year');
  const month = pick('month');
  const day = pick('day');
  // en-US 的 24 点会给出 24:00:00，收敛到 0 点
  const hour = pick('hour') % 24;
  const minute = pick('minute');
  const second = pick('second');
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  const offsetMs = Date.UTC(year, month - 1, day, hour, minute, second) - ms;
  return { year, month, day, hour, minute, second, weekday, offsetMs };
}

function pad(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

export function dateKeyOf(year: number, month: number, day: number): string {
  return `${year}-${pad(month)}-${pad(day)}`;
}

export function localDateKey(ms: Ms, zone: string): string {
  const p = localParts(ms, zone);
  return dateKeyOf(p.year, p.month, p.day);
}

export function parseDateKey(key: string): { year: number; month: number; day: number } {
  const [y, m, d] = key.split('-').map(Number);
  if (!y || !m || !d) throw new Error(`日期格式不对：${key}`);
  // 只查「三段都非零」不够：Date.UTC(2026, 1, 29) 会静默滚成 3 月 1 日，
  // Date.UTC(99, ...) 会当成 1999 年。回读一遍，落在原地的才算日历上的一天。
  const back = new Date(Date.UTC(y, m - 1, d));
  if (back.getUTCFullYear() !== y || back.getUTCMonth() + 1 !== m || back.getUTCDate() !== d) {
    throw new Error(`日历上没有这一天：${key}`);
  }
  return { year: y, month: m, day: d };
}

export function addDaysToKey(key: string, days: number): string {
  const { year, month, day } = parseDateKey(key);
  const t = new Date(Date.UTC(year, month - 1, day) + days * 86400000);
  return dateKeyOf(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate());
}

/** 两个本地日期相差几天（用日期本身算，不受时区影响） */
export function daysBetweenKeys(from: string, to: string): number {
  const a = parseDateKey(from);
  const b = parseDateKey(to);
  return Math.round((Date.UTC(b.year, b.month - 1, b.day) - Date.UTC(a.year, a.month - 1, a.day)) / 86400000);
}

/**
 * 本地某一天的 0 点（毫秒）。夏令时当天 0 点可能不存在，那时返回当天第一个存在的时刻。
 */
export function startOfLocalDate(year: number, month: number, day: number, zone: string): Ms {
  const target = Date.UTC(year, month - 1, day);
  let guess = target;
  // 定点迭代求偏移：偏移随夏令时变，但两轮就收敛
  for (let i = 0; i < 4; i += 1) {
    const p = localParts(guess, zone);
    const offset = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - guess;
    const next = target - offset;
    if (next === guess) break;
    guess = next;
  }
  // 落到前一天/后一天就按整天修正（夏令时前跳会把 0 点推到 1 点）
  for (let i = 0; i < 3; i += 1) {
    const p = localParts(guess, zone);
    const want = Date.UTC(year, month - 1, day);
    const got = Date.UTC(p.year, p.month - 1, p.day);
    if (want === got) break;
    guess += want - got;
  }
  return guess;
}

export function startOfLocalDay(ms: Ms, zone: string): Ms {
  const p = localParts(ms, zone);
  return startOfLocalDate(p.year, p.month, p.day, zone);
}

export function startOfLocalKey(key: string, zone: string): Ms {
  const { year, month, day } = parseDateKey(key);
  return startOfLocalDate(year, month, day, zone);
}

export function endOfLocalKey(key: string, zone: string): Ms {
  return startOfLocalKey(addDaysToKey(key, 1), zone);
}

/** 本地某天的 HH:MM → 毫秒 */
export function localTimeOn(key: string, hhmm: string, zone: string): Ms {
  const [h = '0', m = '0'] = hhmm.split(':');
  return startOfLocalKey(key, zone) + Number(h) * 3600000 + Number(m) * 60000;
}

export function minutesOfDay(ms: Ms, zone: string): number {
  const p = localParts(ms, zone);
  return p.hour * 60 + p.minute;
}
