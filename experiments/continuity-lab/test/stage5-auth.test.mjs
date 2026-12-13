// 第五阶段 D9：授权状态持久化与撤销不可逆。全部真实例（含旧快照副本）。
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdtempSync, readdirSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { SharedConfirmationLayer2, PermissionError } from '../lib/layer2.mjs';
import { ShardedStore } from '../lib/store2.mjs';

const mkdir = () => mkdtempSync(join(tmpdir(), 's5-auth-'));

test('A 撤销后，不重启的实例 B 在下一次写操作被拒', () => {
  const dir = mkdir();
  const a = new SharedConfirmationLayer2({ dir, actor: 'user' });
  const b = new SharedConfirmationLayer2({ dir, actor: 'model-b' });

  a.revokeActor();
  assert.throws(() => b.appendEvent({ source: 'chat', text: '撤销后还写' }), PermissionError);
  assert.throws(() => b.propose({ key: 'x', text: '撤销后还提' }), PermissionError);
  // 读不受影响
  assert.doesNotThrow(() => b.read());
});

test('撤销后新建实例 C 不能重新获得权限', () => {
  const dir = mkdir();
  new SharedConfirmationLayer2({ dir, actor: 'user' }).revokeActor();
  const c = new SharedConfirmationLayer2({ dir, actor: 'model-c' });
  assert.equal(c.auth().revoked, true);
  assert.throws(() => c.appendEvent({ source: 'chat', text: '新实例写' }), PermissionError);
  const epoch = c.auth().epoch;
  assert.ok(epoch >= 1);
});

test('实例 D 从旧快照恢复：快照不含撤销记录，但日志有，仍然撤销', () => {
  const dir = mkdir();
  const user = new SharedConfirmationLayer2({ dir, actor: 'user' });
  user.propose({ key: 'k', text: '正文' });
  new ShardedStore(dir).snapshot(); // 撤销前的快照
  user.revokeActor();

  // 只复制快照 + 分片 + meta，不复制 auth.json
  const restored = mkdir();
  cpSync(join(dir, 'shards'), join(restored, 'shards'), { recursive: true });
  copyFileSync(join(dir, 'snapshot.json'), join(restored, 'snapshot.json'));
  copyFileSync(join(dir, 'meta.json'), join(restored, 'meta.json'));
  assert.equal(existsSync(join(restored, 'auth.json')), false, '恢复目录故意不带 auth.json');

  const d = new SharedConfirmationLayer2({ dir: restored, actor: 'model-d' });
  assert.equal(d.auth().revoked, true, '日志里的撤销记录必须生效');
  assert.throws(() => d.appendEvent({ source: 'chat', text: '恢复后写' }), PermissionError);
});

test('迟到的旧授权消息不得覆盖撤销记录', () => {
  const dir = mkdir();
  const user = new SharedConfirmationLayer2({ dir, actor: 'user' });
  const res = user.revokeActor();
  const stale = user.acceptGrant({ epoch: res.epoch - 1, revoked: false });
  assert.equal(stale.accepted, false);
  assert.equal(user.auth().revoked, true);
});

test('授权撤销与任务提交并发：撤销后提交被拒', () => {
  const dir = mkdir();
  const worker = new SharedConfirmationLayer2({ dir, actor: 'worker-a' });
  const lease = worker.claimTask({ taskId: 't1', ttlMs: 60_000 });
  new SharedConfirmationLayer2({ dir, actor: 'user' }).revokeActor();
  assert.throws(
    () => worker.submitResult({ taskId: 't1', token: lease.token, fencing: lease.fencing, value: '结果' }),
    PermissionError,
  );
});

test('授权撤销与外部工具调用并发：已发出的动作记 irreversible，不假装撤销', () => {
  const dir = mkdir();
  const worker = new SharedConfirmationLayer2({ dir, actor: 'worker-a' });
  const handle = worker.beginExternal({ tool: 'shell', summary: '可能已执行' });
  new SharedConfirmationLayer2({ dir, actor: 'user' }).revokeActor();
  assert.throws(() => worker.commitExternal(handle), PermissionError);
  const kinds = new ShardedStore(dir).entries().map((e) => e.kind);
  assert.equal(kinds.includes('irreversible'), true);
});

test('重复撤销：仍然撤销，版本单调递增，不会复活', () => {
  const dir = mkdir();
  const user = new SharedConfirmationLayer2({ dir, actor: 'user' });
  const first = user.revokeActor();
  const second = new SharedConfirmationLayer2({ dir, actor: 'user' }).revokeActor();
  assert.ok(second.epoch > first.epoch);
  const fresh = new SharedConfirmationLayer2({ dir, actor: 'user' });
  assert.equal(fresh.auth().revoked, true);
  assert.equal(fresh.auth().epoch, second.epoch);
});

test('重启后授权状态一致：auth.json 与日志都不允许回退', () => {
  const dir = mkdir();
  new SharedConfirmationLayer2({ dir, actor: 'user' }).revokeActor();
  const epochBefore = new SharedConfirmationLayer2({ dir }).auth().epoch;
  for (let i = 0; i < 3; i += 1) {
    const fresh = new SharedConfirmationLayer2({ dir, actor: 'user' });
    assert.equal(fresh.auth().revoked, true);
    assert.equal(fresh.auth().epoch, epochBefore);
  }
  // 目录里确实有日志记录，不只是内存
  const entries = new ShardedStore(dir).entries();
  assert.equal(entries.some((e) => e.kind === 'auth' && e.revoked), true);
});
