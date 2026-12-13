// 第五阶段 D6：并发幂等写入。用 20 个真子进程同时写，验证只有一条。
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { SharedConfirmationLayer2 } from '../lib/layer2.mjs';
import { ShardedStore } from '../lib/store2.mjs';

const WORKER = join(import.meta.dirname, 'helpers', 'worker.mjs');
const mkdir = () => mkdtempSync(join(tmpdir(), 's5-conc-'));

function runWorker(dir, args, crashAt) {
  const env = { ...process.env };
  delete env.SC_CRASH_AT;
  if (crashAt) env.SC_CRASH_AT = crashAt;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [WORKER, 'ensure', dir, ...args], { env, stdio: 'ignore' });
    child.on('exit', (code, signal) => resolve({ code, signal }));
  });
}

const events = (dir) => new ShardedStore(dir).entries().filter((e) => e.kind === 'event');

test('20 个并发进程写同来源同 actor 同内容：只落一条', async () => {
  const dir = mkdir();
  new SharedConfirmationLayer2({ dir, actor: 'user' }); // 初始化目录
  const results = await Promise.all(
    Array.from({ length: 20 }, () => runWorker(dir, ['chat', '同一条消息', 'user'])),
  );
  assert.equal(results.filter((r) => r.code === 0).length, 20, '所有进程都应成功返回');
  assert.equal(events(dir).length, 1, '并发查重必须与写入同边界，只留一条');
});

test('不同来源的相同内容分别记录', async () => {
  const dir = mkdir();
  new SharedConfirmationLayer2({ dir, actor: 'user' });
  await Promise.all([runWorker(dir, ['chat', '同一句话', 'user']), runWorker(dir, ['email', '同一句话', 'user'])]);
  assert.equal(events(dir).length, 2);
});

test('同来源不同 actor 的相同内容分别记录（两份观察）', async () => {
  const dir = mkdir();
  new SharedConfirmationLayer2({ dir, actor: 'user' });
  await Promise.all([runWorker(dir, ['chat', '同一句话', 'user']), runWorker(dir, ['chat', '同一句话', 'model-b'])]);
  assert.equal(events(dir).length, 2);
});

test('并发写不同内容：20 条全部落盘且编号连续', async () => {
  const dir = mkdir();
  new SharedConfirmationLayer2({ dir, actor: 'user' });
  await Promise.all(Array.from({ length: 20 }, (_, i) => runWorker(dir, ['chat', `唯一消息 ${i}`, 'user'])));
  const list = events(dir);
  assert.equal(list.length, 20);
  const ns = list.map((e) => e.n).sort((a, b) => a - b);
  assert.deepEqual(ns, Array.from({ length: 20 }, (_, i) => i));
});
