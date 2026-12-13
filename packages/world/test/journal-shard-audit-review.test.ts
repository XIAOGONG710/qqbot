/**
 * 审查反例固化（2026-12-13 项目审查，docs/reviews/2026-12-13-project-audit.md 第 7 项「新世界账本应暂缓接入」）。
 * 对应表格第 70–72 行：journal 三条——分片与身份、半次提交与重放、未来信息。
 * 断言写的是目标行为，当前实现都不满足，所以一律 test.skip；
 * 等修复落地后逐个去掉 skip，绝不拿当前错误输出当黄金快照。
 * 只在内存账与 mkdtemp 临时目录里跑，不碰 runtime/，也不在仓库内落盘。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { afterEach, test } from 'node:test';

import { fileJournal, memoryJournal, World } from '../src/index.ts';
import type { JournalRecord } from '../src/domain/types.ts';
import type { Journal } from '../src/store/journal.ts';
import { fileWriterGate } from '../src/store/writer-gate.ts';
import { shanghai, testConfig, testWeather } from './helpers.ts';

const ZONE = 'Asia/Shanghai';
const repoRoot = process.cwd();
const managed: string[] = [];

function auditDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'qqbot-world-audit-'));
  managed.push(d);
  return d;
}

afterEach(() => {
  for (const p of managed) {
    assert.equal(resolve(p).startsWith(repoRoot + sep), false, '审查用例不得在仓库内落盘');
    rmSync(resolve(p), { recursive: true, force: true });
  }
  managed.length = 0;
});

function tick(at: number): JournalRecord {
  return { type: 'tick', at };
}

test.skip('审查反例（待修）：报告 7 —— 第70行：分片流身份与存储位置一一对应，B 读不到 A 的 tick', async () => {
  const d = auditDir();
  const a = join(d, 'A.jsonl');
  const b = join(d, 'B.jsonl');
  const ga = fileWriterGate(a);
  const gb = fileWriterGate(b);
  const ja = fileJournal(a, ga, { shards: true, zone: ZONE });
  const jb = fileJournal(b, gb, { shards: true, zone: ZONE });
  const t = shanghai('2026-12-08', '08:00');
  await ga.exclusive(() => ja.append(tick(t)));
  const seen = await jb.readAll();
  assert.equal(seen.length, 0, '写进 A.jsonl 的 tick，不能被同父目录的 B.jsonl 读到');
});

test.skip('审查反例（待修）：报告 7 —— 第70行、ADR 0356：关掉分片后同一文件仍读回完整记录', async () => {
  const d = auditDir();
  const a = join(d, 'A.jsonl');
  const t = shanghai('2026-12-08', '08:00');
  const ja = fileJournal(a, undefined, { shards: true, zone: ZONE });
  await ja.append(tick(t));
  assert.deepEqual(await fileJournal(a).readAll(), [tick(t)], '关分片后仍能读回完整记录');
});

test.skip('审查反例（待修）：报告 7 —— 第70行：开→关→再开往返读回完整记录，不重复不丢', async () => {
  const d = auditDir();
  const a = join(d, 'A.jsonl');
  const t1 = shanghai('2026-12-08', '08:00');
  const t2 = shanghai('2026-12-08', '09:00');
  const open = fileJournal(a, undefined, { shards: true, zone: ZONE });
  await open.append(tick(t1));
  assert.deepEqual(await fileJournal(a).readAll(), [tick(t1)], '关分片那一刻要读回完整记录');
  const reopened = fileJournal(a, undefined, { shards: true, zone: ZONE });
  await reopened.append(tick(t2));
  assert.deepEqual(await reopened.readAll(), [tick(t1), tick(t2)], '再开分片的往返不重复、不丢');
});

test.skip('审查反例（待修）：报告 7 —— 第71行：tick 前抛错重试后降水不翻倍、观测不重复', async () => {
  const config = testConfig();
  const base = memoryJournal();
  let failed = false;
  const j: Journal = {
    ...base,
    async append(record) {
      if (!failed && record.type === 'tick') {
        failed = true;
        throw new Error('crash');
      }
      await base.append(record);
    },
  };
  const t = shanghai('2026-12-08', '08:00');
  const w = new World({
    config,
    journal: j,
    weather: { name: 'fake', fetch: async (at) => testWeather({ observedAt: at, precipMm: 2 }) },
  });
  await assert.rejects(() => w.advance(t), /crash/);
  await w.advance(t);
  const records = await base.readAll();
  const observations = records.filter((r) => r.type === 'observation' && r.at === t);
  assert.equal(observations.length, 1, '同日同时刻不得出现两条 observation');
  assert.deepEqual(records.map((r) => r.type), ['observation', 'tick'], '一次推进整体可见');
  const recap = await w.past(t, t);
  assert.equal(recap.precipSumMm, 2, '重试不能把 2 毫米累加成 4');
});

test.skip('审查反例（待修）：报告 7 —— 第71行：重启只能看到旧版或完整新版，不能看到半截', async () => {
  const config = testConfig();
  const base = memoryJournal();
  let failed = false;
  const j: Journal = {
    ...base,
    async append(record) {
      if (!failed && record.type === 'tick') {
        failed = true;
        throw new Error('crash');
      }
      await base.append(record);
    },
  };
  const t = shanghai('2026-12-08', '08:00');
  const w = new World({
    config,
    journal: j,
    weather: { name: 'fake', fetch: async (at) => testWeather({ observedAt: at, precipMm: 2 }) },
  });
  await assert.rejects(() => w.advance(t), /crash/);
  // 重启：新建 World 读同一本账
  const restarted = new World({ config, journal: base });
  await restarted.past(t, t);
  const half = (await base.readAll()).map((r) => r.type);
  assert.ok(
    half.length === 0 || half.join(',') === 'observation,tick',
    '半次提交后重启只能是旧版（空）或完整新版（观测+tick），不能露出半截',
  );
  await w.advance(t);
  const done = (await base.readAll()).map((r) => r.type);
  assert.deepEqual(done, ['observation', 'tick'], '重试补齐后重启应看到完整新版');
});

test.skip('审查反例（待修）：报告 7 —— 第72行：未来的 at 调 markSeen 不得改写更早截面的状态', async () => {
  const config = testConfig();
  const j = memoryJournal();
  const w = new World({ config, journal: j });
  const t = shanghai('2026-12-08', '08:00');
  const h = 36e5;
  await w.advance(t);
  const event = (await w.replay(t, t, t))[0];
  if (!event) throw new Error('夹具里应有 08:00 的已发生事件');
  const before = (await w.replay(t, t, t)).map((e) => e.status);
  await w.markSeen([event.id], t + h);
  const after = (await w.replay(t, t, t)).map((e) => e.status);
  assert.deepEqual(after, before, '未来时刻的 told 不能把更早截面从 fired 改成 seen');
});
