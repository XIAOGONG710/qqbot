/**
 * Open-Meteo 取数：一次拿天气实况，一次拿空气指数，任一失败就那一项 null。
 * 不设 API key，不重试，网络问题在下一次 advance 自然补上。
 */
import type { DayWeather, Ms, WeatherObs } from '../domain/types.ts';
import type { WeatherSource } from './types.ts';

const CONDITION_BY_CODE: Record<number, string> = {
  0: '晴',
  1: '晴间多云',
  2: '多云',
  3: '阴',
  45: '雾',
  48: '雾凇',
  51: '小毛雨',
  53: '毛雨',
  55: '大毛雨',
  56: '冻毛雨',
  57: '强冻毛雨',
  61: '小雨',
  63: '中雨',
  65: '大雨',
  66: '冻雨',
  67: '强冻雨',
  71: '小雪',
  73: '中雪',
  75: '大雪',
  77: '雪粒',
  80: '阵雨',
  81: '强阵雨',
  82: '暴阵雨',
  85: '阵雪',
  86: '强阵雪',
  95: '雷阵雨',
  96: '雷阵雨带冰雹',
  99: '强雷阵雨带冰雹',
};

export function conditionOf(code: number): string {
  return CONDITION_BY_CODE[code] ?? `天气代码${code}`;
}

interface ForecastResponse {
  current?: {
    time?: string;
    temperature_2m?: number;
    apparent_temperature?: number;
    relative_humidity_2m?: number;
    precipitation?: number;
    precipitation_probability?: number;
    weather_code?: number;
    wind_speed_10m?: number;
  };
  /** 逐小时预报，只用来折出「今天大概什么样」，不原样存 */
  hourly?: {
    temperature_2m?: Array<number | null>;
    apparent_temperature?: Array<number | null>;
    precipitation?: Array<number | null>;
  };
}

/** 把逐小时预报折成几个数：最高最低、体感最高最低、下了多少雨、下几个小时 */
export function summarizeDay(hourly: ForecastResponse['hourly']): DayWeather | undefined {
  if (!hourly?.temperature_2m?.length) return undefined;
  const nums = (xs: Array<number | null> | undefined) => (xs ?? []).filter((x): x is number => typeof x === 'number');
  const temps = nums(hourly.temperature_2m);
  if (temps.length === 0) return undefined;
  const feels = nums(hourly.apparent_temperature);
  const rain = nums(hourly.precipitation);
  return {
    tempMinC: Math.min(...temps),
    tempMaxC: Math.max(...temps),
    feelsMinC: feels.length ? Math.min(...feels) : null,
    feelsMaxC: feels.length ? Math.max(...feels) : null,
    precipMm: rain.length ? Math.round(rain.reduce((a, b) => a + b, 0) * 10) / 10 : null,
    precipHours: rain.length ? rain.filter((x) => x > 0.1).length : null,
  };
}

interface AirResponse {
  current?: { european_aqi?: number };
}

export interface OpenMeteoOptions {
  lat: number;
  lon: number;
  /** 逐小时预报按哪个时区折算「今天」，默认济南 */
  zone?: string;
  timeoutMs?: number;
}

async function getJson<T>(url: string, timeoutMs: number): Promise<T | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function openMeteoSource(opts: OpenMeteoOptions): WeatherSource {
  const timeoutMs = opts.timeoutMs ?? 5000;
  const zone = opts.zone ?? 'Asia/Shanghai';
  return {
    name: 'open-meteo',
    async fetch(at: Ms): Promise<WeatherObs | null> {
      const lat = String(opts.lat);
      const lon = String(opts.lon);
      const weather = await getJson<ForecastResponse>(
        `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
          `&current=temperature_2m,apparent_temperature,relative_humidity_2m,precipitation,precipitation_probability,weather_code,wind_speed_10m` +
          `&hourly=temperature_2m,apparent_temperature,precipitation&forecast_days=1&timezone=${encodeURIComponent(zone)}`,
        timeoutMs,
      );
      const cur = weather?.current;
      if (!cur || typeof cur.temperature_2m !== 'number') return null;
      const air = await getJson<AirResponse>(
        `https://air-quality-api.open-meteo.com/v1/air-quality?latitude=${lat}&longitude=${lon}&current=european_aqi&timezone=UTC`,
        timeoutMs,
      );
      const day = summarizeDay(weather?.hourly);
      return {
        observedAt: at,
        tempC: cur.temperature_2m,
        feelsC: typeof cur.apparent_temperature === 'number' ? cur.apparent_temperature : null,
        code: typeof cur.weather_code === 'number' ? cur.weather_code : -1,
        condition: conditionOf(typeof cur.weather_code === 'number' ? cur.weather_code : -1),
        precipProb: typeof cur.precipitation_probability === 'number' ? cur.precipitation_probability : 0,
        precipMm: typeof cur.precipitation === 'number' ? cur.precipitation : null,
        windKph: typeof cur.wind_speed_10m === 'number' ? cur.wind_speed_10m : null,
        humidity: typeof cur.relative_humidity_2m === 'number' ? cur.relative_humidity_2m : 0,
        aqi: typeof air?.current?.european_aqi === 'number' ? air.current.european_aqi : null,
        ...(day ? { day } : {}),
      };
    },
  };
}
