/**
 * 审查反例固化（2026-12-13 项目审查，docs/reviews/2026-12-13-project-audit.md 第 7 项「新世界账本应暂缓接入」）。
 * 对应表格第 73–75 行：旁观者 gate 关闭、partial 尾行、同进程并发与重复 offered。
 * 断言写的是目标行为，当前实现都不满足，所以一律 test.skip；
 * 等修复落地后逐个去掉 skip，绝不拿当前错误输出当黄金快照。
 * 只在内存账与 mkdtemp 临时目录里跑，不碰 runtime/，也不在仓库内落盘。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { afterEach, test } from 'node:test';

import { fileJournal, memoryJournal, World } from '../src/index.ts';
import type { JournalRecord } from '../src/domain/types.ts';
import { fileWriterGate } from '../src/store/writer-gate.ts';
import { shanghai, testConfig, testWeather } from './helpers.ts';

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

test.skip('审查反例（待修）：报告 7 —— 第74行：末行完整 JSON 无换行，readAll 与 readRange 同一解析', async () => {
  const d = auditDir();
  const file = join(d, 'one.jsonl');
  const t = shanghai('2026-12-08', '08:00');
  writeFileSync(file, JSON.stringify(tick(t)), 'utf8');
  const j = fileJournal(file, fileWriterGate(file));
  const all = await j.readAll();
  const range = await j.readRange(0);
  assert.deepEqual(all, range, '全读与范围读必须用同一套解析规则');
  assert.deepEqual(all.map((r) => r.at), [t], '末行无换行但已是完整 JSON，应解析为一条');
});

test.skip('审查反例（待修）：报告 7 —— 第74行：随后追加再冷读要读到两条，并保留原字节诊断', async () => {
  const d = auditDir();
  const file = join(d, 'one.jsonl');
  const gate = fileWriterGate(file);
  const t = shanghai('2026-12-08', '08:00');
  const next = shanghai('2026-12-08', '09:00');
  writeFileSync(file, JSON.stringify(tick(t)), 'utf8');
  const j = fileJournal(file, gate);
  await gate.exclusive(() => j.append(tick(next)));
  const diag: Array<{ bytes: number }> = [];
  const cold = fileJournal(file, undefined, { onRead: (info) => { diag.push(info); } });
  const rows = await cold.readAll();
  assert.deepEqual(rows.map((r) => r.at), [t, next], '冷读要读到无换行那条与随后追加的一条');
  assert.equal(diag[0]?.bytes, Buffer.byteLength(readFileSync(file, 'utf8')), '原字节要计入诊断，不能把未完成尾部悄悄丢掉');
});

test.skip('审查反例（待修）：报告 7 —— 第74行：把目录当文件读不得当成空账继续写', async () => {
  const d = auditDir();
  const t = shanghai('2026-12-08', '08:00');
  const j = fileJournal(d);
  await assert.rejects(() => j.readAll(), /[\s\S]*/, '把目录当账本读不能静默返回空账');
  await assert.rejects(() => j.append(tick(t)), /[\s\S]*/, '目录不能被当成空账继续写');
});

test.skip('审查反例（待修）：报告 7 —— 第73行：旁观者 gate 的 close 不得让第一把失去租约', async () => {
  const d = auditDir();
  const a = join(d, 'A.jsonl');
  const ga = fileWriterGate(a);
  const gb = fileWriterGate(a);
  await ga.exclusive(async () => {
    assert.ok(ga.held(), '第一把此刻持有租约');
    gb.close(); // 第二把从未持锁，只是旁观者
    assert.ok(ga.held(), '旁观者关闭不能让第一把失去租约');
    assert.doesNotThrow(() => ga.assertHeld(), '第一把仍应能验明自己的租约');
  });
});

test.skip('审查反例（待修）：报告 7 —— 第75行：无 gate 并发 advance(t) 不得产生两条观测和两个 tick', async () => {
  const config = testConfig();
  const j = memoryJournal();
  const w = new World({
    config,
    journal: j,
    weather: { name: 'test', fetch: async (at) => testWeather({ observedAt: at }) },
  });
  const t = shanghai('2026-12-08', '08:00');
  try {
    await Promise.all([w.advance(t), w.advance(t)]);
  } catch {
    // 明确拒绝也是可接受的目标行为之一
  }
  const types = (await j.readAll()).map((r) => r.type);
  assert.ok(types.filter((x) => x === 'tick').length <= 1, '同一时刻最多一次 tick');
  assert.ok(types.filter((x) => x === 'observation').length <= 1, '同一时刻最多一条观测');
});

test.skip('审查反例（待修）：报告 7 —— 第75行：间隔超过投递窗口的再次 offered 不能被静默去重', async () => {
  const config = testConfig();
  const j = memoryJournal();
  const w = new World({ config, journal: j });
  const t = shanghai('2026-12-08', '08:00');
  const h = 36e5;
  await w.advance(t);
  const event = (await w.replay(t, t, t))[0];
  if (!event) throw new Error('夹具里应有 08:00 的已发生事件');
  await w.markSeen([event.id], { at: t, kind: 'offered' });
  await w.markSeen([event.id], { at: t + 5 * h, kind: 'offered' });
  const offers = (await j.readAll()).filter((r) => r.type === 'seen' && r.kind === 'offered');
  assert.equal(offers.length, 2, '超出投递窗口的再次 offer 不能静默只保留第一次');
  assert.deepEqual(offers.map((r) => r.at), [t, t + 5 * h], '两次 offer 要分别留痕，才能区分重试与过期后再 offer');
});
