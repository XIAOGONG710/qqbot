/**
 * 世界的词汇表：把数变成人话的阈值全写在这一处，渲染器和事件文案都只许从这里拿词。
 * 这里是「几度叫冷、多少降水叫中雨」的唯一出处，改口径只改这一个文件。
 */
import type { Ms } from './types.ts';
import { localParts } from './time.ts';

const DIGIT = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九'] as const;

/** 体感温度 → 一个字的人话。分档见 ADR 0354 的口径表。 */
export function tempWord(feelsC: number): string {
  const bands = ['冻', '很冷', '冷', '凉', '舒服', '热', '很热'] as const;
  return bands[tempBand(feelsC)] ?? '很热';
}

/**
 * 体感落在第几档（0 最冷）。跨档比跨度数更像人话——从 11 度掉到 9 度只差两度，
 * 但「凉」变「冷」是能感觉到的，所以变化判定看档位，不只看温差。
 */
export function tempBand(feelsC: number): number {
  if (feelsC <= 0) return 0;
  if (feelsC <= 6) return 1;
  if (feelsC <= 12) return 2;
  if (feelsC <= 18) return 3;
  if (feelsC <= 24) return 4;
  if (feelsC <= 29) return 5;
  return 6;
}

/** 降水强度（毫米/小时）→ 雨的量级；没有数或不下就 null，不许猜 */
export function precipWord(mm: number | null): string | null {
  if (mm === null || mm <= 0) return null;
  if (mm <= 0.5) return '毛毛雨';
  if (mm <= 2.5) return '小雨';
  if (mm <= 8) return '中雨';
  if (mm <= 16) return '大雨';
  return '暴雨';
}

/** 概率 → 几成。0.8 → 八成；不写成百分比，因为人不说八成的话 */
export function chanceWord(p: number): string {
  const tenths = Math.round(p * 10);
  if (tenths >= 10) return '十成';
  if (tenths <= 0) return '不到一成';
  return `${DIGIT[tenths] ?? '几'}成`;
}

export function windWord(kph: number | null): string | null {
  if (kph === null) return null;
  if (kph <= 11) return '几乎没风';
  if (kph <= 28) return '风不小';
  return '风大';
}

/**
 * 空气分档。数字来自 Open-Meteo 的 european_aqi（欧洲环境署那套标度），
 * 分界是 20/40/60/80/100，不是国标的 50/100/150/200——两套标度能差出一倍，
 * 拿国标档位去切欧洲数字，会把「一般」说成「很好」。
 */
export function aqiWord(aqi: number | null): string | null {
  if (aqi === null) return null;
  if (aqi <= 20) return '空气好';
  if (aqi <= 40) return '空气还行';
  if (aqi <= 60) return '空气一般';
  if (aqi <= 80) return '空气差';
  if (aqi <= 100) return '空气很差';
  return '空气糟透了';
}

/** 湿度只在两头才值得说，中间不提，省得每句话都挂一串数 */
export function humidityWord(rh: number | null): string | null {
  if (rh === null) return null;
  if (rh < 30) return '很干';
  if (rh <= 55) return null;
  if (rh <= 75) return '有点潮';
  return '很潮';
}

export function daylightWord(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = Math.round(minutes % 60);
  if (m === 0) return `${h} 小时`;
  return `${h} 小时 ${m} 分`;
}

/** 距今多久 → 还有多久 */
export function durationWord(ms: Ms): string {
  const minutes = Math.round(ms / 60000);
  if (minutes < 1) return '不到一分钟';
  if (minutes < 60) return `${minutes} 分钟`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (m === 0) return `${h} 小时`;
  if (h < 3) return `${h} 小时 ${m} 分`;
  return `${h} 小时`;
}

/** 本地时刻 HH:MM */
export function clockWord(ms: Ms, zone: string): string {
  const p = localParts(ms, zone);
  const h = p.hour < 10 ? `0${p.hour}` : String(p.hour);
  const m = p.minute < 10 ? `0${p.minute}` : String(p.minute);
  return `${h}:${m}`;
}
