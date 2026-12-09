/**
 * 答案的口径：世界被问到一件事时，返回什么形状、用什么词、带不带「截至什么时候」。
 *
 * 三条底线：一律带截至时间；取不到就说不知道；超过四十八小时的预测不猜。
 * 这里不解析中文问句——把话翻成 ask('weather') 是宿主的事，世界只负责答得一致。
 */
import type { Ms, Snapshot, WorldConfig } from '../domain/types.ts';
import type { PastRecap } from './world.ts';
import { daysBetweenKeys, localDateKey } from '../domain/time.ts';
import {
  aqiWord,
  chanceWord,
  clockWord,
  daylightWord,
  durationWord,
  humidityWord,
  precipWord,
  tempWord,
  windWord,
} from '../domain/words.ts';

export type AnswerKind = 'fact' | 'state' | 'forecast' | 'unknown';

/** 答不出来的三种原因：没数据 / 超出能答的范围 / 这件事世界本来就不记 */
export type AnswerReason = 'unknown' | 'out-of-range' | 'not-in-world';

export interface Answer {
  ok: boolean;
  kind: AnswerKind;
  text: string;
  /** 这一问对应的时刻 */
  at: Ms;
  /** 依据的观测时刻，没有就不给 */
  asOf?: Ms;
  /** 观测旧了 */
  stale?: boolean;
  /** 预测类的把握，0–1 */
  confidence?: number;
  reason?: AnswerReason;
  hint?: string;
}

export type AskWhat = 'clock' | 'weather' | 'calendar' | 'sun' | 'turn' | 'rain' | 'open' | 'day';

export interface AskOptions {
  /** 往后看多少小时，只对 rain 有用 */
  hoursAhead?: number;
}

/** 世界能答什么就这一张表；问别的直接说不在范围里 */
export function ask(what: AskWhat, snap: Snapshot, config: WorldConfig, opts: AskOptions = {}): Answer {
  switch (what) {
    case 'clock':
      return answerClock(snap);
    case 'weather':
      return answerWeather(snap);
    case 'calendar':
      return answerCalendar(snap, config);
    case 'sun':
      return answerSun(snap);
    case 'turn':
      return answerTurn(snap);
    case 'rain':
      return answerRain(snap, opts.hoursAhead ?? 6);
    case 'open':
      return answerOpen(snap);
    case 'day':
      return answerDay(snap);
    default:
      return unknown('not-in-world', '这件事世界不记');
  }
}

export function unknown(reason: AnswerReason, hint?: string): Answer {
  return {
    ok: false,
    kind: 'unknown',
    text: '不知道',
    at: Date.now(),
    reason,
    ...(hint ? { hint } : {}),
  };
}

export function answerClock(snap: Snapshot): Answer {
  return {
    ok: true,
    kind: 'fact',
    text: `${clockWord(snap.at, snap.zone)}，${snap.dayPhaseName}`,
    at: snap.at,
  };
}

export function answerWeather(snap: Snapshot): Answer {
  const w = snap.weather;
  if (!w) {
    return { ...unknown('unknown', '天气还没取到'), at: snap.at };
  }
  const feels = w.feelsC ?? w.tempC;
  let text = `外面 ${Math.round(w.tempC)} 度`;
  if (w.feelsC !== null && Math.abs(w.feelsC - w.tempC) >= 2) {
    text += `，体感 ${Math.round(w.feelsC)} 度`;
  }
  text += `，${tempWord(feels)}`;
  if (!w.condition.includes('雨') && !w.condition.includes('雪')) text += `，${w.condition}`;

  const amount = precipWord(w.precipMm);
  if (amount) {
    text += `，下着${amount}`;
  } else if (w.precipProb >= 40) {
    text += `，${chanceWord(w.precipProb / 100)}会下雨`;
  }
  const wind = windWord(w.windKph);
  if (wind) text += `，${wind}`;
  const air = aqiWord(w.aqi);
  if (air) text += `，${air}`;
  const humid = humidityWord(w.humidity);
  if (humid) text += `，${humid}`;

  const asOf = w.observedAt;
  text += `（${clockWord(asOf, snap.zone)} 的数据${w.stale ? '，已经旧了' : ''}）`;
  return { ok: true, kind: 'state', text, at: snap.at, asOf, stale: w.stale };
}

