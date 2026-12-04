import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import test from 'node:test';
import * as protocol from '@qqbot/mobile-companion/protocol';
import * as limits from '../protocol-limits.js';

// 硬编码改造第八批：PWA 是零依赖页面、读不了 protocol.ts，只能抄一份协议常数；这里保证抄的那份和协议一致，
// 而且 app.js 不再在别处另写一遍。
const read = (name: string) => readFile(resolve(import.meta.dirname, '..', name), 'utf8');

test('PWA 抄的协议常数和共享协议逐个一致', () => {
    assert.equal(limits.PROTOCOL_VERSION, protocol.PROTOCOL_VERSION);
    assert.equal(limits.MAX_MEDIA_BYTES, protocol.MAX_MEDIA_BYTES);
    assert.equal(limits.MAX_CLOCK_SKEW_MS, protocol.MAX_CLOCK_SKEW_MS);
});

test('app.js 只从 protocol-limits.js 拿这几个数，不再自己写', async () => {
    const source = await read('app.js');
    assert.match(source, /from '\.\/protocol-limits\.js'/);
    assert.doesNotMatch(source, /8 \* 1024 \* 1024|5 \* 60_000|\bv: 1\b|\.v !== 1\b/);
});

test('离线缓存带上 protocol-limits.js（不然离线时 app.js 加载失败）', async () => {
    const sw = await read('sw.js');
    assert.match(sw, /'\.\/protocol-limits\.js'/);
});
