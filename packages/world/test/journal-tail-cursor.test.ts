/**
 * 世界账尾游标（第十四批，第十七批按 0361 改了口径）：文件只追加时，只读新尾、只 parse 新行。
 * 要钉住：整本重读的失效证据全在字节上（截短 / 分片名单变 / 分片模式下老账本变 / 同尺寸但 mtime 变了），
 * **换租约本身不再作废旧游标**（跨租约命中、上一任写的行必须读得回来），
 * 半行不重复计也不吞、append 顺带推进游标、readRange miss 不建游标、onRead 分开报盘次与行数。
 * 全程合成数据，不碰真实角色资料。
 */
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

import { fileJournal, type ReadInfo } from '../src/store/journal.ts';
import { fileWriterGate, LEASE_STALE_MS } from '../src/store/writer-gate.ts';
import type { JournalRecord } from '../src/domain/types.ts';

const ZONE = 'Asia/Shanghai';
const BASE = Date.UTC(2026, 0, 1);
const tick = (at: number): JournalRecord => ({ type: 'tick', at });
const receipt = (at: number): JournalRecord => ({ type: 'receipt', at, receipt: { at, place: '图书馆' } });
const line = (r: JournalRecord): string => `${JSON.stringify(r)}\n`;
const lines = (rs: JournalRecord[]): string => rs.map(line).join('');

const cleanup: string[] = [];
after(() => {
  for (const d of cleanup) rmSync(d, { recursive: true, force: true });
});
function dir(): string {
  const d = mkdtempSync(join(tmpdir(), 'world-tail-'));
  cleanup.push(d);
  return d;
}

test('等价性 oracle：全量读 → 外部追加三行 → 带游标读，与重新整本读逐字段一致（含顺序）', async () => {
  const d = dir();
  const p = join(d, 'journal.jsonl');
  const gate = fileWriterGate(p);
  const seed: JournalRecord[] = [tick(BASE), receipt(BASE + 1), tick(BASE + 2)];
  const extra: JournalRecord[] = [tick(BASE + 3), receipt(BASE + 4), tick(BASE + 5)];
  writeFileSync(p, lines(seed), 'utf8');
  const journal = fileJournal(p, gate);

  await gate.exclusive(async () => {
    assert.deepEqual(await journal.readAll(), seed, '第一次全量读建好游标');
    appendFileSync(p, lines(extra), 'utf8'); // 绕过闸门，逼游标走新尾
    const withCursor = await journal.readAll();
    const oracle = await fileJournal(p, undefined).readAll(); // 新实例、没缓存，整本重读
    assert.deepEqual(withCursor, oracle, '逐字段一致');
    assert.deepEqual(withCursor, [...seed, ...extra], '合并顺序仍是落盘序，不重排');
  });
});

test('外部追加一行：只 parse 新增行、只读新尾字节；外部截短：整本重读且不残留旧行', async () => {
  const d = dir();
  const p = join(d, 'journal.jsonl');
  const gate = fileWriterGate(p);
  const reads: ReadInfo[] = [];
  const journal = fileJournal(p, gate, { onRead: (i) => { reads.push(i); } });
  const seed = [tick(BASE), tick(BASE + 60_000), tick(BASE + 120_000)];
  writeFileSync(p, lines(seed), 'utf8');

  await gate.exclusive(async () => {
    await journal.readAll(); // 建游标
    const one = tick(BASE + 180_000);
    appendFileSync(p, line(one), 'utf8'); // 绕过闸门
    reads.length = 0;
    const after = await journal.readAll();
    assert.deepEqual(after, [...seed, one], '新增那行看得见');
    assert.equal(reads[0]?.cached, false, '读了盘');
    assert.equal(reads[0]?.parsedLines, 1, '只 parse 了新增那一行，没有全量 parse');
    assert.equal(reads[0]?.tailBytes, Buffer.byteLength(line(one)), '只读了新增那一段字节');

    // 截短：只留前两行
    writeFileSync(p, lines(seed.slice(0, 2)), 'utf8');
    reads.length = 0;
    const truncated = await journal.readAll();
    assert.deepEqual(truncated, seed.slice(0, 2), '被截掉的行不残留');
    assert.equal(reads[0]?.parsedLines, 2, '文件变小 → 整本重读，不拿旧游标');
    assert.equal(reads[0]?.tailBytes, 0, '整本重读不报尾字节');
  });
});

