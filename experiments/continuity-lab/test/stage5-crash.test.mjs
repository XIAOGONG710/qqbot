// 第五阶段 D3：撤回事务崩溃安全。所有崩溃都是真子进程被强制终止。
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { SharedConfirmationLayer2 } from '../lib/layer2.mjs';
import { ShardedStore } from '../lib/store2.mjs';

const WORKER = join(import.meta.dirname, 'helpers', 'worker.mjs');
const TEXT = '撤回测试正文-不应可读';
const mkdir = () => mkdtempSync(join(tmpdir(), 's5-crash-'));

function runWorker(dir, action, args, crashAt) {
  const env = { ...process.env };
  if (crashAt) env.SC_CRASH_AT = crashAt;
  else delete env.SC_CRASH_AT;
  return spawnSync(process.execPath, [WORKER, action, dir, ...args], { env, encoding: 'utf8' });
}

function setup() {
  const dir = mkdir();
  const layer = new SharedConfirmationLayer2({ dir, actor: 'user' });
  const m = layer.propose({ key: `k-${Date.now()}`, text: TEXT });
  layer.confirm(m.id);
  return { dir, m, keyId: m.contentRef.split('/')[1].replace('.enc', ''), revBefore: layer.revision() };
}

function reopened(dir) {
  return new SharedConfirmationLayer2({ dir, actor: 'user' });
}

test('崩溃点 before-intent：撤回意图未写入，条目仍可见、密钥仍在、无待恢复事务', () => {
  const { dir, m, keyId, revBefore } = setup();
  const r = runWorker(dir, 'withdraw', [m.id], 'before-intent');
  assert.notEqual(r.status, 0, '子进程应被强制终止');

  const after = reopened(dir);
  assert.equal(after.read().items.some((x) => x.id === m.id), true, '意图没落盘就不该消失');
  assert.equal(existsSync(join(dir, 'keys', `${keyId}.key`)), true);
  assert.deepEqual(after.pendingWithdrawals(), []);
  assert.equal(after.revision(), revBefore, '没有变更就不该推进 revision');
});

for (const point of ['after-intent', 'after-rev', 'before-key-delete', 'after-key-delete', 'after-mat-delete', 'before-done']) {
  test(`崩溃点 ${point}：重启后自动续做清理，正文不可读、无待恢复事务`, () => {
    const { dir, m, keyId } = setup();
    const r = runWorker(dir, 'withdraw', [m.id], point);
    assert.notEqual(r.status, 0, '子进程应被强制终止');

    // 崩溃后、恢复前：检查密钥是否还在
    const keyBeforeRecovery = existsSync(join(dir, 'keys', `${keyId}.key`));
    if (point === 'before-key-delete') {
      assert.equal(keyBeforeRecovery, true, '崩溃发生在删密钥前，密钥应还在');
    }
    if (point === 'after-key-delete' || point === 'after-mat-delete' || point === 'before-done') {
      assert.equal(keyBeforeRecovery, false, '密钥应已删除');
    }

    // 崩溃后重启的实例：读不到正文
    const after = reopened(dir);
    assert.equal(after.read().items.some((x) => x.id === m.id), false, '意图落盘后读端必须立即拒绝');

    // 恢复必须继续执行清理，而不是只恢复逻辑状态
    assert.deepEqual(after.pendingWithdrawals(), [], '重启后不应遗留未完成事务');
    assert.equal(existsSync(join(dir, 'keys', `${keyId}.key`)), false);
    const store = new ShardedStore(dir);
    assert.throws(() => store.open(m.contentRef, keyId), /content-destroyed/);

    const done = store.entries().filter((e) => e.kind === 'withdraw-done');
    assert.equal(done.length, 1, '每个事务只补一条 done');
  });
}

test('崩溃后旧缓存不得恢复：撤回前读过的 RevisionReader 在崩溃重启后仍拿不到旧内容', () => {
  const { dir, m } = setup();
  const reader = reopened(dir).reader();
  assert.equal(reader.read().items.some((x) => x.id === m.id), true, '撤回前缓存应有该条');

  runWorker(dir, 'withdraw', [m.id], 'after-intent');
  const again = reopened(dir).reader();
  again.cache = reader.cache; // 模拟崩溃后带旧缓存重启
  const view = again.read();
  assert.equal(view.items.some((x) => x.id === m.id), false, '旧缓存必须因 revision 前进而失效');
  assert.ok(view.rev > reader.cache.rev);
});

test('连续 100 次随机位置崩溃：每次重启都能收尾，最终无遗留事务', () => {
  const dir = mkdir();
  const layer = new SharedConfirmationLayer2({ dir, actor: 'user' });
  const points = ['after-intent', 'after-rev', 'before-key-delete', 'after-key-delete', 'after-mat-delete', 'before-done'];
  let rev = layer.revision();
  for (let i = 0; i < 100; i += 1) {
    const m = layer.propose({ key: `k-${i}`, text: `${TEXT}-${i}` });
    layer.confirm(m.id);
    const point = points[i % points.length];
    const r = runWorker(dir, 'withdraw', [m.id], point);
    assert.notEqual(r.status, 0, `第 ${i} 次崩溃注入未生效`);
    const fresh = reopened(dir);
    assert.equal(fresh.read().items.some((x) => x.id === m.id), false, `第 ${i} 次崩溃后条目仍可见`);
    assert.deepEqual(fresh.pendingWithdrawals(), [], `第 ${i} 次崩溃后仍有遗留事务`);
    assert.ok(fresh.revision() >= rev, 'revision 不得倒退');
    rev = fresh.revision();
  }
  // 最后整体一致性
  const final = reopened(dir);
  assert.deepEqual(final.pendingWithdrawals(), []);
  assert.equal(final.read().items.length, 0);
});

test('多实例在撤回中途读取：另一个实例看不到正文', () => {
  const { dir, m } = setup();
  runWorker(dir, 'withdraw', [m.id], 'before-key-delete');
  const a = reopened(dir);
  const b = reopened(dir);
  assert.equal(a.read().items.some((x) => x.id === m.id), false);
  assert.equal(b.read().items.some((x) => x.id === m.id), false);
});
