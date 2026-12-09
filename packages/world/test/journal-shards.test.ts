/**
 * 账本按日落盘（第十二批）。
 * 要钉住的口径：默认关着时一字不变；开着时老账本冻结不搬、读时「老前新后」合并；
 * 剪枝只按文件名，剪掉的旧文件真不被打开；坏名字与缺 zone 各提示一次；闸门在任何落盘动作之前。
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

import { fileJournal } from '../src/store/journal.ts';
import { fileWriterGate, type WriterGate } from '../src/store/writer-gate.ts';
import { localDateKey } from '../src/domain/time.ts';
import { shanghai } from './helpers.ts';
import type { JournalRecord } from '../src/domain/types.ts';

const ZONE = 'Asia/Shanghai';

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'world-shard-'));
}
function tick(at: number): JournalRecord {
  return { type: 'tick', at };
}
function linesOf(file: string): JournalRecord[] {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as JournalRecord);
}
/** 换掉 console.warn 跑一段异步，返回结果与被喊到的消息（用完必须还原） */
async function captureWarn<T>(fn: () => Promise<T>): Promise<{ value: T; warned: string[] }> {
  const original = console.warn;
  const warned: string[] = [];
  console.warn = (...args: unknown[]) => { warned.push(args.join(' ')); };
  try {
    return { value: await fn(), warned };
  } finally {
    console.warn = original;
  }
}

const cleanup: string[] = [];
after(() => {
  for (const d of cleanup) rmSync(d, { recursive: true, force: true });
});
function dir(): string {
  const d = tempDir();
  cleanup.push(d);
  return d;
}

test('默认关着：只写那一个文件，不造分片目录', async () => {
  const d = dir();
  const journalPath = join(d, 'journal.jsonl');
  const journal = fileJournal(journalPath);
  await journal.append(tick(shanghai('2026-12-09', '08:00')));
  assert.equal(linesOf(journalPath).length, 1);
  assert.equal(existsSync(join(d, 'days')), false, '没开分片就不该凭空造 days 目录');
});

test('开了分片：按她的时区切日期，老账本一个字节都不写', async () => {
  const d = dir();
  const journalPath = join(d, 'journal.jsonl');
  const journal = fileJournal(journalPath, undefined, { shards: true, zone: ZONE });
  const before = shanghai('2026-12-09', '23:30');
  const afterMid = shanghai('2026-12-10', '00:10');
  await journal.append(tick(before));
  await journal.append(tick(afterMid));
  const days = join(d, 'days');
  assert.equal(linesOf(join(days, '2026-12-09.jsonl')).length, 1, '跨午夜要落到两天的文件里');
  assert.equal(linesOf(join(days, '2026-12-10.jsonl')).length, 1);
  assert.equal(existsSync(journalPath), false, '开分片后不该再碰老账本');
});

test('切日用的时区就是给的那个：同一时刻 UTC 与上海差一天', async () => {
  const d = dir();
  // 2026-12-09T16:30Z = 北京 2026-12-10 00:30
  const at = shanghai('2026-12-10', '00:30');
  assert.equal(localDateKey(at, 'UTC'), '2026-12-09');
  assert.equal(localDateKey(at, ZONE), '2026-12-10');
  const utcPath = join(d, 'utc', 'journal.jsonl');
  const shPath = join(d, 'sh', 'journal.jsonl');
  await fileJournal(utcPath, undefined, { shards: true, zone: 'UTC' }).append(tick(at));
  await fileJournal(shPath, undefined, { shards: true, zone: ZONE }).append(tick(at));
  assert.equal(existsSync(join(d, 'utc', 'days', '2026-12-09.jsonl')), true);
  assert.equal(existsSync(join(d, 'sh', 'days', '2026-12-10.jsonl')), true);
});

test('老账本冻结在前、分片按日期接后；顺序不按 at 重排', async () => {
  const d = dir();
  const journalPath = join(d, 'journal.jsonl');
  const days = join(d, 'days');
  mkdirSync(days, { recursive: true });
  const d1 = shanghai('2026-12-01', '09:00');
  const d2 = shanghai('2026-12-02', '09:00');
  const d3 = shanghai('2026-12-03', '09:00');
  writeFileSync(journalPath, `${JSON.stringify(tick(d3))}\n${JSON.stringify(tick(d1))}\n`, 'utf8');
  writeFileSync(join(days, '2026-12-02.jsonl'), `${JSON.stringify(tick(d2))}\n`, 'utf8');
  const journal = fileJournal(journalPath, undefined, { shards: true, zone: ZONE });
  const merged = await journal.readAll();
  assert.deepEqual(merged.map((r) => r.at), [d3, d1, d2], '老账本里那行补记的「迟到」保持在它写下的位置');
});