test('分片目录末尾多出一天：只读新分片，老账本不再整本重读', async () => {
  const d = dir();
  const p = join(d, 'journal.jsonl');
  const gate = fileWriterGate(p);
  const reads: ReadInfo[] = [];
  const journal = fileJournal(p, gate, { shards: true, zone: ZONE, onRead: (i) => { reads.push(i); } });
  const legacy = tick(BASE);
  writeFileSync(p, line(legacy), 'utf8');

  await gate.exclusive(async () => {
    assert.deepEqual(await journal.readAll(), [legacy]);
    const day1 = tick(BASE + 3_600_000);
    const day2a = tick(BASE + 86_400_000);
    const day2b = tick(BASE + 86_400_000 + 1);
    mkdirSync(join(d, 'days'), { recursive: true });
    writeFileSync(join(d, 'days', '2026-01-01.jsonl'), line(day1), 'utf8');
    writeFileSync(join(d, 'days', '2026-01-02.jsonl'), lines([day2a, day2b]), 'utf8');
    reads.length = 0;
    const after = await journal.readAll();
    assert.deepEqual(after, [legacy, day1, day2a, day2b], '新分片行一条不少，老前新后不重排');
    // 0362：名单只长尾巴 → 只读新增那两个分片的字节（老账本那 1 行不再 parse）。
    // 改之前这里是整本重读 parsedLines=4；账本一年长 365 个分片，每轮全读实测 429ms/轮。
    assert.equal(reads[0]?.parsedLines, 3, '只补新分片里的三行，老账本那行不重读');
    assert.equal(reads[0]?.cached, false, '确实读了盘');
    const again = await journal.readAll();
    assert.deepEqual(again, [legacy, day1, day2a, day2b]);
    assert.equal(reads[1]?.cached, true, '新分片的游标建好了，下一轮纯命中');
  });
});

test('分片目录中间插进一天（补写过去的日期）：名单前缀对不上，整本重读', async () => {
  const d = dir();
  const p = join(d, 'journal.jsonl');
  const gate = fileWriterGate(p);
  const reads: ReadInfo[] = [];
  const journal = fileJournal(p, gate, { shards: true, zone: ZONE, onRead: (i) => { reads.push(i); } });
  const legacy = tick(BASE);
  mkdirSync(join(d, 'days'), { recursive: true });
  writeFileSync(p, line(legacy), 'utf8');
  writeFileSync(join(d, 'days', '2026-01-02.jsonl'), line(tick(BASE + 86_400_000)), 'utf8');

  await gate.exclusive(async () => {
    assert.equal((await journal.readAll()).length, 2);
    // 外部往更早的一天塞了个分片：合并顺序里它要插在中间，增量拼不出来
    writeFileSync(join(d, 'days', '2026-01-01.jsonl'), line(tick(BASE + 3_600_000)), 'utf8');
    reads.length = 0;
    const after = await journal.readAll();
    assert.equal(after.length, 3, '补的那行也得读到，一条不能少');
    assert.equal(reads[0]?.parsedLines, 3, '新增分片排在中间 → 整本重读，不走增量');
    assert.deepEqual(after.map((r) => r.at), [BASE, BASE + 3_600_000, BASE + 86_400_000].map((at) => tick(at).at));
  });
});

test('租约释放再重拿（新 token）：字节一字没动就续用上一任游标', async () => {
  const d = dir();
  const p = join(d, 'journal.jsonl');
  const gate = fileWriterGate(p);
  const reads: ReadInfo[] = [];
  const journal = fileJournal(p, gate, { onRead: (i) => { reads.push(i); } });
  const seed = [tick(BASE), tick(BASE + 1)];
  writeFileSync(p, lines(seed), 'utf8');
  const tokens: string[] = [];

  await gate.exclusive(async (lease) => {
    tokens.push(lease.token);
    assert.deepEqual(await journal.readAll(), seed); // 建游标
  });
  await gate.exclusive(async (lease) => {
    tokens.push(lease.token);
    reads.length = 0;
    assert.deepEqual(await journal.readAll(), seed, '续用游标也不能少读一行');
    // 0361：作废判据在字节上，不在「换没换租约」上——尺寸和时间戳都没变就是纯命中
    assert.equal(reads[0]?.parsedLines, 0, '字节没动 → 跨租约纯命中');
  });
  assert.notEqual(tokens[0], tokens[1], '每次拿租约都是新 token');
});

test('上一任写过才释放：新租约第一次读必须把那几行读回来（0361 的核心安全性）', async () => {
  const d = dir();
  const p = join(d, 'journal.jsonl');
  const gate = fileWriterGate(p);
  const reads: ReadInfo[] = [];
  const journal = fileJournal(p, gate, { onRead: (i) => { reads.push(i); } });
  const seed = [tick(BASE), tick(BASE + 1)];
  const late = tick(BASE + 2);
  writeFileSync(p, lines(seed), 'utf8');

  await gate.exclusive(async () => {
    assert.deepEqual(await journal.readAll(), seed);
  });
  // 模拟上一任（或本进程外的写者）在两次租约之间往账本追加了一行
  appendFileSync(p, lines([late]), 'utf8');

  await gate.exclusive(async () => {
    reads.length = 0;
    assert.deepEqual(await journal.readAll(), [...seed, late], '上一任写下的必须读到');
    assert.equal(reads[0]?.parsedLines, 1, '只补读新尾那一行，不整本重读');
    assert.ok((reads[0]?.bytes ?? 0) > 0 && (reads[0]?.bytes ?? 0) < 200, '字节数只算新尾');
  });
});

