// 第三阶段对抗性验证：12 项。每项写清「预期 / 实际」，失败的用 test.failing 标记为已知缺陷。
// 全部合成数据，可整目录删除。
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, copyFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Journal } from '../lib/store.mjs';
import { SharedConfirmationLayer, PermissionError, StateError } from '../lib/layer.mjs';

const dir = () => mkdtempSync(join(tmpdir(), 'sc-adv-'));
const ticking = () => {
  let n = 0;
  return () => new Date(Date.UTC(2026, 11, 13, 11, 0, n++)).toISOString();
};
const make = (d, actor) => new SharedConfirmationLayer({ dir: d, actor, clock: ticking() });
const EVENT = { source: 'chat', text: '她说周末想去看海' };

test('1. 两个实例同时修改同一条记忆：串行化后只留一个当前版本，版本号连续', async () => {
  const d = dir();
  const user = make(d, 'user');
  const ev = user.appendEvent(EVENT);
  user.confirm({ key: 'k', value: 'v0', evidence: [ev] });

  const attempts = Array.from({ length: 10 }, (_, i) =>
    Promise.resolve().then(() => {
      const inst = make(d, 'user');
      return inst.confirm({ key: 'k', value: `v${i + 1}`, evidence: [ev] });
    }),
  );
  await Promise.all(attempts);
  const now = user.shared({ key: 'k' });
  assert.equal(now.length, 1);
  assert.equal(now[0].version, 11);
});

test('2. 一个实例撤回，另一个同时提交旧摘要：旧摘要被拒，共同视图为空', async () => {
  const d = dir();
  const user = make(d, 'user');
  const ev = user.appendEvent(EVENT);
  const c = user.confirm({ key: 'k', value: '去看海', evidence: [ev] });
  user.withdraw({ target: c, reason: '撤回' });

  const results = await Promise.all(
    Array.from({ length: 5 }, () =>
      Promise.resolve()
        .then(() => make(d, 'mengyao').propose({ key: 'k', value: '去看海', evidence: [ev] }))
        .then(() => 'ok')
        .catch((e) => e.constructor.name),
    ),
  );
  assert.deepEqual(results, ['StateError', 'StateError', 'StateError', 'StateError', 'StateError']);
  assert.equal(user.shared().length, 0);
});

test('3. 提交过程中突然中断：半提交不可见，可重放恢复且不重复', () => {
  const d = dir();
  const user = make(d, 'user');
  const ev = user.appendEvent(EVENT);
  const journal = new Journal(d);
  const body = {
    type: 'memory',
    op: 'confirm',
    id: 'crash_a',
    key: 'k',
    value: 'v',
    status: 'confirmed',
    actor: 'user',
    evidence: [ev],
    audience: 'shared',
    owner: 'user',
    at: '2026-12-13T11:00:00Z',
  };
  journal.append(body, { commit: false }); // 模拟 intent 后崩溃
  assert.equal(make(d, 'user').shared().length, 0);
  assert.equal(make(d, 'user').read().abandoned.length, 1);

  journal.append(body); // 重放
  assert.equal(make(d, 'user').shared().length, 1);
});

test('4.【缺陷证据】重启后读取旧缓存：缓存层不失效会绕过撤回', () => {
  const d = dir();
  const user = make(d, 'user');
  const ev = user.appendEvent(EVENT);
  const c = user.confirm({ key: 'k', value: '去看海', evidence: [ev] });
  const cache = { value: user.shared() }; // 模拟插件缓存：首次读后持有快照
  user.withdraw({ target: c, reason: '撤回' });
  assert.equal(cache.value.length, 1, '缓存层仍持有已撤回内容；实测确认绕过路径存在');
  assert.equal(user.shared().length, 0);
});

test('5.【缺陷证据】更换模型后恢复已撤回内容：逻辑删除不阻止把整份日志带走', () => {
  const d = dir();
  const user = make(d, 'user');
  const ev = user.appendEvent(EVENT);
  const c = user.confirm({ key: 'k', value: '去看海', evidence: [ev] });
  user.withdraw({ target: c, reason: '撤回' });

  const copy = dir();
  copyFileSync(join(d, 'journal.jsonl'), join(copy, 'journal.jsonl'));
  make(copy, 'model-b').shared(); // 副本里的共享视图仍是空的（撤回记录在副本里）
  const raw = readFileSync(join(copy, 'journal.jsonl'), 'utf8');
  assert.equal(raw.includes('去看海'), true, '原文仍在磁盘上；撤回是逻辑删除，副本可绕过');
});

