// 学期第几周按日历天算：跨夏令时那一周本地只有 23 小时，旧的本地毫秒差会少算一周。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classesOn, type Schedule } from '../src/life/schedule.ts';

const day = (s: string) => new Date(`${s}T12:00:00`);
const schedule: Schedule = {
    sleep: '02:00', wake: { early: '07:40', lazy: '09:30', earlySlot: '1' },
    periods: { '1': { start: '08:20', end: '09:50' } },
    semester: { start: '2026-03-02', weeks: 20 },
    holidays: [], makeups: [], kinds: { hard: {}, machine: {}, water: {}, pe: {} },
    courses: [
        { day: 1, slot: '1', weeks: '1', kind: 'hard', name: '第一周课' },
        { day: 1, slot: '1', weeks: '2', kind: 'hard', name: '第二周课' },
    ],
    free: { morning: ['合成上午'], afternoon: ['合成下午'], evening: ['合成晚上'], afternoonFrom: '12:00', eveningFrom: '18:00' }, where: '合成地点',
};

test('跨夏令时：03-09 仍是第 2 周；开学当周第 1 周、开学前第 0 周', () => {
    const previous = process.env.TZ;
    process.env.TZ = 'America/New_York';
    try {
        assert.deepEqual(classesOn(schedule, day('2026-03-09')).lessons.map(l => l.name), ['第二周课']);
        assert.deepEqual(classesOn(schedule, day('2026-03-02')).lessons.map(l => l.name), ['第一周课']);
        assert.deepEqual(classesOn(schedule, day('2026-03-01')).lessons.map(l => l.name), []);
    } finally {
        if (previous === undefined) delete process.env.TZ; else process.env.TZ = previous;
    }
});
