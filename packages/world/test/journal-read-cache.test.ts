/**
 * 账本读缓存（第十三批）：租约内省掉重复整本重读。
 * 要钉住：建缓存必须有租约、token 和 epoch 一起认、size 是外部写入的安全阀、
 * 单文件 append 接着 push / 分片作废、返回新数组、advance 整轮只真读一次盘。
 * 全程合成数据，不碰真实角色资料。
 */
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

import { fileJournal, memoryJournal } from '../src/store/journal.ts';
import { fileWriterGate, LEASE_STALE_MS, type WriterLease } from '../src/store/writer-gate.ts';
import { addDaysToKey, localDateKey, startOfLocalKey } from '../src/domain/time.ts';
import { World } from '../src/api/world.ts';
import { staticWeather } from '../src/intake/types.ts';
import type { JournalRecord } from '../src/domain/types.ts';
import { shanghai, testConfig, testWeather } from './helpers.ts';

const ZONE = 'Asia/Shanghai';
type ReadInfo = { file: string; bytes: number; cached: boolean };

const cleanup: string[] = [];
after(() => {
  for (const d of cleanup) rmSync(d, { recursive: true, force: true });
});
function dir(): string {
  const d = mkdtempSync(join(tmpdir(), 'world-readcache-'));
  cleanup.push(d);
  return d;
}
function tick(at: number): JournalRecord {
  return { type: 'tick', at };
}
function putLock(path: string, pid: number, token: string, epoch: number): void {
  writeFileSync(path, JSON.stringify({ pid, token, epoch, acquiredAt: 1_700_000_000_000 }), 'utf8');
}
function putBeat(lockPath: string, pid: number, token: string, at: number): void {
  writeFileSync(`${lockPath}.hb`, JSON.stringify({ pid, token, at }), 'utf8');
}
function lines(journalPath: string): string {
  return readFileSync(journalPath, 'utf8');
}

test('同一租约内连读两次：第二次报 cached:true，返回内容一字不差', async () => {
  const d = dir();
  const journalPath = join(d, 'journal.jsonl');
  const gate = fileWriterGate(journalPath);
  const reads: ReadInfo[] = [];
  const journal = fileJournal(journalPath, gate, { onRead: (i) => { reads.push(i); } });
  const at = shanghai('2026-12-08', '08:00');
  writeFileSync(journalPath, `${JSON.stringify(tick(at))}\n`, 'utf8');

  const { first, second } = await gate.exclusive(async () => ({
    first: await journal.readAll(),
    second: await journal.readAll(),
  }));

  assert.deepEqual(second, first);
  assert.equal(reads.length, 2, '两次 readAll 都喊了回调');
  assert.equal(reads[0]?.cached, false, '第一次真读盘');
  assert.ok((reads[0]?.bytes ?? 0) > 0, '真读盘时 bytes 报实际字节');
  assert.equal(reads[1]?.cached, true, '第二次命中缓存');
  assert.equal(reads[1]?.bytes, 0, '命中时没读文件内容');
});

