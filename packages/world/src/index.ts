/**
 * 世界模块：只随时间和外部条件变的那部分现实。
 * 它不知道她在做什么，只给条件和事件；谁要用谁拉。
 */
export { World } from './api/world.ts';
export type { AdvanceResult, LogOptions, PastRecap, WorldOptions } from './api/world.ts';
export {
  DELIVERY_WINDOW_MS,
  OFFERED_TTL_MS,
  RECEIPT_TTL_MS,
  isKnowable,
  salienceOf,
  selectCandidates,
  weatherIsStale,
} from './api/deliver.ts';
export type { Candidate, CandidateList, SelectInput } from './api/deliver.ts';
export { buildSnapshot, WEATHER_STALE_MS } from './domain/snapshot.ts';
export {
  ask,
  unknown,
  answerClock,
  answerWeather,
  answerCalendar,
  answerSun,
  answerTurn,
  answerRain,
  answerOpen,
  answerDay,
  answerPast,
} from './api/answers.ts';
export type { Answer, AnswerKind, AnswerReason, AskWhat, AskOptions } from './api/answers.ts';
export * from './domain/words.ts';
export { buildDayEvents, RULES, flavorOf } from './domain/rules.ts';
export type { BuiltEvent, EventDraft, Flavor, Rule, RuleContext } from './domain/rules.ts';
export { sunTimes } from './domain/solar.ts';
export { termInfo, holidayOn } from './domain/calendar.ts';
export { dayPhaseOf } from './domain/dayphase.ts';
export { openMeteoSource, conditionOf } from './intake/weather.ts';
export { staticWeather } from './intake/types.ts';
export type { WeatherSource } from './intake/types.ts';
export { fileJournal, memoryJournal } from './store/journal.ts';
export type { Journal } from './store/journal.ts';
export * from './domain/types.ts';
