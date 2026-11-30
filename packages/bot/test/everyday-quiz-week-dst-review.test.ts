// 小测的学期周数按 UTC 日历天算：跨夏令时那一周本地只有 23 小时，不能让小测早一周/晚一周。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { quizzesOn } from '../src/life/everyday.ts';
import type { Schedule } from '../src/life/schedule.ts';

const schedule: Schedule = {
    sleep: '02:00', wake: { early: '07:40', lazy: '09:30', earlySlot: '1' },
    periods: { '1': { start: '08:20', end: '09:50' } }, semester: { start: '2026-03-02', weeks: 20 },
    holidays: [], makeups: [], kinds: { hard: {}, machine: {}, water: {}, pe: {} },
    courses: [{ day: 1, slot: '1', weeks: '1-20', kind: 'hard', name: '高等数学', quiz: { kind: 'math' } }],
    free: { morning: ['合成上午'], afternoon: ['合成下午'], evening: ['合成晚上'], afternoonFrom: '12:00', eveningFrom: '18:00' }, where: '合成地点',
};

test('跨夏令时后小测仍落在同一周（03-23 第 4 周有，03-30 第 5 周没有）', () => {
    const previous = process.env.TZ;
    try {
        assert.deepEqual(quizzesOn(schedule, new Date('2026-03-23T12:00:00')).map(q => q.course), ['高等数学']);
        assert.deepEqual(quizzesOn(schedule, new Date('2026-03-30T12:00:00')).map(q => q.course), []);

        process.env.TZ = 'America/New_York';
        assert.deepEqual(quizzesOn(schedule, new Date('2026-03-23T12:00:00')).map(q => q.course), ['高等数学'], '夏令时那周之后不能错位');
        assert.deepEqual(quizzesOn(schedule, new Date('2026-03-30T12:00:00')).map(q => q.course), []);
    } finally {
        if (previous === undefined) delete process.env.TZ; else process.env.TZ = previous;
    }
});
