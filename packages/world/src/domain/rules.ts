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
  /** 世界自己编的氛围（随机池里抽的），不是从任何数据源来的 */
  generated?: true;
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
  /**
   * 只许是氛围。三份独立论证（正方/反方/裁决）收敛到同一条线：
   * 会被追问「真的吗」的事实不许编——她说要去取快递、要回个电话，
   * 世界就是在骗她；而「楼下好像有人唱歌」没人会去查。
   */
  nature: 'atmosphere';
  text: string;
  place?: string;
  p: number;
  from: string;
  to: string;
  weekdays?: number[];
  /** 当天基调命中时，权重乘这个数；不写就是 1 */
  mood?: Partial<Record<Flavor, number>>;
}

/**
 * 随机事件的池子：全是「看得见、听得见、不用她做任何事」的氛围。
 * 快递、未接来电、停水、同学来找——这些原来也在池子里，现在全删了：
 * 它们指向具体的人、物、后果，一旦说出口就要求她去核对，编错了是实打实的伤害。
 */
const RANDOM_POOL: RandomItem[] = [
  { id: 'cat-missing', nature: 'atmosphere', text: '楼下没见到土豆', place: '楼下', p: 0.35, from: '19:00', to: '21:00' },
  { id: 'cat-there', nature: 'atmosphere', text: '土豆蹲在楼门口晒太阳', place: '楼下', p: 0.3, from: '10:00', to: '16:00' },
  { id: 'roommate-noise', nature: 'atmosphere', text: '室友半夜还在收拾东西', place: '宿舍', p: 0.35, from: '23:00', to: '23:59' },
  { id: 'roommate-snore', nature: 'atmosphere', text: '室友打呼，声音还不小', place: '宿舍', p: 0.35, from: '23:00', to: '23:59' },
  {
    id: 'hot-water',
    nature: 'atmosphere',
    text: '澡堂热水好像不太稳',
    place: '澡堂',
    p: 0.25,
    from: '19:00',
    to: '22:00',
    mood: { damp: 1.6 },
  },
  {
    id: 'laundry-running',
    nature: 'atmosphere',
    text: '洗衣房的机器还在转',
    place: '洗衣房',
    p: 0.3,
    from: '20:00',
    to: '22:00',
    mood: { damp: 1.8, dry: 0.4 },
  },
  {
    id: 'singing-downstairs',
    nature: 'atmosphere',
    text: '楼下好像有人唱歌，跑调还挺大声',
    place: '楼下',
    p: 0.25,
    from: '21:00',
    to: '23:00',
    mood: { noisy: 2.2, quiet: 0.2 },
  },
  {
    id: 'night-stall',
    nature: 'atmosphere',
    text: '楼下飘着夜宵的味儿',
    place: '楼下',
    p: 0.35,
    from: '21:00',
    to: '23:30',
    mood: { noisy: 1.4 },
  },
  { id: 'streetlight', nature: 'atmosphere', text: '楼下那盏路灯好像坏了', place: '楼下', p: 0.15, from: '18:00', to: '23:00' },
  {
    id: 'windy-window',
    nature: 'atmosphere',
    text: '风把窗外的树吹得很响',
    place: '宿舍',
    p: 0.3,
    from: '07:00',
    to: '23:00',
    mood: { damp: 1.5, dry: 0.6 },
  },
  {
    id: 'neighbor-football',
    nature: 'atmosphere',
    text: '隔壁在看球，喊声一阵一阵的',
    place: '宿舍',
    p: 0.3,
    from: '19:00',
    to: '23:00',
    mood: { noisy: 1.8, quiet: 0.3 },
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
    // 法定节假日当天学校不上课：国务院的放假安排是事先公布、当天就成立的事实，
    // 不是「替明天排期」，所以可以进事件流（取证见 .tmp/world-b10/01/intake-design.md）。
    // 注意：调休补班得靠数据侧把那个日子标成上课日（holiday 留空 + timetable 里排课），
    // 代码不许拿 weekday 猜——猜错就是当着人面说她去上课，而她根本没去。
    if (ctx.holiday) return [];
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

/**
 * 熄灯是学校的钟，不是她的作息：到点整栋楼一起黑。
 * 原来它只活在 `nextTurn` 的候选里，事件流里没有它，晚上十点以后世界就一片空白。
 */
const lightsOutRule: Rule = {
  id: 'lights-out',
  kind: 'school',
  certainty: 'certain',
  novelty: 0,
  produce(ctx) {
    const at = ctx.config.lightsOut;
    if (!at) return [];
    return [{ at: localTimeOn(ctx.dateKey, at, ctx.config.zone), text: '熄灯', place: '宿舍' }];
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

/** 一天最多出一条氛围：闲事说一条是她一天里的小意外，说两条就是在给她布置背景 */
const MAX_RANDOM_PER_DAY = 1;

/** 一天的随机抽取：同一份种子永远抽出同一批 */
function drawDay(config: WorldConfig, dateKey: string, weekday: number): RandomItem[] {
  const flavor = flavorOf(config, dateKey);
  const r = rng(hashSeed(config.seedSalt, dateKey, 'random'));
  const cap = Math.min(config.random.maxDrawsPerDay, MAX_RANDOM_PER_DAY);
  const candidates = RANDOM_POOL.filter(
    (item) =>
      (!item.weekdays || item.weekdays.includes(weekday)) && itemAvailable(config, item.id, dateKey),
  ).map((item) => ({ item, weight: item.p * (item.mood?.[flavor] ?? 1) }));
  return weightedDraw(candidates, cap, r);
}

const randomRule: Rule = {
  id: 'random',
  kind: 'external',
  certainty: 'random',
  novelty: 0.3,
  produce(ctx) {
    if (!ctx.config.random.enabled) return [];
    // 昨天真出现过的不连着来：连着两天都是「土豆晒太阳」是最假的那种世界
    const picked = drawDay(ctx.config, ctx.dateKey, ctx.weekday);
    const r = rng(hashSeed(ctx.config.seedSalt, ctx.dateKey, 'random-time'));
    return picked.map((item) => ({
      at: localTimeOn(ctx.dateKey, minuteIn(r, item.from, item.to), ctx.config.zone),
      text: item.text,
      ...(item.place ? { place: item.place } : {}),
      probability: item.p,
      // 打上标记：宿主拿到的每一条都能分清「这是世界算出来的，还是世界编的」
      generated: true,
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
  lightsOutRule,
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
  /** 世界自己编出来的（只有氛围类随机事件带这个标记），宿主得能把它和算出来的分开 */
  generated?: true;
  seed: string;
  novelty: number;
}

/** 一天的密度上限：防爆，不是目标值。只数「值得说的事」，骨架不占名额 */
const DENSITY = { certain: 10, probable: 3, random: 2, total: 8 };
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
        id: `${ctx.dateKey}|${rule.id}|${draft.at}|${eventDiscriminator(draft)}`,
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
        ...(draft.generated ? { generated: true } : {}),
        seed: `${config.seedSalt}|${ctx.dateKey}|${rule.id}`,
        novelty: draft.novelty ?? rule.novelty,
      });
    }
  }
  return capDensity(all);
}

/** 事件 id 的第三位判别：同一条规则在同一分钟产出两条内容不同的事件时（两个设施同时关门），
 *  只靠 dateKey|rule|at 会撞成同一个 id——撞了以后 markSeen 标一条等于标两条，
 *  MUTEX 互斥裁剪也因为 `e.id !== keep.id` 不成立而失效（取证见 .tmp/world-b10/06/findings.md 第 2 项）。
 *  取内容哈希而不是取全文：id 要写进账本，长度得控住；文本改了本来就是另一件事。 */
function eventDiscriminator(draft: { text: string; place?: string; people?: string[] }): string {
  return hashSeed(draft.text, draft.place ?? '', draft.people?.join(',') ?? '').toString(36);
}

function capDensity(events: BuiltEvent[]): BuiltEvent[] {  const sorted = [...events].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));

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
    // 课表、开饭、熄灯这些是骨架：它们撑起一天的形状，但不该跟「今天有点新鲜事」抢名额，
    // 也不该被裁掉——裁掉「熄灯」会让晚上十点以后的世界直接空掉。
    const skeleton = e.novelty === 0;
    if (!skeleton) {
      if (count[e.certainty] >= DENSITY[e.certainty]) continue;
      if (kept.filter((k) => k.novelty > 0).length >= DENSITY.total) continue;
    }
    const near = kept.find((k) => k.kind === e.kind && k.text === e.text && Math.abs(k.at - e.at) <= DEDUP_MS);
    if (near) continue;
    kept.push(e);
    if (!skeleton) count[e.certainty] += 1;
  }
  return kept;
}
