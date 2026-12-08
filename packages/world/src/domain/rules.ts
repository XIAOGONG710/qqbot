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
import { daysBetweenKeys, localTimeOn } from './time.ts';
import { hashSeed, minuteIn, rng } from './seed.ts';
import { aqiWord, chanceWord, precipWord, tempBand } from './words.ts';
import { crossesMidnight, venueWindows } from './venues.ts';

export interface RuleContext {
  config: WorldConfig;
  /** 本地日期 YYYY-MM-DD */
  dateKey: string;
  weekday: number;
  sun: SunTimes | null;
  weather: WeatherObs | null;
  /** 这一天之前最后一次观测，用来看升降温 */
  prevWeather: WeatherObs | null;
  term: { week: number | null; phase: TermPhase };
  holiday: string | null;
}

export interface EventDraft {
  at: Ms;
  text: string;
  place?: string;
  people?: string[];
  probability?: number;
  /** 有头有尾的事：什么时候结束；不知道就不写 */
  until?: Ms;
  /** 有头有尾的事：什么时候开始（关门那条用） */
  start?: Ms;
  /** 不写就取规则的 novelty */
  novelty?: number;
}

export interface Rule {
  id: string;
  kind: EventKind;
  certainty: Certainty;
  /**
   * 这条规则的产出跟「平常」比有多少新意，0–1。
   * 它不是在判断听的人想不想听，是在描述这件事本身离常规有多远：
   * 课表、开饭、熄灯每天都在，0；骤冷骤热、临放假是少数几天才有，0.6。
   */
  novelty: number;
  produce(ctx: RuleContext): EventDraft[];
}

/** 一天的基调：从种子里抽一个，只用来给随机事件加权，不当事实用 */
export type Flavor = 'damp' | 'dry' | 'noisy' | 'quiet';

const FLAVORS: Flavor[] = ['damp', 'dry', 'noisy', 'quiet'];

export function flavorOf(config: WorldConfig, dateKey: string): Flavor {
  const r = rng(hashSeed(config.seedSalt, dateKey, 'flavor'));
  return FLAVORS[Math.floor(r() * FLAVORS.length)] ?? 'quiet';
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
  /** 当天基调命中时，权重乘这个数；不写就是 1 */
  mood?: Partial<Record<Flavor, number>>;
}

/**
 * 随机事件的池子：概率、时间窗、周几、和哪种基调更配，都写死在这里。
 * 权重不是等概率——土豆这种无用的日常该常见，妈打电话一周一次才像真的。
 */
const RANDOM_POOL: RandomItem[] = [
  { id: 'cat-missing', text: '楼下没见到土豆', place: '楼下', p: 0.35, from: '19:00', to: '21:00' },
  { id: 'cat-there', text: '土豆蹲在楼门口晒太阳', place: '楼下', p: 0.3, from: '10:00', to: '16:00' },
  { id: 'parcel', text: '快递到了，放在快递柜', place: '快递柜', p: 0.5, from: '12:00', to: '18:00' },
  { id: 'roommate-noise', text: '室友半夜还在收拾东西', place: '宿舍', p: 0.45, from: '23:00', to: '23:59' },
  { id: 'roommate-snore', text: '室友打呼，声音还不小', place: '宿舍', p: 0.4, from: '23:00', to: '23:59' },
  {
    id: 'hot-water',
    text: '澡堂热水不太稳',
    place: '澡堂',
    p: 0.25,
    from: '19:00',
    to: '22:00',
    mood: { damp: 1.6 },
  },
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
  {
    id: 'classmate-notes',
    text: '同学来问上周的笔记',
    place: '宿舍',
    p: 0.3,
    from: '14:00',
    to: '21:00',
    weekdays: [1, 2, 3, 4, 5],
  },
  {
    id: 'laundry-queue',
    text: '洗衣房排着队',
    place: '洗衣房',
    p: 0.3,
    from: '20:00',
    to: '22:00',
    mood: { damp: 1.8, dry: 0.4 },
  },
  {
    id: 'singing-downstairs',
    text: '楼下有人唱歌，跑调还挺大声',
    place: '楼下',
    p: 0.25,
    from: '21:00',
    to: '23:00',
    mood: { noisy: 2.2, quiet: 0.2 },
  },
  {
    id: 'night-stall',
    text: '楼下夜宵摊开了，闻着挺香',
    place: '楼下',
    p: 0.35,
    from: '21:00',
    to: '23:30',
    mood: { noisy: 1.4 },
  },
  {
    id: 'water-off',
    text: '宿舍楼临时停水',
    place: '宿舍',
    p: 0.08,
    from: '08:00',
    to: '22:00',
    mood: { dry: 1.5 },
  },
  { id: 'streetlight', text: '楼下那盏路灯坏了', place: '楼下', p: 0.15, from: '18:00', to: '23:00' },
  {
    id: 'group-notice',
    text: '班级群里在发通知，让看消息',
    place: '宿舍',
    p: 0.35,
    from: '12:00',
    to: '22:00',
    mood: { quiet: 1.3 },
  },
];

