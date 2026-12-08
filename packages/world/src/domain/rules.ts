/** 规则：从「一天的条件」推出一批待发生的事件。全是纯函数，输入相同输出就相同。 */
import type {
  Certainty,
  EventKind,
  Ms,
  SunTimes,
  TermPhase,
  WeatherObs,
  WorldConfig,
} from './types.ts';
import { localTimeOn } from './time.ts';
import { hashSeed, minuteIn, rng } from './seed.ts';

export interface RuleContext {
  config: WorldConfig;
  /** 本地日期 YYYY-MM-DD */
  dateKey: string;
  weekday: number;
  sun: SunTimes | null;
  weather: WeatherObs | null;
  term: { week: number | null; phase: TermPhase };
  holiday: string | null;
}

export interface EventDraft {
  at: Ms;
  text: string;
  place?: string;
  people?: string[];
  probability?: number;
}

export interface Rule {
  id: string;
  kind: EventKind;
  certainty: Certainty;
  produce(ctx: RuleContext): EventDraft[];
}

interface RandomItem {
  id: string;
  text: string;
  place?: string;
  people?: string[];
  p: number;
  from: string;
  to: string;
  weekdays?: number[];
}

/** 随机事件的池子：概率和时间窗都写死，种子决定今天抽不抽得到 */
const RANDOM_POOL: RandomItem[] = [
  { id: 'cat-missing', text: '楼下没见到土豆', place: '楼下', p: 0.35, from: '19:00', to: '21:00' },
  { id: 'parcel', text: '快递到了，放在快递柜', place: '快递柜', p: 0.5, from: '12:00', to: '18:00' },
  { id: 'roommate-noise', text: '室友半夜还在收拾东西', place: '宿舍', p: 0.45, from: '23:00', to: '23:59' },
  { id: 'hot-water', text: '澡堂热水不太稳', place: '澡堂', p: 0.25, from: '19:00', to: '22:00' },
  {
    id: 'mom-call',
    text: '妈打电话来问这周回不回家',
    place: '宿舍',
    people: ['妈妈'],
    p: 0.3,
    from: '19:00',
    to: '21:30',
    weekdays: [0, 5, 6],
  },
  { id: 'classmate-ball', text: '有人喊去打球', place: '操场', p: 0.3, from: '15:00', to: '17:00' },
];

const timetableRule: Rule = {
  id: 'timetable',
  kind: 'school',
  certainty: 'certain',
  produce(ctx) {
    if (ctx.term.phase === 'vacation') return [];
    return ctx.config.timetable
      .filter((entry) => entry.weekday === ctx.weekday)
      .map((entry) => ({
        at: localTimeOn(ctx.dateKey, entry.start, ctx.config.zone),
        text: `上课：${entry.name}`,
        ...(entry.place ? { place: entry.place } : {}),
      }));
  },
};

const mealRule: Rule = {
  id: 'meal',
  kind: 'meal',
  certainty: 'certain',
  produce(ctx) {
    return ctx.config.meals.map((meal) => ({
      at: localTimeOn(ctx.dateKey, meal.start, ctx.config.zone),
      text: `开饭：${meal.name}`,
      ...(meal.place ? { place: meal.place } : {}),
    }));
  },
};

const routineRule: Rule = {
  id: 'routine',
  kind: 'routine',
  certainty: 'certain',
  produce(ctx) {
    return ctx.config.routines
      .filter((r) => r.weekday === undefined || r.weekday === ctx.weekday)
      .map((r) => ({
        at: localTimeOn(ctx.dateKey, r.at, ctx.config.zone),
        text: r.name,
        ...(r.place ? { place: r.place } : {}),
      }));
  },
};

const rainRule: Rule = {
  id: 'rain',
  kind: 'external',
  certainty: 'probable',
  produce(ctx) {
    if (!ctx.weather || ctx.weather.precipProb < 60) return [];
    return [
      {
        at: localTimeOn(ctx.dateKey, '16:00', ctx.config.zone),
        text: `预报有雨，${Math.round(ctx.weather.precipProb)}%`,
        probability: ctx.weather.precipProb / 100,
      },
    ];
  },
};

const randomRule: Rule = {
  id: 'random',
  kind: 'external',
  certainty: 'random',
  produce(ctx) {
    if (!ctx.config.random.enabled) return [];
    const seed = hashSeed(ctx.config.seedSalt, ctx.dateKey, 'random');
    const r = rng(seed);
    const out: EventDraft[] = [];
    for (const item of RANDOM_POOL) {
      if (item.weekdays && !item.weekdays.includes(ctx.weekday)) continue;
      if (r() >= item.p) continue;
      out.push({
        at: localTimeOn(ctx.dateKey, minuteIn(r, item.from, item.to), ctx.config.zone),
        text: item.text,
        ...(item.place ? { place: item.place } : {}),
        ...(item.people ? { people: item.people } : {}),
        probability: item.p,
      });
      if (out.length >= ctx.config.random.maxDrawsPerDay) break;
    }
    return out;
  },
};

export const RULES: Rule[] = [timetableRule, mealRule, routineRule, rainRule, randomRule];

export interface BuiltEvent {
  id: string;
  at: Ms;
  kind: EventKind;
  certainty: Certainty;
  rule: string;
  text: string;
  place?: string;
  people?: string[];
  probability?: number;
  seed: string;
}

/** 一天的候选事件，按时刻排序；id 只由世界、日期、规则和时刻决定 */
export function buildDayEvents(config: WorldConfig, ctx: RuleContext): BuiltEvent[] {
  const out: BuiltEvent[] = [];
  for (const rule of RULES) {
    for (const draft of rule.produce(ctx)) {
      out.push({
        id: `${ctx.dateKey}|${rule.id}|${draft.at}`,
        at: draft.at,
        kind: rule.kind,
        certainty: rule.certainty,
        rule: rule.id,
        text: draft.text,
        ...(draft.place ? { place: draft.place } : {}),
        ...(draft.people ? { people: draft.people } : {}),
        ...(draft.probability !== undefined ? { probability: draft.probability } : {}),
        seed: `${config.seedSalt}|${ctx.dateKey}|${rule.id}`,
      });
    }
  }
  return out.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
}
