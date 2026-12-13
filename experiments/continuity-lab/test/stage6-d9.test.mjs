// 第六阶段 D9：授权检查与写入的竞争窗口。全部用真子进程 + 可控屏障。
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { PermissionError, SharedConfirmationLayer2 } from '../lib/layer2.mjs';
import { ShardedStore } from '../lib/store2.mjs';

const WORKER = join(import.meta.dirname, 'helpers', 'worker.mjs');
const mkdir = () => mkdtempSync(join(tmpdir(), 's6-d9-'));
const events = (dir) => new ShardedStore(dir).entries().filter((e) => e.kind === 'event');

function run(dir, args, env = {}) {
  const child = spawn(process.execPath, [WORKER, ...args.slice(0, 1), dir, ...args.slice(1)], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (err += d));
  return new Promise((resolve) => child.on('exit', (code) => resolve({ code, out: out.trim(), err: err.trim() })));
}

async function waitFor(check, ms = 5000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (check()) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return false;
}

test('确定性竞争窗口：取锁前暂停 → 撤销完成 → 放行后写入必须被拒', async () => {
  const d = mkdir();
  const user = new SharedConfirmationLayer2({ dir: d, actor: 'user' });
  const prefix = join(d, 'pause');
  const pending = run(d, ['append', 'chat', '窗口消息'], { SC_TX_PAUSE: prefix, SC_ACTOR: 'worker-a' });
  assert.ok(await waitFor(() => existsSync(`${prefix}.ready`)), '子进程应停在取锁前');
  user.revokeActor();
  writeFileSync(`${prefix}.go`, '1');
  const result = await pending;
  assert.equal(result.code, 2, `应因授权被拒退出，实际 ${result.code} ${result.err}`);
  assert.match(result.err, /PermissionError/);
  assert.equal(events(d).length, 0, '撤销后不允许落任何事件');
});

test('撤销前已通过检查的旧任务：领租约可以，撤销后提交结果必须失败', () => {
  const d = mkdir();
  const user = new SharedConfirmationLayer2({ dir: d, actor: 'user' });
  const lease = user.claimTask({ taskId: 't1', ttlMs: 60_000 });
  user.revokeActor();
  assert.throws(
    () => user.submitResult({ taskId: 't1', token: lease.token, fencing: lease.fencing, value: '旧结果' }),
    PermissionError,
  );
  assert.equal(new ShardedStore(d).entries().filter((e) => e.kind === 'result').length, 0);
});

test('20 个写进程与撤销并发：成功数必须等于落盘事件数', async () => {
  const d = mkdir();
  const user = new SharedConfirmationLayer2({ dir: d, actor: 'user' });
  const writers = Array.from({ length: 20 }, (_, i) =>
    run(d, ['ensure', 'chat', `并发消息 ${i}`, 'user'], { SC_ACTOR: 'user' }),
  );
  user.revokeActor();
  const results = await Promise.all(writers);
  const ok = results.filter((r) => r.code === 0).length;
  const failed = results.filter((r) => r.code === 2 && /PermissionError/.test(r.err)).length;
  assert.equal(ok + failed, 20, '每个进程要么写成，要么被授权拒');
  assert.equal(events(d).length, ok, `成功 ${ok} 条，落盘 ${events(d).length} 条，必须相等`);
});

test('撤销后新建的实例不能写；旧实例重启也不能写', async () => {
  const d = mkdir();
  new SharedConfirmationLayer2({ dir: d, actor: 'user' }).revokeActor();
  const fresh = new SharedConfirmationLayer2({ dir: d, actor: 'worker-b' });
  assert.throws(() => fresh.appendEvent({ source: 'chat', text: '复活尝试' }), PermissionError);
  const result = await run(d, ['append', 'chat', '复活尝试'], { SC_ACTOR: 'worker-c' });
  assert.equal(result.code, 2);
  assert.equal(events(d).length, 0);
});

test('撤销与外部动作提交并发：提交必须失败并记 irreversible，不写 done', async () => {
  const d = mkdir();
  const user = new SharedConfirmationLayer2({ dir: d, actor: 'user' });
  const handle = user.beginExternal({ tool: 'shell', summary: '可能已执行' });
  user.revokeActor();
  assert.throws(() => user.commitExternal(handle), PermissionError);
  const entries = new ShardedStore(d).entries();
  assert.equal(entries.filter((e) => e.kind === 'external-done').length, 0, '不能伪装成已成功');
  assert.equal(entries.filter((e) => e.kind === 'irreversible' && e.handle === handle).length, 1);
});

test('重复撤销：版本单调递增，迟到的旧授权消息不能覆盖撤销', () => {
  const d = mkdir();
  const user = new SharedConfirmationLayer2({ dir: d, actor: 'user' });
  const first = user.revokeActor();
  const second = new SharedConfirmationLayer2({ dir: d, actor: 'user' }).revokeActor();
  assert.ok(second.epoch > first.epoch);
  const late = user.acceptGrant({ epoch: first.epoch, revoked: false });
  assert.equal(late.accepted, false, '低版本授权消息应被丢弃');
  assert.equal(new SharedConfirmationLayer2({ dir: d }).auth().revoked, true);
});
