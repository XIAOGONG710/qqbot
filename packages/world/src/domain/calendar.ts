/** 学期与节假日：算第几周、处在什么阶段。 */
import type { TermPhase, WorldConfig } from './types.ts';
import { daysBetweenKeys } from './time.ts';

export interface TermInfo {
  week: number | null;
  phase: TermPhase;
}

export function termInfo(config: WorldConfig, dateKey: string): TermInfo {
  const { start, end, examStart, examEnd } = config.term;
  if (daysBetweenKeys(start, dateKey) < 0) return { week: null, phase: 'preTerm' };
  if (daysBetweenKeys(end, dateKey) > 0) return { week: null, phase: 'vacation' };
  if (examStart && examEnd) {
    const afterExamStart = daysBetweenKeys(examStart, dateKey) >= 0;
    const beforeExamEnd = daysBetweenKeys(examEnd, dateKey) <= 0;
    if (afterExamStart && beforeExamEnd) {
      return { week: Math.floor(daysBetweenKeys(start, dateKey) / 7) + 1, phase: 'exam' };
    }
  }
  return { week: Math.floor(daysBetweenKeys(start, dateKey) / 7) + 1, phase: 'term' };
}

export function holidayOn(config: WorldConfig, dateKey: string): string | null {
  const hit = config.holidays.find((h) => h.date === dateKey);
  return hit ? hit.name : null;
}
