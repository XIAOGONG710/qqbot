/**
 * 投递：从「窗口里发生过的事」里挑出值得作为消息递出去的候选。
 *
 * 界线上要守住的两条：
 * 1. 世界只给候选，不给名单。说几条、什么时机、怎么措辞，全是宿主的事。
 * 2. 这里只做「她此刻能不能知道」的判断（她在哪、睡没睡、数据新不新），
 *    不做「她听了会怎么想」——那是人格层。
 */
import type { JournalRecord, Ms, Receipt, WeatherObs, WorldConfig, WorldEvent } from '../domain/types.ts';
import { localDateKey } from '../domain/time.ts';

/** 超过这么久的事就不当新闻说了 */
export const DELIVERY_WINDOW_MS = 4 * 3600000;
/** 回执超过这么久就当不知道她此刻在哪 */
export const RECEIPT_TTL_MS = 2 * 3600000;
/** offered 的分量：只挡同一段上下文里别再说一遍，过了就回池子。
 *  和 DELIVERY_WINDOW_MS 同长（4 小时）：默认窗口内不出回潮，宿主想看回潮要把 windowMs 放宽，
 *  这条线由 candidates.test.ts「说过的不再说；offered 只压四小时，过后回池子」钉着。 */
export const OFFERED_TTL_MS = 4 * 3600000;
/** 显著性半衰：两个小时掉一半，越新越靠前 */
const HALF_LIFE_MS = 2 * 3600000;
/** 睡着的时候，只有这些地方的事还算是「可能知道」 */
const ASLEEP_HOME_PLACES = ['宿舍', '家'];
/** 这几条规则靠天气，观测旧了就不该拿出来说 */
const WEATHER_RULES = ['rain', 'snow', 'swing', 'air'];

export interface Candidate {
  event: WorldEvent;
  /** 值得说的程度：novelty 越新越高，只是排序用，不是配额 */
  salience: number;
}

export interface CandidateList {
  at: Ms;
  items: Candidate[];
  /** 今天已经说出口的条数。世界只报数，掐不掐由宿主定 */
  toldToday: number;
  lastToldAt: Ms | null;
  /** 有内容但被压掉的条数，只做诊断 */
  suppressed: number;
}

export interface SelectInput {
  events: WorldEvent[];
  records: JournalRecord[];
  at: Ms;
  config: WorldConfig;
  windowMs?: number;
}

/** 显著性：新意 × 时间衰减。确定类事件 novelty 是 0，这里自然出局 */
export function salienceOf(event: WorldEvent, at: Ms): number {
  const age = Math.max(0, at - event.at);
  return event.novelty * Math.pow(2, -age / HALF_LIFE_MS);
}

/** 退化的显著性保留两位，别让浮点噪声进比较 */
function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

/** 她此刻可能知道这件事吗：睡着时宿舍家以外的事不算 */
export function isKnowable(event: WorldEvent, receipt: Receipt | null, at: Ms): boolean {
  if (!receipt) return true;
  if (at - receipt.at > RECEIPT_TTL_MS) return true; // 回执过期，等于不知道
  if (receipt.asleep !== true) return true;
  if (event.place === undefined) return true;
  return ASLEEP_HOME_PLACES.includes(event.place);
}

/** 天气观测旧了，靠天气的那几条就不该说 */
export function weatherIsStale(weather: WeatherObs | null, at: Ms): boolean {
  return weather === null || at - weather.observedAt > 90 * 60000;
}

export function selectCandidates(input: SelectInput): CandidateList {
  const { events, records, at, config } = input;
  const windowMs = input.windowMs ?? DELIVERY_WINDOW_MS;
  const zone = config.zone;
  const todayKey = localDateKey(at, zone);

  const told = new Set<string>();
  const offeredAt = new Map<string, Ms>();
  let toldToday = 0;
  let lastToldAt: Ms | null = null;
  for (const r of records) {
    if (r.type !== 'seen') continue;
    const kind = r.kind ?? 'told';
    if (kind === 'told') {
      for (const id of r.ids) told.add(id);
      if (localDateKey(r.at, zone) === todayKey) toldToday += r.ids.length;
      if (lastToldAt === null || r.at > lastToldAt) lastToldAt = r.at;
    } else {
      for (const id of r.ids) offeredAt.set(id, Math.max(offeredAt.get(id) ?? 0, r.at));
    }
  }

  const receipt = latestReceipt(records, at);
  const weather = latestObservation(records, at);
  const staleWeather = weatherIsStale(weather, at);

  let suppressed = 0;
  const items: Candidate[] = [];
  for (const event of events) {
    if (event.status !== 'fired') continue;
    if (event.novelty <= 0) continue;
    if (at - event.at > windowMs) continue;
    if (told.has(event.id)) continue;
    const offered = offeredAt.get(event.id);
    if (offered !== undefined && at - offered < OFFERED_TTL_MS) {
      suppressed += 1;
      continue;
    }
    if (!isKnowable(event, receipt, at)) {
      suppressed += 1;
      continue;
    }
    if (staleWeather && WEATHER_RULES.includes(event.rule)) {
      suppressed += 1;
      continue;
    }
    items.push({ event, salience: round2(salienceOf(event, at)) });
  }
  items.sort((a, b) => b.salience - a.salience || b.event.at - a.event.at);
  // 同一条规则当天第二件起折价：一件事说一次就够，第二条开始像播报。
  const perRule = new Map<string, number>();
  for (const item of items) {
    const prior = perRule.get(item.event.rule) ?? 0;
    if (prior > 0) item.salience = round2(item.salience / (2 * prior));
    perRule.set(item.event.rule, prior + 1);
  }
  items.sort((a, b) => b.salience - a.salience || b.event.at - a.event.at);

  return { at, items, toldToday, lastToldAt, suppressed };
}

/** 回执与观测都取「截至 at 最新的那一份」 */
function latestReceipt(records: JournalRecord[], at: Ms): Receipt | null {
  let best: Receipt | null = null;
  for (const r of records) {
    if (r.type !== 'receipt' || r.at > at) continue;
    if (!best || r.receipt.at >= best.at) best = r.receipt;
  }
  return best;
}

function latestObservation(records: JournalRecord[], at: Ms): WeatherObs | null {
  let best: WeatherObs | null = null;
  for (const r of records) {
    if (r.type !== 'observation' || r.at > at || !r.weather) continue;
    if (!best || r.weather.observedAt >= best.observedAt) best = r.weather;
  }
  return best;
}
