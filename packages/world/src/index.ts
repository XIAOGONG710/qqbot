/**
 * 世界模块：只随时间和外部条件变的那部分现实。
 * 它不知道她在做什么，只给条件和事件；谁要用谁拉。
 */
export { World, HORIZON_MS } from './api/world.ts';
export type { AdvanceResult, LogOptions, WorldOptions } from './api/world.ts';
export { buildSnapshot, WEATHER_STALE_MS } from './domain/snapshot.ts';
export { buildDayEvents, RULES } from './domain/rules.ts';
export type { BuiltEvent, EventDraft, Rule, RuleContext } from './domain/rules.ts';
export { sunTimes } from './domain/solar.ts';
export { termInfo, holidayOn } from './domain/calendar.ts';
export { dayPhaseOf } from './domain/dayphase.ts';
export { openMeteoSource, conditionOf } from './intake/weather.ts';
export { staticWeather } from './intake/types.ts';
export type { WeatherSource } from './intake/types.ts';
export { fileJournal, memoryJournal } from './store/journal.ts';
export type { Journal } from './store/journal.ts';
export * from './domain/types.ts';
