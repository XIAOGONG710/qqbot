// 逐分钟的屋子温度：室外（给了真实样本就用真实样本，没给就合成常态）→ 室内。
// 只喂体温那条线的 env，不再把 22 度写死在场景表里。
//
// 合成的那条室外曲线是给离线模拟垫底的，线上不许用：真值走 world/weather.ts 的缓存
// （逐小时气温，键是本地时的 'YYYY-MM-DDTHH'，和这里 outdoorAt 认的格式一样）。

import { indoorTemperature, outdoorAt } from '../packages/bot/src/world/climate.ts';

// 华北沿海的月均气温（合成，只为离线跑得出数，不是实测）。
const MONTH_MEAN_C = [0, 2, 8, 15, 21, 25, 27, 26, 22, 16, 9, 3];

/** 合成的室外气温：按月份给均值，按一天里最热在 14 点起伏。 */
export function typicalOutdoor(at) {
  const hour = at.getHours() + at.getMinutes() / 60;
  const mean = MONTH_MEAN_C[at.getMonth()];
  return Math.round((mean + 4 * Math.cos(((hour - 14) / 24) * 2 * Math.PI)) * 10) / 10;
}

/**
 * 某一分钟的室外气温。samples 是 [{ hour: 'YYYY-MM-DDTHH', temp }]，
 * 给了就用真实样本（缺的那个钟头退回合成曲线，并让调用方看 source）。
 */
export function outdoorAtMinute(t, { t0, samples = null } = {}) {
  const at = new Date(t0 + t * 60_000);
  if (samples) {
    const value = outdoorAt(samples, at);
    if (value !== null) return { temp: value, source: 'sample' };
  }
  return { temp: typicalOutdoor(at), source: 'typical' };
}

/** 某一分钟屋里的气温（°C），体温模型的 env 用它。 */
export function envAtMinute(t, options = {}) {
  const { temp } = outdoorAtMinute(t, options);
  return indoorTemperature(temp, new Date(options.t0 + t * 60_000));
}

/** 夜里盖着：23 点到 7 点算穿着睡衣在被窝里。 */
export function clothingAtMinute(t, t0) {
  const hour = new Date(t0 + t * 60_000).getHours();
  return hour >= 23 || hour < 7;
}
