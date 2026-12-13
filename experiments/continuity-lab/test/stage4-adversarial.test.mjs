// 第四阶段对抗性验证：16 项，全部合成数据、真造数据真断言。
// 被测：lib/store2.mjs + lib/layer2.mjs。每个用例独立 mkdtemp，互不共享状态。
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { ShardedStore } from '../lib/store2.mjs';
import {
  SharedConfirmationLayer2,
  LeaseLost,
  PermissionError,
  StateError,
} from '../lib/layer2.mjs';

const dir = () => mkdtempSync(join(tmpdir(), 's4-'));
const make = (d, actor = 'user') => new SharedConfirmationLayer2({ dir: d, actor });
const keyIdOf = (contentRef) => contentRef.split('/')[1].replace('.enc', '');

test('1. 撤回后复制数据目录：副本看不到该条，mat/ 与 keys/ 中正文已销毁无法 open', () => {
  const d = dir();
  const user = make(d);
  const TEXT = '私密内容-A';
  const m = user.propose({ key: 'k1', text: TEXT });
  user.confirm(m.id);
  user.withdraw(m.id, { reason: '用户撤回' });

  const copy = dir();
  cpSync(d, copy, { recursive: true });

  const fresh = make(copy);
  assert.equal(fresh.read().items.some((x) => x.id === m.id), false, '副本不应看到已撤回条目');

  const keyId = keyIdOf(m.contentRef);
  assert.equal(existsSync(join(copy, 'mat', `${keyId}.enc`)), false, '密文应已销毁');
  assert.equal(existsSync(join(copy, 'keys', `${keyId}.key`)), false, '密钥应已销毁');
  const store = new ShardedStore(copy);
  assert.throws(() => store.open(m.contentRef, keyId), /content-destroyed/);
  // 连审计记录里都只剩哈希，没有正文
  const intent = store.entries().find((e) => e.kind === 'withdraw-intent');
  assert.equal(intent.targetHash.length, 64);
  assert.equal(JSON.stringify(intent).includes(TEXT), false);
  assert.equal(store.entries().some((e) => e.kind === 'withdraw-done'), true, '清理完成后应有 done 记录');
});

test('2. 撤回后重启：新实例读到空，revision 与撤回前不同', () => {
  const d = dir();
  const user = make(d);
  const m = user.propose({ key: 'k2', text: '重启后不应出现' });
  user.confirm(m.id);
  const revBefore = user.revision();

  user.withdraw(m.id);
  const revAfter = user.revision();
  assert.notEqual(revAfter, revBefore, '撤回必须推进 revision');
  assert.ok(revAfter > revBefore);

  const restarted = make(d);
  assert.equal(restarted.read().items.length, 0);
  assert.equal(restarted.revision(), revAfter);
});

test('3. 撤回后更换模型：actor=model-b 仍看不到，confirm 该条抛 StateError', () => {
  const d = dir();
  const user = make(d);
  const m = user.propose({ key: 'k3', text: '换模型后不应恢复' });
  user.confirm(m.id);
  user.withdraw(m.id);

  const modelB = make(d, 'model-b');
  assert.equal(modelB.read().items.some((x) => x.id === m.id), false);
  assert.throws(() => modelB.confirm(m.id), StateError);
});

test('4. 撤回期间并发读取：A 持 reader 缓存，B 撤回后 A 读不到旧内容且 rev 前进', () => {
  const d = dir();
  const a = make(d);
  const m = a.propose({ key: 'k4', text: '缓存里的旧内容' });
  a.confirm(m.id);
  const reader = a.reader();
  const first = reader.read();
  assert.equal(first.items.some((x) => x.id === m.id), true, '撤回前缓存应含该条');

  const b = make(d);
  b.withdraw(m.id);

  const second = reader.read();
  assert.ok(second.rev > first.rev, 'rev 必须前进');
  assert.equal(second.items.some((x) => x.id === m.id), false, '缓存失效后不得拿到旧内容');
});

test('5. 撤回期间并发写入：撤回后对同一 key 再 propose 抛 StateError', () => {
  const d = dir();
  const user = make(d);
  const m = user.propose({ key: 'k5', text: '原文' });
  user.withdraw(m.id);

  const writer = make(d, 'model-b');
  assert.throws(() => writer.propose({ key: 'k5', text: '再次提交' }), StateError);
  // 换 key 不受影响
  assert.doesNotThrow(() => writer.propose({ key: 'other', text: '别的 key' }));
});

