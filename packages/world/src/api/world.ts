/**
 * 世界模块的对外入口。只做两件事：推进（记观测）和查询（给断面与事件）。
 * 它只确定当天的事实：太阳几点起落、食堂几点开饭、图书馆几点关门、
 * 今天下不下雨、快递到没到。她自己几点做什么不归它管，明天的事也不归它管。
 * 它不主动说话，也不认识别人；谁要用谁拉。
 */
import type {
  EventKind,
  EventStatus,
  Health,
  JournalRecord,
  Ms,
  Receipt,
  SeenKind,
  Snapshot,
  WeatherObs,
  WorldConfig,
  WorldEvent,
} from '../domain/types.ts';
import { addDaysToKey, daysBetweenKeys, localDateKey, localTimeOn, parseDateKey, startOfLocalKey } from '../domain/time.ts';
import { termInfo, holidayOn } from '../domain/calendar.ts';
import { sunTimes } from '../domain/solar.ts';
import { buildDayEvents } from '../domain/rules.ts';
import type { BuiltEvent, RuleContext } from '../domain/rules.ts';
import { buildSnapshot, WEATHER_STALE_MS } from '../domain/snapshot.ts';
import type { Journal } from '../store/journal.ts';
import type { WriterGate } from '../store/writer-gate.ts';
import type { WeatherSource } from '../intake/types.ts';
import { DELIVERY_WINDOW_MS, selectCandidates } from './deliver.ts';
import type { CandidateList } from './deliver.ts';

/** 一次最多算几天，防止有人传个十年进来 */
const MAX_DAYS = 14;
/** 今天二十四点的最后一毫秒：世界只确定当天的事实，不替明天排期 */
function endOfToday(at: Ms, zone: string): Ms {
  return startOfLocalKey(addDaysToKey(localDateKey(at, zone), 1), zone) - 1;
}
/** 回执和事件差这么多时间以内，才认为是在说同一件事 */
const VETO_WINDOW_MS = 20 * 60000;
/** 身体类事件不受地点回执校正（胳膊酸在哪都会酸） */
const PLACE_FREE_KINDS: EventKind[] = ['body'];
/** 睡了也就不可能在做这些事 */
const ASLEEP_KEEPS_PLACES = ['宿舍', '家'];

export interface WorldOptions {
  config: WorldConfig;
  journal: Journal;
  /** 取不到数就给 null，世界会照实说不知道 */
  weather?: WeatherSource | null;
  /** 时钟，测试里换成固定的 */
  clock?: () => Ms;
  /**
   * 写闸门：接两个宿主时必须给（同一本账两个进程写会交错，见 ADR 0355）。
   * 不给就是单写者假设——测试里用 memoryJournal，本来也只有一个调用方。
   */
  gate?: WriterGate | null;
}

export interface AdvanceResult {
  at: Ms;
  /** 真的推进了才为 true；同一时刻再推一次什么都不变 */
  advanced: boolean;
  observation: boolean;
  /** 今天剩下时间里已经定死的事。过了二十四点就不算，明天的事明天再说 */
  predicted: WorldEvent[];
}

export interface LogOptions {
  from?: Ms;
  to?: Ms;
  kinds?: EventKind[];
  status?: EventStatus[];
}

/** 过去一段时间的账：发生过什么、天气什么样 */
export interface PastRecap {
  from: Ms;
  to: Ms;
  /** 跨了几天（含头含尾） */
  days: number;
  events: WorldEvent[];
  tempMinC: number | null;
  tempMaxC: number | null;
  /** 这段时间里观测到的降水合计（毫米）；一次都没观测到降水就是 null */
  precipSumMm: number | null;
  observedCount: number;
}

export class World {
  readonly config: WorldConfig;
  private readonly journal: Journal;
  private readonly weather: WeatherSource | null;
  private readonly clock: () => Ms;
  private readonly gate: WriterGate | null;