/** 加权抽签，不重复；权重 = 概率 × 当天基调的倍数 */
function weightedDraw(items: Array<{ item: RandomItem; weight: number }>, count: number, r: () => number): RandomItem[] {
  const pool = items.filter((x) => x.weight > 0);
  const out: RandomItem[] = [];
  while (out.length < count && pool.length > 0) {
    const total = pool.reduce((sum, x) => sum + x.weight, 0);
    let cut = r() * total;
    let idx = 0;
    for (; idx < pool.length - 1; idx += 1) {
      cut -= pool[idx]?.weight ?? 0;
      if (cut <= 0) break;
    }
    const picked = pool[idx];
    if (!picked) break;
    out.push(picked.item);
    pool.splice(idx, 1);
  }
  return out;
}

const timetableRule: Rule = {
  id: 'timetable',
  kind: 'school',
  certainty: 'certain',
  novelty: 0,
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
  novelty: 0,
  produce(ctx) {
    return ctx.config.meals.map((meal) => ({
      at: localTimeOn(ctx.dateKey, meal.start, ctx.config.zone),
      // 开饭这一段有头有尾，答「还开着吗」要用它，不是靠猜
      until: localTimeOn(ctx.dateKey, meal.end, ctx.config.zone),
      text: `开饭：${meal.name}`,
      ...(meal.place ? { place: meal.place } : {}),
    }));
  },
};

const venueRule: Rule = {
  id: 'venue',
  kind: 'venue',
  certainty: 'certain',
  novelty: 0,
  produce(ctx) {
    const out: EventDraft[] = [];
    for (const venue of ctx.config.venues) {
      if (venue.weekday !== undefined && venue.weekday !== ctx.weekday) continue;
      const place = venue.place ?? venue.name;
      // 一天的每一段都是一头一尾：开门那条带上「到几点关」，关门那条带上「从几点开」。
      // 跨零点（关门钟点早于开门）只在今天报开门，关门落在明天凌晨，今天不管。
      for (const window of venueWindows(venue)) {
        const crossMidnight = crossesMidnight(window);
        const opens = window.open !== undefined ? localTimeOn(ctx.dateKey, window.open, ctx.config.zone) : undefined;
        const closes = window.close !== undefined ? localTimeOn(ctx.dateKey, window.close, ctx.config.zone) : undefined;
        if (opens !== undefined) {
          out.push({
            at: opens,
            ...(closes !== undefined && !crossMidnight ? { until: closes } : {}),
            text: `${venue.name}开门了`,
            place,
          });
        }
        if (closes !== undefined && !crossMidnight) {
          out.push({
            at: closes,
            ...(opens !== undefined ? { start: opens } : {}),
            text: `${venue.name}关门了`,
            place,
          });
        }
      }
    }
    return out;
  },
};

const holidayRule: Rule = {
  id: 'holiday',
  kind: 'external',
  certainty: 'certain',
  novelty: 0.6,
  produce(ctx) {
    if (!ctx.holiday) return [];
    return [{ at: localTimeOn(ctx.dateKey, '08:00', ctx.config.zone), text: `今天是${ctx.holiday}` }];
  },
};

const rainRule: Rule = {
  id: 'rain',
  kind: 'external',
  certainty: 'probable',
  novelty: 0.5,
  produce(ctx) {
    if (!ctx.weather || ctx.weather.precipProb < 60) return [];
    const amount = precipWord(ctx.weather.precipMm);
    return [
      {
        at: localTimeOn(ctx.dateKey, '16:00', ctx.config.zone),
        text: `预报${amount ? `有${amount}` : '有雨'}，${chanceWord(ctx.weather.precipProb / 100)}`,
        probability: ctx.weather.precipProb / 100,
      },
    ];
  },
};

