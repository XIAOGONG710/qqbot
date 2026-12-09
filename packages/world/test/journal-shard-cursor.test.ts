/**
 * 世界账分片模式的写侧游标（第十五批）：同一把租约内连续写不再整本重读。
 * 要钉住：同一天连写是纯命中、跨到更晚一天新分片也认、补写更早一天必须退回整本读、
 * 外部先追加时字节顺序（外部行在前）与数组顺序一致、外部截短当日分片由写后尺寸校验拦下、
 * 没接闸门时压根不建缓存。既有用例一个字没动，这里只加。
 */
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, rmSync, truncateSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

import { fileJournal, type ReadInfo } from '../src/store/journal.ts';
import { fileWriterGate } from '../src/store/writer-gate.ts';
import type { JournalRecord } from '../src/domain/types.ts';
import { shanghai } from './helpers.ts';

const ZONE = 'Asia/Shanghai';
const DAY0 = '2026-03-04';
const DAY1 = '2026-03-05';
const DAY2 = '2026-03-06';
const t0 = shanghai(DAY0, '08:30');
const t1 = shanghai(DAY1, '09:00');
const t2 = shanghai(DAY2, '10:15');

const tick = (at: number): JournalRecord => ({ type: 'tick', at });
const receipt = (at: number): JournalRecord => ({ type: 'receipt', at, receipt: { at, place: '食堂' } });
const lineOf = (r: JournalRecord): string => `${JSON.stringify(r)}\n`;

const cleanup: string[] = [];
after(() => {
  for (const d of cleanup) rmSync(d, { recursive: true, force: true });
});
function dir(): string {
  const d = mkdtempSync(join(tmpdir(), 'world-shard-cursor-'));
  cleanup.push(d);
  return d;
}
/** 默认分片目录就是 `days/`，测试直接照这个口径摆文件 */
const shardOf = (d: string, key: string): string => join(d, 'days', `${key}.jsonl`);
function shardJournal(p: string, gate: ReturnType<typeof fileWriterGate> | undefined, reads: ReadInfo[]) {
  return fileJournal(p, gate, { shards: true, zone: ZONE, onRead: (i) => { reads.push(i); } });
}

test('同一天租约内连写：第二次全量读是纯命中，一条都不重新 parse，内容仍等于无缓存整本读', async () => {
  const d = dir();
  const p = join(d, 'journal.jsonl');
  const gate = fileWriterGate(p);
  const reads: ReadInfo[] = [];
  const journal = shardJournal(p, gate, reads);
  const a = tick(t1);
  const b = receipt(t1 + 1000);
  const c = tick(t1 + 2000);
  await gate.exclusive(async () => {
    await journal.append(a);
    await journal.append(b);
    await journal.readAll(); // 建游标
    reads.length = 0;
    await journal.append(c);
    const all = await journal.readAll();
    assert.deepEqual(all, [a, b, c], '三条都在，顺序是写入序');
    assert.equal(reads[0]?.cached, true, '连写之后仍是纯命中');
    assert.equal(reads[0]?.parsedLines, 0, '一条都没重新 parse');
    assert.equal(reads[0]?.tailBytes, 0, '没从盘上读任何内容');
    const oracle = await fileJournal(p, undefined, { shards: true, zone: ZONE }).readAll();
    assert.deepEqual(all, oracle, '与没缓存的新实例整本读逐字段一致');
  });
});

test('跨到更晚的一天：凭空多出的新分片也认，名单与游标一起更新，顺序仍是旧日在前', async () => {
  const d = dir();
  const p = join(d, 'journal.jsonl');
  const gate = fileWriterGate(p);
  const reads: ReadInfo[] = [];
  const journal = shardJournal(p, gate, reads);
  const old = tick(t1);
  const fresh = receipt(t2);
  await gate.exclusive(async () => {
    await journal.append(old);
    await journal.readAll(); // 只有一天
    reads.length = 0;
    await journal.append(fresh); // 这里会新建 days/2026-03-06.jsonl
    const all = await journal.readAll();
    assert.deepEqual(all, [old, fresh], '新分片排在旧分片之后');
    assert.equal(reads[0]?.cached, true, '新一天没把缓存打回去');
    assert.equal(reads[0]?.parsedLines, 0, '新分片里那行是自己写的，不用回读');
    const oracle = await fileJournal(p, undefined, { shards: true, zone: ZONE }).readAll();
    assert.deepEqual(all, oracle, '逐字段一致');
    // 名单确实长了：绕过缓存再读一次应当看得见两天
    const again = shardJournal(p, gate, reads);
    const merged = await again.readAll();
    assert.deepEqual(merged, [old, fresh], '新实例整本读给出同样的合并结果');
  });
});

