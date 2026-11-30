// 坏状态文件的隔离必须走可注入的 fileOps.renameSync，并对暂时性 EPERM 重试一次，
// 不能一次失败就放弃隔离、让下一次写入把坏文件覆盖掉。
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileOps, readJsonOr } from '../src/memory/json-file.ts';

test('隔离坏文件走可注入的 renameSync，暂时占住时重试后再挪', () => {
    const dir = mkdtempSync(join(tmpdir(), 'qqbot-quarantine-'));
    const original = fileOps.renameSync;
    const originalDelays = fileOps.writeDelaysMs;
    try {
        const path = join(dir, 'state.json');
        writeFileSync(path, '{ 半截 json', 'utf8');

        let calls = 0;
        fileOps.renameSync = ((from: string, to: string) => {
            calls++;
            if (calls === 1) throw Object.assign(new Error('文件被占用'), { code: 'EPERM' });
            return original(from, to);
        }) as typeof original;
        fileOps.writeDelaysMs = [0, 0];

        const logs: string[] = [];
        assert.deepEqual(readJsonOr(path, { fallback: true }, m => logs.push(m), { label: '测试状态' }), { fallback: true });

        // 正例：走了注入层，第一次 EPERM 后重试成功
        assert.equal(calls, 2, '隔离应走 fileOps.renameSync 并在暂时失败后重试');
        const asides = readdirSync(dir).filter(f => f.includes('.corrupt-'));
        assert.equal(asides.length, 1, '坏文件应被挪到一边');
        assert.equal(readFileSync(join(dir, asides[0]!), 'utf8'), '{ 半截 json');
        assert.match(logs.join('\n'), /读不了.*挪到.*从头开始/);

        // 反例：持续失败时不假装挪走了，也不动原文件
        const path2 = join(dir, 'other.json');
        writeFileSync(path2, '{ 半截', 'utf8');
        fileOps.renameSync = (() => { throw Object.assign(new Error('一直占住'), { code: 'EPERM' }); }) as typeof original;
        const logs2: string[] = [];
        assert.deepEqual(readJsonOr(path2, { fallback: 2 }, m => logs2.push(m), { label: '测试状态' }), { fallback: 2 });
        assert.equal(readFileSync(path2, 'utf8'), '{ 半截', '挪不动时不能动原文件');
        assert.match(logs2.join('\n'), /暂时挪不动/);
    } finally {
        fileOps.renameSync = original;
        fileOps.writeDelaysMs = originalDelays;
        rmSync(dir, { recursive: true, force: true });
    }
});