test('租约内 append 后再读：单文件命中并带上新的；分片作废重读也带上', async () => {
  const t1 = shanghai('2026-12-08', '08:00');
  const t2 = shanghai('2026-12-08', '09:00');

  // 单文件：push 进缓存，仍命中
  {
    const d = dir();
    const journalPath = join(d, 'journal.jsonl');
    const gate = fileWriterGate(journalPath);
    const reads: ReadInfo[] = [];
    const journal = fileJournal(journalPath, gate, { onRead: (i) => { reads.push(i); } });
    writeFileSync(journalPath, `${JSON.stringify(tick(t1))}\n`, 'utf8');
    await gate.exclusive(async () => {
      await journal.readAll();
      await journal.append(tick(t2));
      reads.length = 0;
      const after = await journal.readAll();
      assert.deepEqual(after.map((r) => r.at), [t1, t2], '刚写的那条在缓存里');
      assert.equal(reads.length, 1);
      assert.equal(reads[0]?.cached, true, '单文件 append 后仍命中');
    });
    assert.ok(lines(journalPath).includes(JSON.stringify(tick(t2))), '记录确实落了盘');
  }

  // 分片：append 自己把新分片记进名单和游标（0359），所以缓存照样续用。
  // 从前这里断的是 cached=false——原因是 cache.shardNames 初值 '' 被拼成 "|path"，
  // 跟目录里真实的 "path" 对不上，白重读了一遍（0362 修掉这个前导竖线）。
  {
    const d = dir();
    const journalPath = join(d, 'journal.jsonl');
    const gate = fileWriterGate(journalPath);
    const reads: ReadInfo[] = [];
    const journal = fileJournal(journalPath, gate, { shards: true, zone: ZONE, onRead: (i) => { reads.push(i); } });
    writeFileSync(journalPath, `${JSON.stringify(tick(t1))}\n`, 'utf8');
    await gate.exclusive(async () => {
      await journal.readAll();
      await journal.append(tick(t2));
      reads.length = 0;
      const after = await journal.readAll();
      assert.deepEqual(after.map((r) => r.at), [t1, t2], '刚写的分片行看得见');
      assert.equal(reads[0]?.cached, true, '自己 append 的分片自己知道，不必重读');
    });
  }
});

test('绕过闸门往尾部外部追加一行：size 对不上必须重读，新行要看得见', async () => {
  const d = dir();
  const journalPath = join(d, 'journal.jsonl');
  const gate = fileWriterGate(journalPath);
  const reads: ReadInfo[] = [];
  const journal = fileJournal(journalPath, gate, { onRead: (i) => { reads.push(i); } });
  const t1 = shanghai('2026-12-08', '08:00');
  const t2 = shanghai('2026-12-08', '09:00');
  writeFileSync(journalPath, `${JSON.stringify(tick(t1))}\n`, 'utf8');

  await gate.exclusive(async () => {
    assert.equal((await journal.readAll()).length, 1);
    appendFileSync(journalPath, `${JSON.stringify(tick(t2))}\n`, 'utf8'); // 绕过闸门
    reads.length = 0;
    const after = await journal.readAll();
    assert.deepEqual(after.map((r) => r.at), [t1, t2], '外部那行不能漏');
    assert.equal(reads[0]?.cached, false, 'size 变了就整本重读');
  });
});

test('外部把文件截短：结果等于重新解析的全文，不残留旧记录', async () => {
  const d = dir();
  const journalPath = join(d, 'journal.jsonl');
  const gate = fileWriterGate(journalPath);
  const reads: ReadInfo[] = [];
  const journal = fileJournal(journalPath, gate, { onRead: (i) => { reads.push(i); } });
  const t1 = shanghai('2026-12-08', '08:00');
  const t2 = shanghai('2026-12-08', '09:00');
  writeFileSync(journalPath, `${JSON.stringify(tick(t1))}\n${JSON.stringify(tick(t2))}\n`, 'utf8');

  await gate.exclusive(async () => {
    assert.equal((await journal.readAll()).length, 2);
    writeFileSync(journalPath, `${JSON.stringify(tick(t1))}\n`, 'utf8'); // 更短
    reads.length = 0;
    const after = await journal.readAll();
    assert.deepEqual(after, [tick(t1)], '被截掉的那行不再出现');
    assert.equal(reads[0]?.cached, false);
  });
});

test('不给 gate：两次读都 cached:false，缓存压根不启用', async () => {
  const d = dir();
  const journalPath = join(d, 'journal.jsonl');
  const reads: ReadInfo[] = [];
  const journal = fileJournal(journalPath, undefined, { onRead: (i) => { reads.push(i); } });
  const at = shanghai('2026-12-08', '08:00');
  writeFileSync(journalPath, `${JSON.stringify(tick(at))}\n`, 'utf8');

  const a = await journal.readAll();
  const b = await journal.readAll();
  assert.deepEqual(b, a);
  assert.deepEqual(reads.map((r) => r.cached), [false, false], '没闸门就不敢缓存');
});