export function answerCalendar(snap: Snapshot, config: WorldConfig): Answer {
  let text = `${snap.localDate} ${snap.weekdayName}`;
  if (snap.holiday) text += `，${snap.holiday}`;
  text += `，${snap.termPhaseName}`;
  if (snap.weekOfTerm !== null) text += `第 ${snap.weekOfTerm} 周`;

  if (snap.termPhase === 'vacation') {
    const days = daysBetweenKeys(snap.localDate, config.term.start);
    if (days > 0) text += `，离开学还有 ${days} 天`;
  } else {
    const days = daysBetweenKeys(snap.localDate, config.term.end);
    if (days > 0) text += `，离放假还有 ${days} 天`;
  }
  return { ok: true, kind: 'fact', text, at: snap.at };
}

export function answerSun(snap: Snapshot): Answer {
  const sun = snap.sun;
  if (!sun) {
    return { ...unknown('unknown', '这个纬度这个季节算不出日照'), at: snap.at };
  }
  const rise = clockWord(sun.sunrise, snap.zone);
  const set = clockWord(sun.sunset, snap.zone);
  const day = daylightWord(sun.daylightMinutes);
  const head = sun.isDay ? '天还亮着' : '天黑了';
  return {
    ok: true,
    kind: 'fact',
    text: `${head}，日出 ${rise}，日落 ${set}，白天 ${day}`,
    at: snap.at,
    asOf: snap.at,
  };
}

/** 现在哪些设施开着。都关着也要明说「关着」，不许沉默 */
export function answerOpen(snap: Snapshot): Answer {
  if (snap.openVenues.length === 0) {
    return { ok: true, kind: 'state', text: '这会儿没有开着的（世界记着的那些）', at: snap.at };
  }
  return {
    ok: true,
    kind: 'state',
    text: `开着：${snap.openVenues.join('、')}`,
    at: snap.at,
  };
}

/** 今天一整天大概什么样。没有逐小时折子就照实说不知道，不拿当前那一刻冒充一整天 */
export function answerDay(snap: Snapshot): Answer {
  const day = snap.weather?.day;
  if (!day) {
    return { ...unknown('unknown', '今天一整天的走势世界还没拿到'), at: snap.at };
  }
  const bits: string[] = [];
  if (day.tempMinC !== null && day.tempMaxC !== null && day.tempMinC === day.tempMaxC) {
    bits.push(`${Math.round(day.tempMinC)} 度上下没怎么动`);
  } else if (day.tempMinC !== null && day.tempMaxC !== null) {
    bits.push(`${Math.round(day.tempMinC)} 到 ${Math.round(day.tempMaxC)} 度`);
  }
  if (day.feelsMaxC !== null && day.feelsMaxC <= 0) bits.push('体感一整天都在零度以下');
  else if (day.feelsMinC !== null && day.feelsMinC >= 29) bits.push('体感一整天都没凉下来');
  if (day.precipHours !== null && day.precipHours > 0) {
    bits.push(`断断续续下了 ${day.precipHours} 个小时`);
  }
  if (bits.length === 0) {
    return { ok: true, kind: 'state', text: '今天没什么特别的', at: snap.at };
  }
  return { ok: true, kind: 'state', text: `今天${bits.join('，')}`, at: snap.at };
}

export function answerTurn(snap: Snapshot): Answer {
  const next = snap.nextTurn;
  if (!next) {
    return { ok: true, kind: 'fact', text: '今天没有下一件定死的事了', at: snap.at };
  }
  return {
    ok: true,
    kind: 'fact',
    text: `接下来是${next.label}，${clockWord(next.at, snap.zone)}，还有 ${durationWord(next.at - snap.at)}`,
    at: snap.at,
  };
}

