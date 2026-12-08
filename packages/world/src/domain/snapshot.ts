/** 快照：这一刻世界的断面。取不到的字段一律 null，绝不用默认值冒充。 */
import type { Ms, Receipt, Snapshot, SunTimes, WeatherObs, WorldConfig } from './types.ts';
import { DAY_PHASE_NAMES, TERM_PHASE_NAMES, WEEKDAY_NAMES } from './types.ts';
import { localParts, localTimeOn, startOfLocalKey } from './time.ts';
import { dayPhaseOf } from './dayphase.ts';
import { holidayOn, termInfo } from './calendar.ts';
import { crossesMidnight, isOpenAt, venueWindows } from './venues.ts';

export const WEATHER_STALE_MS = 90 * 60000;

export interface SnapshotInput {
  config: WorldConfig;
  at: Ms;
  sun: SunTimes | null;
  weather: WeatherObs | null;
  receipt: Receipt | null;
  eventsToday: number;
}

export function buildSnapshot(input: SnapshotInput): Snapshot {
  const { config, at, sun, weather, receipt } = input;
  const parts = localParts(at, config.zone);
  const dateKey = `${parts.year}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}`;
  const term = termInfo(config, dateKey);
  const phase = dayPhaseOf(parts, sun, at);

  return {
    at,
    zone: config.zone,
    localDate: dateKey,
    weekday: parts.weekday,
    weekdayName: WEEKDAY_NAMES[parts.weekday] ?? '',
    weekOfTerm: term.week,
    termPhase: term.phase,
    termPhaseName: TERM_PHASE_NAMES[term.phase],
    dayPhase: phase,
    dayPhaseName: DAY_PHASE_NAMES[phase],
    sun: sun
      ? {
          sunrise: sun.sunrise,
          sunset: sun.sunset,
          daylightMinutes: Math.round((sun.sunset - sun.sunrise) / 60000),
          isDay: at >= sun.sunrise && at < sun.sunset,
        }
      : null,
    weather: weather ? { ...weather, stale: at - weather.observedAt > WEATHER_STALE_MS } : null,
    holiday: holidayOn(config, dateKey),
    place: config.place.name,
    atSchool: receipt?.place ? receipt.place === 'school' : null,
    eventsToday: input.eventsToday,
    openVenues: openVenuesAt(config, parts),
    nextTurn: nextTurn(config, dateKey, at),
  };
}

/**
 * 此刻开着门的设施。一天里每一段窗口都算；跨零点（关门钟点早于开门）的那段
 * 算「从开门那一刻起到今天结束都开着」，不替明天凌晨背书——只确定当天。
 */
function openVenuesAt(config: WorldConfig, parts: { hour: number; minute: number; weekday: number }): string[] {
  const now = parts.hour * 60 + parts.minute;
  const open: string[] = [];
  for (const venue of config.venues) {
    if (venue.weekday !== undefined && venue.weekday !== parts.weekday) continue;
    if (isOpenAt(venue, now)) open.push(venue.name);
  }
  return open;
}

/** 下一个转折点：下一节上课、下一顿饭、设施开门或关门、熄灯，挑最近的 */
function nextTurn(config: WorldConfig, dateKey: string, at: Ms): Snapshot['nextTurn'] {
  const candidates: Array<{ at: Ms; label: string }> = [];
  const parts = localParts(at, config.zone);
  for (const entry of config.timetable) {
    if (entry.weekday !== parts.weekday) continue;
    candidates.push({ at: localTimeOn(dateKey, entry.start, config.zone), label: `${entry.name}开始` });
  }
  for (const meal of config.meals) {
    candidates.push({ at: localTimeOn(dateKey, meal.start, config.zone), label: `${meal.name}时间` });
  }
  for (const venue of config.venues) {
    if (venue.weekday !== undefined && venue.weekday !== parts.weekday) continue;
    // 每一段的开门和关门都是转折点：中午那会儿关门，下一件定死的事就是它
    for (const window of venueWindows(venue)) {
      if (window.open !== undefined) {
        candidates.push({ at: localTimeOn(dateKey, window.open, config.zone), label: `${venue.name}开门` });
      }
      if (window.close !== undefined && !crossesMidnight(window)) {
        candidates.push({ at: localTimeOn(dateKey, window.close, config.zone), label: `${venue.name}关门` });
      }
    }
  }
  if (config.lightsOut) {
    candidates.push({ at: localTimeOn(dateKey, config.lightsOut, config.zone), label: '熄灯' });
  }
  const after = candidates.filter((c) => c.at > at).sort((a, b) => a.at - b.at);
  const first = after[0];
  if (!first) return null;
  // 落到下一天也不越界：只返回当天之内、或者刚过零点的那一次
  if (first.at >= startOfLocalKey(dateKey, config.zone) + 86400000) return null;
  return first;
}
