// 合成测试：全部使用合成数据，不读真实角色资料。
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { SharedConfirmationLayer, PermissionError, StateError } from '../lib/layer.mjs';

function lab(actor, dir, clock) {
  return new SharedConfirmationLayer({ dir: dir ?? mkdtempSync(join(tmpdir(), 'sc-')), actor, clock });
}

function ticking() {
  let n = 0;
  return () => new Date(Date.UTC(2026, 11, 13, 10, 0, n++)).toISOString();
}

const EVENT = { source: 'chat', text: '她说周末想去看海，但可能下雨' };

test('1. 三个实例分别提炼同一事件，各自保留，互不覆盖', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sc-'));
  const ev = lab('qingning', dir, ticking()).appendEvent(EVENT);
  const a = lab('qingning', dir, ticking());
  const b = lab('mengyao', dir, ticking());
  const c = lab('lingling', dir, ticking());
  a.extract({ eventId: ev, claim: '她想去看海' });
  b.extract({ eventId: ev, claim: '她担心下雨' });
  c.extract({ eventId: ev, claim: '她只是随口一说' });

  const { entries } = c.read({ as: 'lingling', include: ['extracted'] });
  assert.equal(entries.length, 3);
  assert.deepEqual(new Set(entries.map((e) => e.actor)), new Set(['qingning', 'mengyao', 'lingling']));
  // 三个实例各自提炼后，共同事实仍是空的
  assert.equal(c.shared().length, 0);
});

test('2. 三种解释并存：不合并、不投票、不自动统一', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sc-'));
  const l = lab('user', dir, ticking());
  const ev = l.appendEvent(EVENT);
  const m = lab('mengyao', dir, ticking());
  m.propose({ key: 'weekend.plan', value: '去看海', evidence: [ev], reason: '她原话' });
  m.propose({ key: 'weekend.plan', value: '在家休息', evidence: [ev], reason: '她说了但下雨' });

  const { entries, conflicts } = m.read({ as: 'mengyao', include: ['candidate'] });
  assert.equal(entries.length, 2);
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].key, 'weekend.plan');
  assert.equal(entries.every((e) => e.status === 'disputed'), true);
});

test('3. 未经用户确认的推断不能成为共同事实', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sc-'));
  const l = lab('user', dir, ticking());
  const ev = l.appendEvent(EVENT);
  const m = lab('mengyao', dir, ticking());
  m.extract({ eventId: ev, claim: '她不喜欢下雨天' });
  m.propose({ key: 'pref.rain', value: '不喜欢', evidence: [ev] });

  assert.equal(m.shared().length, 0, 'extracted/candidate 不得进入共同事实');
  const { entries } = l.read({ as: 'user', include: ['extracted', 'candidate'] });
  assert.equal(entries.length, 2, '推断仍可被看到，只是不算共同事实');
});

test('4. 用户确认后共同记忆正确更新，旧版本留历史、版本号递增', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sc-'));
  const user = lab('user', dir, ticking());
  const ev = user.appendEvent(EVENT);
  const m = lab('mengyao', dir, ticking());
  const cand = m.propose({ key: 'weekend.plan', value: '去看海', evidence: [ev] });

  const c1 = user.confirm({ key: 'weekend.plan', value: '去看海', evidence: [ev], reason: '她确认' });
  assert.equal(user.shared({ key: 'weekend.plan' }).length, 1);
  assert.equal(user.shared({ key: 'weekend.plan' })[0].version, 1);

  const c2 = user.confirm({ key: 'weekend.plan', value: '改成去图书馆', evidence: [ev], reason: '她改口' });
  const now = user.shared({ key: 'weekend.plan' });
  assert.equal(now.length, 1);
  assert.equal(now[0].value, '改成去图书馆');
  assert.equal(now[0].version, 2);
  assert.notEqual(c1, c2);
});

test('5. 撤回后重启、换模型都读不到', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sc-'));
  const user = lab('user', dir, ticking());
  const ev = user.appendEvent(EVENT);
  const c = user.confirm({ key: 'weekend.plan', value: '去看海', evidence: [ev] });
  user.withdraw({ target: c, reason: '她说不算数了' });

  // 重启：新实例，同一个目录
  const rebooted = lab('user', dir, ticking());
  assert.equal(rebooted.shared().length, 0);

  // 换模型：另一个实例、另一个 actor，读全量也看不到
  const other = lab('model-x', dir, ticking());
  const { entries } = other.read({ as: 'model-x', include: ['confirmed', 'candidate', 'extracted'] });
  assert.equal(entries.length, 0);
  assert.equal(other.shared().length, 0);
});

test('5b. 撤回沿证据链传播：撤回原始事件后，基于它的候选一起失效', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sc-'));
  const user = lab('user', dir, ticking());
  const ev = user.appendEvent(EVENT);
  const m = lab('mengyao', dir, ticking());
  m.propose({ key: 'weekend.plan', value: '去看海', evidence: [ev] });
  user.withdraw({ target: ev, reason: '这条记录她不让用' });

  const after = lab('mengyao', dir, ticking()).read({ as: 'mengyao', include: ['candidate'] });
  assert.equal(after.entries.length, 0);
  assert.equal(after.tainted.length, 1);
  assert.deepEqual(after.tainted[0].via, [ev]);
});

