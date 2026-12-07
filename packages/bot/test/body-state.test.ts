import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readBodyState } from '../src/body/body-state.ts';

const dir = mkdtempSync(join(tmpdir(), 'body-state-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const at = (name: string) => join(dir, name);
const write = (name: string, content: string) => {
    const path = at(name);
    writeFileSync(path, content, 'utf8');
    return path;
};
const now = () => new Date('2026-12-07T12:00:00+08:00');
const file = (readouts: Record<string, unknown>, stamp = '2026-12-07T11:59:00+08:00') => JSON.stringify({
    at: stamp, minute: 719, source: 'sim-body-day', readouts,
});

describe('readBodyState', () => {
    test('文件不存在返回 null', () => {
        assert.equal(readBodyState(at('missing.json'), now(), 30), null);
    });

    test('JSON 坏了返回 null', () => {
        assert.equal(readBodyState(write('broken.json', '{not json'), now(), 30), null);
    });

    test('过期返回 null', () => {
        const path = write('stale.json', file({ hr: 70 }, '2026-12-07T10:00:00+08:00'));
        assert.equal(readBodyState(path, now(), 30), null);
    });

    test('正常文件字段都读出来，at 是 Date 实例', () => {
        const path = write('fresh.json', file({
            coreTemp: 36.7, skinTemp: 33.5, hr: 70.1, map: 92.6, spo2: 98, glucose: 5.4,
        }));
        const state = readBodyState(path, now(), 30);
        assert.notEqual(state, null);
        assert.ok(state!.at instanceof Date);
        assert.equal(state!.at.toISOString(), '2026-12-07T03:59:00.000Z');
        assert.equal(state!.minute, 719);
        assert.deepEqual(state!.readouts, {
            coreTemp: 36.7, skinTemp: 33.5, hr: 70.1, map: 92.6, spo2: 98, glucose: 5.4,
        });
    });

    test('readouts 里的非法值被丢掉，其余还在', () => {
        // JSON.stringify 把 NaN 写成 null；它和字符串、null 一样不是有限数字，都必须丢掉。
        const path = write('invalid.json', file({
            coreTemp: '36.7', skinTemp: NaN, hr: null,
            map: 92.6, spo2: 98, glucose: 5.4, weird: 1,
        }));
        assert.deepEqual(readBodyState(path, now(), 30)?.readouts, { map: 92.6, spo2: 98, glucose: 5.4 });
    });
});