  constructor(opts: WorldOptions) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: opts.config.zone });
    } catch {
      throw new Error(`时区不认识：${opts.config.zone}`);
    }
    this.config = opts.config;
    this.journal = opts.journal;
    this.weather = opts.weather ?? null;
    this.clock = opts.clock ?? Date.now;
    this.gate = opts.gate ?? null;
  }

  /**
   * 写操作整段罩进租约。罩的必须是「读全账判重 → 跨 await → 写」这一段：
   * 只罩 appendFile，两个写者照样能同时读到「还没写过」，各记一条（ADR 0355 第 2 节）。
   * 没给闸门就照原样跑——查询本来也不加锁。
   */
  private writing<T>(fn: () => Promise<T>): Promise<T> {
    return this.gate ? this.gate.exclusive(fn) : fn();
  }

  /** 退了就把写租约让出来（幂等；没闸门时什么都不做） */
  stop(): void {
    this.gate?.close();
  }

  /** 推进到某个时刻：取一次观测，记一笔账。重复推进同一时刻不会有任何变化。 */
  async advance(at?: Ms): Promise<AdvanceResult> {
    return this.writing(() => this.advanceAt(at ?? this.clock()));
  }

  private async advanceAt(now: Ms): Promise<AdvanceResult> {
    const records = await this.journal.readAll();
    const prev = lastTickOf(records);
    if (prev !== null && now <= prev) {
      return { at: prev, advanced: false, observation: false, predicted: [] };
    }
    let observation = false;
    if (this.weather) {
      const obs = await this.weather.fetch(now);
      await this.journal.append({ type: 'observation', at: now, source: this.weather.name, weather: obs });
      observation = obs !== null;
    }
    await this.journal.append({ type: 'tick', at: now });
    const after = await this.journal.readAll();
    return {
      at: now,
      advanced: true,
      observation,
      predicted: this.compute(after, now, endOfToday(now, this.config.zone), now),
    };
  }

  /** 此刻的断面 */
  async now(at?: Ms): Promise<Snapshot> {
    const records = await this.journal.readAll();
    const t = at ?? lastTickOf(records) ?? this.clock();
    const dateKey = localDateKey(t, this.config.zone);
    const dayStart = startOfLocalKey(dateKey, this.config.zone);
    const todayEvents = this.compute(records, dayStart, t, t).filter(
      (e) => e.status === 'fired' || e.status === 'seen',
    );
    return buildSnapshot({
      config: this.config,
      at: t,
      sun: sunTimes(this.config.place.lat, this.config.place.lon, dateKey),
      weather: latestObservation(records, t),
      receipt: latestReceipt(records, t),
      eventsToday: todayEvents.length,
    });
  }

  /** 时间窗里的事件 */
  async window(from: Ms, to: Ms, at?: Ms): Promise<WorldEvent[]> {
    const records = await this.journal.readAll();
    const t = at ?? lastTickOf(records) ?? this.clock();
    return this.compute(records, from, to, t);
  }

  /**
   * 过去一段时间的账：发生过什么、天气什么样。
   * 跟 window 的区别是它按「已经过去了」来算状态，拿来回答「昨天几点下的雨」。
   */
  async past(from: Ms, to: Ms): Promise<PastRecap> {
    const records = await this.journal.readAll();
    const zone = this.config.zone;
    const events = this.compute(records, from, to, to);
    const obs: WeatherObs[] = [];
    for (const r of records) {
      if (r.type !== 'observation' || !r.weather) continue;
      if (r.at < from || r.at > to) continue;
      obs.push(r.weather);
    }
    const temps = obs.map((o) => o.tempC);
    const precip = obs.map((o) => o.precipMm).filter((v): v is number => typeof v === 'number');
    return {
      from,
      to,
      days: daysBetweenKeys(localDateKey(from, zone), localDateKey(to, zone)) + 1,
      events,
      tempMinC: temps.length > 0 ? Math.min(...temps) : null,
      tempMaxC: temps.length > 0 ? Math.max(...temps) : null,
      precipSumMm:
        precip.length > 0 ? Math.round(precip.reduce((a, b) => a + b, 0) * 10) / 10 : null,
      observedCount: obs.length,
    };
  }

  /** 按条件翻账，默认看今天到现在 */
  async log(opts: LogOptions = {}): Promise<WorldEvent[]> {
    const records = await this.journal.readAll();
    const t = lastTickOf(records) ?? this.clock();
    const from = opts.from ?? startOfLocalKey(localDateKey(t, this.config.zone), this.config.zone);
    const to = opts.to ?? t;
    let events = this.compute(records, from, to, t);
    if (opts.kinds) events = events.filter((e) => opts.kinds?.includes(e.kind));
    if (opts.status) events = events.filter((e) => opts.status?.includes(e.status));
    return events;
  }

  /**
   * 标已投递：重复标同一个 id 不再多长出一行。
   * 上一批之前这句只是注释——两次调用各落一行（读语义无害，`seenIdsOf` 按 Set 去重，
   * 但账白长，而且并发时两路都能读到「没标过」各写一条，实测红 2 行 / 绿 1 行，
   * 见 ADR 0355 第 2 节）。现在判重真做了，整段罩在写闸门里。
   */
  async markSeen(ids: string[], atOrOpts?: Ms | { kind?: SeenKind; at?: Ms }): Promise<void> {
    if (ids.length === 0) return;
    return this.writing(async () => {
      const opts = typeof atOrOpts === 'number' ? { at: atOrOpts } : (atOrOpts ?? {});
      const kind: SeenKind = opts.kind ?? 'told';
      // 判重只看同一种 kind：offered 过不代表 told 过（candidates.test.ts 钉着这条）
      const records = await this.recordsForDedupe(ids);
      const already = new Set<string>();
      for (const r of records) {
        if (r.type === 'seen' && (r.kind ?? 'told') === kind) for (const id of r.ids) already.add(id);
      }
      const fresh = [...new Set(ids)].filter((id) => !already.has(id));
      if (fresh.length === 0) return;
      // 落账时间跟着最后一笔 tick：判重读到的那段已经覆盖到今天，不必再读一遍全本
      const t = opts.at ?? lastTickOf(records) ?? this.clock();
      await this.journal.append({ type: 'seen', at: t, ids: fresh, kind });
    });
  }

  /**
   * 判重要读账，但不必读整本：事件 id 的头一段是当天日期（`rules.ts` 里的
   * `${dateKey}|${rule}|${at}|${判别}`），按最早那天往前留两天就够。
   * 认不出日期的 id（宿主自己编的、测试里的短 id）退回全量——宁可多读，不许漏判。
   */
  private async recordsForDedupe(ids: string[]): Promise<JournalRecord[]> {
    let earliest: string | null = null;
    for (const id of ids) {
      const day = /^(\d{4}-\d{2}-\d{2})\|/.exec(id)?.[1];
      if (!day) return this.journal.readAll();
      if (!earliest || day < earliest) earliest = day;
    }
    if (!earliest) return this.journal.readAll();
    return this.journal.readRange(startOfLocalKey(addDaysToKey(earliest, -2), this.config.zone));
  }

  /**
   * 候选：时间窗里发生过、她此刻可能知道、还没说过的事，按值得说的程度排好。
   * 只给候选，不替宿主决定说几条——今天说过几条也会一并报回去。
   * 同一个账本、同一个 at，两次调用必须逐字节一致：这里不读墙钟。
   */
  async candidates(at?: Ms, opts: { windowMs?: number } = {}): Promise<CandidateList> {
    const windowMs = opts.windowMs ?? DELIVERY_WINDOW_MS;
    // 回执、观测、tick 都要覆盖到窗口之前，多读一天是为了 prevWeather
    const probe = at ?? this.clock();
    const records = await this.journal.readRange(probe - windowMs - 26 * 3600000);
    const t = at ?? lastTickOf(records) ?? probe;
    const events = this.compute(records, t - windowMs, t, t);
    return selectCandidates({ events, records, at: t, config: this.config, windowMs });
  }

  /** 收回执：她说自己在哪、在做什么、睡没睡 */
  async observe(receipt: Receipt): Promise<void> {
    return this.writing(async () => {
      await this.journal.append({ type: 'receipt', at: receipt.at, receipt });
    });
  }

  /**
   * 重放：只拿账本重算一遍，不看时钟。
   * 同一个账本、同一个窗口，两次重放必须逐字节一致——这是世界的验收线。
   */
  async replay(from: Ms, to: Ms, at?: Ms): Promise<WorldEvent[]> {
    const records = await this.journal.readAll();
    // 重放不许读墙钟：空账本又不传 at 时，原来回退到 this.clock()，同一本账换个时钟
    // 就能给出一套不同的 status（取证：probe-stale.ts 的 D，12-08 全天 6 条事件
    // predicted / fired 两套答案）。没有 tick 可依据就按窗口的结尾算——那是参数里的时间，不是墙上的。
    const t = at ?? lastTickOf(records) ?? to;
    return this.compute(records, from, to, t);
  }

  async health(at?: Ms): Promise<Health> {
    const records = await this.journal.readAll();
    const t = at ?? lastTickOf(records) ?? this.clock();
    const lastObs = latestObservation(records, t);
    const dateKey = localDateKey(t, this.config.zone);
    return {
      lastTick: lastTickOf(records),
      sources: [
        {
          name: this.weather?.name ?? 'none',
          lastAt: lastObs?.observedAt ?? null,
          stale: lastObs === null || t - lastObs.observedAt > WEATHER_STALE_MS,
        },
      ],
      events: this.compute(records, startOfLocalKey(dateKey, this.config.zone), t, t).length,
    };
  }

  /** 纯计算：账本 + 窗口 → 事件列表。没有副作用，查询和重放走同一条路。 */
  private compute(records: JournalRecord[], from: Ms, to: Ms, at: Ms): WorldEvent[] {
    const zone = this.config.zone;
    const startKey = localDateKey(from, zone);
    const endKey = localDateKey(to, zone);
    const days = daysBetweenKeys(startKey, endKey) + 1;
    if (days > MAX_DAYS) throw new Error(`一次最多算 ${MAX_DAYS} 天，收到 ${days} 天`);
    const seen = seenIdsOf(records);
    const receipts = receiptsOf(records);
    const out: WorldEvent[] = [];
    for (let i = 0; i < days; i += 1) {
      const dateKey = addDaysToKey(startKey, i);
      const dayEnd = localTimeOn(dateKey, '23:59', zone);
      const dayStart = startOfLocalKey(dateKey, zone);
      // 一天的天气事实只许用这一天的观测。原来直接拿「最近一条」，于是一条 11-30 的
      // 观测能喂出 12-01..12-05 五条「预报有雨，八成」——旧闻当新闻说（取证：
      // .tmp/world-b10/probe-stale.ts 的 B1，以及 .tmp/world-b10/06/findings.md 第 1 项）。
      // 快照和投递那道 90 分钟门槛管的是「此刻能不能说」，管不到 log/past/replay 这条路。
      const rawWeather = latestObservation(records, Math.min(at, dayEnd));
      const dayWeather = rawWeather && rawWeather.observedAt >= dayStart ? rawWeather : null;
      const ctx: RuleContext = {
        config: this.config,
        dateKey,
        weekday: weekdayOf(dateKey),
        sun: sunTimes(this.config.place.lat, this.config.place.lon, dateKey),
        weather: dayWeather,
        prevWeather: latestObservation(records, dayStart - 1),
        term: termInfo(this.config, dateKey),
        holiday: holidayOn(this.config, dateKey),
      };
      for (const built of buildDayEvents(this.config, ctx)) {
        if (built.at < from || built.at > to) continue;
        out.push({ ...built, status: statusOf(built, at, seen, receipts) });
      }
    }
    return out;
  }
}