test('6. 并发提交同一请求不产生重复记录', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sc-'));
  const seed = lab('user', dir, ticking());
  const ev = seed.appendEvent(EVENT);
  const calls = Array.from({ length: 20 }, () => {
    const inst = lab('mengyao', dir, ticking());
    return Promise.resolve().then(() => inst.propose({ key: 'weekend.plan', value: '去看海', evidence: [ev] }));
  });
  const ids = await Promise.all(calls);
  assert.equal(new Set(ids).size, 1, '20 次并发只落一条');
  const { entries } = seed.read({ as: 'mengyao', include: ['candidate'] });
  assert.equal(entries.length, 1);
});

test('7. 写入中断不产生半提交：只有 intent 没有 commit 的记录不可见', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sc-'));
  const user = lab('user', dir, ticking());
  const ev = user.appendEvent(EVENT);
  // 模拟崩溃：进程在 intent 之后被杀，commit 没写进去
  const journal = join(dir, 'journal.jsonl');
  const txn = 'txn_crash_1';
  appendFileSync(
    journal,
    `${JSON.stringify({
      txn,
      phase: 'intent',
      body: { type: 'memory', op: 'confirm', id: 'm_crash', key: 'weekend.plan', value: '去看海', status: 'confirmed', actor: 'user', evidence: [ev], owner: 'user', audience: 'shared', at: '2026-12-13T10:00:00Z' },
    })}\n`,
  );

  const rebooted = lab('user', dir, ticking());
  assert.equal(rebooted.shared().length, 0, '半提交不可见');
  const { abandoned } = rebooted.read();
  assert.equal(abandoned.length, 1);
  assert.equal(abandoned[0].id, 'm_crash');
});

test('8. 错误摘要不能覆盖原始证据：非用户确认被拒，冲突值标 disputed 且原确认保留', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sc-'));
  const user = lab('user', dir, ticking());
  const ev = user.appendEvent(EVENT);
  const good = user.confirm({ key: 'weekend.plan', value: '去看海', evidence: [ev] });

  const model = lab('model-summarizer', dir, ticking());
  assert.throws(
    () => model.confirm({ key: 'weekend.plan', value: '她决定不出门' }),
    PermissionError,
    '模型不能直接确认',
  );
  const bad = model.propose({ key: 'weekend.plan', value: '她决定不出门', evidence: [ev] });
  const shared = user.shared({ key: 'weekend.plan' });
  assert.equal(shared.length, 1);
  assert.equal(shared[0].value, '去看海', '原确认未被覆盖');
  const { entries } = user.read({ as: 'user', include: ['confirmed', 'candidate'] });
  const badEntry = entries.find((e) => e.id === bad);
  assert.equal(badEntry.status, 'disputed');
  // 不存在的证据不能成为候选
  assert.throws(() => model.propose({ key: 'x', value: 'y', evidence: ['nope'] }), StateError);
});

test('9. 不同人物的私人记忆不串读', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sc-'));
  const seed = lab('user', dir, ticking());
  const ev = seed.appendEvent({ source: 'chat', text: '合成私聊' });
  const a = lab('mengyao', dir, ticking());
  a.propose({ key: 'private.thought', value: '她有点烦', evidence: [ev], audience: 'private' });

  const b = lab('lingling', dir, ticking());
  const seenByB = b.read({ as: 'lingling', include: ['candidate', 'extracted', 'confirmed'] });
  assert.equal(seenByB.entries.length, 0);
  const seenByA = a.read({ as: 'mengyao', include: ['candidate'] });
  assert.equal(seenByA.entries.length, 1);
});

test('10. 撤回后并发确认全部失败，不能绕过撤回状态', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sc-'));
  const user = lab('user', dir, ticking());
  const ev = user.appendEvent(EVENT);
  const c = user.confirm({ key: 'weekend.plan', value: '去看海', evidence: [ev] });
  user.withdraw({ target: c, reason: '撤回' });

  const attempts = Array.from({ length: 5 }, () => {
    const inst = lab('user', dir, ticking());
    return Promise.resolve()
      .then(() => inst.confirm({ key: 'weekend.plan', value: '去看海' }))
      .then(() => 'ok')
      .catch((e) => e.constructor.name);
  });
  const results = await Promise.all(attempts);
  assert.deepEqual(results, ['StateError', 'StateError', 'StateError', 'StateError', 'StateError']);
  assert.equal(user.shared().length, 0);
});

test('11. 重复执行同一确认命令不产生第二条（幂等语义由版本链承担）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sc-'));
  const user = lab('user', dir, ticking());
  const ev = user.appendEvent(EVENT);
  const c1 = user.confirm({ key: 'k', value: 'v', evidence: [ev] });
  const c2 = user.confirm({ key: 'k', value: 'v', evidence: [ev] });
  assert.equal(c1, c2, '同值重复确认返回同一 id');
  assert.equal(user.shared({ key: 'k' }).length, 1);
});
