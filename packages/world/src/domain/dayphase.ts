/** 昼夜阶段：有日出日落就按太阳划边，没有就退回钟点。 */
import type { DayPhase, Ms, SunTimes } from './types.ts';
import type { LocalParts } from './time.ts';

const MIN = 60000;

export function dayPhaseOf(parts: LocalParts, sun: SunTimes | null, at: Ms): DayPhase {
  const hour = parts.hour + parts.minute / 60;
  if (sun) {
    if (at < sun.sunrise) return hour < 5 ? 'lateNight' : 'dawn';
    if (at < sun.sunrise + 90 * MIN) return 'dawn';
    if (hour < 11) return 'morning';
    if (hour < 13) return 'noon';
    if (at < sun.sunset - 60 * MIN) return 'afternoon';
    if (at < sun.sunset) return 'evening';
    return 'night';
  }
  if (hour < 5) return 'lateNight';
  if (hour < 8) return 'dawn';
  if (hour < 11) return 'morning';
  if (hour < 13) return 'noon';
  if (hour < 17) return 'afternoon';
  if (hour < 20) return 'evening';
  return 'night';
}
