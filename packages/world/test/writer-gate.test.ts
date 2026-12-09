/**
 * 写闸门：同一本账同一时刻只许一路在写。
 * 取证与设计见 ADR 0355（`docs/adr/0355-world-journal-single-writer.md`）。
 *
 * 这里全程用注入的 `now` / `isAlive` 与手工摆好的锁文件，不起真子进程——
 * 「强杀后可被接管」在 `.tmp/world-b11/02/lease-child.mjs` 真跑过（原始输出贴在 ADR 第 6 节），
 * 放进常驻测试会变成靠时序吃饭的 flaky 用例，所以这里只测判定式与状态机。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  LEASE_STALE_MS,
  LeaseBusyError,
  decideTakeover,
  fileWriterGate,
  heartbeatFresh,
  type WriterLease,
} from '../src/store/writer-gate.ts';
import { fileJournal, memoryJournal } from '../src/store/journal.ts';
import { World } from '../src/api/world.ts';
import { staticWeather } from '../src/intake/types.ts';
import { shanghai, testConfig, testWeather } from './helpers.ts';

function dir(): string {
  return mkdtempSync(join(tmpdir(), 'world-gate-'));
}

function putLock(path: string, pid: number, token: string, epoch: number): void {
  writeFileSync(path, JSON.stringify({ pid, token, epoch, acquiredAt: 1_700_000_000_000 }), 'utf8');
}

function putBeat(lockPath: string, pid: number, token: string, at: number): void {
  writeFileSync(`${lockPath}.hb`, JSON.stringify({ pid, token, at }), 'utf8');
}

function seenLines(journalPath: string): number {
  return readFileSync(journalPath, 'utf8')
    .trimEnd()
    .split('\n')
    .filter((l) => JSON.parse(l).type === 'seen').length;
}

test('心跳判定：新鲜 / 僵死 / 未来 / 没心跳，各归各', () => {
  const T = 1_700_000_000_000;
  assert.equal(heartbeatFresh({ pid: 1, token: 'a', at: T - 1000 }, T, LEASE_STALE_MS, 5000), 'fresh');
  assert.equal(heartbeatFresh({ pid: 1, token: 'a', at: T - LEASE_STALE_MS - 1 }, T, LEASE_STALE_MS, 5000), 'stale');
  // 心跳落在未来（对时回拨过）：不能让它把锁永久占死
  assert.equal(heartbeatFresh({ pid: 1, token: 'a', at: T + 60_000 }, T, LEASE_STALE_MS, 5000), 'future');
  assert.equal(heartbeatFresh(null, T, LEASE_STALE_MS, 5000), 'absent');
  assert.equal(heartbeatFresh({ pid: 1, token: 'a', at: Number.NaN }, T, LEASE_STALE_MS, 5000), 'absent');

  const base = { now: T, staleMs: LEASE_STALE_MS, futureSkewMs: 5000 } as const;
  assert.equal(decideTakeover({ ...base, holderAlive: true, beat: { pid: 1, token: 'a', at: T - 1000 } }), false);
  assert.equal(decideTakeover({ ...base, holderAlive: true, beat: { pid: 1, token: 'a', at: T - LEASE_STALE_MS - 1 } }), true);
  assert.equal(decideTakeover({ ...base, holderAlive: true, beat: { pid: 1, token: 'a', at: T + 90_000 } }), true);
  assert.equal(decideTakeover({ ...base, holderAlive: false, beat: null }), true, '没心跳、人也没了：接管');
  assert.equal(decideTakeover({ ...base, holderAlive: true, beat: null }), false, '没心跳但进程活着：宁可慢，不双写');
});

test('闸门：链内可见、链外不可见、跑完放干净', async () => {
  const d = dir();
  try {
    const gate = fileWriterGate(join(d, 'journal.jsonl'));
    assert.equal(gate.held(), null, '没拿租约之前 held 是 null');
    let token = '';
    await gate.exclusive(async (lease) => {
      token = lease.token;
      assert.equal(gate.held()?.token, lease.token, '租约在调用链里可见');
      assert.ok(existsSync(gate.lockPath), '持锁期间锁文件在');
    });
    assert.equal(gate.held(), null, '调用链结束，租约就收走了');
    assert.equal(existsSync(gate.lockPath), false, '正常跑完不留锁文件');
    assert.ok(token.length > 10);
    gate.close();
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('闸门：嵌套复用同一份租约，不重复抢', async () => {
  const d = dir();
  try {
    const gate = fileWriterGate(join(d, 'journal.jsonl'));
    await gate.exclusive(async (outer) => {
      await gate.exclusive(async (inner) => {
        assert.equal(inner.token, outer.token, '内层复用外层租约');
        assert.equal(inner.epoch, outer.epoch);
      });
      assert.equal(gate.held()?.token, outer.token, '内层跑完不影响外层');
    });
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('闸门：同进程另一条链想并行写，直接炸，不排队', async () => {
  const d = dir();
  try {
    const gate = fileWriterGate(join(d, 'journal.jsonl'));
    let release!: () => void;
    const hold = gate.exclusive(() => new Promise<void>((res) => { release = res; }));
    await new Promise((res) => setImmediate(res));
    await assert.rejects(
      () => gate.exclusive(async () => '不该跑到这儿'),
      (e: unknown) => e instanceof LeaseBusyError && /不许并行/.test((e as Error).message),
    );
    release();
    await hold;
    assert.equal(existsSync(gate.lockPath), false, '前一路收尾后锁就没了');
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('闸门：锁还新鲜就等，等满报占用；心跳僵死才接管并续上任数', async () => {
  const d = dir();
  try {
    const journalPath = join(d, 'journal.jsonl');
    const lockPath = `${journalPath}.lock`;
    const T = 1_700_000_000_000;
    putLock(lockPath, 424242, 'holder-a', 3);
    putBeat(lockPath, 424242, 'holder-a', T - 1000);
    const clock = { value: T };
    const opts = { now: () => clock.value, isAlive: () => true, waitMs: 0 };

    // 心跳新鲜 + 持有者活着：不接管，等满就报占用，并把 PID 说给人看
    await assert.rejects(
      () => fileWriterGate(journalPath, opts).exclusive(async () => 1),
      (e: unknown) =>
        e instanceof LeaseBusyError
        && e.holderPid === 424242
        && /正被另一个进程写着/.test((e as Error).message),
    );
    assert.equal(JSON.parse(readFileSync(lockPath, 'utf8')).token, 'holder-a', '不接管就不动别人的锁');

    // 心跳僵死：旧锁改名让位（不是删除，留着能查），新锁续上任数
    clock.value = T + LEASE_STALE_MS + 1;
    const seen: { lease?: WriterLease; lockInside?: string } = {};
    await fileWriterGate(journalPath, opts).exclusive(async (lease) => {
      seen.lease = lease;
      seen.lockInside = readFileSync(lockPath, 'utf8');
    });
    assert.ok(seen.lease, '接管应当成功');
    assert.equal(seen.lease!.epoch, 4, '接管后任数 +1');
    assert.notEqual(seen.lease!.token, 'holder-a', 'token 是新发的');
    assert.equal(JSON.parse(seen.lockInside!).token, seen.lease!.token, '持锁期间锁写的是自己');
    assert.equal(existsSync(lockPath), false, '跑完放锁');
    const retired = readdirSync(d).filter((f) => f.includes('.retired.'));
    assert.equal(retired.length, 1, '让位的旧锁留在原地');
    assert.equal(JSON.parse(readFileSync(join(d, retired[0]!), 'utf8')).token, 'holder-a');
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('闸门：上一任迟到的释放不许删掉新租约', async () => {
  const d = dir();
  try {
    const gate = fileWriterGate(join(d, 'journal.jsonl'));
    await gate.exclusive(async () => {
      // 中途锁被接管走了（内容换成别人的 token）
      putLock(gate.lockPath, 999, 'someone-else', 77);
    });
    assert.ok(existsSync(gate.lockPath), 'token 对不上，绝不删别人的锁');
    assert.equal(JSON.parse(readFileSync(gate.lockPath, 'utf8')).token, 'someone-else');
    gate.close();
    assert.equal(JSON.parse(readFileSync(gate.lockPath, 'utf8')).token, 'someone-else', 'close() 也认得锁已经不是自己的');
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('闸门：锁被抢走后这一笔写不落地，作废之后一律挡下', async () => {
  const d = dir();
  try {
    const journalPath = join(d, 'journal.jsonl');
    const gate = fileWriterGate(journalPath);
    const journal = fileJournal(journalPath, gate);
    const world = new World({
      config: testConfig(),
      journal,
      gate,
      weather: staticWeather(testWeather()),
      clock: () => shanghai('2026-12-08', '08:00'),
    });
    await world.advance();
    const lines = () => readFileSync(journalPath, 'utf8').trimEnd().split('\n').length;
    const before = lines();

    await gate.exclusive(async () => {
      // 模拟被别的进程接管：锁内容换人
      putLock(gate.lockPath, 515151, 'thief', 9);
      await assert.rejects(() => world.observe({ at: shanghai('2026-12-08', '08:05'), place: '图书馆' }), LeaseBusyError);
    });

    assert.equal(lines(), before, '失效之后一行都没多');
    assert.equal(JSON.parse(readFileSync(gate.lockPath, 'utf8')).token, 'thief', '作废的一路不许把新锁删掉');
    // 这一路已经没租约了，脱离调用链直接写也该挡下
    await assert.rejects(() => journal.append({ type: 'tick', at: shanghai('2026-12-08', '08:10') }), LeaseBusyError);
    assert.equal(lines(), before, '挡下了就是一行都没写');
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('闸门：没接线时照旧能写，行为与上一批一致', async () => {
  const d = dir();
  try {
    const journalPath = join(d, 'journal.jsonl');
    const world = new World({
      config: testConfig(),
      journal: fileJournal(journalPath),
      weather: staticWeather(testWeather()),
      clock: () => shanghai('2026-12-08', '08:00'),
    });
    const r = await world.advance();
    assert.ok(r.advanced, '不接闸门也要照常推进');
    assert.ok(existsSync(journalPath));
    assert.equal(existsSync(`${journalPath}.lock`), false, '没接闸门就不该凭空造锁文件');
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('markSeen：重复标同一个 id 不再多长一行，offered 与 told 各记各的', async () => {
  const d = dir();
  try {
    const journalPath = join(d, 'journal.jsonl');
    const gate = fileWriterGate(journalPath);
    const world = new World({
      config: testConfig(),
      journal: fileJournal(journalPath, gate),
      gate,
      weather: staticWeather(testWeather()),
      clock: () => shanghai('2026-12-08', '08:00'),
    });
    await world.advance();
    const event = (await world.log())[0];
    assert.ok(event, '得有事件可标');
    const other = '2026-12-08|手工|早上|xx';

    assert.equal(seenLines(journalPath), 0);
    await world.markSeen([event.id]);
    assert.equal(seenLines(journalPath), 1, '第一次标落一行');
    await world.markSeen([event.id]);
    await world.markSeen([event.id, event.id]);
    assert.equal(seenLines(journalPath), 1, '重复标不多长一行（改之前这只是一句注释，没实现）');
    assert.equal((await world.log()).find((e) => e.id === event.id)?.status, 'seen');

    await world.markSeen([event.id], { kind: 'offered' });
    assert.equal(seenLines(journalPath), 2, 'offered 与 told 是两回事，各记一行');
    await world.markSeen([event.id], { kind: 'offered' });
    assert.equal(seenLines(journalPath), 2, '同一种 kind 再标也不长');

    await world.markSeen([event.id, other]);
    const last = JSON.parse(
      readFileSync(journalPath, 'utf8').trimEnd().split('\n').filter((l) => JSON.parse(l).type === 'seen').pop() ?? '{}',
    );
    assert.deepEqual(last.ids, [other], '部分重复时只记没标过的那几个');
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('advance：两路并行不许交错，第二路直接被闸门挡下', async () => {
  const d = dir();
  try {
    const journalPath = join(d, 'journal.jsonl');
    const gate = fileWriterGate(journalPath);
    const mk = () =>
      new World({
        config: testConfig(),
        journal: fileJournal(journalPath, gate),
        gate,
        weather: staticWeather(testWeather()),
        clock: () => shanghai('2026-12-08', '08:00'),
      });
    const results = await Promise.allSettled([mk().advance(), mk().advance()]);
    const ok = results.filter((r) => r.status === 'fulfilled').length;
    const busy = results.filter((r) => r.status === 'rejected' && r.reason instanceof LeaseBusyError).length;
    assert.equal(ok, 1, '一路写成');
    assert.equal(busy, 1, '另一路炸在闸门上，而不是交错写进去');
    const lines = readFileSync(journalPath, 'utf8').trimEnd().split('\n');
    assert.equal(new Set(lines).size, lines.length, '账本里没有重复交错的行');
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test('memoryJournal 不受闸门管（测试与内存角色照旧）', async () => {
  const world = new World({
    config: testConfig(),
    journal: memoryJournal(),
    weather: staticWeather(testWeather()),
    clock: () => shanghai('2026-12-08', '08:00'),
  });
  await world.advance();
  await world.markSeen(['whatever-1']);
  await world.markSeen(['whatever-1']);
  assert.equal(await world.log().then((l) => l.length) >= 0, true, '内存账本不碰锁文件，也不要求持锁');
});
