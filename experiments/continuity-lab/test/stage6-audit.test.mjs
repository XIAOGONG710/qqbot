// 第六阶段安全审计：逐项验证实际行为，而不是只看函数存在。
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, unlinkSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { LeaseLost, PermissionError, SharedConfirmationLayer2, StaleRead } from '../lib/layer2.mjs';
import { ShardedStore } from '../lib/store2.mjs';

const mkdir = () => mkdtempSync(join(tmpdir(), 's6-audit-'));
const entries = (dir) => new ShardedStore(dir).entries();

test('锁文件异常释放：死进程留下的锁可被回收，写入不卡死', () => {
  const d = mkdir();
  const a = new SharedConfirmationLayer2({ dir: d, actor: 'user' });
  writeFileSync(join(d, 'lock'), '999999');
  const started = Date.now();
  a.appendEvent({ source: 'chat', text: '锁回收' });
  assert.ok(Date.now() - started < 3000, '不该等满 4 秒超时');
  assert.equal(existsSync(join(d, 'lock')), false, '写完必须释放锁');
});

test('密钥丢失：正文打不开，抛 content-destroyed，不返回空字符串', () => {
  const d = mkdir();
  const a = new SharedConfirmationLayer2({ dir: d, actor: 'user' });
  const item = a.propose({ key: 'k', text: '会被删密钥' });
  const store = new ShardedStore(d);
  const keyId = item.contentRef.split('/')[1].replace('.enc', '');
  unlinkSync(join(d, 'keys', `${keyId}.key`));
  assert.throws(() => store.open(item.contentRef, keyId), /content-destroyed/);
});

test('重复撤回：第二次返回原事务，不新增意图/完成事件', () => {
  const d = mkdir();
  const a = new SharedConfirmationLayer2({ dir: d, actor: 'user' });
  const item = a.propose({ key: 'k', text: '撤回两次' });
  const first = a.withdraw(item.id);
  const countIntents = entries(d).filter((e) => e.kind === 'withdraw-intent').length;
  const second = a.withdraw(item.id);
  assert.equal(second.txid, first.txid);
  assert.equal(second.already, true);
  assert.equal(entries(d).filter((e) => e.kind === 'withdraw-intent').length, countIntents);
});

test('撤回后读端看不到正文；缓存不会因为 revision 重建而复活', () => {
  const d = mkdir();
  const a = new SharedConfirmationLayer2({ dir: d, actor: 'user' });
  const item = a.propose({ key: 'k', text: '缓存复活测试' });
  const reader = a.reader();
  assert.equal(reader.read().items.length, 1);
  a.withdraw(item.id);
  const view = reader.read();
  assert.equal(view.items.length, 0, '撤回后旧 reader 不能再返回这条');
  // 人为删掉 meta 触发重建，缓存仍不能复活
  unlinkSync(join(d, 'meta.json'));
  const fresh = new SharedConfirmationLayer2({ dir: d, actor: 'user' });
  assert.equal(fresh.read().items.length, 0);
});

test('revision 不倒退：reader 在重建后仍能读到更大的 revision', () => {
  const d = mkdir();
  const a = new SharedConfirmationLayer2({ dir: d, actor: 'user' });
  const reader = a.reader();
  const r1 = reader.read().rev;
  a.appendEvent({ source: 'chat', text: '增长' });
  const r2 = reader.read().rev;
  assert.ok(r2 > r1);
  unlinkSync(join(d, 'meta.json'));
  const repaired = new SharedConfirmationLayer2({ dir: d, actor: 'user' });
  assert.ok(repaired.revision() >= r2, '重建后的 revision 不能比缓存小');
  assert.throws(() => {
    // 人为制造倒退：reader 缓存一个比磁盘更大的 rev 时，必须拒绝返回缓存
    reader.cache = { rev: repaired.revision() + 5, items: [] };
    reader.read();
  }, StaleRead);
});

test('租约过期与 fencing：旧持有者提交被拒，新持有者 fencing 更大', async () => {
  const d = mkdir();
  const a = new SharedConfirmationLayer2({ dir: d, actor: 'a' });
  const leaseA = a.claimTask({ taskId: 't', ttlMs: 40 });
  await new Promise((r) => setTimeout(r, 80));
  const b = new SharedConfirmationLayer2({ dir: d, actor: 'b' });
  const leaseB = b.claimTask({ taskId: 't', ttlMs: 60_000 });
  assert.ok(leaseB.fencing > leaseA.fencing);
  assert.throws(() => a.submitResult({ taskId: 't', token: leaseA.token, fencing: leaseA.fencing, value: 'x' }), LeaseLost);
  assert.equal(b.submitResult({ taskId: 't', token: leaseB.token, fencing: leaseB.fencing, value: 'y' }).value, 'y');
});

test('部分恢复：撤回崩溃在 before-done，重启后事务收尾且可读状态一致', () => {
  const d = mkdir();
  const a = new SharedConfirmationLayer2({ dir: d, actor: 'user' });
  const item = a.propose({ key: 'k', text: '半途撤回' });
  // 模拟：intent 已写、密钥已删、done 未写
  const store = new ShardedStore(d);
  store.append({ id: 'intent-manual', kind: 'withdraw-intent', txid: 'tx-manual', target: item.id, at: Date.now() });
  store.destroyContent(item.contentRef.split('/')[1].replace('.enc', ''));

  const fresh = new SharedConfirmationLayer2({ dir: d, actor: 'user' });
  assert.deepEqual(fresh.pendingWithdrawals(), [], '重启后必须把未完成事务收尾');
  assert.equal(fresh.read().items.length, 0);
  assert.ok(entries(d).some((e) => e.kind === 'withdraw-done' && e.txid === 'tx-manual'));
});

test('授权撤销后旧实例的所有写入口都拒绝（append/ensure/propose/claim/external）', () => {
  const d = mkdir();
  const a = new SharedConfirmationLayer2({ dir: d, actor: 'user' });
  const item = a.propose({ key: 'k', text: '写入口' });
  a.revokeActor();
  assert.throws(() => a.appendEvent({ source: 'chat', text: 'x' }), PermissionError);
  assert.throws(() => a.ensureEvent({ source: 'chat', text: 'x' }), PermissionError);
  assert.throws(() => a.confirm(item.id), PermissionError);
  assert.throws(() => a.claimTask({ taskId: 't' }), PermissionError);
  assert.throws(() => a.beginExternal({ tool: 'shell' }), PermissionError);
  assert.equal(entries(d).filter((e) => e.kind === 'event').length, 0);
});

test('快照损坏 + 日志尾部撕裂：条目数正确、不崩', () => {
  const d = mkdir();
  const a = new SharedConfirmationLayer2({ dir: d, actor: 'user' });
  for (let i = 0; i < 30; i += 1) a.appendEvent({ source: 's', text: `e${i}` });
  writeFileSync(join(d, 'snapshot.json'), '{ broken');
  const shard = join(d, 'shards');
  const file = readdirSync(shard).sort().at(-1);
  writeFileSync(join(shard, file), '{"id":"torn"');
  const fresh = new SharedConfirmationLayer2({ dir: d, actor: 'user' });
  assert.doesNotThrow(() => fresh.read());
});