test('崩溃接管（epoch 变大）：上一任原地改写过就作废，只追加就补读新尾', async () => {
  const d = dir();
  const p = join(d, 'journal.jsonl');
  const lockPath = `${p}.lock`;
  const T = 1_700_000_000_000;
  const clock = { value: T };
  const gate = fileWriterGate(p, { now: () => clock.value, isAlive: () => true, waitMs: 0 });
  const reads: ReadInfo[] = [];
  const journal = fileJournal(p, gate, { onRead: (i) => { reads.push(i); } });
  const seed = [tick(BASE), tick(BASE + 1)];
  writeFileSync(p, lines(seed), 'utf8');

  // 另一进程持新鲜心跳：挡住
  writeFileSync(lockPath, JSON.stringify({ pid: 424242, token: 'old-a', epoch: 3, acquiredAt: T }), 'utf8');
  writeFileSync(`${lockPath}.hb`, JSON.stringify({ pid: 424242, token: 'old-a', at: T }), 'utf8');
  await assert.rejects(() => gate.exclusive(async () => 1), /正被另一个进程写着/);

  // 心跳过期：接管（epoch 4），建游标
  clock.value = T + LEASE_STALE_MS + 1;
  let firstEpoch = 0;
  await gate.exclusive(async (lease) => {
    firstEpoch = lease.epoch;
    assert.deepEqual(await journal.readAll(), seed);
  });
  assert.equal(firstEpoch, 4, '接管续了上任 epoch');

  // 再摆一个过期锁：epoch 还要涨；这次文件被上任追加过一行 → 新尾补读
  clock.value = T + 2 * (LEASE_STALE_MS + 1);
  appendFileSync(p, lines([tick(BASE + 2)]), 'utf8');
  writeFileSync(lockPath, JSON.stringify({ pid: 424242, token: 'old-b', epoch: 10, acquiredAt: clock.value }), 'utf8');
  writeFileSync(`${lockPath}.hb`, JSON.stringify({ pid: 424242, token: 'old-b', at: clock.value - LEASE_STALE_MS - 1 }), 'utf8');
  await gate.exclusive(async (lease) => {
    assert.ok(lease.epoch > firstEpoch, '新一任 epoch 更大');
    reads.length = 0;
    const rows = await journal.readAll();
    assert.equal(rows.length, 3, '上一任追加的那行读回来了');
    assert.equal(reads[0]?.parsedLines, 1, '按字节证据补新尾，不必整本重读');
  });
});

test('原地同尺寸改写（改一个不改长度的修订）：mtime 变了 → 游标作废，整本重读', async () => {
  const d = dir();
  const p = join(d, 'journal.jsonl');
  const gate = fileWriterGate(p);
  const reads: ReadInfo[] = [];
  const journal = fileJournal(p, gate, { onRead: (i) => { reads.push(i); } });
  const a: JournalRecord = { type: 'receipt', at: BASE + 1, receipt: { at: BASE + 1, place: 'AAA' } };
  const b: JournalRecord = { type: 'receipt', at: BASE + 2, receipt: { at: BASE + 2, place: 'BBB' } };
  const one = line(a);
  const two = line(b);
  assert.equal(Buffer.byteLength(one), Buffer.byteLength(two), '构造前提：两行字节数相同，光比尺寸看不出被改过');
  writeFileSync(p, one, 'utf8');

  await gate.exclusive(async () => {
    assert.equal((await journal.readAll()).length, 1);
  });
  // 外部把整行换成同长度的另一行，并把 mtime 推到后面（文件系统时间戳粒度可能比这次改写粗）
  writeFileSync(p, two, 'utf8');
  const st = statSync(p);
  utimesSync(p, st.atime, new Date(st.mtimeMs + 5_000));

  await gate.exclusive(async () => {
    reads.length = 0;
    const rows = await journal.readAll();
    assert.deepEqual(rows, [b], '改写后的内容必须读到');
    assert.equal(reads[0]?.parsedLines, 1, '尺寸没变但 mtime 变了 → 整本重读');
  });
});