test('readRange 剪掉旧日期的分片：被剪的文件根本没被打开', async () => {
  const d = dir();
  const journalPath = join(d, 'journal.jsonl');
  const days = join(d, 'days');
  mkdirSync(days, { recursive: true });
  const old = shanghai('2026-12-01', '09:00');
  const fresh = shanghai('2026-12-05', '09:00');
  // 旧分片里塞一行「读到我就会留下记号」的数据；再故意写成能被 parse 的样子
  writeFileSync(join(days, '2026-12-01.jsonl'), `${JSON.stringify(tick(old))}\nnot json {{\n`, 'utf8');
  writeFileSync(join(days, '2026-12-05.jsonl'), `${JSON.stringify(tick(fresh))}\n`, 'utf8');
  const journal = fileJournal(journalPath, undefined, { shards: true, zone: ZONE });
  const rows = await journal.readRange(shanghai('2026-12-04', '00:00'));
  assert.deepEqual(rows.map((r) => r.at), [fresh], '旧日期整片不读，里面的坏行也就不会碍事');
  const all = await journal.readAll();
  assert.deepEqual(all.map((r) => r.at), [old, fresh], '全量读时坏行跳过，好行留着');
});

test('老账本在 from 之前也照读，只按 at 过滤', async () => {
  const d = dir();
  const journalPath = join(d, 'journal.jsonl');
  const days = join(d, 'days');
  mkdirSync(days, { recursive: true });
  const early = shanghai('2026-11-01', '08:00');
  const inRange = shanghai('2026-12-06', '08:00');
  writeFileSync(journalPath, `${JSON.stringify(tick(early))}\n${JSON.stringify(tick(inRange))}\n`, 'utf8');
  const rows = await fileJournal(journalPath, undefined, { shards: true, zone: ZONE })
    .readRange(shanghai('2026-12-01', '00:00'));
  assert.deepEqual(rows.map((r) => r.at), [inRange], '冻结的老账本太小、不剪，只过滤');
});

test('分片目录里的怪名字不当天账本读，并提示一次', async () => {
  const d = dir();
  const journalPath = join(d, 'journal.jsonl');
  const days = join(d, 'days');
  mkdirSync(days, { recursive: true });
  const fresh = shanghai('2026-12-07', '08:00');
  writeFileSync(join(days, 'notes.txt'), `${JSON.stringify(tick(0))}\n`, 'utf8');
  writeFileSync(join(days, '2026-13-99.jsonl'), `${JSON.stringify(tick(1))}\n`, 'utf8');
  writeFileSync(join(days, '2026-12-07.jsonl'), `${JSON.stringify(tick(fresh))}\n`, 'utf8');
  const journal = fileJournal(journalPath, undefined, { shards: true, zone: ZONE });
  const first = await captureWarn(() => journal.readRange(shanghai('2026-12-01', '00:00')));
  assert.deepEqual(first.value.map((r) => r.at), [fresh]);
  assert.equal(first.warned.length, 1, '怪名字要喊一次');
  assert.match(first.warned[0] ?? '', /不像日期的文件/);
  const again = await captureWarn(() => journal.readAll());
  assert.deepEqual(again.value.map((r) => r.at), [fresh], '形状对但不是日历上一天的文件不能混进全量读');
  assert.equal(again.warned.length, 0, '同一个目录只喊一次，别刷屏');
});

test('开了分片没给 zone：提示一次并按 UTC 切', async () => {
  const d = dir();
  const journalPath = join(d, 'journal.jsonl');
  const at = shanghai('2026-12-10', '00:30');
  const warned = await captureWarn(() => Promise.resolve(fileJournal(journalPath, undefined, { shards: true })));
  assert.equal(warned.warned.length, 1);
  assert.match(warned.warned[0] ?? '', /没给 zone/);
  const quiet = await captureWarn(() => Promise.resolve(fileJournal(journalPath, undefined, { shards: true })));
  assert.equal(quiet.warned.length, 0, '同一个账本只提示一次');
  const journal = fileJournal(join(d, 'other.jsonl'), undefined, { shards: true, zone: 'UTC' });
  await journal.append(tick(at));
  assert.equal(existsSync(join(d, 'days', '2026-12-09.jsonl')), true, '按 UTC 切就是前一天');
});

test('日历上不存在的那天不算分片，闰日算', async () => {
  const d = dir();
  const days = join(d, 'days');
  mkdirSync(days, { recursive: true });
  const real = shanghai('2026-12-09', '08:00');
  writeFileSync(join(days, '2026-02-30.jsonl'), `${JSON.stringify(tick(1))}\n`, 'utf8');
  writeFileSync(join(days, '2026-12-09.jsonl'), `${JSON.stringify(tick(real))}\n`, 'utf8');
  writeFileSync(join(d, 'journal.jsonl'), '', 'utf8');
  const leapDays = join(d, 'leap', 'days');
  mkdirSync(leapDays, { recursive: true });
  const leap = shanghai('2024-02-29', '08:00');
  writeFileSync(join(leapDays, '2024-02-29.jsonl'), `${JSON.stringify(tick(leap))}\n`, 'utf8');
  const bad = await captureWarn(() => fileJournal(join(d, 'journal.jsonl'), undefined, { shards: true, zone: ZONE }).readAll());
  assert.deepEqual(bad.value.map((r) => r.at), [real]);
  assert.equal(bad.warned.length, 1);
  const ok = await captureWarn(() => fileJournal(join(d, 'leap', 'journal.jsonl'), undefined, { shards: true, zone: ZONE }).readAll());
  assert.deepEqual(ok.value.map((r) => r.at), [leap], '闰日是真存在的一天，要读得到');
  assert.equal(ok.warned.length, 0);
});

