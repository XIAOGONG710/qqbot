/** 世界模块的形状定义。domain 层只认这些类型，不碰 IO。 */

export type Ms = number;

export const WEEKDAY_NAMES = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const;

export type DayPhase = 'lateNight' | 'dawn' | 'morning' | 'noon' | 'afternoon' | 'evening' | 'night';

export const DAY_PHASE_NAMES: Record<DayPhase, string> = {
  lateNight: '凌晨',
  dawn: '清晨',
  morning: '上午',
  noon: '中午',
  afternoon: '下午',
  evening: '黄昏',
  night: '夜里',
};

export type TermPhase = 'preTerm' | 'term' | 'exam' | 'vacation';

export const TERM_PHASE_NAMES: Record<TermPhase, string> = {
  preTerm: '还没开学',
  term: '学期中',
  exam: '考试周',
  vacation: '假期',
};

export type EventKind = 'school' | 'meal' | 'venue' | 'external' | 'body';

/** 确定性分三级：到点必发生 / 带概率 / 纯随机（都由种子定，可复现） */
export type Certainty = 'certain' | 'probable' | 'random';

export type EventStatus = 'predicted' | 'fired' | 'seen' | 'vetoed' | 'unobserved';

/**
 * 投递的两级：offered 只挡「同一段上下文里别再说一遍」，四小时后失效；
 * told 是确实说出口了，永久不再说。旧账本里没有 kind 的一律按 told 读。
 */
export type SeenKind = 'offered' | 'told';

export interface SunTimes {
  sunrise: Ms;
  sunset: Ms;
}

export interface WeatherObs {
  observedAt: Ms;
  tempC: number;
  feelsC: number | null;
  /** WMO weather code，原样保留，条件文案由 condition 给 */
  code: number;
  condition: string;
  precipProb: number;
  /** 降水强度，毫米/小时；取不到就是 null，渲染器要能跳过 */
  precipMm: number | null;
  /** 风速，公里/小时；取不到就是 null */
  windKph: number | null;
  humidity: number;
  aqi: number | null;
  /**
   * 这一天的大致走势，由取数时的逐小时预报折成几个数（不是原始二十四条，
   * 原始数据太胖，写进账本会把账本撑爆）。取不到就是 undefined，渲染器要说不知道。
   */
  day?: DayWeather;
}

/** 今天这二十四小时的折子：不写「每小时的细节」，只写能说出人话的那几个数 */
export interface DayWeather {
  tempMinC: number | null;
  tempMaxC: number | null;
  feelsMinC: number | null;
  feelsMaxC: number | null;
  /** 今天下了多少毫米 */
  precipMm: number | null;
  /** 有降水的小时数 */
  precipHours: number | null;
}

export interface TimetableEntry {
  weekday: number;
  /** 本地时刻 HH:MM */
  start: string;
  end: string;
  name: string;
  place?: string;
}

export interface MealWindow {
  name: string;
  start: string;
  end: string;
  place?: string;
}

/**
 * 设施的钟：开门、关门。这不是她的事，是这个场所的作息——
 * 它替所有人定时间，谁都得跟着它。她自己的安排不在这里，那是日程的事。
 */
export interface Venue {
  id: string;
  name: string;
  /** 本地时刻 HH:MM；不写就是这一天不关 */
  close?: string;
  /** 本地时刻 HH:MM；不写就是这一天不开门 */
  open?: string;
  /** 不给就是每天 */
  weekday?: number;
  place?: string;
  /**
   * 一天里开几段：中午休息、下午再开，就用这个写。写了 windows 就不再管 open/close。
   * 每段的 close 早于 open 算「开到第二天凌晨」，当天只报开门，不替明天凌晨说话。
   */
  windows?: VenueWindow[];
}

export interface VenueWindow {
  /** 本地时刻 HH:MM；不写就是从当天零点起 */
  open?: string;
  /** 本地时刻 HH:MM；不写就是开到当天结束 */
  close?: string;
}

export interface Holiday {
  /** 本地日期 YYYY-MM-DD */
  date: string;
  name: string;
}

export interface WorldConfig {
  zone: string;
  /** 事件种子的盐，换掉等于换一个世界 */
  seedSalt: string;
  place: { name: string; label: string; lat: number; lon: number };
  term: { start: string; end: string; examStart?: string; examEnd?: string };
  timetable: TimetableEntry[];
  meals: MealWindow[];
  venues: Venue[];
  holidays: Holiday[];
  lightsOut?: string;
  random: { maxDrawsPerDay: number; enabled: boolean };
}

export interface WorldEvent {
  /** 稳定 id：同一世界、同一天、同一条规则、同一时刻，重放必须一致 */
  id: string;
  at: Ms;
  kind: EventKind;
  certainty: Certainty;
  rule: string;
  text: string;
  place?: string;
  people?: string[];
  probability?: number;
  /**
   * 这件事「开始了」的时刻。和 at 相同的是瞬时事件；
   * 设施开门、开饭这种有头有尾的，at 是开头，until 是结尾。
   */
  start?: Ms;
  /** 这件事结束的时刻。没有就是瞬时，或者不知道什么时候结束——不知道就不写，不许编 */
  until?: Ms;
  /**
   * 世界自己编的氛围（随机池抽出来的），不是从数据源或时刻表算出来的。
   * 宿主看到这个标记，就该知道它不能当事实引用、也不该驱动任何行动。
   */
  generated?: true;
  status: EventStatus;
  seed: string;
  /**
   * 这条事跟「常规」比有多少新意，0–1，由规则自己声明。
   * 0 是课表开饭这类每天都在的事（不是没有价值，是不该当消息说），
   * 值越高越值得主动提。它是世界对自己知识的判断，不是对听者的判断。
   */
  novelty: number;
}

export interface Snapshot {
  at: Ms;
  zone: string;
  /** 本地日期 YYYY-MM-DD */
  localDate: string;
  weekday: number;
  weekdayName: string;
  weekOfTerm: number | null;
  termPhase: TermPhase;
  termPhaseName: string;
  dayPhase: DayPhase;
  dayPhaseName: string;
  sun: { sunrise: Ms; sunset: Ms; daylightMinutes: number; isDay: boolean } | null;
  weather: (WeatherObs & { stale: boolean }) | null;
  holiday: string | null;
  place: string;
  atSchool: boolean | null;
  eventsToday: number;
  /** 此刻开着的设施名。空数组就是都关着，不是不知道 */
  openVenues: string[];
  nextTurn: { at: Ms; label: string } | null;
}

/**
 * 回执：外部告诉世界「她此刻在某处、在做什么、睡没睡」。
 * 世界只拿它校正已发生的事件，不据此推断心情。
 */
export interface Receipt {
  at: Ms;
  place?: string;
  doing?: string;
  asleep?: boolean;
  source?: string;
}

export interface Health {
  lastTick: Ms | null;
  sources: Array<{ name: string; lastAt: Ms | null; stale: boolean }>;
  events: number;
}

/** 账本记录：世界全部状态就是这几类记录的叠加 */
export type JournalRecord =
  | { type: 'tick'; at: Ms }
  | { type: 'observation'; at: Ms; source: string; weather: WeatherObs | null }
  | { type: 'receipt'; at: Ms; receipt: Receipt }
  | { type: 'seen'; at: Ms; ids: string[]; kind?: SeenKind };