test('闸门内 append 写完顺带推进游标：紧接着的 readAll 不重读也不重解析', async () => {
  const d = dir();
  const p = join(d, 'journal.jsonl');
  const gate = fileWriterGate(p);
  const reads: ReadInfo[] = [];
  const journal = fileJournal(p, gate, { onRead: (i) => { reads.push(i); } });
  const seed = [tick(BASE), tick(BASE + 60_000)];
  writeFileSync(p, lines(seed), 'utf8');

  await gate.exclusive(async () => {
    await journal.readAll(); // 建游标
    const fresh = tick(BASE + 120_000);
    await journal.append(fresh);
    reads.length = 0;
    const rows = await journal.readAll();
    assert.deepEqual(rows, [...seed, fresh], '刚写的那条在缓存里');
    assert.equal(reads[0]?.cached, true, 'append 没把游标作废');
    assert.equal(reads[0]?.parsedLines, 0, 'append 已推进偏移，没有重新 parse 整本');
  });
});

test('分片模式下老账本被外部改动：整本重读、保持老行在前的合并顺序', async () => {
  const d = dir();
  const p = join(d, 'journal.jsonl');
  const gate = fileWriterGate(p);
  const reads: ReadInfo[] = [];
  const journal = fileJournal(p, gate, { shards: true, zone: ZONE, onRead: (i) => { reads.push(i); } });
  const legacy = tick(BASE);
  const shardRow = tick(BASE + 3_600_000);
  const extraLegacy = tick(BASE + 7_200_000);
  writeFileSync(p, line(legacy), 'utf8');
  mkdirSync(join(d, 'days'), { recursive: true });
  writeFileSync(join(d, 'days', '2026-01-01.jsonl'), line(shardRow), 'utf8');

  await gate.exclusive(async () => {
    await journal.readAll(); // 建游标：老账本 + 分片
    appendFileSync(p, line(extraLegacy), 'utf8'); // 外部改冻结的老账本
    reads.length = 0;
    const rows = await journal.readAll();
    assert.deepEqual(rows.map((r) => r.at), [legacy.at, extraLegacy.at, shardRow.at], '老行依旧在前，新行紧跟老账本，不被甩到分片后面');
    assert.equal(reads[0]?.parsedLines, 3, '老账本变了 → 整本重读');
    assert.equal(reads[0]?.tailBytes, 0, '不是只解析新尾');
  });
});

test('readRange miss 不许拿部分结果建游标：随后 readAll 仍看得到被剪掉的老记录', async () => {
  const d = dir();
  const p = join(d, 'journal.jsonl');
  const gate = fileWriterGate(p);
  const legacyOld = tick(BASE);
  const legacyNew = tick(BASE + 7_200_000);
  const shardRow = tick(BASE + 86_400_000);
  writeFileSync(p, lines([legacyOld, legacyNew]), 'utf8');
  mkdirSync(join(d, 'days'), { recursive: true });
  writeFileSync(join(d, 'days', '2026-01-02.jsonl'), line(shardRow), 'utf8');
  const journal = fileJournal(p, gate, { shards: true, zone: ZONE });

  await gate.exclusive(async () => {
    const ranged = await journal.readRange(BASE + 3_600_000);
    assert.deepEqual(ranged.map((r) => r.at), [legacyNew.at, shardRow.at], 'readRange 按 at 筛');
    const all = await journal.readAll();
    assert.deepEqual(all.map((r) => r.at), [legacyOld.at, legacyNew.at, shardRow.at], '被 readRange 剪掉的老记录仍在');
  });
});

test('半行（无结尾换行）：不算完整行、反复读不重复计，补全后那行一条不少', async () => {
  const d = dir();
  const p = join(d, 'journal.jsonl');
  const gate = fileWriterGate(p);
  const reads: ReadInfo[] = [];
  const journal = fileJournal(p, gate, { onRead: (i) => { reads.push(i); } });
  const first = tick(BASE);
  const second = tick(BASE + 1);
  // 第二行是完整 JSON 但没写结尾 \n —— 明确行为：held pending，不当一条记录
  writeFileSync(p, `${line(first)}${JSON.stringify(second)}`, 'utf8');

  await gate.exclusive(async () => {
    assert.deepEqual(await journal.readAll(), [first], '没有 \n 的尾片段不算完整行');
    assert.equal(reads[reads.length - 1]?.parsedLines, 1);

    reads.length = 0;
    assert.deepEqual(await journal.readAll(), [first], '半行反复读也不重复计');
    assert.equal(reads[0]?.parsedLines, 0, '没有新的完整行可读');

    appendFileSync(p, '\n', 'utf8'); // 补全那一行
    reads.length = 0;
    const rows = await journal.readAll();
    assert.deepEqual(rows, [first, second], '补全的那行一条不少');
    assert.equal(reads[0]?.parsedLines, 1, '只 parse 补全的这一行');
  });
});