export function answerRain(snap: Snapshot, hoursAhead: number): Answer {
  if (hoursAhead > 48) {
    return { ...unknown('out-of-range', '超过两天的事世界不猜'), at: snap.at };
  }
  const w = snap.weather;
  if (!w) {
    return { ...unknown('unknown', '现在取不到天气'), at: snap.at };
  }
  const p = w.precipProb / 100;
  const when = hoursAhead <= 1 ? '这一小时' : hoursAhead <= 6 ? '接下来半天' : '后面两天';
  const tone = p >= 0.6 ? '很可能下雨' : p >= 0.3 ? '有可能下雨' : '基本不下雨';
  const amount = precipWord(w.precipMm);
  let text = `${when}${tone}，${chanceWord(p)}`;
  if (amount) text += `，${amount}`;
  text += `（${clockWord(w.observedAt, snap.zone)} 的数据${w.stale ? '，已经旧了' : ''}）`;
  return {
    ok: true,
    kind: 'forecast',
    text,
    at: snap.at,
    asOf: w.observedAt,
    stale: w.stale,
    confidence: p,
  };
}

/** 过去一段时间发生的事：她问「昨天几点下的雨」「昨天都发生了什么」，答的就是这个 */
export function answerPast(recap: PastRecap, config: WorldConfig): Answer {
  const zone = config.zone;
  const fromKey = localDateKey(recap.from, zone);
  const toKey = localDateKey(recap.to, zone);
  const label = recap.days === 1 ? `这天（${fromKey}）` : `这两天（${fromKey} 到 ${toKey}）`;
  const happened = recap.events.filter(
    (e) => e.status === 'fired' || e.status === 'seen' || e.status === 'unobserved',
  );
  // 编的氛围和算出来的事实不能并列成「一共 N 件事」：原来「澡堂热水好像不太稳」和
  // 「图书馆关门了」在同一句里数给宿主，标记就白打了（取证：probe-stale.ts 的 C2）。
  const facts = happened.filter((e) => !e.generated);
  const invented = happened.filter((e) => e.generated);
  const pieces: string[] = [];
  if (happened.length === 0) {
    pieces.push(`${label}没排过事`);
  } else {
    // 条数还是总条数（那是账本里真有几件事），但编的要当场点出来，宿主才不会把
    // 「楼下飘着夜宵的味儿」和「图书馆关门了」当成同一类话复述。
    const head =
      invented.length > 0
        ? `${label}一共 ${happened.length} 件事，其中 ${invented.length} 条是世界编的氛围、不算事实：`
        : `${label}一共 ${happened.length} 件事：`;
    const showed = facts.slice(0, 8).map((e) => {
    const when = `${clockWord(e.at, zone)} ${e.text}`;
    return recap.days > 1 ? `${localDateKey(e.at, zone).slice(5)} ${when}` : when;
  });
    const rest = happened.length - showed.length;
    pieces.push(head + showed.join('；') + (rest > 0 ? `；还有 ${rest} 件` : ''));
  }

  const weather: string[] = [];
  if (recap.tempMinC !== null && recap.tempMaxC !== null) {
    const lo = Math.round(recap.tempMinC);
    const hi = Math.round(recap.tempMaxC);
    weather.push(lo === hi ? `${hi} 度` : `${lo} 到 ${hi} 度`);
  }
  if (recap.precipSumMm === null) {
    weather.push(weather.length === 0 ? '没记到' : '降水没记到');
  } else if (recap.precipSumMm > 0) weather.push(`下过 ${recap.precipSumMm} 毫米雨`);
  else weather.push('没下雨');
  pieces.push(`天气${weather.join('，')}`);

  return {
    ok: true,
    kind: 'fact',
    text: pieces.join('；'),
    at: recap.to,
    asOf: recap.to,
  };
}