const snowRule: Rule = {
  id: 'snow',
  kind: 'external',
  certainty: 'probable',
  novelty: 0.5,
  produce(ctx) {
    const code = ctx.weather?.code;
    if (!ctx.weather || code === undefined || ![71, 73, 75, 77, 85, 86].includes(code)) return [];
    if (ctx.weather.precipProb < 55) return [];
    return [
      {
        at: localTimeOn(ctx.dateKey, '15:30', ctx.config.zone),
        text: `预报有雪，${chanceWord(ctx.weather.precipProb / 100)}`,
        probability: ctx.weather.precipProb / 100,
      },
    ];
  },
};

const standRule: Rule = {
  id: 'stand',
  kind: 'external',
  certainty: 'certain',
  novelty: 0.6,
  produce(ctx) {
    const day = ctx.weather?.day;
    if (!day) return [];
    const out: EventDraft[] = [];
    const endsAt = localTimeOn(ctx.dateKey, '23:59', ctx.config.zone);
    // 「一整天没上过零度」这种持续状态，原来根本不算事件——它没有「发生」的那一刻，
    // 却正是她一天里最实在的感受。放在晚上八点说，用它自己的结尾收口。
    if (day.feelsMaxC !== null && day.feelsMaxC <= 0) {
      out.push({ at: localTimeOn(ctx.dateKey, '20:00', ctx.config.zone), until: endsAt, text: '今天一整天都没上过零度' });
    } else if (day.feelsMinC !== null && day.feelsMinC >= 29) {
      out.push({ at: localTimeOn(ctx.dateKey, '20:00', ctx.config.zone), until: endsAt, text: '今天一整天都没凉下来过' });
    }
    if (day.precipHours !== null && day.precipHours >= 6) {
      out.push({
        at: localTimeOn(ctx.dateKey, '21:00', ctx.config.zone),
        until: endsAt,
        text: `断断续续下了 ${day.precipHours} 个小时`,
      });
    }
    return out;
  },
};

const swingRule: Rule = {
  id: 'swing',
  kind: 'external',
  certainty: 'certain',
  novelty: 0.6,
  produce(ctx) {
    const now = ctx.weather;
    const prev = ctx.prevWeather;
    if (!now || !prev) return [];
    const delta = Math.round(now.tempC - prev.tempC);
    // 两个判据取其一就够：体感跨了一个档，或者一天里差了四度以上。
    // 原来死守六度，导致「今天比昨天冷五度」这种明摆着的变化一句不说。
    const crossedBand = tempBand(prev.tempC) !== tempBand(now.tempC);
    if (!crossedBand && Math.abs(delta) < 4) return [];
    const word = delta < 0 ? `比前一天冷了 ${Math.abs(delta)} 度` : `比前一天暖了 ${delta} 度`;
    return [{ at: localTimeOn(ctx.dateKey, '07:30', ctx.config.zone), text: word }];
  },
};

const airRule: Rule = {
  id: 'air',
  kind: 'external',
  certainty: 'probable',
  novelty: 0.4,
  produce(ctx) {
    const aqi = ctx.weather?.aqi ?? null;
    if (aqi === null || aqi < 150) return [];
    const word = aqiWord(aqi);
    return [
      {
        at: localTimeOn(ctx.dateKey, '09:00', ctx.config.zone),
        text: `${word ?? '空气差'}，外面看着灰蒙蒙的`,
        probability: Math.min(1, (aqi - 100) / 200),
      },
    ];
  },
};