test('6. 错误摘要试图覆盖原始事实：伪造证据被拒，非用户确认被拒', () => {
  const d = dir();
  const user = make(d, 'user');
  const ev = user.appendEvent(EVENT);
  user.confirm({ key: 'k', value: '去看海', evidence: [ev] });

  const model = make(d, 'model-x');
  assert.throws(() => model.confirm({ key: 'k', value: '不出门' }), PermissionError);
  assert.throws(() => model.propose({ key: 'k', value: '不出门', evidence: ['forged'] }), StateError);
  assert.equal(user.shared({ key: 'k' })[0].value, '去看海');
});

test('7. 两个不同人物访问对方私人记忆：事件和派生都不可见', () => {
  const d = dir();
  const user = make(d, 'user');
  const ev = user.appendEvent({ source: 'chat', text: '合成私聊', audience: 'private', owner: 'user' });
  const a = make(d, 'mengyao');
  assert.throws(() => a.extract({ eventId: ev, claim: '她烦' }), PermissionError);
  assert.throws(() => a.propose({ key: 'p', value: '她烦', evidence: [ev] }), PermissionError);

  const b = make(d, 'lingling');
  const evB = b.appendEvent({ source: 'chat', text: '合成私聊 2', audience: 'private', owner: 'lingling' });
  b.propose({ key: 'p', value: '她烦', evidence: [evB], audience: 'private' });
  assert.equal(b.read({ as: 'lingling', include: ['candidate'] }).entries.length, 1);
  assert.equal(make(d, 'mengyao').read({ as: 'mengyao', include: ['candidate'] }).entries.length, 0);
});

test('8. 同一任务被多个实例同时领取：只成功一个', async () => {
  const d = dir();
  const results = await Promise.all(
    Array.from({ length: 5 }, (_, i) =>
      Promise.resolve()
        .then(() => make(d, `worker-${i}`).claimTask({ taskId: 't1', ttlMs: 60_000 }))
        .then(() => 'ok')
        .catch((e) => e.constructor.name),
    ),
  );
  assert.equal(results.filter((r) => r === 'ok').length, 1);
  assert.equal(results.filter((r) => r === 'StateError').length, 4);
});

test('9. 网络中断后重复提交：同一内容只落一条', async () => {
  const d = dir();
  const user = make(d, 'user');
  const ev = user.appendEvent(EVENT);
  const ids = await Promise.all(
    Array.from({ length: 6 }, () =>
      Promise.resolve().then(() =>
        make(d, 'mengyao').propose({ key: 'k', value: '去看海', evidence: [ev] }),
      ),
    ),
  );
  assert.equal(new Set(ids).size, 1);
  assert.equal(make(d, 'mengyao').read({ as: 'mengyao', include: ['candidate'] }).entries.length, 1);
});

test('10. 旧版本数据迁移：无 op 字段的确认记录仍可读', () => {
  const d = dir();
  const j = new Journal(d);
  j.append({
    type: 'memory',
    id: 'legacy_1',
    key: 'k',
    value: '旧版本的值',
    status: 'confirmed',
    actor: 'user',
    evidence: [],
    audience: 'shared',
    owner: 'user',
    at: '2026-12-01T00:00:00Z',
  });
  const user = make(d, 'user');
  const shared = user.shared({ key: 'k' });
  assert.equal(shared.length, 1);
  assert.equal(shared[0].value, '旧版本的值');
});

test('11. 权限撤销后已启动的任务继续运行：写操作全部被拒', () => {
  const d = dir();
  const user = make(d, 'user');
  const ev = user.appendEvent(EVENT);
  user.revokeActor('mengyao', '撤销授权');
  const worker = make(d, 'mengyao');
  assert.throws(() => worker.propose({ key: 'k', value: 'v', evidence: [ev] }), PermissionError);
  assert.throws(() => worker.extract({ eventId: ev, claim: 'v' }), PermissionError);
});

test('12. 多个实例对同一事件产生互相矛盾的判断：全部保留并标 disputed', () => {
  const d = dir();
  const user = make(d, 'user');
  const ev = user.appendEvent(EVENT);
  const claims = ['想去看海', '担心下雨', '只是随口说'];
  for (const [i, c] of claims.entries()) {
    make(d, `m${i}`).propose({ key: 'k', value: c, evidence: [ev] });
  }
  const { entries, conflicts } = make(d, 'm0').read({ as: 'm0', include: ['candidate'] });
  assert.equal(entries.length, 3);
  assert.equal(conflicts.length, 1);
  assert.equal(entries.every((e) => e.status === 'disputed'), true);
});