test('6. 旧缓存重新加载：把旧快照塞进 RevisionReader.cache，read() 发现 rev 落后并返回最新', () => {
  const d = dir();
  const user = make(d);
  const m = user.propose({ key: 'k6', text: '旧缓存内容' });
  user.confirm(m.id);
  const old = user.read();
  assert.equal(old.items.some((x) => x.id === m.id), true);

  user.withdraw(m.id);

  const reader = user.reader();
  reader.cache = old; // 模拟过期缓存
  const fresh = reader.read();
  assert.ok(fresh.rev > old.rev);
  assert.equal(fresh.items.some((x) => x.id === m.id), false, '必须返回不含被撤条目的最新视图');
});

test('7.【已知限制】备份恢复后重新出现已撤回内容：备份含密钥时可恢复原文', () => {
  const d = dir();
  const user = make(d);
  const TEXT = '备份可恢复的正文';
  const m = user.propose({ key: 'k7', text: TEXT });
  user.confirm(m.id);

  const backup = dir();
  cpSync(d, backup, { recursive: true }); // 撤回前备份，此时密钥还在
  user.withdraw(m.id);
  assert.equal(user.read().items.some((x) => x.id === m.id), false);

  const restored = dir();
  cpSync(backup, restored, { recursive: true });
  const store = new ShardedStore(restored);
  const keyId = keyIdOf(m.contentRef);
  assert.equal(
    store.open(m.contentRef, keyId),
    TEXT,
    '已知限制：只要备份里有密钥，撤回前的正文就能被还原',
  );
});

test('8. 快照损坏：写坏 snapshot.json 后新实例仍完整回退全量重放，条数正确', () => {
  const d = dir();
  const user = make(d);
  for (let i = 0; i < 600; i += 1) user.propose({ key: `k${i}`, text: `记忆 ${i}` });
  new ShardedStore(d).snapshot();
  writeFileSync(join(d, 'snapshot.json'), '{ this is broken json');

  const fresh = make(d);
  const { items } = fresh.read();
  assert.equal(items.length, 600, '回退全量重放后条数应正确');
  assert.equal(new ShardedStore(d).entries().length, 600);
});

test('9. 日志中途损坏：某 shard 中间插一行非法 JSON，新实例不崩、其余条目可读', () => {
  const d = dir();
  const user = make(d);
  for (let i = 0; i < 50; i += 1) user.appendEvent({ source: 'chat', text: `事件 ${i}` });

  const shard = join(d, 'shards', 's000000.jsonl');
  const lines = readFileSync(shard, 'utf8').split('\n');
  lines.splice(Math.floor(lines.length / 2), 0, '{ NOT VALID JSON');
  writeFileSync(shard, lines.join('\n'));

  const fresh = make(d);
  assert.equal(new ShardedStore(d).entries().length, 50, '坏行被跳过，其余条目仍在');
  assert.doesNotThrow(() => fresh.read());
  assert.equal(fresh.read().rev, user.revision());
});

test('10. 快照与增量日志版本不一致：旧快照之后继续 append，新实例读到增量', () => {
  const d = dir();
  const user = make(d);
  for (let i = 0; i < 300; i += 1) user.appendEvent({ source: 's', text: `e${i}` });
  new ShardedStore(d).snapshot();
  for (let i = 300; i < 400; i += 1) user.appendEvent({ source: 's', text: `e${i}` });

  const fresh = make(d);
  assert.equal(new ShardedStore(d).entries().length, 400, '必须包含快照后的 100 条增量');
  assert.equal(fresh.read().rev, user.revision());
});

test('11. 旧任务持有者恢复：A 租约过期后 B 重新领取，A 用旧 token/fencing 提交抛 LeaseLost', async () => {
  const d = dir();
  const a = make(d, 'worker-a');
  const leaseA = a.claimTask({ taskId: 't11', ttlMs: 50 });
  await new Promise((r) => setTimeout(r, 80));

  const b = make(d, 'worker-b');
  const leaseB = b.claimTask({ taskId: 't11', ttlMs: 60_000 });
  assert.ok(leaseB.fencing > leaseA.fencing, '换持有者 fencing 必须变大');

  assert.throws(
    () => a.submitResult({ taskId: 't11', token: leaseA.token, fencing: leaseA.fencing, value: '旧结果' }),
    LeaseLost,
  );
  assert.equal(
    b.submitResult({ taskId: 't11', token: leaseB.token, fencing: leaseB.fencing, value: '新结果' }).value,
    '新结果',
  );
});