test('换一次 exclusive：字节对得上就续用上一任缓存，上一任写的东西照样读到', async () => {
  const d = dir();
  const journalPath = join(d, 'journal.jsonl');
  const gate = fileWriterGate(journalPath);
  const reads: ReadInfo[] = [];
  const journal = fileJournal(journalPath, gate, { onRead: (i) => { reads.push(i); } });
  const tokens: string[] = [];
  const at = shanghai('2026-12-08', '08:00');

  await gate.exclusive(async (lease) => {
    tokens.push(lease.token);
    await journal.readAll();
    await journal.append(tick(at));
  });
  await gate.exclusive(async (lease) => {
    tokens.push(lease.token);
    reads.length = 0;
    const rows = await journal.readAll();
    assert.deepEqual(rows.map((r) => r.at), [at], '0361：续用缓存也不能少读上一任写下的那一行');
    assert.equal(reads[0]?.cached, true, '0361：文件一字没动，换租约不必重读');
  });
  assert.notEqual(tokens[0], tokens[1], '每次拿租约都是新 token');
});

test('崩溃接管：epoch 变大后照样读到上一任写下的内容（0361 起按字节证据续用缓存）', async () => {
  const d = dir();
  try {
    const journalPath = join(d, 'journal.jsonl');
    const lockPath = `${journalPath}.lock`;
    const T = 1_700_000_000_000;
    const clock = { value: T };
    const gate = fileWriterGate(journalPath, { now: () => clock.value, isAlive: () => true, waitMs: 0 });
    const reads: ReadInfo[] = [];
    const journal = fileJournal(journalPath, gate, { onRead: (i) => { reads.push(i); } });
    const at = shanghai('2026-12-08', '08:00');

    // 另一进程持着新鲜心跳：被挡，不许接管
    putLock(lockPath, 424242, 'other-a', 3);
    putBeat(lockPath, 424242, 'other-a', T - 1000);
    await assert.rejects(() => gate.exclusive(async () => 1), /正被另一个进程写着/);
    assert.equal(JSON.parse(readFileSync(lockPath, 'utf8')).token, 'other-a');

    // 心跳过期：接管（epoch 4），这一任建缓存、写一笔
    clock.value = T + LEASE_STALE_MS + 1;
    let firstEpoch = 0;
    await gate.exclusive(async (lease: WriterLease) => {
      firstEpoch = lease.epoch;
      assert.equal((await journal.readAll()).length, 0);
      await journal.append(tick(at));
      assert.equal((await journal.readAll()).length, 1, '同一任内命中缓存');
    });
    assert.equal(firstEpoch, 4, '接管后续了上任的 epoch');
    assert.equal(reads.filter((r) => !r.cached).length, 1, '这一任只真读了一次盘');

    // 再摆一个过期锁模拟又一次崩溃接管：epoch 还要涨
    clock.value = T + 2 * (LEASE_STALE_MS + 1);
    putLock(lockPath, 424242, 'other-b', 10);
    putBeat(lockPath, 424242, 'other-b', clock.value - LEASE_STALE_MS - 1);
    await gate.exclusive(async (lease) => {
      assert.ok(lease.epoch > firstEpoch, '新一任 epoch 更大');
      reads.length = 0;
      const rows = await journal.readAll();
      assert.deepEqual(rows.map((r) => r.at), [at], '读到上一任写下的内容');
      assert.equal(reads.length, 1);
      // 0361：接管这一任不因为「换了锁」就重读；能读到上一任那一行，靠的是 append 时验过的字节证据
      assert.equal(reads[0]?.cached, true, '字节没动 → 接管也续用缓存');
    });
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('advance 返回值与手写的第二次 readAll 逐字段一致，整轮只真读一次盘', async () => {
  const d = dir();
  const journalPath = join(d, 'journal.jsonl');
  const gate = fileWriterGate(journalPath);
  const reads: ReadInfo[] = [];
  const journal = fileJournal(journalPath, gate, { onRead: (i) => { reads.push(i); } });
  const t0 = shanghai('2026-12-08', '07:00');
  const now = shanghai('2026-12-08', '08:00');
  const obs = testWeather({ observedAt: now });
  // 已有若干记录：tick + 回执
  const seed: JournalRecord[] = [
    tick(t0),
    { type: 'receipt', at: t0 + 1, receipt: { at: t0 + 1, place: '图书馆' } },
  ];
  writeFileSync(journalPath, `${seed.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');

  const result = await new World({
    config: testConfig(),
    journal,
    gate,
    weather: staticWeather(obs),
    clock: () => now,
  }).advance();

  // 把 advanceAt 里第二次 readAll() 手工展开：seed + 这一轮写进去的两条
  const expanded: JournalRecord[] = [
    ...seed,
    { type: 'observation', at: now, source: 'static', weather: obs },
    { type: 'tick', at: now },
  ];
  const oracle = new World({
    config: testConfig(),
    journal: memoryJournal(expanded),
    weather: staticWeather(obs),
    clock: () => now,
  });
  const endOfDay = startOfLocalKey(addDaysToKey(localDateKey(now, ZONE), 1), ZONE) - 1;
  const predicted = await oracle.replay(now, endOfDay, now);

  assert.deepEqual(result, { at: now, advanced: true, observation: true, predicted });
  assert.equal(reads.length, 2, 'advance 里两次 readAll 都走了回调');
  assert.equal(reads.filter((r) => !r.cached).length, 1, '整轮只真读了一次盘');
  assert.equal(reads[1]?.cached, true, '第二次 readAll 命中缓存');
});

test('readAll 返回新数组：调用方 push 垃圾不污染下一次读；readRange 同理', async () => {
  const d = dir();
  const journalPath = join(d, 'journal.jsonl');
  const gate = fileWriterGate(journalPath);
  const reads: ReadInfo[] = [];
  const journal = fileJournal(journalPath, gate, { onRead: (i) => { reads.push(i); } });
  const t1 = shanghai('2026-12-08', '08:00');
  const t2 = shanghai('2026-12-08', '09:00');
  writeFileSync(journalPath, `${JSON.stringify(tick(t1))}\n${JSON.stringify(tick(t2))}\n`, 'utf8');

  await gate.exclusive(async () => {
    const first = await journal.readAll();
    first.push(tick(1)); // 调用方往返回数组里塞垃圾
    const again = await journal.readAll();
    assert.deepEqual(again, [tick(t1), tick(t2)], '缓存本体没被改花');

    const ranged = await journal.readRange(t2);
    ranged.push(tick(2));
    const rangedAgain = await journal.readRange(t2);
    assert.deepEqual(rangedAgain, [tick(t2)], 'readRange 命中缓存时也给新数组');
    assert.equal(reads[reads.length - 1]?.cached, true);
  });
});

test('分片模式下新建了一天的分片：目录名单变了必须重读，新分片那行看得见', async () => {
  const d = dir();
  const journalPath = join(d, 'journal.jsonl');
  const gate = fileWriterGate(journalPath);
  const reads: ReadInfo[] = [];
  const journal = fileJournal(journalPath, gate, { shards: true, zone: ZONE, onRead: (i) => { reads.push(i); } });
  const t1 = shanghai('2026-12-08', '23:00');
  const t2 = shanghai('2026-12-09', '00:30');
  writeFileSync(journalPath, `${JSON.stringify(tick(t1))}\n`, 'utf8');

  await gate.exclusive(async () => {
    assert.equal((await journal.readAll()).length, 1);
    // 绕过闸门，另起一天的分片凭空出现（老账本字节数一点没变）
    mkdirSync(join(d, 'days'), { recursive: true });
    writeFileSync(join(d, 'days', '2026-12-09.jsonl'), `${JSON.stringify(tick(t2))}\n`, 'utf8');
    reads.length = 0;
    const after = await journal.readAll();
    assert.deepEqual(after.map((r) => r.at), [t1, t2], '新分片那行不能漏');
    assert.equal(reads[0]?.cached, false, '目录名单变了就整本重读');
  });
});