/**
 * 设施的窗口：一天可以开好几段。规则和快照都从这里取，免得两处各算一遍算出两个答案。
 */
import type { Venue, VenueWindow } from './types.ts';

/** 本地时刻 HH:MM → 当天第几分钟 */
export function minuteOfDay(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
}

/** 开门关门都写了、而且关门钟点早于开门，就是开到第二天凌晨 */
export function crossesMidnight(window: VenueWindow): boolean {
  return window.open !== undefined && window.close !== undefined && window.close <= window.open;
}

/**
 * 一天里的所有窗口。写了 windows 就用 windows，否则把 open/close 当一段。
 * 只有 close 没 open：开到那一刻为止（比如只在晚上关门的阅览室）；
 * 只有 open 没 close：从那一刻开到当天结束，不替明天背书。
 */
export function venueWindows(venue: Venue): VenueWindow[] {
  if (venue.windows?.length) return venue.windows;
  if (venue.open || venue.close) return [{ ...(venue.open ? { open: venue.open } : {}), ...(venue.close ? { close: venue.close } : {}) }];
  return [];
}

/** 此刻这个设施开着没有。跨零点的那一段算「开到今天结束」。 */
export function isOpenAt(venue: Venue, minute: number): boolean {
  for (const window of venueWindows(venue)) {
    const from = window.open !== undefined ? minuteOfDay(window.open) : 0;
    const to = window.close !== undefined ? minuteOfDay(window.close) : 24 * 60;
    if (crossesMidnight(window)) {
      if (minute >= from) return true;
    } else if (minute >= from && minute < to) {
      return true;
    }
  }
  return false;
}