test('闸门罩住分片写入：没持锁连目录都不造', async () => {
  const d = dir();
  const journalPath = join(d, 'journal.jsonl');
  const gate: WriterGate = fileWriterGate(journalPath);
  const journal = fileJournal(journalPath, gate, { shards: true, zone: ZONE });
  await assert.rejects(() => journal.append(tick(shanghai('2026-12-08', '08:00'))), /写账本得先拿闸门/);
  assert.equal(existsSync(join(d, 'days')), false, 'assertHeld 在任何落盘动作之前');
  await gate.exclusive(async () => {
    await journal.append(tick(shanghai('2026-12-08', '08:00')));
  });
  assert.equal(linesOf(join(d, 'days', '2026-12-08.jsonl')).length, 1);
});

// 第十六批：整本读改成并发发出去（保序分池），这里钉两件事——并发不能打乱合并顺序；
// parseText 去掉逐行 trim 之后，CRLF / 空行 / 坏行的取舍结果跟原来一模一样。
test('四十个分片并发读：合并顺序仍是老账本在前、分片按日期升序', async () => {
  const d = dir();
  const journalPath = join(d, 'journal.jsonl');
  const dayDir = join(d, 'days');
  mkdirSync(dayDir, { recursive: true });
  const keyOf = (n: number) => new Date(Date.UTC(2026, 4, 1 + n)).toISOString().slice(0, 10);
  // 老账本装 cutoff 之前的两天，分片装 40 天，故意让分片日期跨过整月
  writeFileSync(journalPath, [shanghai('2026-04-28', '09:00'), shanghai('2026-04-29', '21:00')].map((at) => `${JSON.stringify(tick(at))}\n`).join(''), 'utf8');
  for (let n = 0; n < 40; n++) {
    const key = keyOf(n);
    const recs = [shanghai(key, '00:30'), shanghai(key, '08:00'), shanghai(key, '20:00')];
    writeFileSync(join(dayDir, `${key}.jsonl`), recs.map((at) => `${JSON.stringify(tick(at))}\n`).join(''), 'utf8');
  }
  const rows = await fileJournal(journalPath, undefined, { shards: true, zone: ZONE }).readAll();
  assert.equal(rows.length, 2 + 40 * 3, '一个都不能漏');
  const keys = rows.map((r) => localDateKey(r.at, ZONE));
  assert.deepEqual(keys.slice(0, 2), ['2026-04-28', '2026-04-29'], '老账本永远在最前');
  for (let i = 2; i < keys.length; i++) assert.ok(keys[i]! >= keys[i - 1]!, `第 ${i} 条把顺序打乱了：${keys[i - 1]} → ${keys[i]}`);
  assert.deepEqual([...new Set(keys.slice(2))], Array.from({ length: 40 }, (_, n) => keyOf(n)), '分片按日期升序，每天三条连着');
});

test('分片里的 CRLF、空行、坏行：能读的照旧读，坏的一行拖不垮整本', async () => {
  const d = dir();
  const journalPath = join(d, 'journal.jsonl');
  const dayDir = join(d, 'days');
  mkdirSync(dayDir, { recursive: true });
  const a = shanghai('2026-07-01', '08:00');
  const b = shanghai('2026-07-01', '19:30');
  const c = shanghai('2026-07-01', '22:00');
  const junk = [
    `${JSON.stringify(tick(a))}\r\n`, // CRLF 行（外部编辑器写出来的）
    '\r\n',                            // 空行
    '\t   \n',                         // 只有空白的一行
    '{"note":"半截的片段 {\n',          // 行内再套 { 的坏行
    `   ${JSON.stringify(tick(b))}   \n`, // 前后带空白的一行好数据
    `${JSON.stringify(tick(c))}`,      // 末行没有换行：留着下次补，这次不读
  ].join('');
  writeFileSync(join(dayDir, '2026-07-01.jsonl'), junk, 'utf8');
  const rows = await fileJournal(journalPath, undefined, { shards: true, zone: ZONE }).readAll();
  assert.deepEqual(rows.map((r) => r.at), [a, b], 'CRLF 和带空白的行读得出来，坏行与末行无换行的片段跳过');
});