function weekdayOf(dateKey: string): number {
  // 自己 split('-') 加一堆默认值等于第二套判日期的逻辑，滚日那个 bug 就是这么来的；
  // 统一走 parseDateKey，不是日历上的一天就抛，别默默给个 1970 的星期几。
  const { year, month, day } = parseDateKey(dateKey);
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

function lastTickOf(records: JournalRecord[]): Ms | null {
  let last: Ms | null = null;
  for (const r of records) {
    if (r.type === 'tick' && (last === null || r.at > last)) last = r.at;
  }
  return last;
}

function latestObservation(records: JournalRecord[], at: Ms): WeatherObs | null {
  let best: WeatherObs | null = null;
  for (const r of records) {
    if (r.type !== 'observation' || r.at > at || !r.weather) continue;
    if (!best || r.weather.observedAt >= best.observedAt) best = r.weather;
  }
  return best;
}

function latestReceipt(records: JournalRecord[], at: Ms): Receipt | null {
  let best: Receipt | null = null;
  for (const r of records) {
    if (r.type !== 'receipt' || r.at > at) continue;
    if (!best || r.receipt.at >= best.at) best = r.receipt;
  }
  return best;
}

function receiptsOf(records: JournalRecord[]): Receipt[] {
  return records.filter((r) => r.type === 'receipt').map((r) => r.receipt);
}

function seenIdsOf(records: JournalRecord[]): Set<string> {
  const ids = new Set<string>();
  for (const r of records) {
    // 只算「她已经说出口」的（told）。kind==='offered' 是候选递给宿主、她没提，
    // 不能算已知：一旦混进来，statusOf 直接把事件标成 seen，
    // selectCandidates 首行 `status !== 'fired'` 就把它丢了，
    // 下面那道 OFFERED_TTL_MS 回潮的分支永远走不到——两级已读退化成一级
    //（取证见 .tmp/world-b10/03/gap-report.md G1）。
    if (r.type === 'seen' && (r.kind ?? 'told') === 'told') for (const id of r.ids) ids.add(id);
  }
  return ids;
}

function statusOf(
  event: BuiltEvent,
  at: Ms,
  seen: Set<string>,
  receipts: Receipt[],
): EventStatus {
  const near = receipts.filter((r) => Math.abs(r.at - event.at) <= VETO_WINDOW_MS);
  const placeFree = PLACE_FREE_KINDS.includes(event.kind);
  const asleepNear = near.some((r) => r.asleep === true);
  const asleepButHome = asleepNear && event.place !== undefined && ASLEEP_KEEPS_PLACES.includes(event.place);
  // 睡着的时候不可能在外面做外面的事
  if (!placeFree && asleepNear && !asleepButHome) return 'vetoed';
  const placeMismatch = near.some(
    (r) => r.place !== undefined && event.place !== undefined && r.place !== event.place,
  );
  if (!placeFree && placeMismatch) return 'vetoed';
  if (seen.has(event.id)) return 'seen';
  if (asleepButHome) return 'unobserved';
  return event.at <= at ? 'fired' : 'predicted';
}
