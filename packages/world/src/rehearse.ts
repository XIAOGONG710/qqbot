/**
 * 拿真实预报把一整天走一遍：不用真等一天，就能看见这个世界一天里生成了什么。
 * 用法：node src/rehearse.ts [--date 2026-12-09] [--lat 36.65 --lon 117.0]
 * 数据来自 Open-Meteo 的逐小时预报（含降水概率与风速），取不到就整段说不知道。
 */
import { World } from './api/world.ts';
import { ask } from './api/answers.ts';
import { memoryJournal } from './store/journal.ts';
import { conditionOf } from './intake/weather.ts';
import { localParts, localTimeOn, startOfLocalKey } from './domain/time.ts';
import type { Ms, WeatherObs, WorldConfig } from './domain/types.ts';
import { summarizeDay } from './intake/weather.ts';
import type { WeatherSource } from './intake/types.ts';
import { EXAMPLE_CONFIG } from './cli.ts';

const DAY_MS = 24 * 3600000;

interface HourlyPayload {
  hourly?: {
    time?: string[];
    temperature_2m?: (number | null)[];
    apparent_temperature?: (number | null)[];
    precipitation?: (number | null)[];
    weather_code?: (number | null)[];
    relative_humidity_2m?: (number | null)[];
    wind_speed_10m?: (number | null)[];
    precipitation_probability?: (number | null)[];
  };
}

function argValue(args: string[], name: string): string | null {
  const i = args.indexOf(name);
  return i >= 0 ? (args[i + 1] ?? null) : null;
}

function hhmm(ms: number, zone: string): string {
  const p = localParts(ms, zone);
  return `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
}

/** 逐小时预报摊成「每个整点一份观测」，取不到的字段留 null，不编 */
async function hourlySource(config: WorldConfig, dateKey: string): Promise<WeatherSource> {
  const url =
    'https://api.open-meteo.com/v1/forecast' +
    `?latitude=${config.place.lat}&longitude=${config.place.lon}` +
    '&hourly=temperature_2m,apparent_temperature,precipitation,weather_code,relative_humidity_2m,wind_speed_10m,precipitation_probability' +
    `&timezone=${encodeURIComponent(config.zone)}&start_date=${dateKey}&end_date=${dateKey}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`取预报失败：HTTP ${res.status}`);
  const payload = (await res.json()) as HourlyPayload;
  const h = payload.hourly;
  const byHour = new Map<number, WeatherObs>();
  const times = h?.time ?? [];
  // 演练也要带上「一整天」的折子，否则 stand 那种持续状态在演练里永远不会出现
  const day = summarizeDay(h);
  for (let i = 0; i < times.length; i += 1) {
    const hour = Number((times[i] ?? '').slice(11, 13));
    const temp = h?.temperature_2m?.[i];
    if (!Number.isFinite(temp) || !Number.isFinite(hour)) continue;
    const code = h?.weather_code?.[i];
    const prob = h?.precipitation_probability?.[i];
    byHour.set(hour, {
      observedAt: localTimeOn(dateKey, `${String(hour).padStart(2, '0')}:00`, config.zone),
      tempC: temp as number,
      feelsC: h?.apparent_temperature?.[i] ?? null,
      code: typeof code === 'number' ? code : -1,
      condition: conditionOf(typeof code === 'number' ? code : -1),
      precipProb: typeof prob === 'number' ? prob : 0,
      precipMm: h?.precipitation?.[i] ?? null,
      windKph: h?.wind_speed_10m?.[i] ?? null,
      humidity: h?.relative_humidity_2m?.[i] ?? 0,
      aqi: null,
      ...(day ? { day } : {}),
    });
  }
  return {
    name: 'open-meteo-hourly',
    fetch: async (at: Ms) => byHour.get(localParts(at, config.zone).hour) ?? null,
  };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const config: WorldConfig = {
    ...EXAMPLE_CONFIG,
    place: {
      ...EXAMPLE_CONFIG.place,
      lat: Number(argValue(args, '--lat') ?? EXAMPLE_CONFIG.place.lat),
      lon: Number(argValue(args, '--lon') ?? EXAMPLE_CONFIG.place.lon),
    },
  };
  const today = localParts(Date.now(), config.zone);
  const dateKey =
    argValue(args, '--date') ??
    `${today.year}-${String(today.month).padStart(2, '0')}-${String(today.day).padStart(2, '0')}`;

  const source = await hourlySource(config, dateKey);
  const world = new World({ config, journal: memoryJournal(), weather: source });
  const dayStart = startOfLocalKey(dateKey, config.zone);

  // 每半小时推进一次，走完这一天
  let ticks = 0;
  for (let m = 0; m <= 23 * 60 + 30; m += 30) {
    const r = await world.advance(dayStart + m * 60000);
    if (r.advanced) ticks += 1;
  }
  const events = await world.log({ from: dayStart, to: dayStart + DAY_MS - 1 });

  console.log(`${dateKey} 走完一天：推进 ${ticks} 次，事件 ${events.length} 条`);
  const tally = { certain: 0, probable: 0, random: 0 } as Record<string, number>;
  for (const e of events) tally[e.certainty] = (tally[e.certainty] ?? 0) + 1;
  console.log(`确定 ${tally.certain} · 概率 ${tally.probable} · 随机 ${tally.random}`);
  for (const e of events) {
    const mark = e.status === 'fired' ? '·' : e.status === 'seen' ? '✓' : e.status === 'vetoed' ? '×' : ' ';
    console.log(
      `  ${mark} ${hhmm(e.at, config.zone)} [${e.certainty}] ${e.text}` +
        (e.probability !== undefined ? `（${Math.round(e.probability * 100)}%）` : ''),
    );
  }

  // 一天里的三个时刻，看看「此刻 + 下一个转折点」顺手不顺手
  for (const clock of ['07:30', '12:30', '19:30']) {
    const at = localTimeOn(dateKey, clock, config.zone);
    const snap = await world.now(at);
    const turn = snap.nextTurn ? `${snap.nextTurn.label} ${hhmm(snap.nextTurn.at, config.zone)}` : '今天没有下一个转折点';
    const weather = ask('weather', snap, config);
    console.log(
      `\n${clock}｜${snap.dayPhaseName}${snap.termPhaseName}${snap.weekOfTerm ? ` 第${snap.weekOfTerm}周` : ''}｜${turn}`,
    );
    console.log(`  ${weather.ok ? weather.text : `不知道（${weather.reason ?? 'unknown'}）`}`);
  }
}

await main();
