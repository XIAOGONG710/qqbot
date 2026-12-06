import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { ROOM_BASELINE_C, climateAt, inHeatingSeason, indoorTemperature } from '../src/world/climate.ts';
import type { DayWeather } from '../src/world/weather.ts';

const at = (iso: string) => new Date(iso);

describe('供暖季', () => {
    test('十一月十五日开始，三月十五日结束', () => {
        assert.equal(inHeatingSeason(at('2026-11-14T12:00:00+08:00')), false);
        assert.equal(inHeatingSeason(at('2026-11-15T12:00:00+08:00')), true);
        assert.equal(inHeatingSeason(at('2026-12-06T12:00:00+08:00')), true);
        assert.equal(inHeatingSeason(at('2027-03-15T12:00:00+08:00')), true);
        assert.equal(inHeatingSeason(at('2027-03-16T12:00:00+08:00')), false);
        assert.equal(inHeatingSeason(at('2026-07-01T12:00:00+08:00')), false);
    });
});

describe('室内气温', () => {
    test('供暖季屋里稳在二十度上下，外面越冷给得越足', () => {
        assert.equal(indoorTemperature(3, at('2026-12-06T12:00:00+08:00')), 20.5);
        assert.equal(indoorTemperature(-5, at('2026-12-06T12:00:00+08:00')), 21.5);
        assert.equal(indoorTemperature(10, at('2026-12-06T12:00:00+08:00')), 20.5);
    });

    test('不供暖时靠隔热，屋里比屋外高约三度', () => {
        assert.equal(indoorTemperature(20, at('2026-05-20T12:00:00+08:00')), 23);
        assert.equal(indoorTemperature(10, at('2026-05-20T12:00:00+08:00')), 15);
    });

    test('夏天有空调压两度，两头都夹在十五到三十度', () => {
        assert.equal(indoorTemperature(32, at('2026-07-20T12:00:00+08:00')), 30);
        assert.equal(indoorTemperature(-15, at('2026-12-20T12:00:00+08:00')), 22);
    });
});

describe('取某一处屋里的温度', () => {
    const weather: DayWeather = {
        rain: false, low: 0, high: 9, now: { text: '晴', temp: 3 },
    };

    test('有真实天气就用它，室外读数原样保留', () => {
        const reading = climateAt('school', weather, at('2026-12-06T12:00:00+08:00'));
        assert.deepEqual(reading, { place: 'school', outdoor: 3, indoor: 20.5, heating: true, source: 'weather' });
    });

    test('没取到天气就退回房间常态，并标 season 让调用方自己判断', () => {
        for (const missing of [undefined, { rain: false, low: 0, high: 9 } as DayWeather]) {
            const reading = climateAt('home', missing, at('2026-12-06T12:00:00+08:00'));
            assert.deepEqual(reading, { place: 'home', outdoor: null, indoor: ROOM_BASELINE_C, heating: true, source: 'season' });
        }
    });

    test('两处各给各的，不共用一个数', () => {
        const school = climateAt('school', weather, at('2026-12-06T12:00:00+08:00'));
        const home = climateAt('home', undefined, at('2026-12-06T12:00:00+08:00'));
        assert.notEqual(school.place, home.place);
        assert.equal(school.source, 'weather');
        assert.equal(home.source, 'season');
    });
});
