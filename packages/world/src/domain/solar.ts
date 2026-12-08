/** 日出日落：标准太阳赤纬 + 时角算法，误差一分钟上下，够世界用。 */
import type { Ms, SunTimes } from './types.ts';
import { parseDateKey } from './time.ts';

const RAD = Math.PI / 180;

function dayOfYear(year: number, month: number, day: number): number {
  const start = Date.UTC(year, 0, 1);
  return Math.round((Date.UTC(year, month - 1, day) - start) / 86400000) + 1;
}

export function sunTimes(lat: number, lon: number, dateKey: string): SunTimes | null {
  const { year, month, day } = parseDateKey(dateKey);
  const n = dayOfYear(year, month, day);
  // 太阳赤纬
  const decl = -23.44 * Math.cos(RAD * (360 / 365) * (n + 10));
  // 均时差（分钟）
  const b = RAD * (360 / 365) * (n - 81);
  const eot = 9.87 * Math.sin(2 * b) - 7.53 * Math.cos(b) - 1.5 * Math.sin(b);
  // 太阳正午（UTC 分钟）
  const noonMin = 720 - 4 * lon - eot;
  const cosH =
    (Math.sin(RAD * -0.833) - Math.sin(RAD * lat) * Math.sin(RAD * decl)) /
    (Math.cos(RAD * lat) * Math.cos(RAD * decl));
  // 极昼/极夜
  if (cosH >= 1 || cosH <= -1) return null;
  const h = Math.acos(cosH) / RAD;
  const base = Date.UTC(year, month - 1, day);
  const sunrise: Ms = Math.round(base + (noonMin - 4 * h) * 60000);
  const sunset: Ms = Math.round(base + (noonMin + 4 * h) * 60000);
  return { sunrise, sunset };
}