test('12. 权限撤销期间正在调用外部工具：commitExternal 抛 PermissionError，账本记 irreversible 审计', () => {
  const d = dir();
  const model = make(d, 'model-x');
  const h = model.beginExternal({ tool: 'shell', summary: '敏感动作' });
  assert.equal(model.externalActions().length, 1);

  model.revokeActor();
  assert.throws(() => model.commitExternal(h), PermissionError);
  const kinds = new ShardedStore(d).entries().map((e) => e.kind);
  assert.equal(kinds.includes('irreversible'), true, '账本应出现可能已执行的审计记录');
});

test('13. 两个实例同时更新 revision：单调递增、两条都 confirmed、无丢写', () => {
  const d = dir();
  const a = make(d);
  const b = make(d);
  const m1 = a.propose({ key: 'k13a', text: 'A 的条目' });
  assert.equal(a.revision(), 1);
  const m2 = b.propose({ key: 'k13b', text: 'B 的条目' });
  assert.equal(b.revision(), 2, 'B 必须先同步 A 的写入再 +1');
  assert.equal(a.confirm(m1.id).status, 'confirmed');
  assert.equal(a.revision(), 3);
  assert.equal(b.confirm(m2.id).status, 'confirmed');
  assert.equal(b.revision(), 4, '4 次变更 → revision 严格单调递增到 4');
  assert.equal(a.revision(), 4);

  const items = make(d).read().items;
  assert.equal(items.length, 2);
  assert.equal(items.every((x) => x.status === 'confirmed'), true, '两条都不能丢');
});

test('14. 重复消息与乱序消息：ensureEvent 三次只落一条；先 confirm 后 append 不崩', () => {
  const d = dir();
  const user = make(d);
  user.ensureEvent({ source: 'chat', text: '重复文本' });
  user.ensureEvent({ source: 'chat', text: '重复文本' });
  user.ensureEvent({ source: 'chat', text: '重复文本' });
  const store = new ShardedStore(d);
  assert.equal(store.entries().filter((e) => e.kind === 'event').length, 1, '同内容同来源同 actor 只落一条');

  // 乱序：先 confirm 记忆，再 append 新事件
  const m = user.propose({ key: 'k14', text: '先确认的记忆' });
  assert.equal(user.confirm(m.id).status, 'confirmed');
  assert.doesNotThrow(() => user.appendEvent({ source: 'chat', text: '乱序后到的事件' }));
  assert.equal(new ShardedStore(d).entries().filter((e) => e.kind === 'event').length, 2);
});

test('15. 多实例同时领取同一任务：5 个实例只有 1 个成功，其余 LeaseLost，最终 fencing=1', async () => {
  const d = dir();
  const results = await Promise.all(
    Array.from({ length: 5 }, (_, i) =>
      Promise.resolve()
        .then(() => make(d, `worker-${i}`).claimTask({ taskId: 't15', ttlMs: 60_000 }))
        .then(() => 'ok')
        .catch((e) => e.constructor.name),
    ),
  );
  assert.equal(results.filter((r) => r === 'ok').length, 1);
  assert.equal(results.filter((r) => r === 'LeaseLost').length, 4);
  const leases = new ShardedStore(d).entries().filter((e) => e.kind === 'lease');
  assert.equal(leases.length, 1, '只有成功者写下一条租约');
  assert.equal(leases[0].fencing, 1);
});

test('16. 长时间运行后的数据恢复：3000 事件 + 300 记忆确认后快照，新实例条数与状态一致', () => {
  const d = dir();
  const user = make(d);
  const t0 = performance.now();
  for (let i = 0; i < 3000; i += 1) user.appendEvent({ source: 'longrun', text: `事件 ${i}` });
  const ids = [];
  for (let i = 0; i < 300; i += 1) ids.push(user.propose({ key: `k${i}`, text: `记忆 ${i}` }).id);
  for (const id of ids) user.confirm(id);
  new ShardedStore(d).snapshot();
  const writeMs = performance.now() - t0;

  const fresh = make(d);
  const t1 = performance.now();
  const { items } = fresh.read();
  const readMs = performance.now() - t1;

  const entries = new ShardedStore(d).entries();
  assert.equal(entries.filter((e) => e.kind === 'event').length, 3000);
  assert.equal(items.length, 300);
  assert.equal(items.every((x) => x.status === 'confirmed'), true);
  console.log(
    `16. 长时间运行：写入+快照 ${writeMs.toFixed(1)}ms，新实例首读 ${readMs.toFixed(1)}ms，` +
      `事件 3000 / 记忆 300（全 confirmed）`,
  );
});