test('补写更早的一天：这行要插在合并顺序中间，游标不认，退回整本重读但内容仍然对', async () => {
  const d = dir();
  const p = join(d, 'journal.jsonl');
  const gate = fileWriterGate(p);
  const reads: ReadInfo[] = [];
  const journal = shardJournal(p, gate, reads);
  const later = tick(t2);
  const backfill = receipt(t0);
  await gate.exclusive(async () => {
    await journal.append(later);
    await journal.readAll();
    reads.length = 0;
    await journal.append(backfill); // 落回 DAY0，排在 DAY2 之前
    const all = await journal.readAll();
    assert.equal(reads[0]?.cached, false, '缓存作废，读了盘');
    assert.equal(reads[0]?.parsedLines, 2, '整本重读：两行都重新 parse');
    assert.deepEqual(all, [backfill, later], '合并顺序按日期，补写那行在最前');
    const oracle = await fileJournal(p, undefined, { shards: true, zone: ZONE }).readAll();
    assert.deepEqual(all, oracle, '与无缓存整本读一致，没多没少');
  });
});

test('外部先往当日分片追加、我们再写：它的行排在前面，readAll 已是纯命中', async () => {
  const d = dir();
  const p = join(d, 'journal.jsonl');
  const gate = fileWriterGate(p);
  const reads: ReadInfo[] = [];
  const journal = shardJournal(p, gate, reads);
  const seed = tick(t1);
  const theirs = receipt(t1 + 60_000); // 绕过闸门直接落盘
  const ours = tick(t1 + 120_000);
  await gate.exclusive(async () => {
    await journal.append(seed);
    await journal.readAll();
    appendFileSync(shardOf(d, DAY1), lineOf(theirs), 'utf8');
    reads.length = 0;
    await journal.append(ours);
    const all = await journal.readAll();
    assert.deepEqual(all, [seed, theirs, ours], '外部那行排在我们的行之前（与字节序一致）');
    assert.equal(reads[0]?.cached, true, '外部那行在 append 里就被吸收，读的时候已是纯命中');
    assert.equal(reads[0]?.parsedLines, 0, '一条都不用重 parse');
    assert.equal(reads[0]?.tailBytes, 0, 'readAll 没读盘；append 内部那次自愈读不计入 onRead');
    const oracle = await fileJournal(p, undefined, { shards: true, zone: ZONE }).readAll();
    assert.deepEqual(all, oracle, '逐字段一致');
  });
});

test('外部把当日分片截短（整行砍掉）：写后尺寸对不上，游标不认领，退回整本重读', async () => {
  const d = dir();
  const p = join(d, 'journal.jsonl');
  const gate = fileWriterGate(p);
  const reads: ReadInfo[] = [];
  const journal = shardJournal(p, gate, reads);
  const a = tick(t1);
  const b = receipt(t1 + 1000);
  const c = tick(t1 + 2000);
  await gate.exclusive(async () => {
    await journal.append(a);
    await journal.append(b);
    await journal.readAll();
    truncateSync(shardOf(d, DAY1), Buffer.byteLength(lineOf(a), 'utf8')); // 整行砍掉 b，留完整行边界
    reads.length = 0;
    await journal.append(c);
    const all = await journal.readAll();
    assert.equal(reads[0]?.cached, false, '尺寸对不上，缓存作废');
    assert.deepEqual(all, [a, c], '截掉那行没了，我们刚写的那行还在（整本重读）');
    const oracle = await fileJournal(p, undefined, { shards: true, zone: ZONE }).readAll();
    assert.deepEqual(all, oracle, '与无缓存整本读一致');
  });
});

test('没接闸门的分片账本：照旧能读写，但不建缓存，每次都是整本读', async () => {
  const d = dir();
  const p = join(d, 'journal.jsonl');
  const reads: ReadInfo[] = [];
  const journal = shardJournal(p, undefined, reads);
  const a = tick(t1);
  const b = receipt(t2);
  await journal.append(a);
  await journal.append(b);
  assert.deepEqual(await journal.readAll(), [a, b]);
  reads.length = 0;
  assert.deepEqual(await journal.readAll(), [a, b]);
  assert.equal(reads[0]?.cached, false, '没持租就不缓存');
  assert.equal(reads[0]?.parsedLines, 2, '每次都是整本读');
});
