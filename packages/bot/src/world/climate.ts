// 室内外温度：室外读真实天气（world/weather.ts 的 DayWeather.now.temp），室内按供暖与隔热推。
//
// 只当身体的环境输入（体温那条线要一个屋子多冷），不参与她说什么、做什么。
// 地点名不写在这里：取哪两处由卡上的 weather.places 给，源码只认 place id。
//
// 室内那几个系数是估的，没有哪个房间实测过——写在这儿是为了让读数有出处，
// 不是为了标定得准。真要校准，得先有几天屋子里的温度记录。

import type { DayWeather, Place } from './weather.ts';

export interface ClimateReading {
    place: Place;
    /** 室外气温（°C）；真实天气没给就是 null，不拿模拟值顶 */
    outdoor: number | null;
    /** 室内气温（°C），体温那条线用这个 */
    indoor: number;
    /** 这一天在不在集中供暖季 */
    heating: boolean;
    /** weather：室外来自真实天气；season：没取到天气，室内按季节给了个常态值 */
    source: 'weather' | 'season';
}

/** 北方集中供暖季：11 月 15 日到次年 3 月 15 日（按日历算，与具体地点无关）。 */
export function inHeatingSeason(at: Date): boolean {
    const month = at.getMonth() + 1;
    const day = at.getDate();
    if (month === 11) return day >= 15;
    if (month === 12 || month === 1 || month === 2) return true;
    if (month === 3) return day <= 15;
    return false;
}

/** 房子默认的常态室温：没取到天气、或没有暖气又不冷的时候用。 */
export const ROOM_BASELINE_C = 20;

/**
 * 室内气温。供暖季暖气把屋子稳在二十度上下、外面越冷烧得越足；
 * 不供暖时靠隔热，屋里比屋外高约三度，夏天有空调压两度。
 */
export function indoorTemperature(outdoor: number, at: Date, heating = inHeatingSeason(at)): number {
    const value = heating
        ? ROOM_BASELINE_C + Math.min(2, Math.max(0.5, (5 - outdoor) * 0.15))
        : outdoor >= 28 ? outdoor - 2 : outdoor + 3;
    return Math.round(Math.min(30, Math.max(15, value)) * 10) / 10;
}

/**
 * 这一刻某处屋里的气温。室外取真实天气的“此刻气温”，取不到就退回季节常态并标 season，
 * 让调用方自己决定要不要拿这个数当实况。
 */
export function climateAt(
    place: Place, weather: DayWeather | undefined, at: Date, heating = inHeatingSeason(at),
): ClimateReading {
    const outdoor = weather?.now?.temp;
    if (outdoor === undefined || !Number.isFinite(outdoor)) {
        return { place, outdoor: null, indoor: ROOM_BASELINE_C, heating, source: 'season' };
    }
    return { place, outdoor, indoor: indoorTemperature(outdoor, at, heating), heating, source: 'weather' };
}

/** 一天里真实的逐小时气温（world/weather.ts 的 WeatherStore.hours，键是本地时的 'YYYY-MM-DDTHH'）。 */
export interface HourlySample { hour: string; temp: number }

const pad = (value: number) => String(value).padStart(2, '0');
const hourKey = (at: Date) => `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}T${pad(at.getHours())}`;

/**
 * 某一刻的室外气温：在相邻两个钟头之间按分钟插值。
 * 这一小时没有真实数据就返回 null——不拿最近的钟头顶替，也不退回气候常态。
 */
export function outdoorAt(samples: readonly HourlySample[], at: Date): number | null {
    const index = new Map(samples.map(sample => [sample.hour, sample.temp] as const));
    const hourStart = new Date(at);
    hourStart.setMinutes(0, 0, 0);
    const here = index.get(hourKey(hourStart));
    if (here === undefined) return null;
    const next = index.get(hourKey(new Date(hourStart.getTime() + 3_600_000)));
    if (next === undefined) return here;
    const fraction = (at.getTime() - hourStart.getTime()) / 3_600_000;
    return Math.round((here + (next - here) * fraction) * 10) / 10;
}

/** 逐小时气温推这一刻的屋里温度；这一小时没数据就走和 climateAt 一样的季节退回。 */
export function climateFromHourly(
    place: Place, samples: readonly HourlySample[], at: Date, heating = inHeatingSeason(at),
): ClimateReading {
    const outdoor = outdoorAt(samples, at);
    if (outdoor === null) {
        return { place, outdoor: null, indoor: ROOM_BASELINE_C, heating, source: 'season' };
    }
    return { place, outdoor, indoor: indoorTemperature(outdoor, at, heating), heating, source: 'weather' };
}