const termEndRule: Rule = {
  id: 'termEnd',
  kind: 'school',
  certainty: 'certain',
  novelty: 0.6,
  produce(ctx) {
    if (ctx.term.phase === 'vacation') return [];
    const end = ctx.config.term.end;
    const days = Math.round((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${ctx.dateKey}T00:00:00Z`)) / 86400000);
    if (days < 0 || days > 3) return [];
    return [
      {
        at: localTimeOn(ctx.dateKey, '09:00', ctx.config.zone),
        text: days === 0 ? '今天是学期最后一天' : `还有 ${days} 天就放假了`,
      },
    ];
  },
};

/** 每件事有固定冷却：二到四天里才轮到一天，所以不会连着两天都来 */
function itemAvailable(config: WorldConfig, itemId: string, dateKey: string): boolean {
  const slot = hashSeed(config.seedSalt, 'slot', itemId) % 997;
  const every = 2 + (slot % 3);
  const day = daysBetweenKeys('1970-01-01', dateKey);
  return (day + slot) % every === 0;
}

/** 一天的随机抽取：同一份种子永远抽出同一批 */
function drawDay(config: WorldConfig, dateKey: string, weekday: number): RandomItem[] {
  const flavor = flavorOf(config, dateKey);
  const r = rng(hashSeed(config.seedSalt, dateKey, 'random'));
  const candidates = RANDOM_POOL.filter(
    (item) =>
      (!item.weekdays || item.weekdays.includes(weekday)) && itemAvailable(config, item.id, dateKey),
  ).map((item) => ({ item, weight: item.p * (item.mood?.[flavor] ?? 1) }));
  return weightedDraw(candidates, config.random.maxDrawsPerDay, r);
}

const randomRule: Rule = {
  id: 'random',
  kind: 'external',
  certainty: 'random',
  novelty: 0.3,
  produce(ctx) {
    if (!ctx.config.random.enabled) return [];
    // 昨天真出现过的不连着来：连着两天都是「快递到了」是最假的那种世界
    const picked = drawDay(ctx.config, ctx.dateKey, ctx.weekday);
    const r = rng(hashSeed(ctx.config.seedSalt, ctx.dateKey, 'random-time'));
    return picked.map((item) => ({
      at: localTimeOn(ctx.dateKey, minuteIn(r, item.from, item.to), ctx.config.zone),
      text: item.text,
      ...(item.place ? { place: item.place } : {}),
      ...(item.people ? { people: item.people } : {}),
      probability: item.p,
      // 越少见的事越值得一提
      novelty: Math.round((0.2 + item.p * 0.5) * 100) / 100,
    }));
  },
};

export const RULES: Rule[] = [
  timetableRule,
  mealRule,
  venueRule,
  holidayRule,
  rainRule,
  snowRule,
  swingRule,
  standRule,
  airRule,
  termEndRule,
  randomRule,
];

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
  /** 只对状态类事件有意义：这件事从哪一刻开始（比如「图书馆开着」从开门起） */
  start?: Ms;
  /** 状态类事件的收口：到这一刻就结束了（比如开门到关门、持续到当天结束） */
  until?: Ms;
  seed: string;
  novelty: number;
}

/** 一天的密度上限：防爆，不是目标值 */
const DENSITY = { certain: 10, probable: 3, random: 2, total: 12 };
/** 同一天互斥的规则，只留概率高的那条 */
const MUTEX: string[][] = [['rain', 'snow']];
/** 十分钟内同文案只留一条 */
const DEDUP_MS = 10 * 60000;

/** 一天的候选事件：先按规则生成，再按密度和互斥裁剪，最后按时刻排序 */
export function buildDayEvents(config: WorldConfig, ctx: RuleContext): BuiltEvent[] {
  const all: BuiltEvent[] = [];
  for (const rule of RULES) {
    for (const draft of rule.produce(ctx)) {
      all.push({
        id: `${ctx.dateKey}|${rule.id}|${draft.at}`,
        at: draft.at,
        kind: rule.kind,
        certainty: rule.certainty,
        rule: rule.id,
        text: draft.text,
        ...(draft.place ? { place: draft.place } : {}),
        ...(draft.people ? { people: draft.people } : {}),
        ...(draft.probability !== undefined ? { probability: draft.probability } : {}),
        ...(draft.start !== undefined ? { start: draft.start } : {}),
        ...(draft.until !== undefined ? { until: draft.until } : {}),
        seed: `${config.seedSalt}|${ctx.dateKey}|${rule.id}`,
        novelty: draft.novelty ?? rule.novelty,
      });
    }
  }
  return capDensity(all);
}

function capDensity(events: BuiltEvent[]): BuiltEvent[] {
  const sorted = [...events].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));

  // 互斥：同一天只留一条
  const dropped = new Set<string>();
  for (const group of MUTEX) {
    const hits = sorted.filter((e) => group.includes(e.rule));
    if (hits.length <= 1) continue;
    const keep = hits.reduce((best, e) => ((e.probability ?? 0) > (best.probability ?? 0) ? e : best));
    for (const e of hits) if (e.id !== keep.id) dropped.add(e.id);
  }

  const kept: BuiltEvent[] = [];
  const count = { certain: 0, probable: 0, random: 0 };
  for (const e of sorted) {
    if (dropped.has(e.id)) continue;
    if (count[e.certainty] >= DENSITY[e.certainty]) continue;
    if (kept.length >= DENSITY.total) break;
    const near = kept.find((k) => k.kind === e.kind && k.text === e.text && Math.abs(k.at - e.at) <= DEDUP_MS);
    if (near) continue;
    kept.push(e);
    count[e.certainty] += 1;
  }
  return kept;
}
